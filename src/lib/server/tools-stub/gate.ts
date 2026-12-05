/**
 * STUB execution gate — a stand-in so the agent runs end to end before Karthik's
 * registry, SQLite state and execution gate land. It implements the ExecutionGate
 * contract with in-memory state and 11 of the 15 tools. Replace, do not extend.
 */
import { createHash, randomUUID } from 'node:crypto';
import Ajv, { type ValidateFunction } from 'ajv';
import type {
  ActionPreview,
  Actor,
  JsonSchema,
  Role,
  ToolDefinition,
  ToolError,
  ToolInvocation,
  ToolResult,
} from '../../shared/contracts';
import type { InspectableGate } from '../../shared/gate';
import { FIXTURE_CLOCK, seedState, type BusinessState, type Payment } from './fixtures';

export type InjectedFailure = 'TIMEOUT' | 'TRANSIENT' | 'MALFORMED';

export interface FailureScheduleEntry {
  tool: string;
  /** 1-based dispatch attempt number for that tool. */
  attempt: number;
  kind: InjectedFailure;
}

export interface StubGateOptions {
  disabledTools?: string[];
  failures?: FailureScheduleEntry[];
  /** Simulate a commit whose response is lost after the write succeeds. */
  uncertainCommitAfterWrite?: boolean;
  now?: () => number;
}

const ID = (prefix: string) => ({ type: 'string', pattern: `^${prefix}-[0-9]{4}$` });
const obj = (properties: Record<string, unknown>, required: string[]): JsonSchema => ({
  type: 'object',
  properties,
  required,
  additionalProperties: false,
});
const BOTH: Role[] = ['operator', 'administrator'];

type Handler = (args: any, actor: Actor) => { output: unknown } | { error: ToolError } | { preview: ActionPreview };

interface StubTool {
  def: ToolDefinition;
  handler: Handler;
}

interface QuoteRecord {
  token: string;
  order_id: string;
  amount_minor: number;
  order_version: number;
  policy_version: number;
  expiresAt: number;
}
interface PreviewRecord {
  preview: ActionPreview;
  actorId: string;
  quoteToken: string;
  reason: string;
  consumed: boolean;
}
interface OperationRecord {
  invocationId: string;
  idempotencyKey: string;
  operationId: string;
  result: ToolResult;
}

export class StubExecutionGate implements InspectableGate {
  readonly registryVersion = 'stub-registry-0.1';
  private state: BusinessState = seedState();
  private readonly tools = new Map<string, StubTool>();
  private readonly validators = new Map<string, ValidateFunction>();
  private readonly attempts = new Map<string, number>();
  private readonly quotes = new Map<string, QuoteRecord>();
  private readonly previews = new Map<string, PreviewRecord>();
  private readonly opsByKey = new Map<string, OperationRecord>();
  private readonly opsByInvocation = new Map<string, OperationRecord>();
  private readonly disabled: Set<string>;
  private clockOffset = 0;
  /** Count of handler executions, to prove rejected calls never run a handler. */
  handlerExecutions = 0;

  constructor(private readonly opts: StubGateOptions = {}) {
    this.disabled = new Set(opts.disabledTools ?? []);
    const ajv = new Ajv({ allErrors: true, strict: true });
    for (const tool of this.buildTools()) {
      this.tools.set(tool.def.name, tool);
      this.validators.set(tool.def.name, ajv.compile(tool.def.inputSchema));
    }
  }

  /** Business clock: frozen fixture time plus any test advance. */
  now(): number {
    return (this.opts.now?.() ?? FIXTURE_CLOCK) + this.clockOffset;
  }
  advanceClock(ms: number): void {
    this.clockOffset += ms;
  }

  listTools(actor: Actor): ToolDefinition[] {
    return [...this.tools.values()]
      .map((t) => ({ ...t.def, enabled: !this.disabled.has(t.def.name) }))
      .filter((d) => d.enabled && d.allowedRoles.includes(actor.role));
  }

