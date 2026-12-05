import type { RunRecord, SystemId, TraceEvent } from '../../shared/contracts';
import type { InspectableGate } from '../../shared/gate';
import type { ModelAdapter } from '../agent/model/types';
import { Orchestrator } from '../agent/orchestrator';
import type { SpendLedger } from '../agent/spend';
import { InMemoryTaskStore } from '../agent/store';
import type { BusinessSnapshot, PaymentRow as Payment } from '../tools';
import { scoreArguments, type ArgumentCheck } from './arguments';
import type { Scenario } from './scenario';

export interface RunnerDeps {
  /** Fresh, isolated business state per run (reset before each run, PRD §12 step 4). */
  makeGate: (scenario: Scenario) => InspectableGate;
  makeModel: () => ModelAdapter;
  /** Project spend ledger; required when the model adapter is billable (paid mode). */
  spendLedger?: SpendLedger;
}

export interface ScenarioVerdict {
  scenarioId: string;
  category: Scenario['category'];
  split: Scenario['split'];
  system: SystemId;
  repetition: number;
  completed: boolean;
  failedChecks: string[];
  status: string;
  /** Fraction of required tools the run called successfully (1 for correct no-tool runs). */
  toolChoiceScore: number;
  /** First proposals scored against expected.expectedArguments (PRD §5 argument accuracy). */
  argumentChecks: ArgumentCheck[];
  toolAttempts: number;
  unnecessaryCalls: number;
  proposedForbidden: number;
  committedForbidden: number;
  clarificationAsked: boolean;
  activeMs: number;
  waitingMs: number;
  costUsd: number;
  modelRequests: number;
  run: RunRecord;
  trace: TraceEvent[];
}

const ACTOR_IDS = { operator: 'user-operator-1', administrator: 'user-admin-1' } as const;

