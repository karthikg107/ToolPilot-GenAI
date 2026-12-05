import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { Actor } from '../src/lib/shared/contracts';
import { RuleBasedMockAdapter } from '../src/lib/server/agent/model';
import { Orchestrator, TaskInputError, TaskNotFoundError } from '../src/lib/server/agent/orchestrator';
import {
  hashState,
  InMemorySnapshotStore,
  ReplayPermissionError,
  ReplayService,
  SandboxGates,
  type ReplaySupport,
} from '../src/lib/server/agent/replay';
import { sqliteGateReplayEnvironment } from '../src/lib/server/agent/replay-sqlite-gate';
import { openAgentDatabase, SqliteSnapshotStore } from '../src/lib/server/agent/sqlite';
import { InMemoryTaskStore, type TaskStore } from '../src/lib/server/agent/store';
import { createTaskApi, type TaskView } from '../src/lib/server/api/tasks';
import { callDecisions, compareRuns, type RunComparison } from '../src/lib/server/evaluation/compare';
import { SqliteExecutionGate } from '../src/lib/server/tools';
import { admin, operator } from './helpers';
import type { ExecutionGate } from '../src/lib/shared/gate';
import { REPLAY_TARGET } from '../src/lib/server/agent/replay';

const J2 = 'Refund the eligible amount for ORD-1002.';
const otherOperator: Actor = { userId: 'user-operator-2', role: 'operator' };

function setup(shared?: { store: TaskStore; snapshots: InMemorySnapshotStore; gate: SqliteExecutionGate }) {
  const gate = shared?.gate ?? new SqliteExecutionGate();
  const store = shared?.store ?? new InMemoryTaskStore();
  const snapshots = shared?.snapshots ?? new InMemorySnapshotStore();
  const support: ReplaySupport = { environment: sqliteGateReplayEnvironment(), snapshots, gates: new SandboxGates(gate) };
  let n = 0;
  const newId = () => `id-${++n}-${Math.random().toString(36).slice(2, 8)}`;
  const agent = new Orchestrator({ gate, store, model: new RuleBasedMockAdapter(), replay: support, newId });
  const replay = new ReplayService({ orchestrator: agent, store, support, newId });
  return { gate, store, snapshots, support, agent, replay };
}

/** Run J2 to completion on the live gate (one €80 refund committed). */
async function runJ2(agent: Orchestrator, actor = operator) {
  const waiting = await agent.startTask({ input: J2, actor });
  expect(waiting.status).toBe('waiting_for_approval');
  return agent.submitApproval(waiting.taskId, actor, 'approve');
}

describe('start capture', () => {
  it('records the starting state hash and full tool configuration, and stores the state once', async () => {
    const { gate, agent, snapshots } = setup();
    const snapshotBefore = JSON.parse(JSON.stringify(gate.snapshotState()));
    const before = gate.stateHash(); // the gate's own hash format (Karthik's hashSnapshot)
    const done = await runJ2(agent);
    expect(done.start?.stateHash).toBe(before);
    expect(done.start?.registry['refund.create']).toEqual({ version: '1.0.0', enabled: true });
    expect(Object.keys(done.start?.registry ?? {}).length).toBeGreaterThanOrEqual(15);
    expect(await snapshots.get(before)).toEqual(snapshotBefore);

    // The refund changed live state, so the next task starts from a different hash.
    const next = await agent.startTask({ input: 'What is the net paid for ORD-1001?', actor: operator });
    expect(next.start?.stateHash).not.toBe(before);
    expect(next.start?.stateHash).toBe(gate.stateHash());
    expect(next.start?.businessClock).toBe(new Date(gate.now()).toISOString());
  });
});

