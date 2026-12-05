import { describe, expect, it } from 'vitest';
import { RegistryError, runToolFixtures, SqliteExecutionGate, seedSnapshot, TOOL_NAMES, TOOL_VERSIONS } from '../../src/lib/server/tools';
import { adm, call, code, newGate, op1, preview, quote } from './util';

describe('tool catalog and fixtures', () => {
  it('registers exactly the 15 PRD tools', () => {
    expect(TOOL_NAMES).toEqual([
      'customer.search',
      'customer.get',
      'order.search',
      'order.get',
      'invoice.get',
      'payment.list',
      'policy.get_refund',
      'math.calculate',
      'refund.quote',
      'refund.create',
      'ticket.create',
      'order.update_status',
      'audit.list',
      'operation.status',
      'operation.rollback',
    ]);
  });

  it('every tool version has a success fixture and a meaningful error fixture', () => {
    for (const t of TOOL_VERSIONS) {
      expect(t.fixtures.some((f) => f.expect.status !== 'error'), `${t.name}@${t.version} success`).toBe(true);
      expect(t.fixtures.some((f) => f.expect.status === 'error'), `${t.name}@${t.version} error`).toBe(true);
    }
  });

  it('every fixture passes against fresh seeded state', async () => {
    const outcomes = await runToolFixtures(TOOL_VERSIONS, (opts) => new SqliteExecutionGate(opts));
    const failed = outcomes.filter((o) => !o.passed);
    expect(failed, JSON.stringify(failed, null, 2)).toEqual([]);
    expect(outcomes.length).toBeGreaterThanOrEqual(32);
  });

  it('seed data is internally consistent', () => {
    const s = seedSnapshot();
    for (const inv of s.invoices) {
      const items = s.order_items.filter((i) => i.order_id === inv.order_id).reduce((a, i) => a + i.quantity * i.unit_price_minor, 0);
      expect(items, inv.order_id).toBe(inv.items_minor);
      const captured = s.payments.filter((p) => p.order_id === inv.order_id && p.kind === 'capture').reduce((a, p) => a + p.amount_minor, 0);
      expect(captured, inv.order_id).toBe(inv.total_minor);
    }
  });
});

describe('registry administration', () => {
  it('is administrator-only', async () => {
    const gate = newGate();
    expect(() => gate.registry.list(op1)).toThrow(RegistryError);
    expect(() => gate.registry.previewChange(op1, [{ tool: 'refund.create', enabled: false }])).toThrow(/administrator/);
    await expect(gate.registry.runFixtures(op1)).rejects.toThrow(RegistryError);
  });

  it('previews, then applies a disable that takes effect for listing, dispatch and pending approvals', async () => {
    const gate = newGate();
    const q = await quote(gate, op1, 'ORD-1002');
    const pending = await preview(gate, op1, 'refund.create', { quote_token: q.quote_token, reason: 'before disable' });
    const before = gate.registryVersion;

    const pv = gate.registry.previewChange(adm, [{ tool: 'refund.create', enabled: false }]);
    expect(pv.changes[0]).toMatchObject({ before: { enabled: true }, after: { enabled: false } });
    expect(gate.registryVersion).toBe(before); // nothing applied yet
    expect(gate.listTools(op1).map((t) => t.name)).toContain('refund.create');

    const applied = gate.registry.apply(adm, pv.previewId);
    expect(applied.registryVersion).toBe(pv.registryVersionAfter);
    expect(gate.registryVersion).not.toBe(before);
    expect(gate.listTools(op1).map((t) => t.name)).not.toContain('refund.create');
    expect(code(await call(gate, op1, 'refund.create', { quote_token: q.quote_token, reason: 'after disable' }))).toBe('TOOL_DISABLED');

    // The action already awaiting approval cannot commit either.
    const r = await gate.decide({
      previewId: pending.preview.previewId,
      decision: 'approve',
      actor: op1,
      taskId: 'task-1',
      runId: 'run-1',
      invocationId: pending.invocationId,
      idempotencyKey: 'k1',
      deadline: Date.now() + 5000,
    });
    expect(code(r)).toBe('TOOL_DISABLED');
    expect(gate.snapshotState().payments.filter((p) => p.kind === 'refund' && p.order_id === 'ORD-1002')).toHaveLength(0);

    expect(gate.registry.history(adm)[0]).toMatchObject({ tool: 'refund.create', actor_user_id: 'adm-1' });
    // A repeated confirmation by the same administrator is a safe replay, not a second change.
    const version = gate.registryVersion;
    const auditCount = gate.registry.history(adm).length;
    expect(gate.registry.apply(adm, pv.previewId)).toMatchObject({ replayed: true, registryVersion: version });
    expect(gate.registry.history(adm)).toHaveLength(auditCount);
    expect(() => gate.registry.apply({ userId: 'adm-2', role: 'administrator' }, pv.previewId)).toThrow(/No matching registry preview/);
  });

  it('rejects a stale registry preview, a foreign confirmer and unknown versions', () => {
    const gate = newGate();
    const a = gate.registry.previewChange(adm, [{ tool: 'ticket.create', enabled: false }]);
    const b = gate.registry.previewChange(adm, [{ tool: 'audit.list', enabled: false }]);
    expect(() => gate.registry.apply({ userId: 'adm-2', role: 'administrator' }, a.previewId)).toThrow(/No matching/);
    gate.registry.apply(adm, a.previewId);
    expect(() => gate.registry.apply(adm, b.previewId)).toThrow(/changed since this preview/);
    expect(() => gate.registry.previewChange(adm, [{ tool: 'refund.create', version: '9.9.9' }])).toThrow(/not a code-defined version/);
    expect(() => gate.registry.previewChange(adm, [{ tool: 'shell.exec', enabled: true }])).toThrow(/Unknown tool/);
  });

  it('selects a compatible new version (J6) and pins it into previews', async () => {
    const gate = newGate();
    const pv = gate.registry.previewChange(adm, [{ tool: 'refund.create', version: '1.1.0' }]);
    gate.registry.apply(adm, pv.previewId);
    expect(gate.listTools(op1).find((t) => t.name === 'refund.create')?.version).toBe('1.1.0');
    const q = await quote(gate, op1, 'ORD-1002');
    const p = await preview(gate, op1, 'refund.create', { quote_token: q.quote_token, reason: 'Damaged boots', reason_code: 'damaged' });
    expect(p.preview.toolVersion).toBe('1.1.0');
  });

  it('a version switch between preview and commit requires a fresh preview', async () => {
    const gate = newGate();
    const q = await quote(gate, op1, 'ORD-1002');
    const p = await preview(gate, op1, 'refund.create', { quote_token: q.quote_token, reason: 'x123' });
    gate.registry.apply(adm, gate.registry.previewChange(adm, [{ tool: 'refund.create', version: '1.1.0' }]).previewId);
    const r = await gate.decide({ previewId: p.preview.previewId, decision: 'approve', actor: op1, taskId: 'task-1', runId: 'run-1', invocationId: p.invocationId, idempotencyKey: 'k', deadline: Date.now() + 5000 });
    expect(code(r)).toBe('APPROVAL_INVALID');
  });

  it('fixture runs never touch the live business state', async () => {
    const gate = newGate();
    const before = gate.stateHash();
    const outcomes = await gate.registry.runFixtures(adm, 'operation.rollback');
    expect(outcomes.every((o) => o.passed)).toBe(true);
    expect(gate.stateHash()).toBe(before);
  });
});