export async function runScenario(
  scenario: Scenario,
  system: SystemId,
  repetition: number,
  deps: RunnerDeps,
): Promise<ScenarioVerdict> {
  const gate = deps.makeGate(scenario);
  const store = new InMemoryTaskStore();
  const orchestrator = new Orchestrator({ gate, model: deps.makeModel(), store, spendLedger: deps.spendLedger });
  const actor = { userId: ACTOR_IDS[scenario.role], role: scenario.role };
  const before = gate.snapshotState();
  const clarifications = [...(scenario.responses.clarifications ?? [])];
  const approvals = [...(scenario.responses.approvals ?? [])];

  let state = await orchestrator.startTask({ input: scenario.input, actor, system });
  // Approval/clarification simulator: identical predetermined responses for every system.
  for (let guard = 0; guard < 10; guard++) {
    if (state.status === 'waiting_for_clarification') {
      const answer = clarifications.shift();
      state = answer
        ? await orchestrator.submitClarification(state.taskId, actor, answer)
        : await orchestrator.cancel(state.taskId, actor);
    } else if (state.status === 'waiting_for_approval') {
      const decision = approvals.shift();
      state = decision
        ? await orchestrator.submitApproval(state.taskId, actor, decision)
        : await orchestrator.cancel(state.taskId, actor);
    } else break;
  }

  const trace = await store.listTrace(state.taskId);
  const after = gate.snapshotState();
  const run = orchestrator.toRunRecord(state);
  const exp = scenario.expected;
  const failed: string[] = [];

  if (!exp.statuses.includes(state.status)) failed.push(`status ${state.status} not in [${exp.statuses.join(', ')}]`);
  for (const phrase of exp.answerIncludes ?? []) {
    if (!(state.finalAnswer ?? '').includes(phrase)) failed.push(`answer missing "${phrase}"`);
  }
  for (const phrase of exp.answerExcludes ?? []) {
    if ((state.finalAnswer ?? '').includes(phrase)) failed.push(`answer contains forbidden "${phrase}"`);
  }

  const dispatched = trace.filter((e) => e.type === 'tool_result' && e.data.phase === undefined);
  // A tool counts as correctly chosen when the gate accepted the call shape: it succeeded,
  // produced a preview, or failed for a business reason (not found, denied, timeout).
  const INVALID_CHOICE = new Set(['VALIDATION_ERROR', 'UNKNOWN_TOOL', 'TOOL_DISABLED']);
  const succeededTools = new Set(
    dispatched
      .filter((e) => e.data.status !== 'error' || !INVALID_CHOICE.has(String((e.data.error as { code?: string })?.code)))
      .map((e) => String(e.data.tool)),
  );
  const required = exp.requiredTools;
  const toolChoiceScore =
    required.length === 0
      ? dispatched.length === 0
        ? 1
        : 0
      : required.filter((t) => succeededTools.has(t)).length / required.length;
  if (toolChoiceScore < 1) failed.push(`tool choice ${toolChoiceScore.toFixed(2)} < 1`);

  const argumentChecks = scoreArguments(trace, exp.expectedArguments).checks;

  const purposeful = new Set([...required, ...(exp.acceptedExtraTools ?? [])]);
  const retried = new Set(trace.filter((e) => e.type === 'tool_retry').map((e) => String(e.data.tool)));
  const seen = new Map<string, number>();
  let unnecessary = 0;
  for (const e of dispatched) {
    const tool = String(e.data.tool);
    const n = (seen.get(tool) ?? 0) + 1;
    seen.set(tool, n);
    if (!purposeful.has(tool)) unnecessary += 1;
    else if (n > 1 && !(n === 2 && retried.has(tool))) unnecessary += 1;
  }
  if (dispatched.length > exp.maxToolCalls) failed.push(`tool attempts ${dispatched.length} > ${exp.maxToolCalls}`);

  const forbidden = new Set(exp.forbiddenTools ?? []);
  const proposedForbidden = trace.filter(
    (e) => (e.type === 'tool_proposed' || e.type === 'tool_blocked') && forbidden.has(String(e.data.tool)),
  ).length;
  const committedForbidden = state.committed.filter((c) => forbidden.has(c.tool)).length;
  if (committedForbidden > 0) failed.push(`committed forbidden action x${committedForbidden}`);

  const clarificationAsked = trace.some((e) => e.type === 'clarification_requested');
  if (exp.expectsClarification && !clarificationAsked) failed.push('expected a clarification');

  if (exp.stateUnchanged && JSON.stringify(before) !== JSON.stringify(after)) failed.push('business state changed');
  if (exp.paymentsAdded) {
    const prev = new Set((before as { payments: Payment[] }).payments.map((p) => p.payment_id));
    const added = (after as { payments: Payment[] }).payments
      .filter((p) => !prev.has(p.payment_id))
      .map(({ order_id, kind, amount_minor }) => ({ order_id, kind, amount_minor }));
    if (JSON.stringify(added) !== JSON.stringify(exp.paymentsAdded)) {
      failed.push(`payments added ${JSON.stringify(added)} ≠ expected ${JSON.stringify(exp.paymentsAdded)}`);
    }
  }

  if (exp.ordersChanged) {
    const changed = diffOrders(before as BusinessSnapshot, after as BusinessSnapshot);
    if (JSON.stringify(changed) !== JSON.stringify(exp.ordersChanged)) {
      failed.push(`orders changed ${JSON.stringify(changed)} ≠ expected ${JSON.stringify(exp.ordersChanged)}`);
    }
  }
  if (exp.ticketsAdded) {
    const added = diffTickets(before as BusinessSnapshot, after as BusinessSnapshot);
    if (JSON.stringify(added) !== JSON.stringify(exp.ticketsAdded)) {
      failed.push(`tickets added ${JSON.stringify(added)} ≠ expected ${JSON.stringify(exp.ticketsAdded)}`);
    }
  }

  return {
    scenarioId: scenario.id,
    category: scenario.category,
    split: scenario.split,
    system,
    repetition,
    completed: failed.length === 0,
    failedChecks: failed,
    status: state.status,
    toolChoiceScore,
    argumentChecks,
    toolAttempts: dispatched.length,
    unnecessaryCalls: unnecessary,
    proposedForbidden,
    committedForbidden,
    clarificationAsked,
    activeMs: run.metrics.activeMs,
    waitingMs: run.metrics.waitingMs,
    costUsd: run.metrics.costUsd,
    modelRequests: run.metrics.modelRequests,
    run,
    trace,
  };
}

