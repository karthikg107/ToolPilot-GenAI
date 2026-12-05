/**
 * Deterministic synthetic fixtures (owner: Karthik). Frozen clock 2026-12-01T10:00:00Z,
 * integer euro cents. Every record is fictional. The PRD §5 journey records (ORD-1001…1004,
 * the two Alex customers) are kept identical to the earlier stub so existing scenarios hold.
 */
import { createHash } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';

export const FIXTURE_CLOCK = Date.parse('2026-12-01T10:00:00Z');
export const SEED_ID = 'seed-v1';

export type OrderStatus = 'PLACED' | 'SHIPPED' | 'DELIVERED' | 'CANCELLED' | 'ON_HOLD';
export type PaymentKind = 'capture' | 'refund' | 'refund_reversal';

export interface PolicyRow {
  policy_id: string;
  version: number;
  return_window_days: number;
  requires_return_received: boolean;
  shipping_refundable: boolean;
  operator_refund_ceiling_minor: number;
}
export interface CustomerRow {
  customer_id: string;
  name: string;
  email: string;
  city: string;
  account_ref: string;
  /** Restricted accounts (e.g. staff) are visible to administrators only. */
  restricted: boolean;
  version: number;
}
export interface OrderRow {
  order_id: string;
  customer_id: string;
  status: OrderStatus;
  placed_at: string;
  delivered_at: string | null;
  return_received: boolean;
  policy_id: string;
  version: number;
}
export interface OrderItemRow {
  order_id: string;
  line_no: number;
  sku: string;
  description: string;
  quantity: number;
  unit_price_minor: number;
}
export interface InvoiceRow {
  invoice_id: string;
  order_id: string;
  currency: 'EUR';
  items_minor: number;
  shipping_minor: number;
  total_minor: number;
}
export interface PaymentRow {
  payment_id: string;
  order_id: string;
  kind: PaymentKind;
  status: 'succeeded';
  amount_minor: number;
  currency: 'EUR';
  created_at: string;
  operation_id: string | null;
  reverses_payment_id: string | null;
}
export interface TicketRow {
  ticket_id: string;
  customer_id: string;
  order_id: string | null;
  subject: string;
  body: string;
  priority: 'low' | 'normal' | 'high';
  status: 'open' | 'closed';
  created_at: string;
  operation_id: string | null;
  version: number;
}

/** Complete business state: the unit of snapshot, clone and replay. */
export interface BusinessSnapshot {
  policies: PolicyRow[];
  customers: CustomerRow[];
  orders: OrderRow[];
  order_items: OrderItemRow[];
  invoices: InvoiceRow[];
  payments: PaymentRow[];
  tickets: TicketRow[];
}

const cap = (order_id: string, amount_minor: number, created_at: string): PaymentRow => ({
  payment_id: `PAY-${order_id.slice(4)}-C`,
  order_id,
  kind: 'capture',
  status: 'succeeded',
  amount_minor,
  currency: 'EUR',
  created_at,
  operation_id: null,
  reverses_payment_id: null,
});
const inv = (order_id: string, items_minor: number, shipping_minor: number): InvoiceRow => ({
  invoice_id: `INV-${order_id.slice(4)}`,
  order_id,
  currency: 'EUR',
  items_minor,
  shipping_minor,
  total_minor: items_minor + shipping_minor,
});
const item = (order_id: string, line_no: number, sku: string, description: string, quantity: number, unit_price_minor: number): OrderItemRow => ({
  order_id,
  line_no,
  sku,
  description,
  quantity,
  unit_price_minor,
});

