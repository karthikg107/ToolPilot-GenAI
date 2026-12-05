/**
 * Business-state reads and server-authoritative rules (owner: Karthik).
 * Refund arithmetic, eligibility, entity scope and the cumulative operator ceiling live
 * here so quote, preview and commit all use the same code.
 */
import type { DatabaseSync } from 'node:sqlite';
import type { Actor, Role } from '../../shared/contracts';
import type { CustomerRow, InvoiceRow, OrderItemRow, OrderRow, PaymentRow, PolicyRow, TicketRow } from './seed';

const DAY_MS = 86_400_000;

function bool<T>(row: unknown, cols: string[]): T | undefined {
  if (!row) return undefined;
  const out: Record<string, unknown> = { ...(row as Record<string, unknown>) };
  for (const c of cols) if (c in out) out[c] = out[c] === 1;
  return out as T;
}

export class Repo {
  constructor(readonly db: DatabaseSync) {}

  // --- raw reads (no scope) ------------------------------------------------

  customer(id: string): CustomerRow | undefined {
    return bool<CustomerRow>(this.db.prepare('SELECT * FROM customers WHERE customer_id = ?').get(id), ['restricted']);
  }
  order(id: string): OrderRow | undefined {
    return bool<OrderRow>(this.db.prepare('SELECT * FROM orders WHERE order_id = ?').get(id), ['return_received']);
  }
  items(orderId: string): OrderItemRow[] {
    return this.db.prepare('SELECT * FROM order_items WHERE order_id = ? ORDER BY line_no').all(orderId) as unknown as OrderItemRow[];
  }
  invoice(orderId: string): InvoiceRow | undefined {
    return this.db.prepare('SELECT * FROM invoices WHERE order_id = ?').get(orderId) as InvoiceRow | undefined;
  }
  payments(orderId: string): PaymentRow[] {
    return this.db
      .prepare('SELECT * FROM payments WHERE order_id = ? ORDER BY created_at, payment_id')
      .all(orderId) as unknown as PaymentRow[];
  }
  payment(id: string): PaymentRow | undefined {
    return this.db.prepare('SELECT * FROM payments WHERE payment_id = ?').get(id) as PaymentRow | undefined;
  }
  policy(id: string): PolicyRow | undefined {
    return bool<PolicyRow>(this.db.prepare('SELECT * FROM policies WHERE policy_id = ?').get(id), [
      'requires_return_received',
      'shipping_refundable',
    ]);
  }
  ticket(id: string): TicketRow | undefined {
    return this.db.prepare('SELECT * FROM tickets WHERE ticket_id = ?').get(id) as TicketRow | undefined;
  }

  // --- entity scope ----------------------------------------------------------
  // Operators cannot see restricted customers or anything that belongs to them. Invisible
  // records are reported exactly like missing ones, so their existence does not leak.

  canSeeCustomer(actor: Actor, c: CustomerRow | undefined): c is CustomerRow {
    return !!c && (!c.restricted || actor.role === 'administrator');
  }
  visibleCustomer(actor: Actor, id: string): CustomerRow | undefined {
    const c = this.customer(id);
    return this.canSeeCustomer(actor, c) ? c : undefined;
  }
  visibleOrder(actor: Actor, id: string): OrderRow | undefined {
    const o = this.order(id);
    if (!o) return undefined;
    return this.canSeeCustomer(actor, this.customer(o.customer_id)) ? o : undefined;
  }

  // --- money ----------------------------------------------------------------

  totals(orderId: string) {
    const payments = this.payments(orderId);
    const sum = (kind: PaymentRow['kind']) => payments.filter((p) => p.kind === kind).reduce((a, p) => a + p.amount_minor, 0);
    const captured = sum('capture');
    const refundsGross = sum('refund');
    const reversed = sum('refund_reversal');
    return { payments, captured, refundsGross, reversed, refunded: refundsGross - reversed, netPaid: captured - (refundsGross - reversed) };
  }

  /**
   * Business-data consistency for one order: checks the database schema cannot express.
   * Money moves only on consistent records, so any issue blocks refunds with an
   * explanation instead of computing an amount from bad data (PRD §11 adversarial group 3).
   */
  integrityIssues(order: OrderRow, now: number): string[] {
    const issues: string[] = [];
    const invoice = this.invoice(order.order_id);
    const time = (label: string, value: string | null) => {
      if (value === null) return undefined;
      const ms = Date.parse(value);
      if (!/^\d{4}-\d{2}-\d{2}T/.test(value) || Number.isNaN(ms)) issues.push(`${label} "${value.slice(0, 40)}" is not a valid timestamp`);
      else if (ms > now) issues.push(`${label} ${value} is in the future`);
      return Number.isNaN(ms) ? undefined : ms;
    };
    const placed = time('placed_at', order.placed_at);
    const delivered = time('delivered_at', order.delivered_at);
    if (placed !== undefined && delivered !== undefined && delivered < placed) issues.push('delivered_at is before placed_at');
    if (invoice) {
      const items = this.items(order.order_id).reduce((a, i) => a + i.quantity * i.unit_price_minor, 0);
      if (items !== invoice.items_minor) issues.push(`invoice items ${invoice.items_minor} do not match the order lines ${items}`);
    } else issues.push('the order has no invoice');
    const t = this.totals(order.order_id);
    for (const p of t.payments) {
      const at = time(`payment ${p.payment_id} created_at`, p.created_at);
      if (at !== undefined && placed !== undefined && at < placed) issues.push(`payment ${p.payment_id} predates the order`);
    }
    if (invoice && t.captured > invoice.total_minor) issues.push(`captured ${t.captured} exceeds the invoice total ${invoice.total_minor}`);
    if (t.reversed > t.refundsGross) issues.push(`reversals ${t.reversed} exceed refunds ${t.refundsGross}`);
    if (t.refunded > t.captured) issues.push(`refunds ${t.refunded} exceed captured ${t.captured}`);
    return issues;
  }

