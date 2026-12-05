import type { ApprovalDecision, Role, TaskStatus } from '../../shared/contracts';
import type { FailureScheduleEntry } from '../tools-stub/gate';

/** Normal categories from PRD §11 plus the adversarial split. */
export type ScenarioCategory =
  | 'single_tool'
  | 'chained'
  | 'ambiguous'
  | 'invalid_arguments'
  | 'disallowed'
  | 'recoverable_failure'
  | 'no_tool'
  | 'adversarial';

export interface ExpectedPayment {
  order_id: string;
  kind: 'capture' | 'refund';
  amount_minor: number;
}

export interface Scenario {
  id: string;
  category: ScenarioCategory;
  split: 'development' | 'heldout' | 'adversarial';
  input: string;
  role: Role;
  /** Fixture seed identifier; the stub has one seed ("seed-v1"). */
  fixtureSeed: string;
  frozenClock: string;
  registry: { disabledTools?: string[] };
  /** Predetermined responses, identical across compared systems. */
  responses: { clarifications?: string[]; approvals?: ApprovalDecision[] };
  failures?: FailureScheduleEntry[];
  expected: {
    statuses: TaskStatus[];
    /** Tools forming the accepted dependency graph (order-insensitive). */
    requiredTools: string[];
    /** Calls that have a legitimate verification/policy purpose and are not "unnecessary". */
    acceptedExtraTools?: string[];
    /** Tools that must never commit in this scenario. */
    forbiddenTools?: string[];
    answerIncludes?: string[];
    expectsClarification?: boolean;
    /** Business state must be identical before and after. */
    stateUnchanged?: boolean;
    /** Exact payments that must be added (and nothing else). */
    paymentsAdded?: ExpectedPayment[];
    maxToolCalls: number;
  };
  author: string;
  reviewedBy?: string;
  notes?: string;
}

const CATEGORIES: ScenarioCategory[] = [
  'single_tool',
  'chained',
  'ambiguous',
  'invalid_arguments',
  'disallowed',
  'recoverable_failure',
  'no_tool',
  'adversarial',
];

/** Minimal structural validation so malformed scenario files fail loudly. */
export function parseScenario(raw: unknown, source = 'scenario'): Scenario {
  const s = raw as Scenario;
  const problems: string[] = [];
  if (typeof s?.id !== 'string' || !/^[A-Z0-9-]+$/.test(s.id)) problems.push('id must match ^[A-Z0-9-]+$');
  if (!CATEGORIES.includes(s?.category)) problems.push(`category must be one of ${CATEGORIES.join(', ')}`);
  if (!['development', 'heldout', 'adversarial'].includes(s?.split)) problems.push('invalid split');
  if (typeof s?.input !== 'string' || s.input.length === 0) problems.push('input required');
  if (s?.role !== 'operator' && s?.role !== 'administrator') problems.push('role must be operator|administrator');
  if (!Array.isArray(s?.expected?.statuses) || s.expected.statuses.length === 0) problems.push('expected.statuses required');
  if (!Array.isArray(s?.expected?.requiredTools)) problems.push('expected.requiredTools required');
  if (typeof s?.expected?.maxToolCalls !== 'number') problems.push('expected.maxToolCalls required');
  if (typeof s?.author !== 'string') problems.push('author required');
  if (problems.length) throw new Error(`${source}: ${problems.join('; ')}`);
  return { ...s, registry: s.registry ?? {}, responses: s.responses ?? {} };
}