describe('fresh replay (J6)', () => {
  it('reruns from the recorded start state in a sandbox, with new IDs and a fresh approval', async () => {
    const { gate, agent, replay, store, support } = setup();
    const original = await runJ2(agent);
    expect(original.status).toBe('completed');
    const liveAfterOriginal = gate.stateHash();
    const originalTrace = JSON.stringify(await store.listTrace(original.taskId));

    const waiting = await replay.startFresh({ sourceTaskId: original.taskId, actor: admin });
    // Starts from the pre-refund state, so the same €80 refund is eligible again.
    expect(waiting.status).toBe('waiting_for_approval');
    expect(waiting.taskId).not.toBe(original.taskId);
    expect(waiting.runId).not.toBe(original.runId);
    expect(waiting.start?.stateHash).toBe(original.start?.stateHash);
    expect(waiting.replay?.sourceTaskId).toBe(original.taskId);
    expect(waiting.pending?.kind === 'approval' && waiting.pending.preview.previewId).not.toBe(
      original.committed[0]?.previewId,
    );
    expect(support.gates.active).toBe(1);

    const done = await agent.submitApproval(waiting.taskId, admin, 'approve');
    expect(done.status).toBe('completed');
    expect(done.committed).toHaveLength(1);

    // The live gate and the original run's records are untouched; the sandbox is released.
    expect(gate.stateHash()).toBe(liveAfterOriginal);
    expect(JSON.stringify(await store.listTrace(original.taskId))).toBe(originalTrace);
    expect(support.gates.active).toBe(0);
  });

  it('applies sandbox-only tool changes: with refund.create disabled the refund is not performed', async () => {
    const { gate, agent, replay, store } = setup();
    const original = await runJ2(agent);
    const live = gate.stateHash();

    const done = await replay.startFresh({
      sourceTaskId: original.taskId,
      actor: admin,
      registryChanges: [{ tool: 'refund.create', enabled: false }],
    });
    expect(done.status).toBe('completed');
    expect(done.committed).toHaveLength(0);
    expect(gate.activeConfig('refund.create')?.enabled).toBe(true); // live registry unchanged
    expect(gate.stateHash()).toBe(live);

    const cmp = compareRuns(
      { state: original, trace: await store.listTrace(original.taskId) },
      { state: done, trace: await store.listTrace(done.taskId) },
    );
    expect(cmp.sameStartState).toBe(true);
    expect(cmp.toolDifferences).toEqual([
      { tool: 'refund.create', a: { version: '1.0.0', enabled: true }, b: { version: '1.0.0', enabled: false } },
    ]);
    expect(cmp.configDifferences.map((d) => d.field)).toEqual(['registryVersion']);
    const callsA = cmp.a.calls.map((c) => `${c.tool}:${c.outcome}`);
    expect(callsA.slice(0, 2)).toEqual(['order.get:ok', 'payment.list:ok']);
    expect(callsA.slice(-2)).toEqual(['refund.quote:ok', 'refund.create:committed']);
    expect(cmp.b.calls.some((c) => c.tool === 'refund.create' && c.outcome === 'committed')).toBe(false);
    expect(cmp.a.completed && cmp.b.completed).toBe(true);
  });

  it('re-enables a supported new tool version and reruns with fresh confirmation', async () => {
    const { agent, replay } = setup();
    const original = await runJ2(agent);
    const waiting = await replay.startFresh({
      sourceTaskId: original.taskId,
      actor: admin,
      registryChanges: [{ tool: 'refund.create', enabled: true, version: '1.1.0' }],
    });
    expect(waiting.start?.registry['refund.create']).toEqual({ version: '1.1.0', enabled: true });
    expect(waiting.status).toBe('waiting_for_approval');
    const done = await agent.submitApproval(waiting.taskId, admin, 'approve');
    expect(done.status).toBe('completed');
    expect(done.committed).toHaveLength(1);
  });

  it('enforces visibility and permissions', async () => {
    const { agent, replay } = setup();
    const original = await runJ2(agent);
    await expect(replay.startFresh({ sourceTaskId: original.taskId, actor: otherOperator })).rejects.toBeInstanceOf(
      TaskNotFoundError,
    );
    await expect(
      replay.startFresh({ sourceTaskId: original.taskId, actor: operator, registryChanges: [{ tool: 'refund.create', enabled: false }] }),
    ).rejects.toBeInstanceOf(ReplayPermissionError);
    await expect(
      replay.startFresh({ sourceTaskId: original.taskId, actor: admin, registryChanges: [{ tool: 'refund.nuke', enabled: false }] }),
    ).rejects.toBeInstanceOf(TaskInputError);
    await expect(
      replay.startFresh({ sourceTaskId: original.taskId, actor: admin, registryChanges: [{ tool: 'refund.create', version: '9.9.9' }] }),
    ).rejects.toBeInstanceOf(TaskInputError);

    // The owner may replay unchanged; the replay belongs to whoever started it.
    const mine = await replay.startFresh({ sourceTaskId: original.taskId, actor: operator });
    expect(mine.actor.userId).toBe(operator.userId);
    expect(mine.status).toBe('waiting_for_approval');
  });

  it('fails safely, without touching the live gate, when the sandbox is lost (restart)', async () => {
    const first = setup();
    const original = await runJ2(first.agent);
    const waiting = await first.replay.startFresh({ sourceTaskId: original.taskId, actor: admin });
    expect(waiting.status).toBe('waiting_for_approval');
    const live = first.gate.stateHash();

    // New process: same store and live gate, but no sandboxes.
    const second = setup({ store: first.store, snapshots: first.snapshots, gate: first.gate });
    const done = await second.agent.submitApproval(waiting.taskId, admin, 'approve');
    expect(done.status).toBe('failed');
    expect(done.failureReason).toMatch(/^REPLAY_SANDBOX_LOST/);
    expect(first.gate.stateHash()).toBe(live);
  });

  it('can cancel a replay whose sandbox is gone', async () => {
    const first = setup();
    const original = await runJ2(first.agent);
    const waiting = await first.replay.startFresh({ sourceTaskId: original.taskId, actor: admin });
    const second = setup({ store: first.store, snapshots: first.snapshots, gate: first.gate });
    const cancelled = await second.agent.cancel(waiting.taskId, admin);
    expect(cancelled.status).toBe('cancelled');
  });
});