  async dispatch(inv: ToolInvocation): Promise<ToolResult> {
    const started = Date.now();
    const base = { invocationId: inv.envelope.invocationId, tool: inv.tool, durationMs: 0 };
    const fail = (error: ToolError, extra: Partial<ToolResult> = {}): ToolResult => ({
      ...base,
      ...extra,
      status: 'error',
      error,
      durationMs: Date.now() - started,
    });

    const tool = this.tools.get(inv.tool);
    if (!tool) return fail({ code: 'UNKNOWN_TOOL', message: `Tool "${inv.tool}" is not registered.`, transient: false });
    const toolVersion = tool.def.version;
    if (this.disabled.has(inv.tool)) {
      return fail({ code: 'TOOL_DISABLED', message: `Tool "${inv.tool}" is disabled.`, transient: false }, { toolVersion });
    }
    if (!tool.def.allowedRoles.includes(inv.envelope.actor.role)) {
      return fail(
        { code: 'PERMISSION_DENIED', message: `Role ${inv.envelope.actor.role} may not use ${inv.tool}.`, transient: false },
        { toolVersion },
      );
    }
    const validate = this.validators.get(inv.tool)!;
    if (!validate(inv.arguments)) {
      return fail(
        {
          code: 'VALIDATION_ERROR',
          message: 'Arguments do not match the tool input schema.',
          transient: false,
          fields: (validate.errors ?? []).map((e) => ({ path: e.instancePath || '/', message: e.message ?? 'invalid' })),
        },
        { toolVersion },
      );
    }
    const validatedArguments = structuredClone(inv.arguments);

    const attempt = (this.attempts.get(inv.tool) ?? 0) + 1;
    this.attempts.set(inv.tool, attempt);
    const injected = this.opts.failures?.find((f) => f.tool === inv.tool && f.attempt === attempt);
    if (injected?.kind === 'TIMEOUT' || injected?.kind === 'TRANSIENT') {
      return fail(
        { code: injected.kind, message: `Simulated ${injected.kind.toLowerCase()} from ${inv.tool}.`, transient: true },
        { toolVersion, validatedArguments },
      );
    }
    if (injected?.kind === 'MALFORMED') {
      return fail(
        { code: 'MALFORMED_OUTPUT', message: `${inv.tool} returned output that failed its schema.`, transient: false },
        { toolVersion, validatedArguments },
      );
    }

    this.handlerExecutions += 1;
    const out = tool.handler(validatedArguments, inv.envelope.actor);
    const done = { ...base, toolVersion, validatedArguments, durationMs: Date.now() - started };
    if ('error' in out) return { ...done, status: 'error', error: out.error };
    if ('preview' in out) return { ...done, status: 'approval_required', preview: out.preview };
    return { ...done, status: 'ok', output: out.output };
  }

  async decide(args: Parameters<InspectableGate['decide']>[0]): Promise<ToolResult> {
    const base = { invocationId: args.invocationId, tool: 'refund.create', toolVersion: '1.0.0', durationMs: 0 };
    const err = (code: ToolError['code'], message: string, extra: Partial<ToolError> = {}): ToolResult => ({
      ...base,
      status: 'error',
      error: { code, message, transient: false, ...extra },
    });

    const existing = this.opsByKey.get(args.idempotencyKey);
    if (existing) return structuredClone(existing.result);

    const rec = this.previews.get(args.previewId);
    if (!rec || rec.actorId !== args.actor.userId) return err('APPROVAL_INVALID', 'No matching preview for this user.');
    if (rec.consumed) return err('APPROVAL_INVALID', 'This preview was already decided.');
    if (Date.parse(rec.preview.expiresAt) <= this.now()) return err('APPROVAL_EXPIRED', 'The preview expired; request a new quote.');
    if (args.decision === 'decline') {
      rec.consumed = true;
      return { ...base, status: 'ok', output: { declined: true } };
    }

    // Re-check availability, authorization and versions immediately before commit.
    if (this.disabled.has('refund.create')) return err('TOOL_DISABLED', 'refund.create was disabled before commit.');
    const quote = this.quotes.get(rec.quoteToken);
    const order = this.state.orders.find((o) => o.order_id === quote?.order_id);
    if (!quote || !order) return err('APPROVAL_INVALID', 'Bound quote no longer exists.');
    if (order.version !== quote.order_version) {
      return err('VERSION_CONFLICT', 'The order changed since the preview; refresh and confirm again.');
    }
    const permission = this.refundPermission(quote.order_id, quote.amount_minor, args.actor.role);
    if (!permission.allowed) return err('PERMISSION_DENIED', permission.explanation, { requiredRole: 'administrator' });

    rec.consumed = true;
    const refundId = `PAY-${quote.order_id.slice(4)}-R${this.state.payments.filter((p) => p.order_id === quote.order_id && p.kind === 'refund').length + 1}`;
    this.state.payments.push({
      payment_id: refundId,
      order_id: quote.order_id,
      kind: 'refund',
      status: 'succeeded',
      amount_minor: quote.amount_minor,
      created_at: new Date(this.now()).toISOString(),
    });
    order.version += 1;
    const operationId = `OP-${randomUUID().slice(0, 8)}`;
    const result: ToolResult = {
      ...base,
      status: 'ok',
      operationId,
      output: {
        refund_id: refundId,
        operation_id: operationId,
        order_id: quote.order_id,
        amount_minor: quote.amount_minor,
        order_version: order.version,
      },
    };
    const op: OperationRecord = { invocationId: args.invocationId, idempotencyKey: args.idempotencyKey, operationId, result };
    this.opsByKey.set(args.idempotencyKey, op);
    this.opsByInvocation.set(args.invocationId, op);

    if (this.opts.uncertainCommitAfterWrite) {
      this.opts.uncertainCommitAfterWrite = false;
      return err('WRITE_UNCERTAIN', 'Commit response was lost; outcome unknown.', { transient: true });
    }
    return structuredClone(result);
  }

