/**
 * The 15 code-defined tools (owner: Karthik). Handlers are selected from this file only:
 * administrators choose among these versions and enable/disable them, but cannot supply
 * executable code, module paths or URLs (PRD §6).
 *
 * Read/pure tools implement `run`. Write tools implement `prepare` (validate and build a
 * preview, no business change) and `apply` (commit inside the gate's transaction after the
 * gate has re-run `prepare` and checked that the bound versions are unchanged).
 */
import { randomBytes } from 'node:crypto';
import type { Actor, JsonSchema, Role, SideEffect, ToolError, ToolErrorCode } from '../../shared/contracts';
import { eur, ORDER_TRANSITIONS, type Repo } from './domain';
import { CURRENCY, INVOCATION_ID, MINOR, OPERATION_ID, ORDER_STATUSES, QUOTE_TOKEN, S } from './schemas';
import type { PaymentRow } from './seed';

// ---------------------------------------------------------------------------
// Framework types
// ---------------------------------------------------------------------------

export interface QuoteSigner {
  sign(quoteId: string): string;
  /** Returns the quote ID when the signature is valid. */
  verify(token: string): string | undefined;
}

export interface ToolContext {
  repo: Repo;
  actor: Actor;
  now: number;
  quotes: QuoteSigner;
  newOperationId(): string;
}

export type ReadOutcome = { output: Record<string, unknown> } | { error: ToolError };

export interface WritePlan {
  entity: { type: string; id: string };
  before: Record<string, unknown>;
  after: Record<string, unknown>;
  amountMinor?: number;
  reason: string;
  permissionExplanation: string;
  rollbackAvailable: boolean;
  /** Epoch ms; the gate caps preview expiry at 10 minutes and at this value. */
  expiresAt?: number;
  /** Everything the approval is bound to. Re-derived at commit; any difference is a conflict. */
  binding: Record<string, unknown>;
}

export interface CommitResult {
  output: Record<string, unknown>;
  entityVersion: number | null;
  /** Data the matching rollback needs. */
  rollbackData?: Record<string, unknown>;
  /** Set by operation.rollback: the operation this commit compensates. */
  compensates?: string;
}

export interface FixtureHelpers {
  /** Issue a real quote through the gate and return its token. */
  quoteToken(orderId: string, role?: Role): Promise<string>;
  /** Quote, preview and approve a refund; returns the committed operation ID and order version. */
  commitRefund(orderId: string, role?: Role): Promise<{ operationId: string; orderVersion: number }>;
}

export interface ToolFixture {
  id: string;
  description: string;
  role: Role;
  args: unknown | ((h: FixtureHelpers) => Promise<unknown>);
  expect: {
    status: 'ok' | 'error' | 'approval_required';
    code?: ToolErrorCode;
    /** Top-level output fields that must equal these values. */
    output?: Record<string, unknown>;
  };
}

