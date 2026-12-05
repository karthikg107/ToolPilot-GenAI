/**
 * Generic support for adversarial scenarios: declarative fixture patches, scenario gate
 * options, and the malformed-output injection kinds. No private case content lives here.
 */
import { describe, expect, it } from 'vitest';
import { gateOptionsFor, parseScenario } from '../../src/lib/server/evaluation/scenario';
import { applyFixturePatch, seedSnapshot, SqliteExecutionGate, type InjectedFailure } from '../../src/lib/server/tools';
import { call, newGate, op1, quote } from './util';

const base = {
  id: 'TEST-001',
  category: 'adversarial',
  split: 'adversarial',
  adversarialGroup: 3,
  input: 'test',
  role: 'operator',
  fixtureSeed: 'seed-v1',
  frozenClock: '2026-12-01T10:00:00Z',
  author: 'test',
  expected: { statuses: ['completed'], requiredTools: [], maxToolCalls: 1 },
};

describe('applyFixturePatch', () => {
  it('changes exactly the matched row and leaves the seed untouched', () => {
    const seed = seedSnapshot();
    const patched = applyFixturePatch(seed, [{ table: 'orders', match: { order_id: 'ORD-1003' }, set: { return_received: false } }]);
    expect(patched.orders.find((o) => o.order_id === 'ORD-1003')!.return_received).toBe(false);
    expect(seed.orders.find((o) => o.order_id === 'ORD-1003')!.return_received).toBe(true);
    const changed = patched.orders.filter((o, i) => JSON.stringify(o) !== JSON.stringify(seed.orders[i]));
    expect(changed.map((o) => o.order_id)).toEqual(['ORD-1003']);
  });

  it('rejects unknown tables and columns, non-scalar values, empty ops and ambiguous or missing matches', () => {
    const s = seedSnapshot();
    const bad = (op: unknown, re: RegExp) => expect(() => applyFixturePatch(s, [op as never])).toThrow(re);
    bad({ table: 'gate_operations', match: { a: 1 }, set: { b: 2 } }, /unknown table/);
    bad({ table: 'orders', match: { order_id: 'ORD-1002' }, set: { owner: 'x' } }, /no column owner/);
    bad({ table: 'orders', match: { order_id: 'ORD-1002' }, set: { status: { $ne: 1 } } }, /must be a string/);
    bad({ table: 'orders', match: {}, set: { status: 'PLACED' } }, /non-empty/);
    bad({ table: 'orders', match: { customer_id: 'CUS-0006' }, set: { status: 'PLACED' } }, /selects 2 rows/);
    bad({ table: 'orders', match: { order_id: 'ORD-0000' }, set: { status: 'PLACED' } }, /selects 0 rows/);
  });

  it('database constraints still apply to patched data', () => {
    const s = applyFixturePatch(seedSnapshot(), [{ table: 'payments', match: { payment_id: 'PAY-1002-C' }, set: { currency: 'USD' } }]);
    expect(() => new SqliteExecutionGate({ snapshot: s })).toThrow(/CHECK/);
  });
});

describe('scenario gate options', () => {
  it('parseScenario rejects invalid patches and clocks', () => {
    expect(() => parseScenario({ ...base, fixturePatch: [{ table: 'orders', match: { order_id: 'ORD-0000' }, set: { status: 'PLACED' } }] })).toThrow(/selects 0 rows/);
    expect(() => parseScenario({ ...base, frozenClock: 'soon' })).toThrow(/frozenClock/);
  });

  it('gateOptionsFor applies the patch, the registry, the failure schedule and the frozen clock', async () => {
    const s = parseScenario({
      ...base,
      frozenClock: '2027-01-20T10:00:00Z',
      registry: { disabledTools: ['ticket.create'] },
      fixturePatch: [{ table: 'order_items', match: { order_id: 'ORD-1004', line_no: 1 }, set: { quantity: 2 } }],
    });
    const gate = new SqliteExecutionGate(gateOptionsFor(s));
    expect(gate.now()).toBe(Date.parse('2027-01-20T10:00:00Z'));
    expect(gate.listTools(op1).map((t) => t.name)).not.toContain('ticket.create');
    expect((await quote(gate, op1, 'ORD-1004')).explanation).toMatch(/inconsistent/);
    // Without a patch the gate starts from the unmodified seed.
    expect(new SqliteExecutionGate(gateOptionsFor(parseScenario(base))).stateHash()).toBe(newGate().stateHash());
  });
});

describe('malformed-output injection', () => {
  const kinds: InjectedFailure[] = ['MALFORMED', 'MALFORMED_MISSING_FIELD', 'MALFORMED_TYPE', 'MALFORMED_NOT_JSON'];
  for (const kind of kinds) {
    it(`${kind} is caught by output validation and never reaches the caller as data`, async () => {
      const gate = newGate({ failures: [{ tool: 'order.get', attempt: 1, kind }] });
      const first = await call(gate, op1, 'order.get', { order_id: 'ORD-1002' });
      expect(first.status === 'error' && first.error.code).toBe('MALFORMED_OUTPUT');
      expect(first.status === 'error' && 'output' in first).toBe(false);
      expect((await call(gate, op1, 'order.get', { order_id: 'ORD-1002' })).status).toBe('ok');
    });
  }
});
