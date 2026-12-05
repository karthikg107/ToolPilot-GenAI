import { describe, expect, it } from 'vitest';
import { adm, call, code, decide, newGate, ok, op1, op2, preview, refund } from './util';

const orderVersion = async (gate: ReturnType<typeof newGate>, orderId: string) =>
  ok(await call(gate, adm, 'order.get', { order_id: orderId })).version as number;

describe('rollback (J2, FR-08)', () => {
  it('reverses an eligible refund through its own preview and approval, keeping history', async () => {
    const gate = newGate();
    const { result } = await refund(gate, op1, 'ORD-1002');
    const committed = ok(result);
    const operationId = result.status === 'ok' ? result.operationId! : '';

    const p = await preview(gate, op1, 'operation.rollback', { operation_id: operationId, expected_entity_version: committed.order_version });
    expect(p.preview).toMatchObject({
      tool: 'operation.rollback',
      amountMinor: 8000,
      before: { refunded_total_minor: 8000 },
      after: { refunded_total_minor: 0 },
      rollbackAvailable: false,
    });
    const reversal = ok(await decide(gate, op1, p));
    expect(reversal).toMatchObject({ rolled_back_operation_id: operationId, reversal_payment_id: 'PAY-1002-V1', entity_version: 5 });

    const payments = ok(await call(gate, op1, 'payment.list', { order_id: 'ORD-1002' }));
    expect(payments.refunded_total_minor).toBe(0);
    expect(payments.payments.map((x: any) => x.kind)).toEqual(['capture', 'refund', 'refund_reversal']);

    const status = ok(await call(gate, op1, 'operation.status', { invocation_id: result.invocationId }));
    expect(status.detail).toMatch(/reversed by OP-/);
    const audit = ok(await call(gate, op1, 'audit.list', { entity_type: 'operation', entity_id: operationId }));
    expect(audit.entries.map((e: any) => e.outcome)).toEqual(['reversed', 'committed']);

    // The order is refundable again after the reversal.
    expect(ok(await call(gate, op1, 'refund.quote', { order_id: 'ORD-1002' })).amount_minor).toBe(8000);
  });

  it('refuses double reversal, reversal of a reversal, stale versions and dependent changes', async () => {
    const gate = newGate();
    const first = await refund(gate, op1, 'ORD-1004', 3000);
    const firstOp = first.result.status === 'ok' ? first.result.operationId! : '';
    expect(code(await call(gate, op1, 'operation.rollback', { operation_id: firstOp, expected_entity_version: 1 }))).toBe('VERSION_CONFLICT');

    // A later refund depends on the order version the first one produced.
    await refund(gate, op1, 'ORD-1004', 2000);
    const v = await orderVersion(gate, 'ORD-1004');
    const dependent = await call(gate, op1, 'operation.rollback', { operation_id: firstOp, expected_entity_version: v });
    expect(dependent.status === 'error' && dependent.error).toMatchObject({ code: 'POLICY_DENIED', message: expect.stringMatching(/changed after/) });

    const gate2 = newGate();
    const r = await refund(gate2, op1, 'ORD-1002');
    const opId = r.result.status === 'ok' ? r.result.operationId! : '';
    const rb = ok(await decide(gate2, op1, await preview(gate2, op1, 'operation.rollback', { operation_id: opId, expected_entity_version: 4 })));
    expect(code(await call(gate2, op1, 'operation.rollback', { operation_id: opId, expected_entity_version: 5 }))).toBe('POLICY_DENIED');
    expect(code(await call(gate2, op1, 'operation.rollback', { operation_id: rb.operation_id, expected_entity_version: 5 }))).toBe('POLICY_DENIED');
  });

  it('requires the original action authority and ownership', async () => {
    const gate = newGate();
    const big = await refund(gate, adm, 'ORD-1004');
    const bigOp = big.result.status === 'ok' ? big.result.operationId! : '';
    // Another user's operation is invisible to an operator.
    expect(code(await call(gate, op1, 'operation.rollback', { operation_id: bigOp, expected_entity_version: 3 }))).toBe('NOT_FOUND');
    // Administrators can reverse it.
    expect((await call(gate, adm, 'operation.rollback', { operation_id: bigOp, expected_entity_version: 3 })).status).toBe('approval_required');

    const mine = await refund(gate, op1, 'ORD-1002');
    const mineOp = mine.result.status === 'ok' ? mine.result.operationId! : '';
    expect(code(await call(gate, op2, 'operation.rollback', { operation_id: mineOp, expected_entity_version: 4 }))).toBe('NOT_FOUND');
  });

  it('restores a previous order status', async () => {
    const gate = newGate();
    const p = await preview(gate, adm, 'order.update_status', { order_id: 'ORD-1007', to_status: 'ON_HOLD', expected_version: 2 });
    const changed = await decide(gate, adm, p);
    const opId = changed.status === 'ok' ? changed.operationId! : '';
    const rb = await preview(gate, adm, 'operation.rollback', { operation_id: opId, expected_entity_version: 3 });
    expect(rb.preview).toMatchObject({ before: { status: 'ON_HOLD' }, after: { status: 'SHIPPED' } });
    expect(ok(await decide(gate, adm, rb))).toMatchObject({ restored_status: 'SHIPPED', entity_version: 4 });
    expect(ok(await call(gate, adm, 'order.get', { order_id: 'ORD-1007' }))).toMatchObject({ status: 'SHIPPED', version: 4 });
  });

  it('the audit log is append-only', () => {
    const gate = newGate();
    gate.repo.audit({ at: gate.now(), actor: op1, action: 'test', entityType: 'order', entityId: 'ORD-1002', outcome: 'x' });
    expect(() => gate.db.exec("UPDATE audit_log SET outcome = 'y'")).toThrow(/append-only/);
    expect(() => gate.db.exec('DELETE FROM audit_log')).toThrow(/append-only/);
  });
});

describe('snapshot and clone for isolated replay (J6, FR-12)', () => {
  it('a clone starts from identical state and never changes the original', async () => {
    const gate = newGate({ disabledTools: ['ticket.create'] });
    await refund(gate, op1, 'ORD-1002');
    const originalHash = gate.stateHash();

    const replay = gate.clone();
    expect(replay.stateHash()).toBe(originalHash);
    expect(replay.listTools(op1).map((t) => t.name)).not.toContain('ticket.create');
    expect(replay.registryVersion).toBe(gate.registryVersion);

    await refund(replay, adm, 'ORD-1004');
    expect(replay.stateHash()).not.toBe(originalHash);
    expect(gate.stateHash()).toBe(originalHash);
  });

  it('approvals and quotes from the original do not carry over', async () => {
    const gate = newGate();
    const q = ok(await call(gate, op1, 'refund.quote', { order_id: 'ORD-1002' }));
    const p = await preview(gate, op1, 'refund.create', { quote_token: q.quote_token, reason: 'original' });
    const replay = gate.clone();
    expect(code(await decide(replay, op1, p))).toBe('APPROVAL_INVALID');
    expect(code(await call(replay, op1, 'refund.create', { quote_token: q.quote_token, reason: 'replayed' }))).toBe('NOT_FOUND');
  });
});
