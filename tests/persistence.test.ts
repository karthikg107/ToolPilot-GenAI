import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { Orchestrator } from '../src/lib/server/agent/orchestrator';
import { InMemorySpendLedger } from '../src/lib/server/agent/spend';
import { openAgentDatabase, SqliteSpendLedger, SqliteTaskStore } from '../src/lib/server/agent/sqlite';
import { InMemoryTaskStore, StaleTaskError } from '../src/lib/server/agent/store';
import { RuleBasedMockAdapter, ScriptedModelAdapter } from '../src/lib/server/agent/model';
import { SqliteExecutionGate } from '../src/lib/server/tools';
import { final, operator } from './helpers';

function sqliteSetup() {
  const db = openAgentDatabase(':memory:');
  const store = new SqliteTaskStore(db);
  const gate = new SqliteExecutionGate();
  const model = new RuleBasedMockAdapter();
  return { db, store, gate, model, agent: new Orchestrator({ gate, model, store }) };
}

describe('SqliteTaskStore', () => {
  it('persists task state and trace; a new orchestrator resumes after "restart"', async () => {
    const { store, gate, model, agent } = sqliteSetup();
    const s = await agent.startTask({ input: 'Refund the eligible amount for ORD-1002.', actor: operator });
    expect(s.status).toBe('waiting_for_approval');

    const restarted = new Orchestrator({ gate, model, store });
    const done = await restarted.submitApproval(s.taskId, operator, 'approve');
    expect(done.status).toBe('completed');
    expect(done.committed).toHaveLength(1);

    const trace = await store.listTrace(s.taskId);
    expect(trace.map((e) => e.seq)).toEqual(trace.map((_, i) => i + 1));
    expect((await store.listTrace(s.taskId, trace.length - 2)).length).toBe(2);
    expect((await store.listTasks(operator.userId, 10)).map((t) => t.taskId)).toEqual([s.taskId]);
    expect(await store.listTasks('someone-else', 10)).toEqual([]);
  });

  it('migrations are idempotent across reopen', () => {
    const path = join(mkdtempSync(join(tmpdir(), 'toolpilot-')), 'agent.sqlite');
    openAgentDatabase(path).close();
    const db = openAgentDatabase(path);
    const v = db.prepare('SELECT COUNT(*) AS n, MAX(version) AS v FROM agent_schema_version').get() as { n: number; v: number };
    expect(v).toEqual({ n: 2, v: 2 }); // 1: tasks, trace, ledger; 2: state snapshots
    db.close();
  });

  for (const [name, make] of [
    ['memory', () => new InMemoryTaskStore()],
    ['sqlite', () => new SqliteTaskStore(openAgentDatabase(':memory:'))],
  ] as const) {
    it(`${name}: a stale copy cannot overwrite newer state`, async () => {
      const store = make();
      const agent = new Orchestrator({ gate: new SqliteExecutionGate(), model: new RuleBasedMockAdapter(), store });
      const s = await agent.startTask({ input: 'Refund the eligible amount for ORD-1002.', actor: operator });
      const copyA = (await store.get(s.taskId))!;
      const copyB = (await store.get(s.taskId))!;
      copyA.finalAnswer = 'A';
      await store.save(copyA);
      copyB.finalAnswer = 'B';
      await expect(store.save(copyB)).rejects.toBeInstanceOf(StaleTaskError);
      expect((await store.get(s.taskId))!.finalAnswer).toBe('A');
    });
  }
});

describe('concurrent resumes', () => {
  it('only one of two simultaneous approvals runs; one refund is created', async () => {
    const { agent, gate } = sqliteSetup();
    const s = await agent.startTask({ input: 'Refund the eligible amount for ORD-1002.', actor: operator });
    const results = await Promise.allSettled([
      agent.submitApproval(s.taskId, operator, 'approve'),
      agent.submitApproval(s.taskId, operator, 'approve'),
    ]);
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    expect(results.filter((r) => r.status === 'rejected')).toHaveLength(1);
    const refunds = (gate.snapshotState() as any).payments.filter((p: any) => p.kind === 'refund' && p.order_id === 'ORD-1002');
    expect(refunds).toHaveLength(1);
  });

  it('refuses an approval for a preview the user was not shown', async () => {
    const { agent } = sqliteSetup();
    const s = await agent.startTask({ input: 'Refund the eligible amount for ORD-1002.', actor: operator });
    await expect(agent.submitApproval(s.taskId, operator, 'approve', 'PV-something-else')).rejects.toThrow(/preview has changed/);
    // The claim was released: the correct preview can still be approved.
    const previewId = s.pending?.kind === 'approval' ? s.pending.preview.previewId : '';
    expect((await agent.submitApproval(s.taskId, operator, 'approve', previewId)).status).toBe('completed');
  });
});

describe('project spend ledger', () => {
  for (const [name, make] of [
    ['memory', () => new InMemorySpendLedger(0.01)],
    ['sqlite', () => new SqliteSpendLedger(openAgentDatabase(':memory:'), 0.01)],
  ] as const) {
    it(`${name}: reserves, settles and refuses past the cap`, async () => {
      const ledger = make();
      const a = await ledger.reserve(0.006, 't1');
      expect(a).toBeDefined();
      expect(await ledger.reserve(0.006, 't2')).toBeUndefined(); // 0.012 > 0.01 while reserved
      await ledger.settle(a!, 0.001);
      await ledger.settle(a!, 0.009); // second settle ignored
      expect(await ledger.reserve(0.006, 't3')).toBeDefined();
      const sum = await ledger.summary();
      expect(sum.settledUsd).toBeCloseTo(0.001, 6);
      expect(sum.reservedUsd).toBeCloseTo(0.006, 6);
      expect(sum.remainingUsd).toBeCloseTo(0.003, 6);
    });
  }

  class BillableScripted extends ScriptedModelAdapter {
    override readonly billable = true;
  }

  it('paid requests stop when the project budget cannot cover the worst case', async () => {
    const gate = new SqliteExecutionGate();
    const store = new InMemoryTaskStore();
    const ledger = new InMemorySpendLedger(0.0001);
    const agent = new Orchestrator({ gate, store, model: new BillableScripted([final('x')]), spendLedger: ledger });
    const s = await agent.startTask({ input: 'hello', actor: operator });
    expect(s.failureReason).toMatch(/BUDGET_EXHAUSTED:project_spend/);
    expect(s.usage.modelRequests).toBe(0);
  });

  it('paid requests settle actual cost into the ledger', async () => {
    const ledger = new InMemorySpendLedger(80);
    const agent = new Orchestrator({
      gate: new SqliteExecutionGate(),
      store: new InMemoryTaskStore(),
      model: new BillableScripted([final('x')]),
      spendLedger: ledger,
    });
    const s = await agent.startTask({ input: 'hello', actor: operator });
    const sum = await ledger.summary();
    expect(sum.reservedUsd).toBe(0);
    expect(sum.settledUsd).toBeCloseTo(s.usage.spendUsd, 5);
  });

  it('a billable adapter without a ledger is refused', async () => {
    const agent = new Orchestrator({
      gate: new SqliteExecutionGate(),
      store: new InMemoryTaskStore(),
      model: new BillableScripted([final('x')]),
    });
    const s = await agent.startTask({ input: 'hello', actor: operator });
    expect(s.failureReason).toMatch(/require a project spend ledger/);
  });
});
