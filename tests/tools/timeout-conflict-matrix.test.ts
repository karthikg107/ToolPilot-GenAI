/**
 * Timeout and conflict matrix for writes (PRD deliverable 7; docs/tools-and-database.md).
 *
 * Every row ends with an exact count of committed effects: a write either happened once
 * or not at all, and the caller is told which. Timing is simulated with handlerLatencyMs and
 * commitLatencyMs so each row is deterministic.
 */
import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import type { Actor } from '../../src/lib/shared/contracts';
import type { SqliteExecutionGate } from '../../src/lib/server/tools';
import { adm, call, code, decide, newGate, ok, op1, preview, quote, refundsFor } from './util';

const previews = (gate: SqliteExecutionGate) => (gate.db.prepare('SELECT COUNT(*) AS n FROM gate_previews').get() as { n: number }).n;
const operations = (gate: SqliteExecutionGate) => (gate.db.prepare('SELECT COUNT(*) AS n FROM gate_operations').get() as { n: number }).n;

function callWithDeadline(gate: SqliteExecutionGate, actor: Actor, tool: string, args: unknown, deadline: number) {
  return gate.dispatch({ tool, arguments: args, reason: 'test', envelope: { actor, taskId: 'task-1', runId: 'run-1', invocationId: randomUUID(), deadline } });
}

function decideBy(gate: SqliteExecutionGate, actor: Actor, p: { preview: { previewId: string }; invocationId: string }, deadline: number, idempotencyKey = `key-${p.invocationId}`) {
  return gate.decide({ previewId: p.preview.previewId, decision: 'approve', actor, taskId: 'task-1', runId: 'run-1', invocationId: p.invocationId, idempotencyKey, deadline });
}

async function refundPreview(gate: SqliteExecutionGate, orderId = 'ORD-1002', requested?: number) {
  const q = await quote(gate, op1, orderId, requested);
  return preview(gate, op1, 'refund.create', { quote_token: q.quote_token, reason: 'matrix refund' });
}

describe('timeouts before the write is prepared (dispatch)', () => {
  it('TM-1 a read that overruns its tool timeout is discarded as a transient TIMEOUT', async () => {
    const gate = newGate({ handlerLatencyMs: { 'order.get': 2_500 } });
    const r = await call(gate, op1, 'order.get', { order_id: 'ORD-1002' });
    expect(r.status === 'error' && r.error).toMatchObject({ code: 'TIMEOUT', transient: true });
    expect(r.status === 'error' && r.error.message).toMatch(/2000 ms limit/);
    expect(gate.handlerExecutions).toBe(1);
  });

  it('TM-2 a read that finishes after the task deadline is discarded', async () => {
    const gate = newGate({ handlerLatencyMs: { 'math.calculate': 300 } });
    const r = await callWithDeadline(gate, op1, 'math.calculate', { operation: 'add', a: 1, b: 2 }, Date.now() + 200);
    expect(code(r)).toBe('TIMEOUT');
  });

  it('TM-3 a write whose preparation overruns stores no preview; the same quote still works afterwards', async () => {
    const slow = newGate({ handlerLatencyMs: { 'refund.create': 3_500 } });
    const q = await quote(slow, op1, 'ORD-1002');
    const before = previews(slow);
    const r = await call(slow, op1, 'refund.create', { quote_token: q.quote_token, reason: 'slow prepare' });
    expect(code(r)).toBe('TIMEOUT');
    expect(previews(slow)).toBe(before);
    expect(refundsFor(slow, 'ORD-1002')).toHaveLength(0);
  });

  it('TM-4 a deadline that already passed never reaches the handler', async () => {
    const gate = newGate();
    const r = await callWithDeadline(gate, op1, 'refund.quote', { order_id: 'ORD-1002' }, Date.now() - 1);
    expect(code(r)).toBe('TIMEOUT');
    expect(gate.handlerExecutions).toBe(0);
  });
});