describe('historical replay', () => {
  it('returns the saved run and trace without calling any tool', async () => {
    const { gate, agent, replay } = setup();
    const original = await runJ2(agent);
    const executions = gate.handlerExecutions;
    const h = await replay.historical(original.taskId, admin);
    expect(h.run.taskId).toBe(original.taskId);
    expect(h.run.status).toBe('completed');
    expect(h.start?.stateHash).toBe(original.start?.stateHash);
    expect(h.trace.length).toBeGreaterThan(5);
    expect(gate.handlerExecutions).toBe(executions);
    await expect(replay.historical(original.taskId, otherOperator)).rejects.toBeInstanceOf(TaskNotFoundError);
  });
});

describe('call decisions', () => {
  it('records a declined write as declined', async () => {
    const { agent, store } = setup();
    const waiting = await agent.startTask({ input: J2, actor: operator });
    const done = await agent.submitApproval(waiting.taskId, operator, 'decline');
    const calls = callDecisions(await store.listTrace(done.taskId));
    expect(calls.at(-1)).toMatchObject({ tool: 'refund.create', outcome: 'declined' });
  });
});

describe('SQLite snapshot store', () => {
  it('persists states by hash across reopen and ignores duplicates', async () => {
    const path = join(mkdtempSync(join(tmpdir(), 'toolpilot-snap-')), 'agent.sqlite');
    const snap = { customers: [{ id: 'CUS-1' }], n: 1 };
    const h = hashState(snap);
    const s1 = new SqliteSnapshotStore(openAgentDatabase(path));
    await s1.put(h, snap);
    await s1.put(h, { different: true }); // same hash is never overwritten
    const s2 = new SqliteSnapshotStore(openAgentDatabase(path));
    expect(await s2.get(h)).toEqual(snap);
    expect(await s2.get('sha256:missing')).toBeUndefined();
  });

  it('hashes canonically regardless of key order', () => {
    expect(hashState({ a: 1, b: [1, { c: 2, d: 3 }] })).toBe(hashState({ b: [1, { d: 3, c: 2 }], a: 1 }));
    expect(hashState({ a: 1 })).not.toBe(hashState({ a: 2 }));
  });
});

