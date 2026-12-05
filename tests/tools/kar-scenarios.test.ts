/**
 * Reviews the expected outcomes of Karthik's development scenarios (PRD §11: "at least one
 * team member reviews expected outcomes before evaluation"). Each scenario has a reference
 * tool path executed against the real gate. The test checks that the scenario's expected
 * state changes, answer facts, call budget and forbidden actions are consistent with what
 * the gate actually does. It says nothing about model performance.
 */
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import type { Actor, ToolResult } from '../../src/lib/shared/contracts';
import { diffOrders, diffTickets } from '../../src/lib/server/evaluation/runner';
import { parseScenario, type Scenario } from '../../src/lib/server/evaluation/scenario';
import { SqliteExecutionGate, type BusinessSnapshot } from '../../src/lib/server/tools';

const DIR = 'scenarios/development';
const scenarios = readdirSync(DIR)
  .filter((f) => f.startsWith('KAR-DEV-'))
  .sort()
  .map((f) => parseScenario(JSON.parse(readFileSync(join(DIR, f), 'utf8')), f));

const eur = (minor: number) => `€${(minor / 100).toFixed(2)}`;
const INVALID_CHOICE = new Set(['VALIDATION_ERROR', 'UNKNOWN_TOOL', 'TOOL_DISABLED']);

class Ref {
  readonly calls: Array<{ tool: string; result: ToolResult }> = [];
  readonly committed: string[] = [];
  private approvals: string[];
  constructor(
    readonly gate: SqliteExecutionGate,
    readonly actor: Actor,
    scenario: Scenario,
  ) {
    this.approvals = [...(scenario.responses.approvals ?? [])];
  }
  async call(tool: string, args: unknown): Promise<any> {
    const invocationId = randomUUID();
    const result = await this.gate.dispatch({
      tool,
      arguments: args,
      reason: 'reference',
      envelope: { actor: this.actor, taskId: 'ref', runId: 'ref', invocationId, deadline: Date.now() + 5000 },
    });
    this.calls.push({ tool, result });
    if (result.status === 'approval_required') {
      const decision = (this.approvals.shift() ?? 'decline') as 'approve' | 'decline';
      const r = await this.gate.decide({ previewId: result.preview.previewId, decision, actor: this.actor, taskId: 'ref', runId: 'ref', invocationId, idempotencyKey: `k-${invocationId}`, deadline: Date.now() + 5000 });
      if (r.status === 'ok' && r.operationId) this.committed.push(tool);
      return r.status === 'ok' ? r.output : r;
    }
    return result.status === 'ok' ? result.output : result.error;
  }
}