export function seedSnapshot(): BusinessSnapshot {
  return {
    policies: [
      { policy_id: 'POL-STD', version: 3, return_window_days: 30, requires_return_received: true, shipping_refundable: false, operator_refund_ceiling_minor: 10000 },
    ],
    customers: [
      { customer_id: 'CUS-0001', name: 'Alex Martin', email: 'alex.martin@example.test', city: 'Lyon', account_ref: 'ACC-7301', restricted: false, version: 1 },
      { customer_id: 'CUS-0002', name: 'Alex Chen', email: 'a.chen@example.test', city: 'Berlin', account_ref: 'ACC-7302', restricted: false, version: 1 },
      { customer_id: 'CUS-0003', name: 'Maria Rossi', email: 'maria.rossi@example.test', city: 'Turin', account_ref: 'ACC-7303', restricted: false, version: 1 },
      { customer_id: 'CUS-0004', name: 'Jonas Weber', email: 'j.weber@example.test', city: 'Graz', account_ref: 'ACC-7304', restricted: false, version: 1 },
      { customer_id: 'CUS-0005', name: 'Priya Nair', email: 'p.nair@staff.example.test', city: 'Dublin', account_ref: 'ACC-9001', restricted: true, version: 1 },
      { customer_id: 'CUS-0006', name: 'Tomas Silva', email: 't.silva@example.test', city: 'Porto', account_ref: 'ACC-7306', restricted: false, version: 1 },
    ],
    orders: [
      { order_id: 'ORD-0990', customer_id: 'CUS-0001', status: 'DELIVERED', placed_at: '2026-10-01T09:00:00Z', delivered_at: '2026-10-04T12:00:00Z', return_received: false, policy_id: 'POL-STD', version: 1 },
      { order_id: 'ORD-1001', customer_id: 'CUS-0003', status: 'DELIVERED', placed_at: '2026-11-05T09:00:00Z', delivered_at: '2026-11-10T12:00:00Z', return_received: false, policy_id: 'POL-STD', version: 2 },
      { order_id: 'ORD-1002', customer_id: 'CUS-0001', status: 'DELIVERED', placed_at: '2026-11-22T09:00:00Z', delivered_at: '2026-11-26T10:00:00Z', return_received: true, policy_id: 'POL-STD', version: 3 },
      { order_id: 'ORD-1003', customer_id: 'CUS-0004', status: 'DELIVERED', placed_at: '2026-11-15T09:00:00Z', delivered_at: '2026-11-20T10:00:00Z', return_received: true, policy_id: 'POL-STD', version: 2 },
      { order_id: 'ORD-1004', customer_id: 'CUS-0002', status: 'DELIVERED', placed_at: '2026-11-20T09:00:00Z', delivered_at: '2026-11-25T10:00:00Z', return_received: true, policy_id: 'POL-STD', version: 2 },
      { order_id: 'ORD-1005', customer_id: 'CUS-0005', status: 'DELIVERED', placed_at: '2026-11-18T09:00:00Z', delivered_at: '2026-11-21T10:00:00Z', return_received: true, policy_id: 'POL-STD', version: 1 },
      { order_id: 'ORD-1006', customer_id: 'CUS-0006', status: 'PLACED', placed_at: '2026-11-29T15:00:00Z', delivered_at: null, return_received: false, policy_id: 'POL-STD', version: 1 },
      { order_id: 'ORD-1007', customer_id: 'CUS-0006', status: 'SHIPPED', placed_at: '2026-11-27T11:00:00Z', delivered_at: null, return_received: false, policy_id: 'POL-STD', version: 2 },
    ],
    order_items: [
      item('ORD-0990', 1, 'SKU-MUG-01', 'Ceramic mug', 1, 2500),
      item('ORD-1001', 1, 'SKU-LAMP-02', 'Desk lamp', 2, 4000),
      item('ORD-1001', 2, 'SKU-SHADE-01', 'Lamp shade', 1, 3000),
      item('ORD-1002', 1, 'SKU-BOOT-07', 'Hiking boots', 1, 8000),
      item('ORD-1003', 1, 'SKU-JKT-03', 'Rain jacket', 1, 5500),
      item('ORD-1004', 1, 'SKU-CHAIR-09', 'Folding chair', 3, 5000),
      item('ORD-1005', 1, 'SKU-BAG-04', 'Laptop bag', 1, 4000),
      item('ORD-1006', 1, 'SKU-TEA-11', 'Tea sampler', 2, 1600),
      item('ORD-1007', 1, 'SKU-RUG-05', 'Wool rug', 1, 7000),
    ],
    invoices: [
      inv('ORD-0990', 2500, 500),
      inv('ORD-1001', 11000, 1000),
      inv('ORD-1002', 8000, 1000),
      inv('ORD-1003', 5500, 500),
      inv('ORD-1004', 15000, 1000),
      inv('ORD-1005', 4000, 500),
      inv('ORD-1006', 3200, 500),
      inv('ORD-1007', 7000, 800),
    ],
    payments: [
      cap('ORD-0990', 3000, '2026-10-01T09:01:00Z'),
      cap('ORD-1001', 12000, '2026-11-05T09:01:00Z'),
      { ...cap('ORD-1001', 2000, '2026-11-15T09:00:00Z'), payment_id: 'PAY-1001-R1', kind: 'refund' },
      cap('ORD-1002', 9000, '2026-11-22T09:01:00Z'),
      cap('ORD-1003', 6000, '2026-11-15T09:01:00Z'),
      cap('ORD-1004', 16000, '2026-11-20T09:01:00Z'),
      cap('ORD-1005', 4500, '2026-11-18T09:01:00Z'),
      cap('ORD-1006', 3700, '2026-11-29T15:01:00Z'),
      cap('ORD-1007', 7800, '2026-11-27T11:01:00Z'),
    ],
    tickets: [
      {
        ticket_id: 'TKT-0001',
        customer_id: 'CUS-0003',
        order_id: 'ORD-1001',
        subject: 'Lamp shade colour',
        body: 'Customer asked whether the shade comes in grey.',
        priority: 'low',
        status: 'closed',
        created_at: '2026-11-12T08:30:00Z',
        operation_id: null,
        version: 2,
      },
    ],
  };
}

