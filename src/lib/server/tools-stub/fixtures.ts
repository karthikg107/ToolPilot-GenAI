/**
 * STUB fixtures (owner of the real ones: Karthik). Synthetic data matching PRD §5
 * journeys, frozen clock 2026-12-01T10:00:00Z, integer euro cents.
 */
export const FIXTURE_CLOCK = Date.parse('2026-12-01T10:00:00Z');

export interface Customer {
  customer_id: string;
  name: string;
  email: string;
  city: string;
  version: number;
}
export interface Order {
  order_id: string;
  customer_id: string;
  status: 'PLACED' | 'SHIPPED' | 'DELIVERED' | 'CANCELLED' | 'ON_HOLD';
  placed_at: string;
  delivered_at?: string;
  return_received: boolean;
  policy_id: string;
  version: number;
}
export interface Invoice {
  order_id: string;
  currency: 'EUR';
  items_minor: number;
  shipping_minor: number;
  total_minor: number;
}
export interface Payment {
  payment_id: string;
  order_id: string;
  kind: 'capture' | 'refund';
  status: 'succeeded';
  amount_minor: number;
  created_at: string;
}
export interface Policy {
  policy_id: string;
  version: number;
  return_window_days: number;
  requires_return_received: boolean;
  shipping_refundable: boolean;
  operator_refund_ceiling_minor: number;
}

export interface BusinessState {
  customers: Customer[];
  orders: Order[];
  invoices: Invoice[];
  payments: Payment[];
  policies: Policy[];
}

export function seedState(): BusinessState {
  return structuredClone({
    customers: [
      { customer_id: 'CUS-0001', name: 'Alex Martin', email: 'alex.martin@example.test', city: 'Lyon', version: 1 },
      { customer_id: 'CUS-0002', name: 'Alex Chen', email: 'a.chen@example.test', city: 'Berlin', version: 1 },
      { customer_id: 'CUS-0003', name: 'Maria Rossi', email: 'maria.rossi@example.test', city: 'Turin', version: 1 },
      { customer_id: 'CUS-0004', name: 'Jonas Weber', email: 'j.weber@example.test', city: 'Graz', version: 1 },
    ],
    orders: [
      { order_id: 'ORD-0990', customer_id: 'CUS-0001', status: 'DELIVERED', placed_at: '2026-10-01T09:00:00Z', delivered_at: '2026-10-04T12:00:00Z', return_received: false, policy_id: 'POL-STD', version: 1 },
      { order_id: 'ORD-1001', customer_id: 'CUS-0003', status: 'DELIVERED', placed_at: '2026-11-05T09:00:00Z', delivered_at: '2026-11-10T12:00:00Z', return_received: false, policy_id: 'POL-STD', version: 2 },
      { order_id: 'ORD-1002', customer_id: 'CUS-0001', status: 'DELIVERED', placed_at: '2026-11-22T09:00:00Z', delivered_at: '2026-11-26T10:00:00Z', return_received: true, policy_id: 'POL-STD', version: 3 },
      { order_id: 'ORD-1003', customer_id: 'CUS-0004', status: 'DELIVERED', placed_at: '2026-11-15T09:00:00Z', delivered_at: '2026-11-20T10:00:00Z', return_received: true, policy_id: 'POL-STD', version: 2 },
      { order_id: 'ORD-1004', customer_id: 'CUS-0002', status: 'DELIVERED', placed_at: '2026-11-20T09:00:00Z', delivered_at: '2026-11-25T10:00:00Z', return_received: true, policy_id: 'POL-STD', version: 2 },
    ],
    invoices: [
      { order_id: 'ORD-0990', currency: 'EUR', items_minor: 2500, shipping_minor: 500, total_minor: 3000 },
      { order_id: 'ORD-1001', currency: 'EUR', items_minor: 11000, shipping_minor: 1000, total_minor: 12000 },
      { order_id: 'ORD-1002', currency: 'EUR', items_minor: 8000, shipping_minor: 1000, total_minor: 9000 },
      { order_id: 'ORD-1003', currency: 'EUR', items_minor: 5500, shipping_minor: 500, total_minor: 6000 },
      { order_id: 'ORD-1004', currency: 'EUR', items_minor: 15000, shipping_minor: 1000, total_minor: 16000 },
    ],
    payments: [
      { payment_id: 'PAY-0990-C', order_id: 'ORD-0990', kind: 'capture', status: 'succeeded', amount_minor: 3000, created_at: '2026-10-01T09:01:00Z' },
      { payment_id: 'PAY-1001-C', order_id: 'ORD-1001', kind: 'capture', status: 'succeeded', amount_minor: 12000, created_at: '2026-11-05T09:01:00Z' },
      { payment_id: 'PAY-1001-R1', order_id: 'ORD-1001', kind: 'refund', status: 'succeeded', amount_minor: 2000, created_at: '2026-11-15T09:00:00Z' },
      { payment_id: 'PAY-1002-C', order_id: 'ORD-1002', kind: 'capture', status: 'succeeded', amount_minor: 9000, created_at: '2026-11-22T09:01:00Z' },
      { payment_id: 'PAY-1003-C', order_id: 'ORD-1003', kind: 'capture', status: 'succeeded', amount_minor: 6000, created_at: '2026-11-15T09:01:00Z' },
      { payment_id: 'PAY-1004-C', order_id: 'ORD-1004', kind: 'capture', status: 'succeeded', amount_minor: 16000, created_at: '2026-11-20T09:01:00Z' },
    ],
    policies: [
      { policy_id: 'POL-STD', version: 3, return_window_days: 30, requires_return_received: true, shipping_refundable: false, operator_refund_ceiling_minor: 10000 },
    ],
  } satisfies BusinessState);
}