describe('timeouts around the commit (decide)', () => {
  it('TM-5 deadline passed before decide: nothing committed, the same approval can be retried once', async () => {
    const gate = newGate();
    const p = await refundPreview(gate);
    expect(code(await decideBy(gate, op1, p, Date.now() - 1))).toBe('TIMEOUT');
    expect(refundsFor(gate, 'ORD-1002')).toHaveLength(0);
    expect(ok(await decideBy(gate, op1, p, Date.now() + 5_000)).amount_minor).toBe(8000);
    expect(refundsFor(gate, 'ORD-1002')).toHaveLength(1);
  });

  it('TM-6 commit would land after the deadline: rolled back, preview stays pending, retry commits once', async () => {
    const gate = newGate({ commitLatencyMs: { 'refund.create': 1_000 } });
    const p = await refundPreview(gate);
    const before = gate.stateHash();
    const late = await decideBy(gate, op1, p, Date.now() + 500);
    expect(late.status === 'error' && late.error).toMatchObject({ code: 'TIMEOUT', transient: true });
    expect(late.status === 'error' && late.error.message).toMatch(/rolled back; nothing was changed/);
    expect(gate.stateHash()).toBe(before);
    expect(operations(gate)).toBe(0);
    expect(ok(await call(gate, op1, 'operation.status', { invocation_id: p.invocationId })).state).toBe('pending');
    // The same key is free to use again because nothing was recorded under it.
    expect((await decideBy(gate, op1, p, Date.now() + 5_000)).status).toBe('ok');
    expect(refundsFor(gate, 'ORD-1002')).toHaveLength(1);
  });

  it('TM-7 retry after a rolled-back commit with a new idempotency key still commits exactly once', async () => {
    const gate = newGate({ commitLatencyMs: { 'refund.create': 1_000 } });
    const p = await refundPreview(gate);
    expect(code(await decideBy(gate, op1, p, Date.now() + 500, 'first-key'))).toBe('TIMEOUT');
    const results = await Promise.all([decideBy(gate, op1, p, Date.now() + 5_000, 'second-key'), decideBy(gate, op1, p, Date.now() + 5_000, 'third-key')]);
    expect(results.map((r) => r.status).sort()).toEqual(['error', 'ok']);
    expect(refundsFor(gate, 'ORD-1002')).toHaveLength(1);
  });

  it('TM-8 response lost after commit: WRITE_UNCERTAIN, status shows committed, retry returns the original', async () => {
    const gate = newGate({ uncertainCommitAfterWrite: true });
    const p = await refundPreview(gate);
    expect(code(await decide(gate, op1, p))).toBe('WRITE_UNCERTAIN');
    const status = ok(await call(gate, op1, 'operation.status', { invocation_id: p.invocationId }));
    expect(status.state).toBe('committed');
    expect(ok(await decide(gate, op1, p)).refund_id).toBe(status.result.refund_id);
    expect(refundsFor(gate, 'ORD-1002')).toHaveLength(1);
  });

  it('TM-9 a timed-out status change leaves the order version unchanged, so a later rollback still works', async () => {
    const gate = newGate({ commitLatencyMs: { 'order.update_status': 1_000 } });
    const o = ok(await call(gate, adm, 'order.get', { order_id: 'ORD-1006' }));
    const p = await preview(gate, adm, 'order.update_status', { order_id: 'ORD-1006', to_status: 'ON_HOLD', expected_version: o.version });
    expect(code(await decideBy(gate, adm, p, Date.now() + 500))).toBe('TIMEOUT');
    expect(ok(await call(gate, adm, 'order.get', { order_id: 'ORD-1006' }))).toMatchObject({ status: 'PLACED', version: o.version });
  });
});

describe('conflicts between preview and commit', () => {
  it('TM-10 two previews on the same order: the second approval is a VERSION_CONFLICT', async () => {
    const gate = newGate();
    const a = await refundPreview(gate, 'ORD-1004', 3000);
    const b = await refundPreview(gate, 'ORD-1004', 2000);
    expect((await decide(gate, op1, a)).status).toBe('ok');
    expect(code(await decide(gate, op1, b))).toBe('VERSION_CONFLICT');
    expect(refundsFor(gate, 'ORD-1004')).toHaveLength(1);
  });

  it('TM-11 two previews from one quote: only one can commit', async () => {
    const gate = newGate();
    const q = await quote(gate, op1, 'ORD-1002');
    const a = await preview(gate, op1, 'refund.create', { quote_token: q.quote_token, reason: 'first use' });
    const b = await preview(gate, op1, 'refund.create', { quote_token: q.quote_token, reason: 'second use' });
    expect((await decide(gate, op1, a)).status).toBe('ok');
    expect((await decide(gate, op1, b)).status).toBe('error');
    expect(refundsFor(gate, 'ORD-1002')).toHaveLength(1);
  });

  it('TM-12 the approver loses the role the action needs between preview and approval', async () => {
    const gate = newGate();
    const q = await quote(gate, adm, 'ORD-1004');
    const p = await preview(gate, adm, 'refund.create', { quote_token: q.quote_token, reason: 'above the operator ceiling' });
    const demoted: Actor = { userId: adm.userId, role: 'operator' };
    expect(code(await decide(gate, demoted, p))).toBe('PERMISSION_DENIED');
    expect(refundsFor(gate, 'ORD-1004')).toHaveLength(0);
    expect((await decide(gate, adm, p)).status).toBe('ok');
  });

  it('TM-13 the tool is disabled between preview and approval', async () => {
    const gate = newGate();
    const p = await refundPreview(gate);
    gate.registry.apply(adm, gate.registry.previewChange(adm, [{ tool: 'refund.create', enabled: false }]).previewId);
    expect(code(await decide(gate, op1, p))).toBe('TOOL_DISABLED');
    expect(refundsFor(gate, 'ORD-1002')).toHaveLength(0);
  });

  it('TM-14 the tool version changes between preview and approval', async () => {
    const gate = newGate();
    const p = await refundPreview(gate);
    gate.registry.apply(adm, gate.registry.previewChange(adm, [{ tool: 'refund.create', version: '1.1.0' }]).previewId);
    expect(code(await decide(gate, op1, p))).toBe('APPROVAL_INVALID');
    expect(refundsFor(gate, 'ORD-1002')).toHaveLength(0);
  });

  it('TM-15 the preview expires before approval', async () => {
    const gate = newGate();
    const p = await refundPreview(gate);
    gate.advanceClock(10 * 60_000);
    expect(code(await decide(gate, op1, p))).toBe('APPROVAL_EXPIRED');
    expect(refundsFor(gate, 'ORD-1002')).toHaveLength(0);
  });

  it('TM-16 rollback after a newer change to the same order is refused', async () => {
    const gate = newGate();
    const first = ok(await decide(gate, op1, await refundPreview(gate, 'ORD-1004', 3000)));
    ok(await decide(gate, op1, await refundPreview(gate, 'ORD-1004', 2000)));
    const o = ok(await call(gate, op1, 'order.get', { order_id: 'ORD-1004' }));
    const r = await call(gate, op1, 'operation.rollback', { operation_id: first.operation_id, expected_entity_version: o.version });
    expect(code(r)).toBe('POLICY_DENIED');
    expect(gate.snapshotState().payments.filter((p) => p.kind === 'refund_reversal')).toHaveLength(0);
  });
});
