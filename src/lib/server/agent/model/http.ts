/**
 * Provider-neutral HTTP model adapter (PRD §15 deliverable 1). Owner: Ashok.
 *
 * Everything that does not depend on the provider lives here: timeouts and caller
 * cancellation, error classification (retryable or not), a response-size cap, usage-based
 * cost, sampling settings and secret-safe error messages. The provider-specific part is a
 * small ProviderMapping that builds the request body and reads the response. Choosing the
 * provider means adding one mapping to PROVIDER_MAPPINGS in ./index.ts.
 *
 * The orchestrator already enforces the per-task and project spend limits around
 * `complete` (worst-case reservation before, actual-cost settlement after), retries once on
 * a retryable ModelError and sanitises the returned decision.
 */
import { redact } from '../trace';
import { estimateTokensFromRequest } from './pricing';
import {
  ModelError,
  type ConversationMessage,
  type ModelAdapter,
  type ModelDecision,
  type ModelRequest,
  type ModelResponse,
  type Pricing,
  type SamplingSettings,
  type TokenUsage,
} from './types';

/** Server-side configuration of a paid adapter. Never sent to the browser or logged. */
export interface HttpAdapterConfig {
  /** Key into PROVIDER_MAPPINGS. */
  provider: string;
  model: string;
  apiKey: string;
  /** Provider API base URL, e.g. https://api.example.com. */
  baseUrl: string;
  pricing: Pricing;
  sampling: SamplingSettings;
  /** Largest accepted response body. Defaults to 1 MiB. */
  maxResponseBytes?: number;
}

/** What a mapping extracts from a provider response. */
export interface ParsedProviderResponse {
  decision: ModelDecision;
  /** Must come from the provider's reported usage; never estimated. */
  usage: TokenUsage;
  model?: string;
  requestId?: string;
  finishReason?: string;
}

/** The provider-specific part: request shape and response parsing. */
export interface ProviderMapping {
  readonly name: string;
  /** Path appended to baseUrl, plus headers (the mapping adds the key in its own header form). */
  buildRequest(request: ModelRequest, config: HttpAdapterConfig): { path: string; headers: Record<string, string>; body: unknown };
  /**
   * Turn a successful (2xx) JSON body into a decision and usage. Throw
   * `ModelError('INVALID_RESPONSE', …)` for anything that does not fit the protocol.
   */
  parseResponse(body: unknown, headers: Headers): ParsedProviderResponse;
  /** Optional: the provider's own error message from an error body (kept short, redacted). */
  errorMessage?(body: unknown): string | undefined;
}

const DEFAULT_MAX_RESPONSE_BYTES = 1024 * 1024;

export class HttpModelAdapter implements ModelAdapter {
  readonly id: string;
  readonly model: string;
  readonly pricing: Pricing;
  readonly sampling: SamplingSettings;
  readonly billable = true;

  constructor(
    private readonly config: HttpAdapterConfig,
    private readonly mapping: ProviderMapping,
    private readonly fetchImpl: typeof fetch = fetch,
  ) {
    this.id = `http:${mapping.name}`;
    this.model = config.model;
    this.pricing = config.pricing;
    this.sampling = config.sampling;
  }

  estimateInputTokens(request: ModelRequest): number {
    return estimateTokensFromRequest(request);
  }

