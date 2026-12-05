import type { ToolSpec } from '../../../shared/contracts';

/**
 * Provider-neutral model protocol. Every adapter (mock or paid) maps its provider's
 * format to and from these types, so the orchestrator, validation and executor are
 * identical across adapters (FR-13).
 */

export interface ClarificationOption {
  id: string;
  label: string;
}

export type ModelDecision =
  | {
      type: 'tool_call';
      tool: string;
      arguments: unknown;
      /** Short user-facing selection reason. */
      reason: string;
      plan?: string[];
    }
  | { type: 'ask_user'; question: string; options?: ClarificationOption[]; plan?: string[] }
  | { type: 'final'; answer: string; plan?: string[] };

/**
 * Conversation as the orchestrator records it. `observation` content is UNTRUSTED data
 * from tools; adapters must place it in a data channel (e.g. a tool-result block),
 * never in system or instruction text.
 */
export type ConversationMessage =
  | { role: 'user'; content: string }
  | { role: 'assistant'; decision: ModelDecision }
  | { role: 'observation'; tool: string; invocationId: string; payload: unknown }
  | { role: 'server_note'; content: string };

export type ModelMode = 'agent' | 'direct' | 'single_call';

export interface ModelRequest {
  system: string;
  messages: ConversationMessage[];
  /** Empty when the model must answer without tools. */
  tools: ToolSpec[];
  mode: ModelMode;
  maxOutputTokens: number;
  timeoutMs: number;
}

export interface TokenUsage {
  inputTokens: number;
  outputTokens: number;
}

export interface ModelResponse {
  decision: ModelDecision;
  usage: TokenUsage;
  model: string;
  /** Provider's request ID, for matching against its usage dashboard. */
  requestId?: string;
  /** Provider's stop reason (e.g. end of turn, length limit). */
  finishReason?: string;
}

/** Sampling configuration sent with every request, recorded with runs (PRD §12 step 3). */
export interface SamplingSettings {
  temperature: number;
  topP?: number;
  seed?: number;
}

export interface Pricing {
  inputPerMillionUsd: number;
  outputPerMillionUsd: number;
  /** Date the rates were taken from the provider's price list. */
  effectiveDate: string;
}

export type ModelErrorCode = 'TIMEOUT' | 'RATE_LIMIT' | 'INVALID_RESPONSE' | 'PROVIDER' | 'ABORTED';

export class ModelError extends Error {
  constructor(
    readonly code: ModelErrorCode,
    message: string,
    readonly retryable: boolean,
  ) {
    super(message);
    this.name = 'ModelError';
  }
}

export interface ModelAdapter {
  readonly id: string;
  readonly model: string;
  readonly pricing: Pricing;
  /** True when requests incur real provider charges (checked against the project ledger). */
  readonly billable: boolean;
  /** Sampling settings, when the adapter samples (recorded in traces and evaluation results). */
  readonly sampling?: SamplingSettings;
  /** Conservative input-token estimate used for pre-flight spend checks. */
  estimateInputTokens(request: ModelRequest): number;
  complete(request: ModelRequest, signal: AbortSignal): Promise<ModelResponse>;
}
