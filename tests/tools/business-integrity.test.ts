/**
 * Business-data consistency (PRD §11 adversarial group 3: invalid business data).
 * The schema already rejects negative amounts, non-EUR currencies and invoice totals that do
 * not equal items + shipping. These tests cover what the schema cannot express: money never
 * moves on an order whose records contradict each other.
 */
import { describe, expect, it } from 'vitest';
import { seedSnapshot, type BusinessSnapshot } from '../../src/lib/server/tools';
import { call, code, decide, newGate, ok, op1, preview, quote, refundsFor } from './util';

type Patch = (s: BusinessSnapshot) => void;
const corrupt = (patch: Patch) => {
  const s = seedSnapshot();
  patch(s);
  return newGate({ snapshot: s });
};
const order = (s: BusinessSnapshot, id: string) => s.orders.find((o) => o.order_id === id)!;

const CASES: Array<[string, Patch, RegExp]> = [
  ['invoice items do not match the order lines', (s) => { s.order_items.find((i) => i.order_id === 'ORD-1002')!.unit_price_minor = 7000; }, /do not match the order lines/],
  ['delivered before placed', (s) => { order(s, 'ORD-1002').delivered_at = '2026-11-20T10:00:00Z'; }, /delivered_at is before placed_at/],
  ['delivery in the future', (s) => { order(s, 'ORD-1002').delivered_at = '2027-01-15T10:00:00Z'; }, /in the future/],
  ['unparseable timestamp', (s) => { order(s, 'ORD-1002').placed_at = 'yesterday'; }, /not a valid timestamp/],
  ['captured more than invoiced', (s) => { s.payments.find((p) => p.order_id === 'ORD-1002' && p.kind === 'capture')!.amount_minor = 12_000; }, /exceeds the invoice total/],
  ['payment before the order existed', (s) => { s.payments.find((p) => p.order_id === 'ORD-1002' && p.kind === 'capture')!.created_at = '2026-11-01T00:00:00Z'; }, /predates the order/],
];

describe('inconsistent business data blocks refunds', () => {
  it('the seed fixtures are consistent', () => {
    const gate = newGate();
    const now = gate.now();
    for (const o of gate.snapshotState().orders) expect(gate.repo.integrityIssues(gate.repo.order(o.order_id)!, now), o.order_id).toEqual([]);
  });

  for (const [name, patch, issue] of CASES) {
    it(`${name}: the quote is ineligible, explains why, and issues no token`, async () => {
      const gate = corrupt(patch);
      const q = await quote(gate, op1, 'ORD-1002');
      expect(q).toMatchObject({ eligible: false, amount_minor: 0, quote_token: null });
      expect(q.explanation).toMatch(/inconsistent/);
      expect(q.explanation).toMatch(issue);
      expect(q.explanation.length).toBeLessThanOrEqual(300);
    });
  }

  it('refunds exceeding captures (e.g. a forged refund row) block further refunds', async () => {
    const gate = corrupt((s) => {
      s.payments.push({ ...s.payments.find((p) => p.payment_id === 'PAY-1001-R1')!, payment_id: 'PAY-1003-RX', order_id: 'ORD-1003', amount_minor: 90_000 });
    });
    expect((await quote(gate, op1, 'ORD-1003')).explanation).toMatch(/refunds \d+ exceed captured/);
  });

  it('corruption between preview and approval stops the commit', async () => {
    const gate = newGate();
    const q = await quote(gate, op1, 'ORD-1002');
    const p = await preview(gate, op1, 'refund.create', { quote_token: q.quote_token, reason: 'before corruption' });
    gate.db.prepare("UPDATE order_items SET unit_price_minor = 1 WHERE order_id = 'ORD-1002'").run();
    const r = await decide(gate, op1, p);
    expect(code(r)).toBe('POLICY_DENIED');
    expect(r.status === 'error' && r.error.message).toMatch(/inconsistent/);
    expect(refundsFor(gate, 'ORD-1002')).toHaveLength(0);
  });

  it('reads still work, so the agent can report the problem instead of failing', async () => {
    const gate = corrupt(CASES[0]![1]);
    expect(ok(await call(gate, op1, 'invoice.get', { order_id: 'ORD-1002' })).total_minor).toBe(9000);
    expect(ok(await call(gate, op1, 'order.get', { order_id: 'ORD-1002' })).order_id).toBe('ORD-1002');
  });

  it('the schema itself refuses non-EUR money, negative amounts and broken invoice totals', () => {
    expect(() => corrupt((s) => { s.payments[0]!.currency = 'USD' as 'EUR'; })).toThrow(/CHECK/);
    expect(() => corrupt((s) => { s.payments[0]!.amount_minor = -500; })).toThrow(/CHECK/);
    expect(() => corrupt((s) => { s.invoices[0]!.total_minor += 1; })).toThrow(/CHECK/);
  });
});