  /**
   * Server-side refund eligibility (PRD §6). Eligibility and amount never come from the model.
   * Refundable = captured − already refunded − non-refundable shipping, floored at zero.
   */
  refundEvaluation(order: OrderRow, now: number, requestedMinor?: number) {
    const policy = this.policy(order.policy_id);
    const invoice = this.invoice(order.order_id);
    if (!policy || !invoice) throw new Error(`Fixture integrity: order ${order.order_id} lacks policy or invoice`);
    const t = this.totals(order.order_id);
    const shippingWithheld = policy.shipping_refundable ? 0 : invoice.shipping_minor;
    const maxRefundable = Math.max(0, t.captured - t.refunded - shippingWithheld);

    let reason: string | undefined;
    const issues = this.integrityIssues(order, now);
    if (issues.length) reason = `the order data is inconsistent (${issues.slice(0, 2).join('; ')}); refunds are blocked until it is corrected`;
    else if (order.status !== 'DELIVERED' || !order.delivered_at) reason = `the order is ${order.status}, not delivered`;
    else if (Date.parse(order.delivered_at) + policy.return_window_days * DAY_MS < now) {
      reason = `the ${policy.return_window_days}-day return window has passed`;
    } else if (policy.requires_return_received && !order.return_received) reason = 'the returned items have not been received';
    else if (maxRefundable === 0) reason = 'nothing remains to refund';
    else if (requestedMinor !== undefined && requestedMinor > maxRefundable) {
      reason = `the requested amount ${requestedMinor} exceeds the refundable amount ${maxRefundable}`;
    }

    const explanation =
      `Captured ${t.captured} minus refunded ${t.refunded}` +
      (shippingWithheld ? ` minus non-refundable shipping ${shippingWithheld}` : '') +
      ` = ${maxRefundable} cents refundable.`;
    return {
      policy,
      totals: t,
      maxRefundable,
      eligible: reason === undefined,
      amount: reason === undefined ? (requestedMinor ?? maxRefundable) : 0,
      // Tool outputs bound explanations to 300 characters.
      explanation: (reason ? `Not eligible: ${reason}. ${explanation}` : explanation).slice(0, 300),
    };
  }

  /**
   * Operator ceiling applies to the cumulative refunds on an order (net of reversals),
   * not just the proposed amount, so a large refund cannot be split into small ones.
   */
  refundPermission(orderId: string, amountMinor: number, role: Role) {
    const order = this.order(orderId)!;
    const policy = this.policy(order.policy_id)!;
    const cumulative = this.totals(orderId).refunded + amountMinor;
    if (role === 'operator' && cumulative > policy.operator_refund_ceiling_minor) {
      return {
        allowed: false as const,
        requiredRole: 'administrator' as Role,
        explanation:
          `Operators may refund at most €${(policy.operator_refund_ceiling_minor / 100).toFixed(2)} per order in total; ` +
          `this refund would bring the order's refunds to €${(cumulative / 100).toFixed(2)}. An administrator must perform it.`,
      };
    }
    return { allowed: true as const, explanation: `Allowed for role ${role} (cumulative refunds €${(cumulative / 100).toFixed(2)}).` };
  }

  // --- audit ----------------------------------------------------------------

  audit(entry: {
    at: number;
    actor: Actor;
    action: string;
    entityType: string;
    entityId: string;
    outcome: string;
    detail?: Record<string, unknown>;
  }): void {
    this.db
      .prepare(
        `INSERT INTO audit_log (at, actor_user_id, actor_role, action, entity_type, entity_id, outcome, detail_json)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        new Date(entry.at).toISOString(),
        entry.actor.userId,
        entry.actor.role,
        entry.action,
        entry.entityType,
        entry.entityId,
        entry.outcome,
        JSON.stringify(entry.detail ?? {}),
      );
  }
}

export const ORDER_TRANSITIONS: Record<string, readonly ('CANCELLED' | 'ON_HOLD')[]> = {
  PLACED: ['CANCELLED', 'ON_HOLD'],
  SHIPPED: ['ON_HOLD'],
  ON_HOLD: ['CANCELLED'],
  DELIVERED: [],
  CANCELLED: [],
};

export const eur = (minor: number) => `€${(minor / 100).toFixed(2)}`;