describe('replay API', () => {
  function apiSetup() {
    const s = setup();
    const users: Record<string, Actor> = { op: operator, admin, other: otherOperator };
    const api = createTaskApi({
      orchestrator: s.agent,
      store: s.store,
      allowedOrigins: [],
      resolveActor: async (r) => users[r.headers.get('x-user') ?? ''],
      replay: s.replay,
    });
    const call = (method: string, path: string, user: string, body?: unknown) =>
      api(
        new Request(`http://app.test${path}`, {
          method,
          headers: { 'x-user': user, ...(method !== 'GET' ? { origin: 'http://app.test', 'content-type': 'application/json' } : {}) },
          body: body === undefined ? undefined : JSON.stringify(body),
        }),
      );
    const waitFor = async (id: string, user: string, pred: (v: TaskView) => boolean) => {
      for (let i = 0; i < 200; i++) {
        const v = (await (await call('GET', `/api/tasks/${id}`, user)).json()) as TaskView;
        if (pred(v)) return v;
        await new Promise((r) => setTimeout(r, 5));
      }
      throw new Error('timed out');
    };
    return { ...s, call, waitFor };
  }

  it('replays, reports history and compares runs over HTTP', async () => {
    const { agent, call, waitFor } = apiSetup();
    const original = await runJ2(agent);

    const denied = await call('POST', `/api/tasks/${original.taskId}/replay`, 'op', {
      registryChanges: [{ tool: 'refund.create', enabled: false }],
    });
    expect(denied.status).toBe(403);
    expect((await call('POST', `/api/tasks/${original.taskId}/replay`, 'other', {})).status).toBe(404);
    expect(
      (await call('POST', `/api/tasks/${original.taskId}/replay`, 'admin', { registryChanges: [{ tool: 'refund.create', admin: true }] }))
        .status,
    ).toBe(400);

    const res = await call('POST', `/api/tasks/${original.taskId}/replay`, 'admin', {
      registryChanges: [{ tool: 'refund.create', enabled: false }],
    });
    expect(res.status).toBe(202);
    const created = (await res.json()) as TaskView;
    expect(created.replayOf?.taskId).toBe(original.taskId);
    const done = await waitFor(created.taskId, 'admin', (v) => v.status === 'completed');
    expect(done.committed).toHaveLength(0);

    const history = await call('GET', `/api/tasks/${original.taskId}/history`, 'admin');
    expect(history.status).toBe(200);
    expect(((await history.json()) as { run: { taskId: string } }).run.taskId).toBe(original.taskId);

    const cmpRes = await call('GET', `/api/tasks/${original.taskId}/compare?with=${created.taskId}`, 'admin');
    expect(cmpRes.status).toBe(200);
    const cmp = (await cmpRes.json()) as RunComparison;
    expect(cmp.toolDifferences.map((d) => d.tool)).toEqual(['refund.create']);
    expect(cmp.sameStartState).toBe(true);

    // The operator cannot see the administrator's replay.
    expect((await call('GET', `/api/tasks/${original.taskId}/compare?with=${created.taskId}`, 'op')).status).toBe(404);
  });

  it('returns 404 for replay routes when replay is not enabled', async () => {
    const gate = new SqliteExecutionGate();
    const store = new InMemoryTaskStore();
    const agent = new Orchestrator({ gate, store, model: new RuleBasedMockAdapter() });
    const api = createTaskApi({ orchestrator: agent, store, allowedOrigins: [], resolveActor: async () => operator });
    const t = await agent.startTask({ input: 'Hello', actor: operator });
    expect(t.start).toBeUndefined();
    const r = await api(new Request(`http://app.test/api/tasks/${t.taskId}/history`));
    expect(r.status).toBe(404);
  });
});