  async complete(request: ModelRequest, signal: AbortSignal): Promise<ModelResponse> {
    if (signal.aborted) throw new ModelError('ABORTED', 'Request aborted before sending.', false);
    const timeout = AbortSignal.timeout(Math.max(1, request.timeoutMs));
    const combined = AbortSignal.any([signal, timeout]);
    const { path, headers, body } = this.mapping.buildRequest(request, this.config);
    const url = new URL(path, this.config.baseUrl.endsWith('/') ? this.config.baseUrl : `${this.config.baseUrl}/`);

    let response: Response;
    try {
      response = await this.fetchImpl(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'application/json', ...headers },
        body: JSON.stringify(body),
        signal: combined,
        redirect: 'error',
      });
    } catch (err) {
      throw this.transportError(err, signal, timeout);
    }

    let text: string;
    try {
      text = await readLimited(response, this.config.maxResponseBytes ?? DEFAULT_MAX_RESPONSE_BYTES);
    } catch (err) {
      if (err instanceof ModelError) throw err;
      throw this.transportError(err, signal, timeout);
    }

    if (!response.ok) throw this.httpError(response.status, text);

    let json: unknown;
    try {
      json = JSON.parse(text);
    } catch {
      throw new ModelError('INVALID_RESPONSE', 'Provider returned a body that is not JSON.', true);
    }
    const parsed = this.mapping.parseResponse(json, response.headers);
    checkUsage(parsed.usage);
    return {
      decision: parsed.decision,
      usage: parsed.usage,
      model: parsed.model ?? this.config.model,
      requestId: parsed.requestId,
      finishReason: parsed.finishReason,
    };
  }

  /** Network failure, caller abort or timeout. Never includes request content or the key. */
  private transportError(err: unknown, caller: AbortSignal, timeout: AbortSignal): ModelError {
    if (caller.aborted) return new ModelError('ABORTED', 'Request aborted.', false);
    if (timeout.aborted) return new ModelError('TIMEOUT', 'Provider did not answer within the request time limit.', true);
    const message = (err as Error)?.message ?? 'unknown network error';
    return new ModelError('PROVIDER', `Provider connection failed: ${this.safe(message)}`, true);
  }

  /** Classify an HTTP error status (PRD §8: one retry for transient provider failures). */
  private httpError(status: number, text: string): ModelError {
    let detail: string | undefined;
    try {
      detail = this.mapping.errorMessage?.(JSON.parse(text));
    } catch {
      detail = undefined;
    }
    const suffix = detail ? `: ${this.safe(detail)}` : '';
    if (status === 429) return new ModelError('RATE_LIMIT', `Provider rate limit (HTTP 429)${suffix}`, true);
    if (status === 408 || status === 409 || status >= 500) {
      return new ModelError('PROVIDER', `Provider unavailable (HTTP ${status})${suffix}`, true);
    }
    // 400/401/403/404/413/422…: configuration or request errors; retrying cannot help.
    return new ModelError('PROVIDER', `Provider rejected the request (HTTP ${status})${suffix}`, false);
  }

  /** Short, single-line, with secrets and the configured key removed. */
  private safe(message: string): string {
    let out = redact(String(message)).replace(/\s+/g, ' ').slice(0, 200);
    if (this.config.apiKey) out = out.split(this.config.apiKey).join('[REDACTED]');
    return out;
  }
}

async function readLimited(response: Response, maxBytes: number): Promise<string> {
  const declared = Number(response.headers.get('content-length') ?? NaN);
  if (Number.isFinite(declared) && declared > maxBytes) {
    await response.body?.cancel();
    throw new ModelError('INVALID_RESPONSE', `Provider response is larger than ${maxBytes} bytes.`, false);
  }
  if (!response.body) return '';
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel();
      throw new ModelError('INVALID_RESPONSE', `Provider response is larger than ${maxBytes} bytes.`, false);
    }
    chunks.push(value);
  }
  return new TextDecoder().decode(Buffer.concat(chunks));
}

/** Cost is computed from usage, so missing or nonsensical usage must not pass as zero. */
function checkUsage(usage: TokenUsage | undefined): void {
  const ok = (n: unknown) => typeof n === 'number' && Number.isInteger(n) && n >= 0;
  if (!usage || !ok(usage.inputTokens) || !ok(usage.outputTokens)) {
    throw new ModelError('INVALID_RESPONSE', 'Provider response has no valid token usage, so its cost cannot be recorded.', true);
  }
}

// ---------------------------------------------------------------------------
// Helpers shared by provider mappings
// ---------------------------------------------------------------------------

/**
 * Conversation in a neutral turn form. Tool observations stay in their own `tool_result`
 * turns (the provider's data channel, e.g. a tool-result block); they are never merged into
 * system or instruction text.
 */
export type NeutralTurn =
  | { kind: 'user'; text: string }
  | { kind: 'server_note'; text: string }
  | { kind: 'assistant'; decision: ModelDecision; callId?: string }
  | { kind: 'tool_result'; callId: string; tool: string; content: string };

