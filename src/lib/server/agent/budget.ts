/**
 * Per-task hard limits (PRD §8 "Default hard limits"). Counters persist with the task so
 * the remaining budget survives clarification/approval pauses and restarts.
 */
export interface BudgetLimits {
  /** Ordinary tool dispatch attempts, including rejected attempts and retries. */
  maxToolDispatches: number;
  /** Reserved reconciliation / approved-cleanup calls. */
  maxReconciliationCalls: number;
  /** Model requests, including retries and argument repairs. */
  maxModelRequests: number;
  /** Active runtime, excluding user waiting. */
  maxActiveMs: number;
  maxToolAttemptMs: number;
  maxModelRequestMs: number;
  /** Forward business mutations, each separately confirmed. */
  maxMutations: number;
  maxSpendUsd: number;
  /** Transient read retries per task (at most one per failed read). */
  maxTransientRetries: number;
  /** Output-token cap per model request. */
  maxOutputTokens: number;
  /** Tool result size cap before ingestion. */
  maxResultBytes: number;
}

export const DEFAULT_LIMITS: BudgetLimits = {
  maxToolDispatches: 12,
  maxReconciliationCalls: 2,
  maxModelRequests: 8,
  maxActiveMs: 90_000,
  maxToolAttemptMs: 5_000,
  maxModelRequestMs: 20_000,
  maxMutations: 3,
  maxSpendUsd: 0.05,
  maxTransientRetries: 2,
  maxOutputTokens: 1_024,
  maxResultBytes: 64 * 1024,
};

export interface BudgetUsage {
  toolDispatches: number;
  reconciliationCalls: number;
  modelRequests: number;
  activeMs: number;
  waitingMs: number;
  mutationsCommitted: number;
  spendUsd: number;
  transientRetries: number;
  inputTokens: number;
  outputTokens: number;
}

export function emptyUsage(): BudgetUsage {
  return {
    toolDispatches: 0,
    reconciliationCalls: 0,
    modelRequests: 0,
    activeMs: 0,
    waitingMs: 0,
    mutationsCommitted: 0,
    spendUsd: 0,
    transientRetries: 0,
    inputTokens: 0,
    outputTokens: 0,
  };
}

export type BudgetKind =
  | 'tool_dispatches'
  | 'model_requests'
  | 'runtime'
  | 'spend'
  | 'project_spend'
  | 'mutations'
  | 'reconciliation';

export class BudgetExhausted extends Error {
  constructor(
    readonly kind: BudgetKind,
    message: string,
  ) {
    super(message);
    this.name = 'BudgetExhausted';
  }
}

export function remainingActiveMs(limits: BudgetLimits, usage: BudgetUsage, segmentStartedAt: number, now: number): number {
  return limits.maxActiveMs - (usage.activeMs + (now - segmentStartedAt));
}