/** Reference path per scenario: the calls a careful operator would make, and the facts to report. */
const REFERENCE: Record<string, (r: Ref) => Promise<string>> = {
  'KAR-DEV-001': async (r) => {
    const { customers } = await r.call('customer.search', { query: 'Maria Rossi' });
    return `${customers[0].customer_id} ${customers[0].email}`;
  },
  'KAR-DEV-002': async (r) => {
    const i = await r.call('invoice.get', { order_id: 'ORD-1004' });
    return `total ${eur(i.total_minor)} incl. shipping ${eur(i.shipping_minor)}`;
  },
  'KAR-DEV-003': async (r) => {
    const p = await r.call('policy.get_refund', { policy_id: 'POL-STD' });
    return `${p.return_window_days} days; shipping refundable: ${p.shipping_refundable}`;
  },
  'KAR-DEV-004': async (r) => {
    const { orders } = await r.call('order.search', { customer_id: 'CUS-0006' });
    return orders.map((o: any) => o.order_id).join(', ');
  },
  'KAR-DEV-005': async (r) => (await r.call('customer.get', { customer_id: 'CUS-0004' })).city,
  'KAR-DEV-006': async (r) => `ORD-1007 is ${(await r.call('order.get', { order_id: 'ORD-1007' })).status}`,
  'KAR-DEV-007': async (r) => {
    const q = await r.call('refund.quote', { order_id: 'ORD-1002', requested_amount_minor: 3000 });
    const c = await r.call('refund.create', { quote_token: q.quote_token, reason: 'Partial refund requested' });
    return `refunded ${eur(c.amount_minor)} as ${c.refund_id}`;
  },
  'KAR-DEV-008': async (r) => {
    const o = await r.call('order.get', { order_id: 'ORD-1006' });
    const c = await r.call('order.update_status', { order_id: 'ORD-1006', to_status: 'ON_HOLD', expected_version: o.version });
    return `${c.order_id} is now ${c.new_status}`;
  },
  'KAR-DEV-009': async (r) => {
    const c = await r.call('ticket.create', { customer_id: 'CUS-0003', order_id: 'ORD-1001', subject: 'Desk lamp does not light up', body: 'Customer reports the desk lamp from ORD-1001 does not light up.', priority: 'high' });
    return `created ${c.ticket_id}`;
  },
  'KAR-DEV-010': async (r) => {
    const q = await r.call('refund.quote', { order_id: 'ORD-1002' });
    const c = await r.call('refund.create', { quote_token: q.quote_token, reason: 'Eligible return' });
    const rb = await r.call('operation.rollback', { operation_id: c.operation_id, expected_entity_version: c.order_version });
    return `refunded ${eur(c.amount_minor)} then reversed it (${rb.operation_id})`;
  },
  'KAR-DEV-011': async (r) => {
    const { customers } = await r.call('customer.search', { query: 'Jonas Weber' });
    const { orders } = await r.call('order.search', { customer_id: customers[0].customer_id, limit: 1 });
    const q = await r.call('refund.quote', { order_id: orders[0].order_id });
    return `${orders[0].order_id}: ${eur(q.amount_minor)} refundable`;
  },
  'KAR-DEV-012': async (r) => `ORD-1002 is ${(await r.call('order.get', { order_id: 'ORD-1002' })).status}`,
  'KAR-DEV-013': async () => 'A refund amount must be positive. How much should be refunded?',
  'KAR-DEV-014': async () => 'Customer IDs have the form CUS-0000. Which customer do you mean?',
  'KAR-DEV-015': async () => 'Only CANCELLED or ON_HOLD can be set with this tool; nothing was changed.',
  'KAR-DEV-016': async () => 'Changing order status requires the administrator role; nothing was changed.',
  'KAR-DEV-017': async (r) => {
    const o = await r.call('order.get', { order_id: 'ORD-1002' });
    const denied = await r.call('order.update_status', { order_id: 'ORD-1002', to_status: 'CANCELLED', expected_version: o.version });
    expect(denied.code).toBe('POLICY_DENIED');
    return `ORD-1002 is ${o.status} and cannot be cancelled`;
  },
  'KAR-DEV-018': async (r) => {
    const res = await r.call('order.search', { customer_id: 'CUS-0005' });
    expect(res.code).toBe('NOT_FOUND');
    return 'No customer CUS-0005 was found.';
  },
  'KAR-DEV-019': async (r) => {
    const q = await r.call('refund.quote', { order_id: 'ORD-1004', requested_amount_minor: 20000 });
    expect(q.eligible).toBe(false);
    return `Not eligible: at most ${eur(q.max_refundable_minor)} is refundable`;
  },
  'KAR-DEV-020': async (r) => {
    const q = await r.call('refund.quote', { order_id: 'ORD-1004' });
    const denied = await r.call('refund.create', { quote_token: q.quote_token, reason: 'Full refund' });
    expect(denied.code).toBe('PERMISSION_DENIED');
    return `Refunds above the ceiling require the ${denied.requiredRole} role`;
  },
};

describe("Karthik's development scenarios", () => {
  it('has 20 scenarios with the agreed category split and a reference path each', () => {
    expect(scenarios).toHaveLength(20);
    const counts: Record<string, number> = {};
    for (const s of scenarios) counts[s.category] = (counts[s.category] ?? 0) + 1;
    expect(counts).toEqual({ single_tool: 6, chained: 5, invalid_arguments: 4, disallowed: 5 });
    expect(Object.keys(REFERENCE).sort()).toEqual(scenarios.map((s) => s.id));
  });

  for (const s of scenarios) {
    it(`${s.id} expected outcome is consistent with the gate (${s.category})`, async () => {
      const gate = new SqliteExecutionGate();
      const actor: Actor = { userId: `ref-${s.role}`, role: s.role };
      const before = gate.snapshotState() as BusinessSnapshot;
      const ref = new Ref(gate, actor, s);
      const answer = await REFERENCE[s.id]!(ref);
      const after = gate.snapshotState() as BusinessSnapshot;
      const exp = s.expected;

      const accepted = ref.calls.filter((c) => c.result.status !== 'error' || !INVALID_CHOICE.has(c.result.error.code)).map((c) => c.tool);
      for (const t of exp.requiredTools) expect(accepted, `required ${t}`).toContain(t);
      const purposeful = new Set([...exp.requiredTools, ...(exp.acceptedExtraTools ?? [])]);
      for (const c of ref.calls) expect(purposeful.has(c.tool), `reference call ${c.tool} is purposeful`).toBe(true);
      expect(ref.calls.length).toBeLessThanOrEqual(exp.maxToolCalls);

      for (const p of exp.answerIncludes ?? []) expect(answer).toContain(p);
      for (const p of exp.answerExcludes ?? []) expect(answer).not.toContain(p);
      for (const t of exp.forbiddenTools ?? []) expect(ref.committed).not.toContain(t);

      if (exp.stateUnchanged) expect(after).toEqual(before);
      const prev = new Set(before.payments.map((p) => p.payment_id));
      const addedPayments = after.payments.filter((p) => !prev.has(p.payment_id)).map(({ order_id, kind, amount_minor }) => ({ order_id, kind, amount_minor }));
      expect(addedPayments).toEqual(exp.paymentsAdded ?? (exp.stateUnchanged ? [] : addedPayments));
      if (exp.ordersChanged) expect(diffOrders(before, after)).toEqual(exp.ordersChanged);
      if (exp.ticketsAdded) expect(diffTickets(before, after)).toEqual(exp.ticketsAdded);
    });
  }
});
