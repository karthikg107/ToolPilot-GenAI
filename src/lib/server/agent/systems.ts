import type { SystemId } from '../../shared/contracts';
import { DEFAULT_LIMITS, type BudgetLimits } from './budget';

/**
 * Compared systems (PRD §12). All three share the same gate, model, prompt rules and
 * approval handling; only call allowances differ, and those differences are explicit here.
 */
export function limitsFor(system: SystemId, overrides: Partial<BudgetLimits> = {}): BudgetLimits {
  const base: BudgetLimits = { ...DEFAULT_LIMITS };
  switch (system) {
    case 'B0':
      // Direct answer: no executable tools; one request plus one provider retry.
      Object.assign(base, { maxToolDispatches: 0, maxModelRequests: 2, maxReconciliationCalls: 0 });
      break;
    case 'B1':
      // Single call: at most one dispatch (no retries or repairs), then a final answer.
      Object.assign(base, { maxToolDispatches: 1, maxModelRequests: 4, maxTransientRetries: 0 });
      break;
    case 'P':
      break;
  }
  return { ...base, ...overrides };
}
