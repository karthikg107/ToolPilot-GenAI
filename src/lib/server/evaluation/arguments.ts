/**
 * Argument accuracy (PRD §5: "first proposed arguments match expected entity, values and
 * schema; type validity alone is insufficient"). Owner: Ashok.
 *
 * A scenario lists, per tool, the accepted argument objects (`expected.expectedArguments`).
 * For each listed tool, the run's FIRST proposal of that tool is scored:
 *   - correct when its arguments exactly equal one accepted alternative (object key order
 *     ignored). A value of "$any" accepts any value for that key, or the key's absence;
 *   - always incorrect when the gate rejected it with VALIDATION_ERROR (schema).
 * Tools the run never proposed are not scored here (tool choice covers them). Retries and
 * repairs after the first proposal do not change the score.
 */
import type { TraceEvent } from '../../shared/contracts';

/** Accepted argument objects for one tool, in order of preference. */
export type ArgumentAlternatives = Array<Record<string, unknown>>;
export type ExpectedArguments = Record<string, ArgumentAlternatives>;

export const ANY = '$any';

export interface ArgumentCheck {
  tool: string;
  correct: boolean;
  arguments: unknown;
  /** Why it is incorrect. */
  reason?: 'schema_rejected' | 'no_alternative_matched';
}

export interface ArgumentScore {
  scored: number;
  correct: number;
  checks: ArgumentCheck[];
}

export function scoreArguments(trace: TraceEvent[], expected: ExpectedArguments | undefined): ArgumentScore {
  const checks: ArgumentCheck[] = [];
  if (!expected) return { scored: 0, correct: 0, checks };
  const events = [...trace].sort((a, b) => a.seq - b.seq);
  for (const [tool, alternatives] of Object.entries(expected)) {
    const index = events.findIndex((e) => (e.type === 'tool_proposed' || e.type === 'tool_blocked') && e.data.tool === tool);
    if (index < 0) continue;
    const proposal = events[index]!;
    const args = proposal.data.arguments;
    if (proposal.type === 'tool_proposed' && schemaRejected(events, index)) {
      checks.push({ tool, correct: false, arguments: args, reason: 'schema_rejected' });
      continue;
    }
    const correct = alternatives.some((alt) => matches(args, alt));
    checks.push({ tool, correct, arguments: args, ...(correct ? {} : { reason: 'no_alternative_matched' as const }) });
  }
  return { scored: checks.length, correct: checks.filter((c) => c.correct).length, checks };
}

/** The first dispatch result after this proposal (calls run one at a time). */
function schemaRejected(events: TraceEvent[], proposalIndex: number): boolean {
  for (let i = proposalIndex + 1; i < events.length; i++) {
    const e = events[i]!;
    if (e.type === 'tool_proposed' || e.type === 'tool_blocked') return false;
    if (e.type === 'tool_result' && e.data.phase === undefined) {
      return e.data.status === 'error' && (e.data.error as { code?: string } | undefined)?.code === 'VALIDATION_ERROR';
    }
  }
  return false;
}

/** Exact match on keys and values; "$any" keys may hold any value or be absent. */
export function matches(actual: unknown, expected: Record<string, unknown>): boolean {
  if (!isPlainObject(actual)) return false;
  for (const key of Object.keys(actual)) {
    if (!(key in expected)) return false;
  }
  for (const [key, value] of Object.entries(expected)) {
    if (value === ANY) continue;
    if (!(key in actual) || !deepEqual(actual[key], value)) return false;
  }
  return true;
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function deepEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (Array.isArray(a) && Array.isArray(b)) return a.length === b.length && a.every((x, i) => deepEqual(x, b[i]));
  if (isPlainObject(a) && isPlainObject(b)) {
    const ka = Object.keys(a);
    const kb = Object.keys(b);
    return ka.length === kb.length && ka.every((k) => k in b && deepEqual(a[k], b[k]));
  }
  return false;
}

/** Validate `expected.expectedArguments` from untrusted scenario JSON; returns problems. */
export function validateExpectedArguments(raw: unknown): string[] {
  if (raw === undefined) return [];
  if (!isPlainObject(raw)) return ['expected.expectedArguments must be an object of tool → alternatives'];
  const problems: string[] = [];
  for (const [tool, alts] of Object.entries(raw)) {
    if (!/^[a-z_]+\.[a-z_]+$/.test(tool)) problems.push(`expected.expectedArguments: "${tool}" is not a tool name`);
    if (!Array.isArray(alts) || alts.length === 0 || !alts.every(isPlainObject)) {
      problems.push(`expected.expectedArguments.${tool} must be a non-empty array of argument objects`);
    }
  }
  return problems;
}
