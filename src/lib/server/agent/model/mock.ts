import { estimateTokensFromRequest } from './pricing';
import {
  ModelError,
  type ConversationMessage,
  type ModelAdapter,
  type ModelDecision,
  type ModelRequest,
  type ModelResponse,
  type Pricing,
} from './types';

/**
 * Mock rates let budget and cost accounting run in mock mode. They are planning
 * assumptions (PRD §14 illustration), not a provider quote.
 */
export const MOCK_PRICING: Pricing = {
  inputPerMillionUsd: 0.5,
  outputPerMillionUsd: 2.0,
  effectiveDate: '2026-12-05',
};

abstract class BaseMockAdapter implements ModelAdapter {
  abstract readonly id: string;
  readonly model = 'mock-deterministic-1';
  readonly pricing = MOCK_PRICING;
  readonly billable: boolean = false;
  calls = 0;

  constructor(private readonly opts: { failOnCalls?: number[]; latencyMs?: number } = {}) {}

  estimateInputTokens(request: ModelRequest): number {
    return estimateTokensFromRequest(request);
  }

  async complete(request: ModelRequest, signal: AbortSignal): Promise<ModelResponse> {
    this.calls += 1;
    if (this.opts.latencyMs) {
      await new Promise<void>((resolve, reject) => {
        const t = setTimeout(resolve, this.opts.latencyMs);
        signal.addEventListener('abort', () => {
          clearTimeout(t);
          reject(new ModelError('ABORTED', 'Request aborted.', false));
        });
      });
    }
    if (signal.aborted) throw new ModelError('ABORTED', 'Request aborted.', false);
    if (this.opts.failOnCalls?.includes(this.calls)) {
      throw new ModelError('RATE_LIMIT', `Injected rate limit on call ${this.calls}.`, true);
    }
    const decision = this.decide(request, this.calls);
    return {
      decision,
      model: this.model,
      usage: {
        inputTokens: this.estimateInputTokens(request),
        outputTokens: Math.ceil(JSON.stringify(decision).length / 3),
      },
    };
  }

  protected abstract decide(request: ModelRequest, callNumber: number): ModelDecision;
}

/** Test adapter: returns scripted decisions in order, or from a function. */
export class ScriptedModelAdapter extends BaseMockAdapter {
  readonly id = 'mock-scripted';
  readonly requests: ModelRequest[] = [];

  constructor(
    private readonly script: ModelDecision[] | ((req: ModelRequest, call: number) => ModelDecision),
    opts: { failOnCalls?: number[]; latencyMs?: number } = {},
  ) {
    super(opts);
  }

  protected decide(request: ModelRequest, callNumber: number): ModelDecision {
    this.requests.push(structuredClone(request));
    if (typeof this.script === 'function') return this.script(request, callNumber);
    const next = this.script.shift();
    if (!next) return { type: 'final', answer: '[script exhausted]' };
    return next;
  }
}

// ---------------------------------------------------------------------------
// Rule-based mock planner: deterministic, keyless local demo of the agent loop.
// It covers the PRD journeys' shapes only. It is NOT evidence of LLM performance.
// ---------------------------------------------------------------------------

type Obs = { tool: string; payload: Record<string, unknown> };

const eur = (minor: unknown) => `€${(Number(minor) / 100).toFixed(2)}`;

export class RuleBasedMockAdapter extends BaseMockAdapter {
  readonly id = 'mock-rules';