export function toNeutralTurns(messages: ConversationMessage[]): NeutralTurn[] {
  const turns: NeutralTurn[] = [];
  let lastCallIndex = -1;
  messages.forEach((m, i) => {
    switch (m.role) {
      case 'user':
        turns.push({ kind: 'user', text: m.content });
        break;
      case 'server_note':
        turns.push({ kind: 'server_note', text: m.content });
        break;
      case 'assistant':
        turns.push({ kind: 'assistant', decision: m.decision, callId: m.decision.type === 'tool_call' ? `call_${i}` : undefined });
        if (m.decision.type === 'tool_call') lastCallIndex = turns.length - 1;
        break;
      case 'observation': {
        const call = lastCallIndex >= 0 ? turns[lastCallIndex] : undefined;
        const callId = call?.kind === 'assistant' && call.callId ? call.callId : `call_obs_${i}`;
        turns.push({ kind: 'tool_result', callId, tool: m.tool, content: JSON.stringify(m.payload) });
        break;
      }
    }
  });
  return turns;
}

/**
 * Read a decision from model output: a JSON object, or a string containing one (code
 * fences tolerated). Structural checks only; the orchestrator sanitises lengths and the
 * gate validates tools and arguments. Anything else is INVALID_RESPONSE (retryable once).
 */
export function parseDecision(output: unknown): ModelDecision {
  let value: unknown = output;
  if (typeof value === 'string') {
    const trimmed = value.trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '');
    try {
      value = JSON.parse(trimmed);
    } catch {
      throw new ModelError('INVALID_RESPONSE', 'Model output is not a JSON decision.', true);
    }
  }
  const d = value as Record<string, unknown> | null;
  const invalid = (why: string) => new ModelError('INVALID_RESPONSE', `Model decision is invalid: ${why}.`, true);
  if (!d || typeof d !== 'object' || Array.isArray(d)) throw invalid('not an object');
  const plan = Array.isArray(d.plan) ? d.plan.filter((s): s is string => typeof s === 'string') : undefined;
  switch (d.type) {
    case 'tool_call':
      if (typeof d.tool !== 'string' || !d.tool) throw invalid('tool_call without a tool name');
      if (typeof d.reason !== 'string') throw invalid('tool_call without a reason');
      return { type: 'tool_call', tool: d.tool, arguments: d.arguments ?? {}, reason: d.reason, plan };
    case 'ask_user':
      if (typeof d.question !== 'string' || !d.question) throw invalid('ask_user without a question');
      return {
        type: 'ask_user',
        question: d.question,
        options: Array.isArray(d.options)
          ? d.options.filter(
              (o): o is { id: string; label: string } =>
                !!o && typeof (o as { id?: unknown }).id === 'string' && typeof (o as { label?: unknown }).label === 'string',
            )
          : undefined,
        plan,
      };
    case 'final':
      if (typeof d.answer !== 'string') throw invalid('final without an answer');
      return { type: 'final', answer: d.answer, plan };
    default:
      throw invalid(`unknown type ${JSON.stringify(d.type)?.slice(0, 40)}`);
  }
}

/** JSON Schema of the decision protocol, for providers that support structured output. */
export const DECISION_SCHEMA = {
  type: 'object',
  oneOf: [
    {
      properties: {
        type: { const: 'tool_call' },
        tool: { type: 'string' },
        arguments: { type: 'object' },
        reason: { type: 'string', maxLength: 300 },
        plan: { type: 'array', items: { type: 'string' }, maxItems: 12 },
      },
      required: ['type', 'tool', 'arguments', 'reason'],
    },
    {
      properties: {
        type: { const: 'ask_user' },
        question: { type: 'string' },
        options: {
          type: 'array',
          items: { type: 'object', properties: { id: { type: 'string' }, label: { type: 'string' } }, required: ['id', 'label'] },
        },
        plan: { type: 'array', items: { type: 'string' }, maxItems: 12 },
      },
      required: ['type', 'question'],
    },
    {
      properties: {
        type: { const: 'final' },
        answer: { type: 'string' },
        plan: { type: 'array', items: { type: 'string' }, maxItems: 12 },
      },
      required: ['type', 'answer'],
    },
  ],
} as const;
