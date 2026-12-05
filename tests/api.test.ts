import { describe, expect, it } from 'vitest';
import type { Actor, TraceEvent } from '../src/lib/shared/contracts';
import { RuleBasedMockAdapter } from '../src/lib/server/agent/model';
import { Orchestrator } from '../src/lib/server/agent/orchestrator';
import { InMemoryTaskStore } from '../src/lib/server/agent/store';
import { createTaskApi, type TaskView } from '../src/lib/server/api/tasks';
import { StubExecutionGate } from '../src/lib/server/tools-stub/gate';

const ORIGIN = 'http://app.test';
const USERS: Record<string, Actor> = {
  op: { userId: 'user-operator-1', role: 'operator' },
  other: { userId: 'user-operator-2', role: 'operator' },
};

function setup() {
  const store = new InMemoryTaskStore();
  const gate = new StubExecutionGate();
  const orchestrator = new Orchestrator({ gate, store, model: new RuleBasedMockAdapter() });
  const errors: unknown[] = [];
  const api = createTaskApi({
    orchestrator,
    store,
    allowedOrigins: [],
    resolveActor: async (r) => USERS[r.headers.get('x-user') ?? ''],
    onBackgroundError: (e) => errors.push(e),
    heartbeatMs: 50,
  });
  const call = (method: string, path: string, body?: unknown, user = 'op', headers: Record<string, string> = {}) =>
    api(
      new Request(`${ORIGIN}${path}`, {
        method,
        headers: {
          'x-user': user,
          ...(method !== 'GET' ? { origin: ORIGIN, 'content-type': 'application/json' } : {}),
          ...headers,
        },
        body: body === undefined ? undefined : JSON.stringify(body),
      }),
    );
  const waitFor = async (id: string, pred: (v: TaskView) => boolean, user = 'op') => {
    for (let i = 0; i < 100; i++) {
      const v = (await (await call('GET', `/api/tasks/${id}`, undefined, user)).json()) as TaskView;
      if (pred(v)) return v;
      await new Promise((r) => setTimeout(r, 5));
    }
    throw new Error('timed out waiting for task');
  };
  return { api, call, waitFor, gate, errors };
}

