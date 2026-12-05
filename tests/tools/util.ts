import { randomUUID } from 'node:crypto';
import type { Actor, ToolResult } from '../../src/lib/shared/contracts';
import { SqliteExecutionGate, type GateOptions } from '../../src/lib/server/tools';

export const op1: Actor = { userId: 'op-1', role: 'operator' };
export const op2: Actor = { userId: 'op-2', role: 'operator' };
export const adm: Actor = { userId: 'adm-1', role: 'administrator' };

export function newGate(opts: GateOptions = {}) {
  return new SqliteExecutionGate(opts);
}

export function call(gate: SqliteExecutionGate, actor: Actor, tool: string, args: unknown, invocationId = randomUUID()) {
  return gate.dispatch({
    tool,
    arguments: args,
    reason: 'test',
    envelope: { actor, taskId: 'task-1', runId: 'run-1', invocationId, deadline: Date.now() + 5_000 },
  });
}

export function ok(r: ToolResult): Record<string, any> {
  if (r.status !== 'ok') throw new Error(`expected ok, got ${JSON.stringify(r)}`);
  return r.output as Record<string, any>;
}

export function code(r: ToolResult): string | undefined {
  return r.status === 'error' ? r.error.code : undefined;
}

/** Dispatch a write and return its preview plus the IDs needed to decide on it. */
export async function preview(gate: SqliteExecutionGate, actor: Actor, tool: string, args: unknown) {
  const invocationId = randomUUID();
  const r = await call(gate, actor, tool, args, invocationId);
  if (r.status !== 'approval_required') throw new Error(`expected preview, got ${JSON.stringify(r)}`);
  return { preview: r.preview, invocationId };
}

export function decide(
  gate: SqliteExecutionGate,
  actor: Actor,
  p: { preview: { previewId: string }; invocationId: string },
  decision: 'approve' | 'decline' = 'approve',
  idempotencyKey = `key-${p.invocationId}`,
) {
  return gate.decide({
    previewId: p.preview.previewId,
    decision,
    actor,
    taskId: 'task-1',
    runId: 'run-1',
    invocationId: p.invocationId,
    idempotencyKey,
    deadline: Date.now() + 5_000,
  });
}

export async function quote(gate: SqliteExecutionGate, actor: Actor, orderId: string, requested?: number) {
  return ok(await call(gate, actor, 'refund.quote', requested ? { order_id: orderId, requested_amount_minor: requested } : { order_id: orderId }));
}

/** Quote → preview → approve; returns the commit result. */
export async function refund(gate: SqliteExecutionGate, actor: Actor, orderId: string, requested?: number) {
  const q = await quote(gate, actor, orderId, requested);
  const p = await preview(gate, actor, 'refund.create', { quote_token: q.quote_token, reason: 'test refund' });
  return { p, result: await decide(gate, actor, p) };
}

export const refundsFor = (gate: SqliteExecutionGate, orderId: string) =>
  gate.snapshotState().payments.filter((p) => p.order_id === orderId && p.kind === 'refund');