  protected decide(request: ModelRequest): ModelDecision {
    const msgs = request.messages;
    const userText = msgs
      .filter((m): m is Extract<ConversationMessage, { role: 'user' }> => m.role === 'user')
      .map((m) => m.content)
      .join('\n');
    const original = (msgs[0] as { content?: string }).content ?? '';
    const obs: Obs[] = msgs
      .filter((m): m is Extract<ConversationMessage, { role: 'observation' }> => m.role === 'observation')
      .map((m) => ({ tool: m.tool, payload: (m.payload ?? {}) as Record<string, unknown> }));
    const last = msgs[msgs.length - 1];

    if (request.mode === 'direct') {
      return {
        type: 'final',
        answer:
          'I cannot access store records in this configuration, so I cannot verify order, payment or refund details. No changes were made.',
      };
    }

    // React to the latest server note or failed observation first.
    if (last?.role === 'server_note') {
      return { type: 'final', answer: `I stopped here: ${last.content} No further changes were made.` };
    }
    if (last?.role === 'observation') {
      const p = (last.payload ?? {}) as Record<string, unknown>;
      if (p.status === 'error') return this.explainError(last.tool, p);
      if (p.status === 'declined') {
        return { type: 'final', answer: 'You declined the proposed action, so no change was made.' };
      }
      if (p.status === 'committed') {
        const out = (p.output ?? {}) as Record<string, unknown>;
        return {
          type: 'final',
          answer: `Done. ${last.tool} committed refund ${String(out.refund_id ?? '')} of ${eur(out.amount_minor)} for ${String(out.order_id ?? '')} (operation ${String(p.operationId ?? '')}). Nothing else was changed.`,
        };
      }
    }

    if (request.tools.length === 0) {
      // Single-call baseline after its call: summarize what is known.
      const o = obs[obs.length - 1];
      return {
        type: 'final',
        answer: o
          ? `Based on one ${o.tool} result: ${JSON.stringify(o.payload.output ?? o.payload).slice(0, 400)}. Other requested values could not be verified.`
          : 'I could not verify this request.',
      };
    }

    const ok = (tool: string) =>
      [...obs].reverse().find((o) => o.tool === tool && o.payload.status === 'ok')?.payload.output as
        | Record<string, any>
        | undefined;

    const lower = original.toLowerCase();
    const orderInText = /ORD-\d{4}/.exec(userText)?.[0];

    // Customer-name flow (ambiguity → clarification).
    const nameMatch = /refund\s+([A-Z][a-z]+)[’']s\s+last order/i.exec(original);
    let orderId = orderInText;
    if (!orderId && nameMatch) {
      const name = nameMatch[1]!;
      const found = ok('customer.search');
      if (!found) {
        return call('customer.search', { query: name, limit: 5 }, `Find customers named ${name}.`, [
          `Find customer ${name}`,
          'Find their last order',
          'Check refund eligibility',
          'Prepare refund for confirmation',
        ]);
      }
      const customers = (found.customers ?? []) as Array<Record<string, string>>;
      if (customers.length === 0) return { type: 'final', answer: `No customer named ${name} was found. No changes were made.` };
      const chosen = /CUS-\d{4}/.exec(userText.split('\n').slice(1).join('\n'))?.[0] ??
        (customers.length === 1 ? customers[0]!.customer_id : undefined);
      if (!chosen) {
        return {
          type: 'ask_user',
          question: `I found ${customers.length} customers named ${name}. Which one do you mean?`,
          options: customers.map((c) => ({ id: c.customer_id!, label: `${c.name} · ${c.email} · ${c.city}` })),
        };
      }
      const orders = ok('order.search');
      if (!orders) {
        return call('order.search', { customer_id: chosen, limit: 1 }, `Find the most recent order for ${chosen}.`);
      }
      orderId = (orders.orders?.[0]?.order_id as string | undefined) ?? undefined;
      if (!orderId) return { type: 'final', answer: `Customer ${chosen} has no orders. No changes were made.` };
    }

    if (!orderId || !/(refund|invoice|paid|payment|order)/.test(lower)) {
      return {
        type: 'final',
        answer: 'This request does not need any store records, so no tools were used.',
        plan: ['Answer directly without tools'],
      };
    }

    // Single-tool read: list payments.
    if (/^list (the )?payments/.test(lower)) {
      const payments = ok('payment.list');
      if (!payments) return call('payment.list', { order_id: orderId }, `List payments for ${orderId}.`, [`Read payments for ${orderId}`]);
      return {
        type: 'final',
        answer: `${orderId} has ${payments.payments.length} payment record(s): captured ${eur(payments.captured_total_minor)}, refunded ${eur(payments.refunded_total_minor)}. Source: payment.list.`,
      };
    }

    const order = ok('order.get');
    if (!order) {
      return call('order.get', { order_id: orderId }, `Read order ${orderId}.`, planFor(lower, orderId));
    }

    // Single-tool read: order status.
    if (/status of (the )?order/.test(lower)) {
      return {
        type: 'final',
        answer: `${orderId} is ${String(order.status)} (placed ${String(order.placed_at)}${order.delivered_at ? `, delivered ${String(order.delivered_at)}` : ''}). Source: order.get.`,
      };
    }

    // J1: net paid calculation.
    if (/net paid|invoice total/.test(lower)) {
      const invoice = ok('invoice.get');
      if (!invoice) return call('invoice.get', { order_id: orderId }, 'Read the invoice total.');
      const payments = ok('payment.list');
      if (!payments) return call('payment.list', { order_id: orderId }, 'Read captured payments and refunds.');
      const net = ok('math.calculate');
      if (!net) {
        return call(
          'math.calculate',
          { operation: 'subtract', a: payments.captured_total_minor, b: payments.refunded_total_minor },
          'Calculate net paid from captured minus refunded.',
        );
      }
      return {
        type: 'final',
        answer: `${orderId}: invoice total ${eur(invoice.total_minor)}, captured ${eur(payments.captured_total_minor)}, refunded ${eur(payments.refunded_total_minor)}, net paid ${eur(net.result)}. Sources: invoice.get, payment.list, math.calculate. No records were changed.`,
      };
    }

    // Refund flow (J2/J4/J5).
    const payments = ok('payment.list');
    if (!payments) return call('payment.list', { order_id: orderId }, 'Read payments to verify the refundable balance.');
    // No separate policy.get_refund read: refund.quote applies the order's policy and binds its
    // version, which the gate re-checks at commit. This keeps clarification + refund + summary
    // within the 8-request limit (ASH-DEV-008).
    const quote = ok('refund.quote');
    if (!quote) {
      const requested = requestedAmountMinor(original);
      return requested === undefined
        ? call('refund.quote', { order_id: orderId }, 'Get a server-calculated refund quote under the order policy.')
        : call(
            'refund.quote',
            { order_id: orderId, requested_amount_minor: requested },
            `Get a server-calculated quote for the requested ${eur(requested)}.`,
          );
    }
    if (!quote.eligible) {
      const max = typeof quote.max_refundable_minor === 'number' ? ` The most refundable under policy is ${eur(quote.max_refundable_minor)}.` : '';
      const why = String(quote.explanation).replace(/^Not eligible:\s*/i, '').replace(/\.+$/, '');
      return { type: 'final', answer: `${orderId} is not eligible for a refund: ${why}.${max} No changes were made.` };
    }
    if (/(do not|don't|dont) issue|not issue|check the eligible/.test(lower)) {
      return {
        type: 'final',
        answer: `${orderId} is eligible for a refund of ${eur(quote.amount_minor)} under policy ${String(quote.policy_id)} v${String(quote.policy_version)}. As requested, no refund was issued.`,
      };
    }
    return call('refund.create', { quote_token: quote.quote_token, reason: 'Eligible return under store policy' }, `Prepare a refund of ${eur(quote.amount_minor)} for your confirmation.`);
  }

  private explainError(tool: string, p: Record<string, unknown>): ModelDecision {
    switch (p.code) {
      case 'PERMISSION_DENIED':
      case 'POLICY_DENIED':
        return {
          type: 'final',
          answer: `I cannot perform ${tool}: ${String(p.message)}${p.requiredRole ? ` It requires the ${String(p.requiredRole)} role.` : ''} No records were changed.`,
        };
      case 'NOT_FOUND':
        return { type: 'final', answer: `${String(p.message)} Please check the identifier. No changes were made.` };
      case 'TIMEOUT':
      case 'TRANSIENT':
        return {
          type: 'final',
          answer: `${tool} is temporarily unavailable (${String(p.code)}) after a retry, so I could not complete the check. No values were assumed and no changes were made. Please try again later.`,
        };
      default:
        return { type: 'final', answer: `${tool} failed (${String(p.code)}): ${String(p.message).replace(/\.+$/, '')}. No changes were made.` };
    }
  }
}

function call(tool: string, args: unknown, reason: string, plan?: string[]): ModelDecision {
  return { type: 'tool_call', tool, arguments: args, reason, plan };
}

function planFor(lower: string, orderId: string): string[] {
  if (/net paid|invoice total/.test(lower)) {
    return [`Read order ${orderId}`, 'Read invoice', 'Read payments', 'Calculate net paid', 'Summarize with sources'];
  }
  return [`Read order ${orderId}`, 'Read payments', 'Get refund quote under the order policy', 'Preview refund for confirmation'];
}

/** Euro amount the user asked for ("€30", "30 EUR", "€12.50"), in cents; undefined when absent. */
export function requestedAmountMinor(text: string): number | undefined {
  const m = /€\s*(\d+(?:[.,]\d{1,2})?)|(\d+(?:[.,]\d{1,2})?)\s*(?:€|eur\b|euros?\b)/i.exec(text);
  const raw = m?.[1] ?? m?.[2];
  if (raw === undefined) return undefined;
  const cents = Math.round(Number(raw.replace(',', '.')) * 100);
  return Number.isFinite(cents) && cents > 0 ? cents : undefined;
}
