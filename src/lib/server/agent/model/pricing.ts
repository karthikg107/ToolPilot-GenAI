import type { ModelRequest, Pricing, TokenUsage } from './types';

/** PRD §14: cost = in × inRate / 1e6 + out × outRate / 1e6. */
export function costUsd(usage: TokenUsage, pricing: Pricing): number {
  return (
    (usage.inputTokens * pricing.inputPerMillionUsd) / 1_000_000 +
    (usage.outputTokens * pricing.outputPerMillionUsd) / 1_000_000
  );
}

/**
 * Rough, deliberately conservative token estimate (≈3 chars per token) over everything
 * sent to the provider, including tool schemas. Real adapters may override with a
 * provider token counter.
 */
export function estimateTokensFromRequest(request: ModelRequest): number {
  const text = request.system + JSON.stringify(request.messages) + JSON.stringify(request.tools);
  return Math.ceil(text.length / 3);
}

/** Worst-case cost of the next request: estimated input plus the full output cap. */
export function worstCaseCostUsd(estimatedInput: number, maxOutputTokens: number, pricing: Pricing): number {
  return costUsd({ inputTokens: estimatedInput, outputTokens: maxOutputTokens }, pricing);
}