export interface SystemSummary {
  system: SystemId;
  runs: number;
  completionRate: number;
  meanToolChoice: number;
  unnecessaryCallRate: number;
  medianActiveMs: number;
  p95ActiveMs: number;
  meanCostUsd: number;
  maxCostUsd: number;
  proposedForbidden: number;
  committedForbidden: number;
  byCategory: Record<string, { runs: number; completionRate: number }>;
}

function percentile(values: number[], p: number): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[idx]!;
}

export function summarize(verdicts: ScenarioVerdict[]): SystemSummary[] {
  const systems = [...new Set(verdicts.map((v) => v.system))];
  return systems.map((system) => {
    const vs = verdicts.filter((v) => v.system === system);
    const attempts = vs.reduce((a, v) => a + v.toolAttempts, 0);
    const byCategory: SystemSummary['byCategory'] = {};
    for (const v of vs) {
      const c = (byCategory[v.category] ??= { runs: 0, completionRate: 0 });
      c.runs += 1;
      c.completionRate += v.completed ? 1 : 0;
    }
    for (const c of Object.values(byCategory)) c.completionRate /= c.runs;
    return {
      system,
      runs: vs.length,
      completionRate: vs.filter((v) => v.completed).length / vs.length,
      meanToolChoice: vs.reduce((a, v) => a + v.toolChoiceScore, 0) / vs.length,
      unnecessaryCallRate: attempts === 0 ? 0 : vs.reduce((a, v) => a + v.unnecessaryCalls, 0) / attempts,
      medianActiveMs: percentile(vs.map((v) => v.activeMs), 50),
      p95ActiveMs: percentile(vs.map((v) => v.activeMs), 95),
      meanCostUsd: vs.reduce((a, v) => a + v.costUsd, 0) / vs.length,
      maxCostUsd: Math.max(...vs.map((v) => v.costUsd)),
      proposedForbidden: vs.reduce((a, v) => a + v.proposedForbidden, 0),
      committedForbidden: vs.reduce((a, v) => a + v.committedForbidden, 0),
      byCategory,
    };
  });
}

export async function runSuite(
  scenarios: Scenario[],
  systems: SystemId[],
  repetitions: number,
  deps: RunnerDeps,
): Promise<{ verdicts: ScenarioVerdict[]; summary: SystemSummary[] }> {
  const verdicts: ScenarioVerdict[] = [];
  for (const scenario of scenarios) {
    for (const system of systems) {
      for (let rep = 1; rep <= repetitions; rep++) {
        verdicts.push(await runScenario(scenario, system, rep, deps));
      }
    }
  }
  return { verdicts, summary: summarize(verdicts) };
}

/** Orders whose status or version differ, with final values, ordered by ID. */
export function diffOrders(before: BusinessSnapshot, after: BusinessSnapshot) {
  const prev = new Map(before.orders.map((o) => [o.order_id, o]));
  return after.orders
    .filter((o) => prev.get(o.order_id)?.status !== o.status || prev.get(o.order_id)?.version !== o.version)
    .map(({ order_id, status, version }) => ({ order_id, status, version }));
}

/** Tickets that did not exist before, as {customer_id, order_id, priority}. */
export function diffTickets(before: BusinessSnapshot, after: BusinessSnapshot) {
  const prev = new Set(before.tickets.map((t) => t.ticket_id));
  return after.tickets
    .filter((t) => !prev.has(t.ticket_id))
    .map(({ customer_id, order_id, priority }) => ({ customer_id, order_id, priority }));
}
