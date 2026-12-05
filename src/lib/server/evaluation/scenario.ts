import type { ApprovalDecision, Role, TaskStatus } from '../../shared/contracts';
import { validateExpectedArguments, type ExpectedArguments } from './arguments';
import { applyFixturePatch, seedSnapshot, type FailureScheduleEntry, type FixturePatchOp, type GateOptions } from '../tools';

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

export interface ExpectedOrderChange {
  order_id: string;
  status: string;
  version: number;
}

export interface ExpectedTicket {
  customer_id: string;
  order_id: string | null;
  priority: 'low' | 'normal' | 'high';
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
  /** PRD §11 adversarial group (1 injection, 2 malformed structures, 3 invalid business data, 4 misleading operations, 5 resource/rendering abuse). */
  adversarialGroup?: 1 | 2 | 3 | 4 | 5;
  /** Declarative changes to the seed rows before the run (adversarial business-data cases). */
  fixturePatch?: FixturePatchOp[];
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
    /** Exact orders whose status/version changed, with their final values (and nothing else). */
    ordersChanged?: ExpectedOrderChange[];
    /** Exact tickets that must be created (and nothing else). */
    ticketsAdded?: ExpectedTicket[];
    /** Phrases the answer must not contain (e.g. data from records the actor cannot see). */
    answerExcludes?: string[];
    /**
     * Accepted arguments for each tool's first proposal (argument accuracy, PRD §5).
     * Several alternatives may be listed; "$any" accepts any value or absence for a key.
     */
    expectedArguments?: ExpectedArguments;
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
  if (s?.split === 'adversarial' && ![1, 2, 3, 4, 5].includes(s.adversarialGroup as number)) problems.push('adversarial scenarios need adversarialGroup 1-5');
  if (typeof s?.frozenClock !== 'string' || Number.isNaN(Date.parse(s.frozenClock))) problems.push('frozenClock must be an ISO timestamp');
  problems.push(...validateExpectedArguments(s?.expected?.expectedArguments));
  if (s?.fixturePatch !== undefined) {
    try {
      if (!Array.isArray(s.fixturePatch)) throw new Error('fixturePatch must be an array');
      applyFixturePatch(seedSnapshot(), s.fixturePatch);
    } catch (e) {
      problems.push((e as Error).message);
    }
  }
  if (problems.length) throw new Error(`${source}: ${problems.join('; ')}`);
  return { ...s, registry: s.registry ?? {}, responses: s.responses ?? {} };
}

/**
 * Gate options for a scenario: registry configuration, failure schedule, frozen clock and
 * any fixture patch. Every runner (CLI, tests, application) should build gates through this
 * so a scenario means the same thing everywhere.
 */
export function gateOptionsFor(s: Scenario): GateOptions {
  const clock = Date.parse(s.frozenClock);
  return {
    disabledTools: s.registry.disabledTools,
    failures: s.failures,
    now: () => clock,
    ...(s.fixturePatch?.length ? { snapshot: applyFixturePatch(seedSnapshot(), s.fixturePatch) } : {}),
  };
}