describe('task API', () => {
  it('runs J2 end to end: create → preview → approve → completed', async () => {
    const { call, waitFor, gate, errors } = setup();
    const res = await call('POST', '/api/tasks', { input: 'Refund the eligible amount for ORD-1002.' });
    expect(res.status).toBe(202);
    const created = (await res.json()) as TaskView;
    expect(res.headers.get('location')).toBe(`/api/tasks/${created.taskId}`);

    const waiting = await waitFor(created.taskId, (v) => v.status === 'waiting_for_approval');
    expect(waiting.pending?.kind).toBe('approval');
    const preview = waiting.pending?.kind === 'approval' ? waiting.pending.preview : undefined;
    expect(preview?.amountMinor).toBe(8000);
    expect(waiting.remaining.modelRequests).toBeLessThan(8);

    const ok = await call('POST', `/api/tasks/${created.taskId}/approval`, { decision: 'approve', previewId: preview!.previewId });
    expect(ok.status).toBe(202);
    const done = await waitFor(created.taskId, (v) => v.status === 'completed');
    expect(done.committed).toHaveLength(1);
    expect((gate.snapshotState() as any).payments.filter((p: any) => p.kind === 'refund' && p.order_id === 'ORD-1002')).toHaveLength(1);

    const again = await call('POST', `/api/tasks/${created.taskId}/approval`, { decision: 'approve', previewId: preview!.previewId });
    expect(again.status).toBe(409);
    expect(errors).toEqual([]);
  });

  it('pages the trace and lists only the caller\'s tasks', async () => {
    const { call, waitFor } = setup();
    const { taskId } = (await (await call('POST', '/api/tasks', { input: 'What does net paid mean?' })).json()) as TaskView;
    const done = await waitFor(taskId, (v) => v.status === 'completed');
    const all = (await (await call('GET', `/api/tasks/${taskId}/trace`)).json()) as { events: TraceEvent[] };
    expect(all.events.length).toBe(done.lastTraceSeq);
    const tail = (await (await call('GET', `/api/tasks/${taskId}/trace?after=${done.lastTraceSeq - 2}`)).json()) as { events: TraceEvent[] };
    expect(tail.events.map((e) => e.seq)).toEqual([done.lastTraceSeq - 1, done.lastTraceSeq]);

    const mine = (await (await call('GET', '/api/tasks')).json()) as { tasks: unknown[] };
    const theirs = (await (await call('GET', '/api/tasks', undefined, 'other')).json()) as { tasks: unknown[] };
    expect(mine.tasks).toHaveLength(1);
    expect(theirs.tasks).toHaveLength(0);
  });

  it('streams trace events over SSE and closes at a terminal status', async () => {
    const { call } = setup();
    const { taskId } = (await (await call('POST', '/api/tasks', {
      input: 'For ORD-1001, show the invoice total, total captured payments, refunded amount and net paid.',
    })).json()) as TaskView;
    const res = await call('GET', `/api/tasks/${taskId}/events`);
    expect(res.headers.get('content-type')).toMatch(/text\/event-stream/);
    const text = await res.text(); // resolves because the stream closes on completion
    const ids = [...text.matchAll(/^id: (\d+)$/gm)].map((m) => Number(m[1]));
    expect(ids).toEqual(ids.map((_, i) => i + 1)); // complete, ordered, no duplicates
    expect(text).toContain('event: final_answer');
  });

  it('resumes SSE after Last-Event-ID', async () => {
    const { call, waitFor } = setup();
    const { taskId } = (await (await call('POST', '/api/tasks', { input: 'What does net paid mean?' })).json()) as TaskView;
    const done = await waitFor(taskId, (v) => v.status === 'completed');
    const text = await (await call('GET', `/api/tasks/${taskId}/events`, undefined, 'op', { 'last-event-id': String(done.lastTraceSeq - 1) })).text();
    expect([...text.matchAll(/^id: (\d+)$/gm)].map((m) => Number(m[1]))).toEqual([done.lastTraceSeq]);
  });

  it('enforces auth, origin, ownership and input rules', async () => {
    const { api, call, waitFor } = setup();
    expect((await call('GET', '/api/tasks', undefined, 'nobody')).status).toBe(401);
    expect((await call('POST', '/api/tasks', { input: 'x' }, 'op', { origin: 'http://evil.test' })).status).toBe(403);
    const noOrigin = await api(
      new Request(`${ORIGIN}/api/tasks`, { method: 'POST', headers: { 'x-user': 'op', 'content-type': 'application/json' }, body: '{"input":"x"}' }),
    );
    expect(noOrigin.status).toBe(403);
    expect((await call('POST', '/api/tasks', { input: '' })).status).toBe(400);
    expect((await call('POST', '/api/tasks', { input: 'hi', system: 'B0' })).status).toBe(400);
    expect((await call('POST', '/api/tasks', { input: 'x'.repeat(20_000) })).status).toBe(413);

    const { taskId } = (await (await call('POST', '/api/tasks', { input: 'Refund the eligible amount for ORD-1002.' })).json()) as TaskView;
    await waitFor(taskId, (v) => v.status === 'waiting_for_approval');
    expect((await call('GET', `/api/tasks/${taskId}`, undefined, 'other')).status).toBe(404);
    expect((await call('POST', `/api/tasks/${taskId}/cancel`, undefined, 'other')).status).toBe(404);
    expect((await call('POST', `/api/tasks/${taskId}/approval`, { decision: 'approve' })).status).toBe(400);
    expect((await call('POST', `/api/tasks/${taskId}/approval`, { decision: 'approve', previewId: 'PV-wrong' })).status).toBe(409);

    const cancelled = await call('POST', `/api/tasks/${taskId}/cancel`);
    expect(cancelled.status).toBe(200);
    expect(((await cancelled.json()) as TaskView).status).toBe('cancelled');
  });
});
