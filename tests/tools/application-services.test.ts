/**
 * Trusted server-side services for the application (Dereck's runtime): the operations list
 * with rollback availability, and registry sync between the application gate and per-run
 * sandbox gates. These are not tools; the agent cannot reach them.
 */
import { describe, expect, it } from 'vitest';
import { adm, call, code, decide, newGate, ok, op1, op2, preview, quote } from './util';

async function refundOn(gate: ReturnType<typeof newGate>, orderId: string, requested?: number, actor = op1) {
  const q = await quote(gate, actor, orderId, requested);
  const p = await preview(gate, actor, 'refund.create', { quote_token: q.quote_token, reason: 'service test' });
  return ok(await decide(gate, actor, p));
}

describe('operations(): what the UI may offer to reverse', () => {
  it('lists the actor’s own operations, newest first, with a rollback preview when reversal can succeed', async () => {
    const gate = newGate();
    const refund = await refundOn(gate, 'ORD-1002');
    const [op] = gate.operations(op1);
    expect(op).toMatchObject({ operationId: refund.operation_id, tool: 'refund.create', taskId: 'task-1', entity: { type: 'order', id: 'ORD-1002' }, rolledBackBy: null });
    expect(op!.rollback).toMatchObject({ available: true, expectedEntityVersion: refund.order_version, preview: { amountMinor: 8000 } });
    expect(op!.rollback.available && op!.rollback.preview.reason).toMatch(/Reverse refund/);
    // Listing changes nothing and records nothing.
    expect(gate.operations(op1)).toEqual([op]);
  });

  it('the advertised expected version is the one operation.rollback accepts', async () => {
    const gate = newGate();
    await refundOn(gate, 'ORD-1002');
    const [op] = gate.operations(op1);
    if (!op!.rollback.available) throw new Error('expected available');
    const p = await preview(gate, op1, 'operation.rollback', { operation_id: op!.operationId, expected_entity_version: op!.rollback.expectedEntityVersion });
    expect((await decide(gate, op1, p)).status).toBe('ok');
    const after = gate.operations(op1);
    expect(after[0]).toMatchObject({ tool: 'operation.rollback', rollbackOf: op!.operationId, rollback: { available: false, code: 'POLICY_DENIED' } });
    expect(after[1]).toMatchObject({ operationId: op!.operationId, rolledBackBy: after[0]!.operationId, rollback: { available: false } });
  });

  it('explains why a reversal is unavailable: newer changes, tickets, role limits', async () => {
    const gate = newGate();
    const first = await refundOn(gate, 'ORD-1004', 3000);
    await refundOn(gate, 'ORD-1004', 2000);
    const t = await preview(gate, op1, 'ticket.create', { customer_id: 'CUS-0003', order_id: 'ORD-1001', subject: 'Lamp broken', body: 'The lamp does not light up.', priority: 'low' });
    await decide(gate, op1, t);
    const byId = new Map(gate.operations(op1).map((o) => [o.operationId, o]));
    expect(byId.get(first.operation_id)!.rollback).toMatchObject({ available: false, code: 'POLICY_DENIED', reason: expect.stringMatching(/changed after operation/) });
    const ticket = [...byId.values()].find((o) => o.tool === 'ticket.create')!;
    expect(ticket.rollback).toMatchObject({ available: false, code: 'POLICY_DENIED' });

    // An administrator refund above the operator ceiling: operators may not reverse it.
    const adminGate = newGate();
    const large = await refundOn(adminGate, 'ORD-1004', undefined, adm);
    expect(large.amount_minor).toBe(15_000);
    const asOperator = adminGate.operations({ userId: adm.userId, role: 'operator' })[0]!;
    expect(asOperator.rollback).toMatchObject({ available: false, code: 'PERMISSION_DENIED', requiredRole: 'administrator' });
  });

  it('scopes by actor and task: operators see only their own, administrators see all', async () => {
    const gate = newGate();
    await refundOn(gate, 'ORD-1002', 1000, op1);
    await refundOn(gate, 'ORD-1002', 1000, op2);
    expect(gate.operations(op1).map((o) => o.actorUserId)).toEqual(['op-1']);
    expect(gate.operations(op2).map((o) => o.actorUserId)).toEqual(['op-2']);
    expect(gate.operations(adm)).toHaveLength(2);
    expect(gate.operations(adm, { taskId: 'other-task' })).toEqual([]);
    expect(gate.operations(adm, { taskId: 'task-1', limit: 1 })).toHaveLength(1);
  });

  it('reports rollback as unavailable when operation.rollback is disabled', async () => {
    const gate = newGate();
    await refundOn(gate, 'ORD-1002');
    gate.registry.apply(adm, gate.registry.previewChange(adm, [{ tool: 'operation.rollback', enabled: false }]).previewId);
    expect(gate.operations(op1)[0]!.rollback).toMatchObject({ available: false, code: 'TOOL_DISABLED' });
  });
});

describe('registryConfig() / adoptRegistry(): sandbox gates follow the audited registry', () => {
  it('copies enabled flags and versions, after which the sandbox enforces them', async () => {
    const app = newGate();
    const sandbox = newGate();
    app.registry.apply(adm, app.registry.previewChange(adm, [{ tool: 'refund.create', enabled: false }, { tool: 'ticket.create', version: '1.0.0' }]).previewId);
    sandbox.adoptRegistry(app.registryConfig());
    expect(sandbox.registryVersion).toBe(app.registryVersion);
    const q = await quote(sandbox, op1, 'ORD-1002');
    expect(code(await call(sandbox, op1, 'refund.create', { quote_token: q.quote_token, reason: 'disabled in app' }))).toBe('TOOL_DISABLED');
    expect(sandbox.listTools(op1).map((t) => t.name)).not.toContain('refund.create');
  });

  it('a version switch adopted after a preview invalidates that preview at commit', async () => {
    const app = newGate();
    const sandbox = newGate();
    const q = await quote(sandbox, op1, 'ORD-1002');
    const p = await preview(sandbox, op1, 'refund.create', { quote_token: q.quote_token, reason: 'pinned to 1.0.0' });
    app.registry.apply(adm, app.registry.previewChange(adm, [{ tool: 'refund.create', version: '1.1.0' }]).previewId);
    sandbox.adoptRegistry(app.registryConfig());
    expect(code(await decide(sandbox, op1, p))).toBe('APPROVAL_INVALID');
  });

  it('refuses unknown tools and versions without changing anything', () => {
    const gate = newGate();
    const version = gate.registryVersion;
    expect(() => gate.adoptRegistry([{ tool: 'shell.exec', version: '1.0.0', enabled: true }])).toThrow(/Unknown tool version/);
    expect(() => gate.adoptRegistry([{ tool: 'refund.create', version: '9.9.9', enabled: true }])).toThrow(/Unknown tool version/);
    expect(gate.registryVersion).toBe(version);
  });

  it('adopting the same configuration is a no-op', () => {
    const gate = newGate();
    const before = gate.db.prepare('SELECT * FROM registry_config ORDER BY tool').all();
    gate.adoptRegistry(gate.registryConfig());
    expect(gate.db.prepare('SELECT * FROM registry_config ORDER BY tool').all()).toEqual(before);
  });
});