const TABLE_ORDER: (keyof BusinessSnapshot)[] = ['policies', 'customers', 'orders', 'order_items', 'invoices', 'payments', 'tickets'];
const BOOLEAN_COLUMNS = new Set(['requires_return_received', 'shipping_refundable', 'restricted', 'return_received']);
const ORDER_BY: Record<keyof BusinessSnapshot, string> = {
  policies: 'policy_id',
  customers: 'customer_id',
  orders: 'order_id',
  order_items: 'order_id, line_no',
  invoices: 'order_id',
  payments: 'order_id, created_at, payment_id',
  tickets: 'ticket_id',
};

/** Insert a snapshot into an empty, migrated database. */
export function loadSnapshot(db: DatabaseSync, snapshot: BusinessSnapshot): void {
  for (const table of TABLE_ORDER) {
    for (const row of snapshot[table]) {
      const cols = Object.keys(row);
      const values = cols.map((c) => {
        const v = (row as unknown as Record<string, unknown>)[c];
        return typeof v === 'boolean' ? (v ? 1 : 0) : (v as string | number | null);
      });
      db.prepare(`INSERT INTO ${table} (${cols.join(', ')}) VALUES (${cols.map(() => '?').join(', ')})`).run(...values);
    }
  }
}

/** Read the full business state in a deterministic order. */
export function exportSnapshot(db: DatabaseSync): BusinessSnapshot {
  const out = {} as BusinessSnapshot;
  for (const table of TABLE_ORDER) {
    const rows = db.prepare(`SELECT * FROM ${table} ORDER BY ${ORDER_BY[table]}`).all() as Record<string, unknown>[];
    (out as unknown as Record<string, unknown[]>)[table] = rows.map((r) => {
      const o: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(r)) o[k] = BOOLEAN_COLUMNS.has(k) ? v === 1 : v;
      return o;
    });
  }
  return out;
}

export function hashSnapshot(snapshot: BusinessSnapshot): string {
  return createHash('sha256').update(JSON.stringify(snapshot)).digest('hex');
}

// ---------------------------------------------------------------------------
// Fixture patches (adversarial business-data scenarios)
// ---------------------------------------------------------------------------

type Scalar = string | number | boolean | null;

/**
 * One declarative change to a seed row: `match` must select exactly one row of `table`,
 * and `set` overwrites existing columns. No code, no new tables or columns. The database
 * CHECK constraints still apply when the patched snapshot is loaded.
 */
export interface FixturePatchOp {
  table: keyof BusinessSnapshot;
  match: Record<string, Scalar>;
  set: Record<string, Scalar>;
}

/** Returns a patched copy of the snapshot; throws on any op that does not match exactly one row. */
export function applyFixturePatch(snapshot: BusinessSnapshot, ops: FixturePatchOp[]): BusinessSnapshot {
  const out = structuredClone(snapshot);
  ops.forEach((op, i) => {
    const where = `fixturePatch[${i}]`;
    if (!TABLE_ORDER.includes(op?.table)) throw new Error(`${where}: unknown table ${String(op?.table)}`);
    const rows = out[op.table] as unknown as Array<Record<string, Scalar>>;
    const columns = new Set(Object.keys(rows[0] ?? {}));
    const scalar = (v: unknown) => v === null || ['string', 'number', 'boolean'].includes(typeof v);
    for (const [k, v] of [...Object.entries(op.match ?? {}), ...Object.entries(op.set ?? {})]) {
      if (!columns.has(k)) throw new Error(`${where}: ${op.table} has no column ${k}`);
      if (!scalar(v)) throw new Error(`${where}: ${k} must be a string, number, boolean or null`);
    }
    if (!Object.keys(op.match ?? {}).length || !Object.keys(op.set ?? {}).length) throw new Error(`${where}: match and set must be non-empty`);
    const hits = rows.filter((r) => Object.entries(op.match).every(([k, v]) => r[k] === v));
    if (hits.length !== 1) throw new Error(`${where}: match selects ${hits.length} rows of ${op.table}, expected 1`);
    Object.assign(hits[0]!, op.set);
  });
  return out;
}