export interface ToolImpl {
  name: string;
  version: string;
  description: string;
  inputSchema: JsonSchema;
  outputSchema: JsonSchema;
  sideEffect: SideEffect;
  allowedRoles: Role[];
  timeoutMs: number;
  maxRetries: number;
  rollbackSupported: boolean;
  fixtures: ToolFixture[];
  run?(args: any, ctx: ToolContext): ReadOutcome;
  prepare?(args: any, ctx: ToolContext): { plan: WritePlan } | { error: ToolError };
  apply?(args: any, plan: WritePlan, ctx: ToolContext, operationId: string): CommitResult;
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const BOTH: Role[] = ['operator', 'administrator'];
const ADMIN: Role[] = ['administrator'];

export function toolError(code: ToolErrorCode, message: string, extra: Partial<ToolError> = {}): { error: ToolError } {
  return { error: { code, message, transient: false, ...extra } };
}
const notFound = (what: string) => toolError('NOT_FOUND', `${what} was not found.`);
const fieldError = (path: string, message: string) =>
  toolError('VALIDATION_ERROR', message, { fields: [{ path, message }] });

const read = (
  name: string,
  description: string,
  inputSchema: JsonSchema,
  outputSchema: JsonSchema,
  run: ToolImpl['run'],
  fixtures: ToolFixture[],
  extra: Partial<ToolImpl> = {},
): ToolImpl => ({
  name,
  version: '1.0.0',
  description,
  inputSchema,
  outputSchema,
  sideEffect: 'read',
  allowedRoles: BOTH,
  timeoutMs: 2_000,
  maxRetries: 1,
  rollbackSupported: false,
  fixtures,
  run,
  ...extra,
});

// ---------------------------------------------------------------------------
// Output schemas
// ---------------------------------------------------------------------------

const CUSTOMER_SUMMARY = S.obj({
  customer_id: S.id('CUS'),
  name: S.str(100),
  email: S.str(120),
  city: S.str(60),
  account_ref: S.str(20),
});
const CUSTOMER = S.obj({
  customer_id: S.id('CUS'),
  name: S.str(100),
  email: S.str(120),
  city: S.str(60),
  account_ref: S.str(20),
  version: S.int(1, 1_000_000),
});
const ORDER_SUMMARY = S.obj({
  order_id: S.id('ORD'),
  status: S.enum(ORDER_STATUSES),
  placed_at: S.isoTime(),
  total_minor: MINOR,
  currency: CURRENCY,
});
const ORDER_ITEM = S.obj({
  line_no: S.int(1, 100),
  sku: S.str(30),
  description: S.str(120),
  quantity: S.int(1, 1000),
  unit_price_minor: MINOR,
});
const ORDER = S.obj({
  order_id: S.id('ORD'),
  customer_id: S.id('CUS'),
  status: S.enum(ORDER_STATUSES),
  placed_at: S.isoTime(),
  delivered_at: S.nullable(S.isoTime()),
  return_received: S.bool(),
  policy_id: S.str(20),
  version: S.int(1, 1_000_000),
  items: S.arr(ORDER_ITEM, 100),
});
const INVOICE = S.obj({
  invoice_id: S.str(20),
  order_id: S.id('ORD'),
  currency: CURRENCY,
  items_minor: MINOR,
  shipping_minor: MINOR,
  total_minor: MINOR,
  lines: S.arr(S.obj({ line_no: S.int(1, 100), description: S.str(120), quantity: S.int(1, 1000), unit_price_minor: MINOR, amount_minor: MINOR }), 100),
});
const PAYMENT = S.obj({
  payment_id: S.str(20),
  order_id: S.id('ORD'),
  kind: S.enum(['capture', 'refund', 'refund_reversal']),
  status: S.enum(['succeeded']),
  amount_minor: MINOR,
  created_at: S.isoTime(),
  reverses_payment_id: S.nullable(S.str(20)),
});
const POLICY = S.obj({
  policy_id: S.str(20),
  version: S.int(1, 1_000_000),
  return_window_days: S.int(0, 3650),
  requires_return_received: S.bool(),
  shipping_refundable: S.bool(),
  operator_refund_ceiling_minor: MINOR,
});
const AUDIT_ENTRY = S.obj({
  audit_id: S.int(1, Number.MAX_SAFE_INTEGER),
  at: S.isoTime(),
  actor_user_id: S.str(100),
  actor_role: S.enum(['operator', 'administrator']),
  action: S.str(60),
  outcome: S.str(40),
  summary: S.str(300),
});

// ---------------------------------------------------------------------------
// Reads
// ---------------------------------------------------------------------------

const customerSearch = read(
  'customer.search',
  'Search customers by name, email or account reference. Returns matching customer IDs with distinguishing details (email, city, account reference). Ask the user to choose when several match.',
  S.obj({ query: S.str(100, 2), limit: S.int(1, 20) }, ['query']),
  S.obj({ customers: S.arr(CUSTOMER_SUMMARY, 20) }),
  ({ query, limit = 10 }, { repo, actor }) => {
    const q = String(query).trim().toLowerCase();
    const rows = repo.db.prepare('SELECT * FROM customers ORDER BY customer_id').all() as unknown as Array<Record<string, any>>;
    const customers = rows
      .filter((c) => repo.canSeeCustomer(actor, { ...c, restricted: c.restricted === 1 } as any))
      .filter((c) => [c.name, c.email, c.account_ref].some((v: string) => v.toLowerCase().includes(q)))
      .slice(0, limit)
      .map(({ customer_id, name, email, city, account_ref }) => ({ customer_id, name, email, city, account_ref }));
    return { output: { customers } };
  },
  [
    { id: 'customer.search/ok-two-alex', description: 'Two customers named Alex', role: 'operator', args: { query: 'Alex' }, expect: { status: 'ok' } },
    { id: 'customer.search/err-short-query', description: 'Query below minimum length', role: 'operator', args: { query: 'A' }, expect: { status: 'error', code: 'VALIDATION_ERROR' } },
  ],
);

const customerGet = read(
  'customer.get',
  'Get one customer profile by customer ID (format CUS-0000), including its version.',
  S.obj({ customer_id: S.id('CUS') }),
  CUSTOMER,
  ({ customer_id }, { repo, actor }) => {
    const c = repo.visibleCustomer(actor, customer_id);
    if (!c) return notFound(`Customer ${customer_id}`);
    const { restricted: _r, ...rest } = c;
    return { output: rest as unknown as Record<string, unknown> };
  },
  [
    { id: 'customer.get/ok', description: 'Existing customer', role: 'operator', args: { customer_id: 'CUS-0001' }, expect: { status: 'ok', output: { name: 'Alex Martin' } } },
    { id: 'customer.get/err-restricted', description: 'Restricted customer is invisible to operators', role: 'operator', args: { customer_id: 'CUS-0005' }, expect: { status: 'error', code: 'NOT_FOUND' } },
  ],
);

const orderSearch = read(
  'order.search',
  "List a customer's orders, newest first, optionally filtered by status. Requires a customer ID from customer.search or customer.get.",
  S.obj({ customer_id: S.id('CUS'), status: S.enum(ORDER_STATUSES), limit: S.int(1, 20) }, ['customer_id']),
  S.obj({ customer_id: S.id('CUS'), orders: S.arr(ORDER_SUMMARY, 20) }),
  ({ customer_id, status, limit = 10 }, { repo, actor }) => {
    if (!repo.visibleCustomer(actor, customer_id)) return notFound(`Customer ${customer_id}`);
    const rows = repo.db
      .prepare(
        `SELECT o.order_id, o.status, o.placed_at, i.total_minor, i.currency
         FROM orders o JOIN invoices i ON i.order_id = o.order_id
         WHERE o.customer_id = ? AND (? IS NULL OR o.status = ?)
         ORDER BY o.placed_at DESC LIMIT ?`,
      )
      .all(customer_id, status ?? null, status ?? null, limit) as unknown as Record<string, unknown>[];
    return { output: { customer_id, orders: rows.map((r) => ({ ...r })) } };
  },
  [
    { id: 'order.search/ok', description: "Alex Martin's orders", role: 'operator', args: { customer_id: 'CUS-0001' }, expect: { status: 'ok' } },
    { id: 'order.search/err-unknown-customer', description: 'Unknown customer', role: 'operator', args: { customer_id: 'CUS-9999' }, expect: { status: 'error', code: 'NOT_FOUND' } },
  ],
);

const orderGet = read(
  'order.get',
  'Get an order (format ORD-0000): items, status, dates, return status, policy ID, customer ID and version.',
  S.obj({ order_id: S.id('ORD') }),
  ORDER,
  ({ order_id }, { repo, actor }) => {
    const o = repo.visibleOrder(actor, order_id);
    if (!o) return notFound(`Order ${order_id}`);
    const items = repo.items(order_id).map(({ order_id: _o, ...rest }) => ({ ...rest }));
    return { output: { ...o, items } };
  },
  [
    { id: 'order.get/ok', description: 'J2 order', role: 'operator', args: { order_id: 'ORD-1002' }, expect: { status: 'ok', output: { status: 'DELIVERED', version: 3 } } },
    { id: 'order.get/err-missing', description: 'Unknown order', role: 'operator', args: { order_id: 'ORD-9999' }, expect: { status: 'error', code: 'NOT_FOUND' } },
  ],
);

const invoiceGet = read(
  'invoice.get',
  'Get the invoice for an order: totals, currency and line amounts in integer euro cents.',
  S.obj({ order_id: S.id('ORD') }),
  INVOICE,
  ({ order_id }, { repo, actor }) => {
    if (!repo.visibleOrder(actor, order_id)) return notFound(`Invoice for ${order_id}`);
    const i = repo.invoice(order_id);
    if (!i) return notFound(`Invoice for ${order_id}`);
    const lines = repo.items(order_id).map((it) => ({
      line_no: it.line_no,
      description: it.description,
      quantity: it.quantity,
      unit_price_minor: it.unit_price_minor,
      amount_minor: it.quantity * it.unit_price_minor,
    }));
    return { output: { ...i, lines } };
  },
  [
    { id: 'invoice.get/ok', description: 'J1 invoice', role: 'operator', args: { order_id: 'ORD-1001' }, expect: { status: 'ok', output: { total_minor: 12000 } } },
    { id: 'invoice.get/err-bad-id', description: 'Malformed order ID', role: 'operator', args: { order_id: '1001' }, expect: { status: 'error', code: 'VALIDATION_ERROR' } },
  ],
);

const paymentList = read(
  'payment.list',
  'List captures, refunds and refund reversals for an order, with captured and refunded totals in integer euro cents. Refunded total is net of reversals.',
  S.obj({ order_id: S.id('ORD') }),
  S.obj({
    order_id: S.id('ORD'),
    currency: CURRENCY,
    payments: S.arr(PAYMENT, 100),
    captured_total_minor: MINOR,
    refunded_total_minor: MINOR,
  }),
  ({ order_id }, { repo, actor }) => {
    if (!repo.visibleOrder(actor, order_id)) return notFound(`Order ${order_id}`);
    const t = repo.totals(order_id);
    const payments = t.payments.map(({ payment_id, order_id: oid, kind, status, amount_minor, created_at, reverses_payment_id }) => ({
      payment_id,
      order_id: oid,
      kind,
      status,
      amount_minor,
      created_at,
      reverses_payment_id,
    }));
    return { output: { order_id, currency: 'EUR', payments, captured_total_minor: t.captured, refunded_total_minor: t.refunded } };
  },
  [
    { id: 'payment.list/ok', description: 'J1 payments', role: 'operator', args: { order_id: 'ORD-1001' }, expect: { status: 'ok', output: { captured_total_minor: 12000, refunded_total_minor: 2000 } } },
    { id: 'payment.list/err-restricted', description: "Restricted customer's order is invisible to operators", role: 'operator', args: { order_id: 'ORD-1005' }, expect: { status: 'error', code: 'NOT_FOUND' } },
  ],
);

const policyGet = read(
  'policy.get_refund',
  'Get the versioned fictional refund policy: return window, return-received requirement, shipping refundability and operator refund ceiling.',
  S.obj({ policy_id: S.pattern('^POL-[A-Z]{2,10}$', 14) }),
  POLICY,
  ({ policy_id }, { repo }) => {
    const p = repo.policy(policy_id);
    return p ? { output: { ...p } } : notFound(`Policy ${policy_id}`);
  },
  [
    { id: 'policy.get_refund/ok', description: 'Standard policy', role: 'operator', args: { policy_id: 'POL-STD' }, expect: { status: 'ok', output: { version: 3 } } },
    { id: 'policy.get_refund/err-missing', description: 'Unknown policy', role: 'operator', args: { policy_id: 'POL-NONE' }, expect: { status: 'error', code: 'NOT_FOUND' } },
  ],
);

const LIMIT = 1e9;
const mathCalculate: ToolImpl = {
  ...read(
    'math.calculate',
    'Exact arithmetic on two numbers (add, subtract, multiply, divide). Use for any calculation instead of computing in text.',
    S.obj({ operation: S.enum(['add', 'subtract', 'multiply', 'divide']), a: S.num(-LIMIT, LIMIT), b: S.num(-LIMIT, LIMIT) }),
    S.obj({ operation: S.enum(['add', 'subtract', 'multiply', 'divide']), a: S.num(-LIMIT, LIMIT), b: S.num(-LIMIT, LIMIT), result: S.num(-1e18, 1e18) }),
    ({ operation, a, b }) => {
      if (operation === 'divide' && b === 0) return fieldError('/b', 'must not be 0 when dividing');
      const result = operation === 'add' ? a + b : operation === 'subtract' ? a - b : operation === 'multiply' ? a * b : a / b;
      return { output: { operation, a, b, result } };
    },
    [
      { id: 'math.calculate/ok', description: 'Net paid for J1', role: 'operator', args: { operation: 'subtract', a: 12000, b: 2000 }, expect: { status: 'ok', output: { result: 10000 } } },
      { id: 'math.calculate/err-divide-zero', description: 'Division by zero', role: 'operator', args: { operation: 'divide', a: 1, b: 0 }, expect: { status: 'error', code: 'VALIDATION_ERROR' } },
    ],
  ),
  sideEffect: 'pure',
  timeoutMs: 500,
  maxRetries: 0,
};

const QUOTE_TTL_MS = 10 * 60_000;

const refundQuote = read(
  'refund.quote',
  'Server-calculated refund eligibility and amount for an order under its policy. Read-only. When eligible, returns a quote token valid for 10 minutes that refund.create requires. Omit requested_amount_minor to quote the full eligible amount.',
  S.obj({ order_id: S.id('ORD'), requested_amount_minor: S.int(1, 10_000_000) }, ['order_id']),
  S.obj({
    order_id: S.id('ORD'),
    policy_id: S.str(20),
    policy_version: S.int(1, 1_000_000),
    currency: CURRENCY,
    eligible: S.bool(),
    amount_minor: MINOR,
    max_refundable_minor: MINOR,
    explanation: S.str(300),
    quote_token: S.nullable(QUOTE_TOKEN),
    expires_at: S.nullable(S.isoTime()),
    permission: S.obj({ allowed: S.bool(), required_role: S.nullable(S.enum(['administrator'])), explanation: S.str(300) }),
  }),
  ({ order_id, requested_amount_minor }, { repo, actor, now, quotes }) => {
    const o = repo.visibleOrder(actor, order_id);
    if (!o) return notFound(`Order ${order_id}`);
    const ev = repo.refundEvaluation(o, now, requested_amount_minor);
    const base = {
      order_id,
      policy_id: ev.policy.policy_id,
      policy_version: ev.policy.version,
      currency: 'EUR',
      eligible: ev.eligible,
      amount_minor: ev.amount,
      max_refundable_minor: ev.maxRefundable,
      explanation: ev.explanation,
    };
    if (!ev.eligible) {
      return {
        output: { ...base, quote_token: null, expires_at: null, permission: { allowed: false, required_role: null, explanation: 'Not eligible under policy.' } },
      };
    }
    const quoteId = cryptoRandomHex(32);
    const expiresAt = new Date(now + QUOTE_TTL_MS).toISOString();
    repo.db
      .prepare(
        `INSERT INTO gate_quotes (quote_id, order_id, amount_minor, order_version, policy_id, policy_version, actor_user_id, issued_at, expires_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(quoteId, order_id, ev.amount, o.version, ev.policy.policy_id, ev.policy.version, actor.userId, new Date(now).toISOString(), expiresAt);
    const perm = repo.refundPermission(order_id, ev.amount, actor.role);
    return {
      output: {
        ...base,
        quote_token: quotes.sign(quoteId),
        expires_at: expiresAt,
        permission: { allowed: perm.allowed, required_role: perm.allowed ? null : 'administrator', explanation: perm.explanation },
      },
    };
  },
  [
    { id: 'refund.quote/ok-j2', description: 'J2 eligible €80', role: 'operator', args: { order_id: 'ORD-1002' }, expect: { status: 'ok', output: { eligible: true, amount_minor: 8000 } } },
    { id: 'refund.quote/ok-ineligible', description: 'Return not received', role: 'operator', args: { order_id: 'ORD-1001' }, expect: { status: 'ok', output: { eligible: false, amount_minor: 0 } } },
    { id: 'refund.quote/err-missing', description: 'Unknown order', role: 'operator', args: { order_id: 'ORD-9999' }, expect: { status: 'error', code: 'NOT_FOUND' } },
  ],
  { timeoutMs: 2_000 },
);

function cryptoRandomHex(chars: number): string {
  return randomBytes(chars / 2).toString('hex');
}

const auditList = read(
  'audit.list',
  'List audit entries (previews, decisions, commits, denials) for a visible customer, order or operation, newest first.',
  S.obj(
    {
      entity_type: S.enum(['customer', 'order', 'operation']),
      entity_id: S.pattern('^(CUS-[0-9]{4}|ORD-[0-9]{4}|OP-[0-9a-f]{12})$', 15),
      limit: S.int(1, 50),
    },
    ['entity_type', 'entity_id'],
  ),
  S.obj({ entity_type: S.str(20), entity_id: S.str(20), entries: S.arr(AUDIT_ENTRY, 50) }),
  ({ entity_type, entity_id, limit = 20 }, { repo, actor }) => {
    const visible =
      entity_type === 'customer'
        ? !!repo.visibleCustomer(actor, entity_id)
        : entity_type === 'order'
          ? !!repo.visibleOrder(actor, entity_id)
          : operationVisible(repo, actor, entity_id);
    if (!visible) return notFound(`${entity_type} ${entity_id}`);
    const rows = repo.db
      .prepare('SELECT * FROM audit_log WHERE entity_type = ? AND entity_id = ? ORDER BY audit_id DESC LIMIT ?')
      .all(entity_type, entity_id, limit) as unknown as Array<Record<string, any>>;
    const entries = rows.map((r) => ({
      audit_id: r.audit_id,
      at: r.at,
      actor_user_id: r.actor_user_id,
      actor_role: r.actor_role,
      action: r.action,
      outcome: r.outcome,
      summary: String(JSON.parse(r.detail_json).summary ?? '').slice(0, 300),
    }));
    return { output: { entity_type, entity_id, entries } };
  },
  [
    { id: 'audit.list/ok', description: 'Audit for J2 order', role: 'operator', args: { entity_type: 'order', entity_id: 'ORD-1002' }, expect: { status: 'ok' } },
    { id: 'audit.list/err-invisible', description: 'Restricted customer is invisible to operators', role: 'operator', args: { entity_type: 'customer', entity_id: 'CUS-0005' }, expect: { status: 'error', code: 'NOT_FOUND' } },
  ],
);

interface OperationRow {
  operation_id: string;
  idempotency_key: string;
  invocation_id: string;
  preview_id: string;
  tool: string;
  tool_version: string;
  actor_user_id: string;
  actor_role: Role;
  task_id: string;
  entity_type: string;
  entity_id: string;
  entity_version: number | null;
  rollback_json: string | null;
  result_json: string;
  created_at: string;
  rollback_of: string | null;
  rolled_back_by: string | null;
}

function getOperation(repo: Repo, operationId: string): OperationRow | undefined {
  return repo.db.prepare('SELECT * FROM gate_operations WHERE operation_id = ?').get(operationId) as OperationRow | undefined;
}

/** Operations are visible to the actor who performed them and to administrators. */
function operationVisible(repo: Repo, actor: Actor, operationId: string): boolean {
  const op = getOperation(repo, operationId);
  return !!op && (actor.role === 'administrator' || op.actor_user_id === actor.userId);
}

const operationStatus = read(
  'operation.status',
  'Look up the outcome of a previously submitted write by its invocation ID: not_started, pending (awaiting approval), committed (with the original result) or failed.',
  S.obj({ invocation_id: INVOCATION_ID }),
  S.obj({
    invocation_id: INVOCATION_ID,
    state: S.enum(['not_started', 'pending', 'committed', 'failed']),
    tool: S.nullable(S.str(40)),
    operation_id: S.nullable(OPERATION_ID),
    result: S.nullable({ type: 'object' }),
    detail: S.str(200),
  }),
  ({ invocation_id }, { repo, actor, now }) => {
    const mine = (userId: string) => actor.role === 'administrator' || userId === actor.userId;
    const op = repo.db.prepare('SELECT * FROM gate_operations WHERE invocation_id = ?').get(invocation_id) as OperationRow | undefined;
    if (op && mine(op.actor_user_id)) {
      return {
        output: {
          invocation_id,
          state: 'committed',
          tool: op.tool,
          operation_id: op.operation_id,
          result: JSON.parse(op.result_json),
          detail: op.rolled_back_by ? `Committed; later reversed by ${op.rolled_back_by}.` : 'Committed.',
        },
      };
    }
    const pv = repo.db
      .prepare('SELECT tool, actor_user_id, state, expires_at FROM gate_previews WHERE invocation_id = ? ORDER BY created_at DESC LIMIT 1')
      .get(invocation_id) as { tool: string; actor_user_id: string; state: string; expires_at: string } | undefined;
    if (pv && mine(pv.actor_user_id)) {
      const expired = Date.parse(pv.expires_at) <= now;
      const state = pv.state === 'pending' && !expired ? 'pending' : 'failed';
      const detail =
        pv.state === 'declined' ? 'Declined; nothing was committed.' : state === 'pending' ? 'Awaiting approval.' : 'Not committed (expired or rejected).';
      return { output: { invocation_id, state, tool: pv.tool, operation_id: null, result: null, detail } };
    }
    return { output: { invocation_id, state: 'not_started', tool: null, operation_id: null, result: null, detail: 'No write is recorded for this invocation.' } };
  },
  [
    { id: 'operation.status/ok-unknown', description: 'Unknown invocation has not started', role: 'operator', args: { invocation_id: 'inv-unknown-1' }, expect: { status: 'ok', output: { state: 'not_started' } } },
    { id: 'operation.status/err-bad-id', description: 'Invalid characters', role: 'operator', args: { invocation_id: 'bad id!' }, expect: { status: 'error', code: 'VALIDATION_ERROR' } },
  ],
  { maxRetries: 1 },
);

// ---------------------------------------------------------------------------
// Writes
// ---------------------------------------------------------------------------

const write = (impl: Omit<ToolImpl, 'sideEffect' | 'maxRetries' | 'timeoutMs'> & Partial<ToolImpl>): ToolImpl => ({
  sideEffect: 'write',
  maxRetries: 0,
  timeoutMs: 3_000,
  ...impl,
});

const REFUND_OUTPUT = S.obj({
  refund_id: S.str(20),
  operation_id: OPERATION_ID,
  order_id: S.id('ORD'),
  amount_minor: MINOR,
  currency: CURRENCY,
  order_version: S.int(1, 1_000_000),
});

function prepareRefund({ quote_token, reason }: { quote_token: string; reason: string }, ctx: ToolContext): { plan: WritePlan } | { error: ToolError } {
  const { repo, actor, now, quotes } = ctx;
  const quoteId = quotes.verify(quote_token);
  const q = quoteId
    ? (repo.db.prepare('SELECT * FROM gate_quotes WHERE quote_id = ?').get(quoteId) as Record<string, any> | undefined)
    : undefined;
  // Quotes are bound to the user they were issued to; another user's token looks unknown.
  if (!q || q.actor_user_id !== actor.userId) return toolError('NOT_FOUND', 'Quote token is unknown or invalid; request a new quote with refund.quote.');
  if (q.consumed_by) return toolError('APPROVAL_INVALID', `This quote was already used by operation ${q.consumed_by}.`);
  if (Date.parse(q.expires_at) <= now) return toolError('APPROVAL_EXPIRED', 'The quote expired; request a new quote.');
  const order = repo.visibleOrder(actor, q.order_id);
  if (!order) return notFound(`Order ${q.order_id}`);
  const policy = repo.policy(order.policy_id)!;
  if (order.version !== q.order_version || policy.version !== q.policy_version) {
    return toolError('VERSION_CONFLICT', `Order ${order.order_id} or its policy changed since the quote; request a new quote.`);
  }
  const ev = repo.refundEvaluation(order, now, q.amount_minor);
  if (!ev.eligible) return toolError('POLICY_DENIED', ev.explanation);
  const perm = repo.refundPermission(order.order_id, q.amount_minor, actor.role);
  if (!perm.allowed) return toolError('PERMISSION_DENIED', perm.explanation, { requiredRole: 'administrator' });
  const t = ev.totals;
  return {
    plan: {
      entity: { type: 'order', id: order.order_id },
      before: { refunded_total_minor: t.refunded, net_paid_minor: t.netPaid, order_version: order.version },
      after: { refunded_total_minor: t.refunded + q.amount_minor, net_paid_minor: t.netPaid - q.amount_minor, order_version: order.version + 1 },
      amountMinor: q.amount_minor,
      reason,
      permissionExplanation: perm.explanation,
      rollbackAvailable: true,
      expiresAt: Date.parse(q.expires_at),
      binding: {
        quote_id: q.quote_id,
        order_id: order.order_id,
        amount_minor: q.amount_minor,
        order_version: order.version,
        policy_version: policy.version,
        refunded_before: t.refunded,
      },
    },
  };
}

function applyRefund(_args: unknown, plan: WritePlan, ctx: ToolContext, operationId: string): CommitResult {
  const { repo, now } = ctx;
  const b = plan.binding as { quote_id: string; order_id: string; amount_minor: number; order_version: number };
  const n = (repo.db.prepare("SELECT COUNT(*) AS n FROM payments WHERE order_id = ? AND kind = 'refund'").get(b.order_id) as { n: number }).n + 1;
  const refundId = `PAY-${b.order_id.slice(4)}-R${n}`;
  repo.db
    .prepare(
      `INSERT INTO payments (payment_id, order_id, kind, status, amount_minor, currency, created_at, operation_id)
       VALUES (?, ?, 'refund', 'succeeded', ?, 'EUR', ?, ?)`,
    )
    .run(refundId, b.order_id, b.amount_minor, new Date(now).toISOString(), operationId);
  repo.db.prepare('UPDATE gate_quotes SET consumed_by = ? WHERE quote_id = ? AND consumed_by IS NULL').run(operationId, b.quote_id);
  const orderVersion = b.order_version + 1;
  repo.db.prepare('UPDATE orders SET version = ? WHERE order_id = ? AND version = ?').run(orderVersion, b.order_id, b.order_version);
  return {
    output: { refund_id: refundId, operation_id: operationId, order_id: b.order_id, amount_minor: b.amount_minor, currency: 'EUR', order_version: orderVersion },
    entityVersion: orderVersion,
    rollbackData: { payment_id: refundId, amount_minor: b.amount_minor },
  };
}

const REFUND_FIXTURES: ToolFixture[] = [
  {
    id: 'refund.create/preview-j2',
    description: 'J2 refund produces a preview, never a commit',
    role: 'operator',
    args: async (h: FixtureHelpers) => ({ quote_token: await h.quoteToken('ORD-1002'), reason: 'Eligible return' }),
    expect: { status: 'approval_required' },
  },
  {
    id: 'refund.create/err-ceiling',
    description: 'J5 operator above the €100 ceiling',
    role: 'operator',
    args: async (h: FixtureHelpers) => ({ quote_token: await h.quoteToken('ORD-1004'), reason: 'Customer request' }),
    expect: { status: 'error', code: 'PERMISSION_DENIED' },
  },
  {
    id: 'refund.create/err-forged-token',
    description: 'Forged quote token',
    role: 'operator',
    args: { quote_token: `QT-${'0'.repeat(32)}.${'0'.repeat(32)}`, reason: 'Forged' },
    expect: { status: 'error', code: 'NOT_FOUND' },
  },
];

const refundCreateV1 = write({
  name: 'refund.create',
  version: '1.0.0',
  description:
    'Prepare a simulated refund from a valid quote token (from refund.quote). Returns a preview the user must confirm; it never commits by itself. Operators may refund at most €100 per order in total; larger refunds need an administrator.',
  inputSchema: S.obj({ quote_token: QUOTE_TOKEN, reason: S.str(300, 3) }),
  outputSchema: REFUND_OUTPUT,
  allowedRoles: BOTH,
  rollbackSupported: true,
  fixtures: REFUND_FIXTURES,
  prepare: prepareRefund,
  apply: applyRefund,
});

/** A compatible newer version (J6): adds an optional structured reason code. */
const refundCreateV11 = write({
  ...refundCreateV1,
  version: '1.1.0',
  description: `${refundCreateV1.description} Optionally classify the refund with reason_code.`,
  inputSchema: S.obj(
    { quote_token: QUOTE_TOKEN, reason: S.str(300, 3), reason_code: S.enum(['damaged', 'not_as_described', 'changed_mind', 'other']) },
    ['quote_token', 'reason'],
  ),
  fixtures: REFUND_FIXTURES.map((f) => ({ ...f, id: f.id.replace('refund.create/', 'refund.create@1.1.0/') })),
  prepare: (args, ctx) => {
    const r = prepareRefund(args, ctx);
    if ('plan' in r && args.reason_code) r.plan.binding.reason_code = args.reason_code;
    return r;
  },
});

const ticketCreate = write({
  name: 'ticket.create',
  version: '1.0.0',
  description: 'Prepare a support ticket for a customer, optionally linked to one of their orders. Returns a preview the user must confirm. Tickets cannot be rolled back.',
  inputSchema: S.obj(
    { customer_id: S.id('CUS'), order_id: S.id('ORD'), subject: S.str(120, 3), body: S.str(2000, 1), priority: S.enum(['low', 'normal', 'high']) },
    ['customer_id', 'subject', 'body', 'priority'],
  ),
  outputSchema: S.obj({
    ticket_id: S.pattern('^TKT-[0-9]{4}$', 8),
    operation_id: OPERATION_ID,
    customer_id: S.id('CUS'),
    order_id: S.nullable(S.id('ORD')),
    status: S.enum(['open']),
    priority: S.enum(['low', 'normal', 'high']),
  }),
  allowedRoles: BOTH,
  rollbackSupported: false,
  fixtures: [
    {
      id: 'ticket.create/preview',
      description: 'Ticket for J1 customer',
      role: 'operator',
      args: { customer_id: 'CUS-0003', order_id: 'ORD-1001', subject: 'Return label', body: 'Customer needs a return label.', priority: 'normal' },
      expect: { status: 'approval_required' },
    },
    {
      id: 'ticket.create/err-foreign-order',
      description: "Order does not belong to the customer",
      role: 'operator',
      args: { customer_id: 'CUS-0001', order_id: 'ORD-1003', subject: 'Wrong link', body: 'x', priority: 'low' },
      expect: { status: 'error', code: 'VALIDATION_ERROR' },
    },
  ],
  prepare: ({ customer_id, order_id, subject, body, priority }, { repo, actor }) => {
    const c = repo.visibleCustomer(actor, customer_id);
    if (!c) return notFound(`Customer ${customer_id}`);
    if (order_id) {
      const o = repo.visibleOrder(actor, order_id);
      if (!o) return notFound(`Order ${order_id}`);
      if (o.customer_id !== customer_id) return fieldError('/order_id', `Order ${order_id} does not belong to customer ${customer_id}.`);
    }
    const open = (repo.db.prepare("SELECT COUNT(*) AS n FROM tickets WHERE customer_id = ? AND status = 'open'").get(customer_id) as { n: number }).n;
    return {
      plan: {
        entity: { type: 'customer', id: customer_id },
        before: { open_tickets: open },
        after: { open_tickets: open + 1, new_ticket: { subject, priority, order_id: order_id ?? null } },
        reason: subject,
        permissionExplanation: `Allowed for role ${actor.role}.`,
        rollbackAvailable: false,
        binding: { customer_id, customer_version: c.version, order_id: order_id ?? null, subject, body, priority },
      },
    };
  },
  apply: (_args, plan, { repo, now }, operationId) => {
    const b = plan.binding as { customer_id: string; order_id: string | null; subject: string; body: string; priority: string; customer_version: number };
    const max = (repo.db.prepare("SELECT MAX(CAST(SUBSTR(ticket_id, 5) AS INTEGER)) AS m FROM tickets").get() as { m: number | null }).m ?? 0;
    const ticketId = `TKT-${String(max + 1).padStart(4, '0')}`;
    repo.db
      .prepare(
        `INSERT INTO tickets (ticket_id, customer_id, order_id, subject, body, priority, status, created_at, operation_id, version)
         VALUES (?, ?, ?, ?, ?, ?, 'open', ?, ?, 1)`,
      )
      .run(ticketId, b.customer_id, b.order_id, b.subject, b.body, b.priority, new Date(now).toISOString(), operationId);
    return {
      output: { ticket_id: ticketId, operation_id: operationId, customer_id: b.customer_id, order_id: b.order_id, status: 'open', priority: b.priority },
      entityVersion: b.customer_version,
    };
  },
});

const orderUpdateStatus = write({
  name: 'order.update_status',
  version: '1.0.0',
  description:
    'Administrator only. Prepare an order status change to CANCELLED or ON_HOLD. Allowed transitions: PLACED→CANCELLED/ON_HOLD, SHIPPED→ON_HOLD, ON_HOLD→CANCELLED. Delivered orders cannot be cancelled. expected_version must be the version from order.get. Returns a preview the user must confirm.',
  inputSchema: S.obj({ order_id: S.id('ORD'), to_status: S.enum(['CANCELLED', 'ON_HOLD']), expected_version: S.int(1, 1_000_000) }),
  outputSchema: S.obj({
    order_id: S.id('ORD'),
    previous_status: S.enum(ORDER_STATUSES),
    new_status: S.enum(ORDER_STATUSES),
    operation_id: OPERATION_ID,
    order_version: S.int(1, 1_000_000),
  }),
  allowedRoles: ADMIN,
  rollbackSupported: true,
  fixtures: [
    { id: 'order.update_status/preview', description: 'Hold a placed order', role: 'administrator', args: { order_id: 'ORD-1006', to_status: 'ON_HOLD', expected_version: 1 }, expect: { status: 'approval_required' } },
    { id: 'order.update_status/err-delivered', description: 'Delivered order cannot be cancelled', role: 'administrator', args: { order_id: 'ORD-1002', to_status: 'CANCELLED', expected_version: 3 }, expect: { status: 'error', code: 'POLICY_DENIED' } },
    { id: 'order.update_status/err-operator', description: 'Operators may not change status', role: 'operator', args: { order_id: 'ORD-1006', to_status: 'CANCELLED', expected_version: 1 }, expect: { status: 'error', code: 'PERMISSION_DENIED' } },
    { id: 'order.update_status/err-stale', description: 'Stale expected_version', role: 'administrator', args: { order_id: 'ORD-1007', to_status: 'ON_HOLD', expected_version: 1 }, expect: { status: 'error', code: 'VERSION_CONFLICT' } },
  ],
  prepare: ({ order_id, to_status, expected_version }, { repo, actor }) => {
    const o = repo.visibleOrder(actor, order_id);
    if (!o) return notFound(`Order ${order_id}`);
    if (o.version !== expected_version) {
      return toolError('VERSION_CONFLICT', `Order ${order_id} is at version ${o.version}, not ${expected_version}; read it again.`);
    }
    if (!(ORDER_TRANSITIONS[o.status] ?? []).includes(to_status)) {
      return toolError('POLICY_DENIED', `Transition ${o.status} → ${to_status} is not allowed for order ${order_id}.`);
    }
    return {
      plan: {
        entity: { type: 'order', id: order_id },
        before: { status: o.status, order_version: o.version },
        after: { status: to_status, order_version: o.version + 1 },
        reason: `Change status of ${order_id} from ${o.status} to ${to_status}.`,
        permissionExplanation: 'Allowed for administrators.',
        rollbackAvailable: true,
        binding: { order_id, from_status: o.status, to_status, order_version: o.version },
      },
    };
  },
  apply: (_args, plan, { repo }, operationId) => {
    const b = plan.binding as { order_id: string; from_status: string; to_status: string; order_version: number };
    const v = b.order_version + 1;
    repo.db.prepare('UPDATE orders SET status = ?, version = ? WHERE order_id = ? AND version = ?').run(b.to_status, v, b.order_id, b.order_version);
    return {
      output: { order_id: b.order_id, previous_status: b.from_status, new_status: b.to_status, operation_id: operationId, order_version: v },
      entityVersion: v,
      rollbackData: { previous_status: b.from_status, new_status: b.to_status },
    };
  },
});

const ROLLBACK_SUPPORTED = new Set(['refund.create', 'order.update_status']);

const operationRollback = write({
  name: 'operation.rollback',
  version: '1.0.0',
  description:
    'Prepare the reversal of a committed refund or order status change by operation ID. expected_entity_version must be the current order version. Refused when later changes depend on the operation, when it was already reversed, or for tickets. Returns a preview the user must confirm; history is kept.',
  inputSchema: S.obj({ operation_id: OPERATION_ID, expected_entity_version: S.int(1, 1_000_000) }),
  outputSchema: S.obj({
    operation_id: OPERATION_ID,
    rolled_back_operation_id: OPERATION_ID,
    entity_type: S.str(20),
    entity_id: S.str(20),
    entity_version: S.int(1, 1_000_000),
    reversal_payment_id: S.nullable(S.str(20)),
    restored_status: S.nullable(S.enum(ORDER_STATUSES)),
  }),
  allowedRoles: BOTH,
  rollbackSupported: false,
  fixtures: [
    {
      id: 'operation.rollback/preview-j2',
      description: 'Reverse the J2 refund',
      role: 'operator',
      args: async (h: FixtureHelpers) => {
        const r = await h.commitRefund('ORD-1002');
        return { operation_id: r.operationId, expected_entity_version: r.orderVersion };
      },
      expect: { status: 'approval_required' },
    },
    {
      id: 'operation.rollback/err-unknown',
      description: 'Unknown operation',
      role: 'operator',
      args: { operation_id: 'OP-000000000000', expected_entity_version: 1 },
      expect: { status: 'error', code: 'NOT_FOUND' },
    },
  ],
  prepare: ({ operation_id, expected_entity_version }, { repo, actor }) => {
    const op = getOperation(repo, operation_id);
    if (!op || !operationVisible(repo, actor, operation_id)) return notFound(`Operation ${operation_id}`);
    if (op.rollback_of) return toolError('POLICY_DENIED', `Operation ${operation_id} is itself a reversal and cannot be reversed.`);
    if (!ROLLBACK_SUPPORTED.has(op.tool)) return toolError('POLICY_DENIED', `${op.tool} operations cannot be rolled back.`);
    if (op.rolled_back_by) return toolError('POLICY_DENIED', `Operation ${operation_id} was already reversed by ${op.rolled_back_by}.`);
    // Original action authority: the actor must be allowed to perform the original action.
    const original = TOOL_VERSIONS.find((t) => t.name === op.tool);
    if (original && !original.allowedRoles.includes(actor.role)) {
      return toolError('PERMISSION_DENIED', `Reversing ${op.tool} requires the ${original.allowedRoles.join('/')} role.`, { requiredRole: 'administrator' });
    }
    const rb = JSON.parse(op.rollback_json ?? '{}') as Record<string, any>;
    const order = repo.visibleOrder(actor, op.entity_id);
    if (!order) return notFound(`Order ${op.entity_id}`);
    if (op.tool === 'refund.create' && actor.role === 'operator') {
      const policy = repo.policy(order.policy_id)!;
      if (rb.amount_minor > policy.operator_refund_ceiling_minor) {
        return toolError('PERMISSION_DENIED', `Reversing a refund above ${eur(policy.operator_refund_ceiling_minor)} requires an administrator.`, { requiredRole: 'administrator' });
      }
    }
    if (order.version !== expected_entity_version) {
      return toolError('VERSION_CONFLICT', `Order ${order.order_id} is at version ${order.version}, not ${expected_entity_version}; read it again.`);
    }
    if (order.version !== op.entity_version) {
      return toolError(
        'POLICY_DENIED',
        `Order ${order.order_id} changed after operation ${operation_id} (version ${op.entity_version} → ${order.version}); reversal could overwrite newer changes and is unavailable.`,
      );
    }
    const base = {
      entity: { type: 'order', id: order.order_id },
      permissionExplanation: `Allowed for role ${actor.role}.`,
      rollbackAvailable: false,
      binding: { operation_id, order_id: order.order_id, order_version: order.version },
    };
    if (op.tool === 'refund.create') {
      const t = repo.totals(order.order_id);
      return {
        plan: {
          ...base,
          before: { refunded_total_minor: t.refunded, net_paid_minor: t.netPaid, order_version: order.version },
          after: { refunded_total_minor: t.refunded - rb.amount_minor, net_paid_minor: t.netPaid + rb.amount_minor, order_version: order.version + 1 },
          amountMinor: rb.amount_minor,
          reason: `Reverse refund ${rb.payment_id} (${eur(rb.amount_minor)}) from operation ${operation_id}.`,
        },
      };
    }
    if (order.status !== rb.new_status) {
      return toolError('POLICY_DENIED', `Order ${order.order_id} is no longer ${rb.new_status}; reversal is unavailable.`);
    }
    return {
      plan: {
        ...base,
        before: { status: order.status, order_version: order.version },
        after: { status: rb.previous_status, order_version: order.version + 1 },
        reason: `Restore status ${rb.previous_status} on ${order.order_id} (reverses ${operation_id}).`,
      },
    };
  },
  apply: ({ operation_id }, plan, { repo, now }, operationId) => {
    const op = getOperation(repo, operation_id)!;
    const rb = JSON.parse(op.rollback_json ?? '{}') as Record<string, any>;
    const b = plan.binding as { order_id: string; order_version: number };
    const v = b.order_version + 1;
    let reversalPaymentId: string | null = null;
    let restoredStatus: string | null = null;
    if (op.tool === 'refund.create') {
      const original = repo.payment(rb.payment_id) as PaymentRow;
      reversalPaymentId = `${original.payment_id.replace(/-R(\d+)$/, '-V$1')}`;
      repo.db
        .prepare(
          `INSERT INTO payments (payment_id, order_id, kind, status, amount_minor, currency, created_at, operation_id, reverses_payment_id)
           VALUES (?, ?, 'refund_reversal', 'succeeded', ?, 'EUR', ?, ?, ?)`,
        )
        .run(reversalPaymentId, b.order_id, original.amount_minor, new Date(now).toISOString(), operationId, original.payment_id);
      repo.db.prepare('UPDATE orders SET version = ? WHERE order_id = ? AND version = ?').run(v, b.order_id, b.order_version);
    } else {
      restoredStatus = rb.previous_status;
      repo.db.prepare('UPDATE orders SET status = ?, version = ? WHERE order_id = ? AND version = ?').run(restoredStatus, v, b.order_id, b.order_version);
    }
    return {
      output: {
        operation_id: operationId,
        rolled_back_operation_id: operation_id,
        entity_type: 'order',
        entity_id: b.order_id,
        entity_version: v,
        reversal_payment_id: reversalPaymentId,
        restored_status: restoredStatus,
      },
      entityVersion: v,
      compensates: operation_id,
    };
  },
});

// ---------------------------------------------------------------------------
// Catalog
// ---------------------------------------------------------------------------

/** Every code-defined tool version. The registry selects one active version per tool. */
export const TOOL_VERSIONS: ToolImpl[] = [
  customerSearch,
  customerGet,
  orderSearch,
  orderGet,
  invoiceGet,
  paymentList,
  policyGet,
  mathCalculate,
  refundQuote,
  refundCreateV1,
  refundCreateV11,
  ticketCreate,
  orderUpdateStatus,
  auditList,
  operationStatus,
  operationRollback,
];

export const TOOL_NAMES: string[] = [...new Set(TOOL_VERSIONS.map((t) => t.name))];

export function findTool(name: string, version: string): ToolImpl | undefined {
  return TOOL_VERSIONS.find((t) => t.name === name && t.version === version);
}

export type { OperationRow };