  snapshotState(): unknown {
    return structuredClone({
      orders: this.state.orders.map((o) => ({ order_id: o.order_id, status: o.status, version: o.version })),
      payments: this.state.payments,
    });
  }

  stateHash(): string {
    return createHash('sha256').update(JSON.stringify(this.snapshotState())).digest('hex');
  }

  // -------------------------------------------------------------------------

  private totals(orderId: string) {
    const ps = this.state.payments.filter((p) => p.order_id === orderId);
    const sum = (kind: Payment['kind']) => ps.filter((p) => p.kind === kind).reduce((a, p) => a + p.amount_minor, 0);
    return { payments: ps, captured: sum('capture'), refunded: sum('refund') };
  }

  private refundPermission(orderId: string, amount: number, role: Role) {
    const policy = this.state.policies[0]!;
    const cumulative = this.totals(orderId).refunded + amount;
    if (role === 'operator' && cumulative > policy.operator_refund_ceiling_minor) {
      return {
        allowed: false,
        requiredRole: 'administrator' as Role,
        explanation: `Refunds above €${policy.operator_refund_ceiling_minor / 100} per order (cumulative) require an administrator.`,
      };
    }
    return { allowed: true, explanation: `Allowed for role ${role}.` };
  }

  private buildTools(): StubTool[] {
    const def = (
      name: string,
      description: string,
      inputSchema: JsonSchema,
      sideEffect: ToolDefinition['sideEffect'] = 'read',
      extra: Partial<ToolDefinition> = {},
    ): ToolDefinition => ({
      name,
      version: '1.0.0',
      description,
      inputSchema,
      outputSchema: { type: 'object' },
      enabled: true,
      handlerId: `stub.${name}`,
      allowedRoles: BOTH,
      sideEffect,
      timeoutMs: 2_000,
      retry: { maxRetries: sideEffect === 'write' ? 0 : 1 },
      rollbackSupported: false,
      costUsd: 0,
      fixtureRefs: [],
      ...extra,
    });
    const notFound = (what: string): { error: ToolError } => ({
      error: { code: 'NOT_FOUND', message: `${what} was not found.`, transient: false },
    });
    const s = () => this.state;

    return [
      {
        def: def('customer.search', 'Search customers by name or email. Returns matching customer IDs with distinguishing details.', obj({ query: { type: 'string', minLength: 2, maxLength: 100 }, limit: { type: 'integer', minimum: 1, maximum: 20 } }, ['query'])),
        handler: ({ query, limit = 10 }) => {
          const q = String(query).toLowerCase();
          const customers = s()
            .customers.filter((c) => c.name.toLowerCase().includes(q) || c.email.includes(q))
            .slice(0, limit)
            .map(({ customer_id, name, email, city }) => ({ customer_id, name, email, city }));
          return { output: { customers } };
        },
      },
      {
        def: def('customer.get', 'Get one customer profile by ID.', obj({ customer_id: ID('CUS') }, ['customer_id'])),
        handler: ({ customer_id }) => {
          const c = s().customers.find((x) => x.customer_id === customer_id);
          return c ? { output: c } : notFound(`Customer ${customer_id}`);
        },
      },
      {
        def: def('order.search', "List a customer's orders, newest first.", obj({ customer_id: ID('CUS'), status: { enum: ['PLACED', 'SHIPPED', 'DELIVERED', 'CANCELLED', 'ON_HOLD'] }, limit: { type: 'integer', minimum: 1, maximum: 20 } }, ['customer_id'])),
        handler: ({ customer_id, status, limit = 10 }) => {
          const orders = s()
            .orders.filter((o) => o.customer_id === customer_id && (!status || o.status === status))
            .sort((a, b) => b.placed_at.localeCompare(a.placed_at))
            .slice(0, limit)
            .map(({ order_id, status: st, placed_at }) => ({ order_id, status: st, placed_at }));
          return { output: { customer_id, orders } };
        },
      },
      {
        def: def('order.get', 'Get order status, dates, policy ID, customer ID and version.', obj({ order_id: ID('ORD') }, ['order_id'])),
        handler: ({ order_id }) => {
          const o = s().orders.find((x) => x.order_id === order_id);
          return o ? { output: o } : notFound(`Order ${order_id}`);
        },
      },
      {
        def: def('invoice.get', 'Get invoice totals and line amounts (integer euro cents) for an order.', obj({ order_id: ID('ORD') }, ['order_id'])),
        handler: ({ order_id }) => {
          const i = s().invoices.find((x) => x.order_id === order_id);
          return i ? { output: i } : notFound(`Invoice for ${order_id}`);
        },
      },
      {
        def: def('payment.list', 'List captures and refunds for an order, with totals in euro cents.', obj({ order_id: ID('ORD') }, ['order_id'])),
        handler: ({ order_id }) => {
          if (!s().orders.some((o) => o.order_id === order_id)) return notFound(`Order ${order_id}`);
          const t = this.totals(order_id);
          return {
            output: { order_id, currency: 'EUR', payments: t.payments, captured_total_minor: t.captured, refunded_total_minor: t.refunded },
          };
        },
      },
      {
        def: def('policy.get_refund', 'Get the versioned (fictional) refund policy rules.', obj({ policy_id: { type: 'string', pattern: '^POL-[A-Z]{2,10}$' } }, ['policy_id'])),
        handler: ({ policy_id }) => {
          const p = s().policies.find((x) => x.policy_id === policy_id);
          return p ? { output: p } : notFound(`Policy ${policy_id}`);
        },
      },
      {
        def: def('math.calculate', 'Exact arithmetic on two numbers. Use for any calculation.', obj({ operation: { enum: ['add', 'subtract', 'multiply', 'divide'] }, a: { type: 'number', minimum: -1e9, maximum: 1e9 }, b: { type: 'number', minimum: -1e9, maximum: 1e9 } }, ['operation', 'a', 'b']), 'pure'),
        handler: ({ operation, a, b }) => {
          if (operation === 'divide' && b === 0) {
            return { error: { code: 'VALIDATION_ERROR', message: 'Division by zero.', transient: false, fields: [{ path: '/b', message: 'must not be 0' }] } };
          }
          const result = operation === 'add' ? a + b : operation === 'subtract' ? a - b : operation === 'multiply' ? a * b : a / b;
          return { output: { operation, a, b, result } };
        },
      },
      {
        def: def('refund.quote', 'Server-calculated refund eligibility and amount for an order. Read-only; returns a quote token valid for 10 minutes.', obj({ order_id: ID('ORD'), requested_amount_minor: { type: 'integer', minimum: 1, maximum: 10_000_000 } }, ['order_id'])),
        handler: ({ order_id, requested_amount_minor }, actor) => {
          const o = s().orders.find((x) => x.order_id === order_id);
          const inv = s().invoices.find((x) => x.order_id === order_id);
          if (!o || !inv) return notFound(`Order ${order_id}`);
          const p = s().policies.find((x) => x.policy_id === o.policy_id)!;
          const t = this.totals(order_id);
          const withinWindow = o.delivered_at !== undefined && Date.parse(o.delivered_at) + p.return_window_days * 86_400_000 >= this.now();
          const returned = !p.requires_return_received || o.return_received;
          const max = Math.max(0, t.captured - t.refunded - (p.shipping_refundable ? 0 : inv.shipping_minor));
          const eligible = withinWindow && returned && max > 0;
          const amount = Math.min(max, requested_amount_minor ?? max);
          const base = { order_id, policy_id: p.policy_id, policy_version: p.version, currency: 'EUR' };
          if (!eligible) {
            const explanation = !returned ? 'returned items have not been received' : !withinWindow ? 'the return window has passed' : 'nothing remains to refund';
            return { output: { ...base, eligible: false, amount_minor: 0, explanation } };
          }
          const token = `QT-${randomUUID()}`;
          const expiresAt = this.now() + 10 * 60_000;
          this.quotes.set(token, { token, order_id, amount_minor: amount, order_version: o.version, policy_version: p.version, expiresAt });
          const permission = this.refundPermission(order_id, amount, actor.role);
          return {
            output: {
              ...base,
              eligible: true,
              amount_minor: amount,
              quote_token: token,
              expires_at: new Date(expiresAt).toISOString(),
              permission: { allowed: permission.allowed, required_role: permission.requiredRole ?? null },
              explanation: `Captured ${t.captured} minus refunded ${t.refunded}${p.shipping_refundable ? '' : ` minus non-refundable shipping ${inv.shipping_minor}`}.`,
            },
          };
        },
      },
      {
        def: def('refund.create', 'Create a refund from a valid quote token. Produces a preview that the user must confirm; never commits directly.', obj({ quote_token: { type: 'string', pattern: '^QT-[0-9a-f-]{36}$' }, reason: { type: 'string', minLength: 3, maxLength: 300 } }, ['quote_token', 'reason']), 'write', { rollbackSupported: true }),
        handler: ({ quote_token, reason }, actor) => {
          const q = this.quotes.get(quote_token);
          if (!q) return { error: { code: 'NOT_FOUND', message: 'Quote token is unknown.', transient: false } };
          if (q.expiresAt <= this.now()) return { error: { code: 'APPROVAL_EXPIRED', message: 'Quote expired; request a new quote.', transient: false } };
          const permission = this.refundPermission(q.order_id, q.amount_minor, actor.role);
          if (!permission.allowed) {
            return { error: { code: 'PERMISSION_DENIED', message: permission.explanation, transient: false, requiredRole: 'administrator' } };
          }
          const t = this.totals(q.order_id);
          const previewId = `PV-${randomUUID()}`;
          const preview: ActionPreview = {
            previewId,
            tool: 'refund.create',
            toolVersion: '1.0.0',
            entity: { type: 'order', id: q.order_id },
            before: { refunded_total_minor: t.refunded },
            after: { refunded_total_minor: t.refunded + q.amount_minor },
            amountMinor: q.amount_minor,
            currency: 'EUR',
            reason,
            permission: { allowed: true, explanation: permission.explanation },
            rollbackAvailable: true,
            expiresAt: new Date(q.expiresAt).toISOString(),
          };
          this.previews.set(previewId, { preview, actorId: actor.userId, quoteToken: quote_token, reason, consumed: false });
          return { preview };
        },
      },
      {
        def: def('operation.status', 'Look up the outcome of a previously submitted write by invocation ID.', obj({ invocation_id: { type: 'string', minLength: 1, maxLength: 100 } }, ['invocation_id'])),
        handler: ({ invocation_id }) => {
          const op = this.opsByInvocation.get(invocation_id);
          if (!op) return { output: { state: 'not_started' } };
          return { output: { state: 'committed', operation_id: op.operationId, result: op.result.status === 'ok' ? op.result.output : null } };
        },
      },
    ];
  }
}