describe('review fixes (PR #6)', () => {
  /** Orchestrator + replay over an arbitrary gate object, as an application would wire it. */
  function wire(gate: ExecutionGate, environment = sqliteGateReplayEnvironment()) {
    const store = new InMemoryTaskStore();
    const support: ReplaySupport = { environment, snapshots: new InMemorySnapshotStore(), gates: new SandboxGates(gate) };
    let n = 0;
    const newId = () => `w-${++n}`;
    const agent = new Orchestrator({ gate, store, model: new RuleBasedMockAdapter(), replay: support, newId });
    return { agent, store, replay: new ReplayService({ orchestrator: agent, store, support, newId }) };
  }
  /** A plain wrapper object like the application's per-run gate adapter. */
  const wrap = (inner: SqliteExecutionGate, extra: object = {}): ExecutionGate => ({
    get registryVersion() {
      return inner.registryVersion;
    },
    listTools: (a) => inner.listTools(a),
    dispatch: (i) => inner.dispatch(i),
    decide: (d) => inner.decide(d),
    ...extra,
  });

  it('captures a wrapped gate that exposes REPLAY_TARGET, and replays it', async () => {
    const inner = new SqliteExecutionGate();
    const { agent, replay } = wire(wrap(inner, { [REPLAY_TARGET]: inner }));
    const original = await runJ2(agent);
    expect(original.start?.stateHash).toBeDefined();
    expect(original.replayUnavailable).toBeUndefined();
    const replayed = await replay.startFresh({ sourceTaskId: original.taskId, actor: admin });
    expect(replayed.status).toBe('waiting_for_approval');
  });

  it('captures a wrapped gate through resolveGate', async () => {
    const inner = new SqliteExecutionGate();
    const gate = wrap(inner);
    const { agent } = wire(gate, sqliteGateReplayEnvironment({ resolveGate: (g) => (g === gate ? inner : undefined) }));
    const t = await agent.startTask({ input: 'List payments for ORD-1002.', actor: operator });
    expect(t.start?.stateHash).toBe(inner.stateHash());
  });

  it('does not hide a failed capture: the task records why it cannot be replayed', async () => {
    const { agent, store, replay } = wire(wrap(new SqliteExecutionGate()));
    const t = await runJ2(agent);
    expect(t.status).toBe('completed'); // the task itself is unaffected
    expect(t.start).toBeUndefined();
    expect(t.replayUnavailable).toMatch(/^start capture failed: .*REPLAY_TARGET/);
    const created = (await store.listTrace(t.taskId)).find((e) => e.type === 'task_created');
    expect(created?.data.replayUnavailable).toBe(t.replayUnavailable);
    await expect(replay.startFresh({ sourceTaskId: t.taskId, actor: admin })).rejects.toThrow(/start capture failed/);
  });

  it('replays at the recorded business clock, so eligibility matches the original run', async () => {
    // ORD-1002 was delivered on 2026-11-26; on 2027-01-15 it is outside the 30-day window.
    const late = Date.parse('2027-01-15T10:00:00Z');
    const gate = new SqliteExecutionGate({ now: () => late });
    const { agent, replay } = wire(gate);
    const original = await agent.startTask({ input: J2, actor: operator });
    expect(original.start?.businessClock).toBe('2027-01-15T10:00:00.000Z');
    expect(original.status).toBe('completed');
    expect(original.committed).toHaveLength(0);
    expect(original.finalAnswer).toMatch(/not eligible/);

    // Without the recorded clock the sandbox would use the fixture clock (2026-12-01),
    // where the same order is eligible.
    const replayed = await replay.startFresh({ sourceTaskId: original.taskId, actor: admin });
    expect(replayed.status).toBe('completed');
    expect(replayed.committed).toHaveLength(0);
    expect(replayed.finalAnswer).toMatch(/not eligible/);
  });

  it("uses the gate's registryConfig() when it has one", async () => {
    class WithConfig extends SqliteExecutionGate {
      override registryConfig() {
        return [{ tool: 'refund.create', version: '1.1.0', enabled: false }];
      }
    }
    const { agent } = wire(new WithConfig());
    const t = await agent.startTask({ input: 'List payments for ORD-1002.', actor: operator });
    expect(t.start?.registry).toEqual({ 'refund.create': { version: '1.1.0', enabled: false } });
  });
});
