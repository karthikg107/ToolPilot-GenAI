/**
 * Run comparison data (J6, FR-12): configuration and tool-version differences, call
 * decisions, completion, latency and cost, for two saved runs. Pure: it reads saved
 * records only. Dereck's comparison UI renders this; the shape is a proposal for review.
 */
import type { TaskStatus, TraceEvent } from '../../shared/contracts';
import type { RegistryConfig } from '../agent/replay';
import type { TaskState } from '../agent/store';

export interface CallDecision {
  /** Order of the decision within the run, from 1. */
  step: number;
  tool: string;
  toolVersion?: string;
  /** What happened to the proposal. */
  outcome: 'ok' | 'approval_required' | 'committed' | 'declined' | 'error' | 'blocked';
  errorCode?: string;
  durationMs?: number;
}

export interface RunSide {
  taskId: string;
  runId: string;
  status: TaskStatus;
  completed: boolean;
  finalAnswer?: string;
  failureReason?: string;
  config: TaskState['config'];
  startStateHash?: string;
  replayOf?: string;
  calls: CallDecision[];
  committedOperations: number;
  metrics: {
    activeMs: number;
    waitingMs: number;
    modelRequests: number;
    toolAttempts: number;
    costUsd: number;
  };
}

export interface ConfigDifference {
  field: string;
  a: unknown;
  b: unknown;
}

export interface RunComparison {
  a: RunSide;
  b: RunSide;
  /** Model, prompt, system and registry differences. */
  configDifferences: ConfigDifference[];
  /** Tools whose version or enabled flag differs at the start of each run. */
  toolDifferences: Array<{ tool: string; a?: RegistryConfig[string]; b?: RegistryConfig[string] }>;
  sameStartState: boolean | undefined;
  /** True when both runs proposed the same tools in the same order. */
  sameCallSequence: boolean;
}

export function compareRuns(a: { state: TaskState; trace: TraceEvent[] }, b: { state: TaskState; trace: TraceEvent[] }): RunComparison {
  const sideA = side(a.state, a.trace);
  const sideB = side(b.state, b.trace);

  const configDifferences: ConfigDifference[] = [];
  for (const field of ['system', 'adapterId', 'model', 'promptVersion', 'registryVersion'] as const) {
    if (sideA.config[field] !== sideB.config[field]) {
      configDifferences.push({ field, a: sideA.config[field], b: sideB.config[field] });
    }
  }

  const regA = a.state.start?.registry ?? {};
  const regB = b.state.start?.registry ?? {};
  const toolDifferences: RunComparison['toolDifferences'] = [];
  for (const tool of [...new Set([...Object.keys(regA), ...Object.keys(regB)])].sort()) {
    const x = regA[tool];
    const y = regB[tool];
    if (x?.version !== y?.version || x?.enabled !== y?.enabled) toolDifferences.push({ tool, a: x, b: y });
  }

  const hashA = a.state.start?.stateHash;
  const hashB = b.state.start?.stateHash;
  return {
    a: sideA,
    b: sideB,
    configDifferences,
    toolDifferences,
    sameStartState: hashA && hashB ? hashA === hashB : undefined,
    sameCallSequence:
      sideA.calls.length === sideB.calls.length && sideA.calls.every((c, i) => c.tool === sideB.calls[i]?.tool),
  };
}

function side(state: TaskState, trace: TraceEvent[]): RunSide {
  return {
    taskId: state.taskId,
    runId: state.runId,
    status: state.status,
    completed: state.status === 'completed',
    finalAnswer: state.finalAnswer,
    failureReason: state.failureReason,
    config: state.config,
    startStateHash: state.start?.stateHash,
    replayOf: state.replay?.sourceTaskId,
    calls: callDecisions(trace),
    committedOperations: state.committed.length,
    metrics: {
      activeMs: state.usage.activeMs,
      waitingMs: state.usage.waitingMs,
      modelRequests: state.usage.modelRequests,
      toolAttempts: state.usage.toolDispatches,
      costUsd: state.usage.spendUsd,
    },
  };
}

/**
 * One entry per model-proposed call with its final outcome. Calls run one at a time, so a
 * dispatch result belongs to the latest proposal (the last attempt wins after a retry), and
 * a commit-phase result belongs to the latest call that asked for approval.
 */
export function callDecisions(trace: TraceEvent[]): CallDecision[] {
  const calls: CallDecision[] = [];
  let current: CallDecision | undefined;
  const awaitingApproval = () => [...calls].reverse().find((c) => c.outcome === 'approval_required');
  for (const e of [...trace].sort((x, y) => x.seq - y.seq)) {
    const d = e.data as Record<string, any>;
    if (e.type === 'tool_blocked') {
      calls.push({ step: calls.length + 1, tool: String(d.tool), outcome: 'blocked' });
      current = undefined;
    } else if (e.type === 'tool_proposed') {
      current = { step: calls.length + 1, tool: String(d.tool), toolVersion: d.toolVersion, outcome: 'error', errorCode: 'NO_RESULT' };
      calls.push(current);
    } else if (e.type === 'tool_result') {
      const call = d.phase ? awaitingApproval() : current;
      if (!call) continue;
      call.toolVersion ??= d.toolVersion;
      call.durationMs = (call.durationMs ?? 0) + (e.durationMs ?? 0);
      call.errorCode = undefined;
      if (d.status === 'ok') call.outcome = d.phase ? 'committed' : 'ok';
      else if (d.status === 'approval_required') call.outcome = 'approval_required';
      else {
        call.outcome = 'error';
        call.errorCode = d.error?.code;
      }
    } else if (e.type === 'approval_decision' && d.decision === 'decline') {
      const pending = awaitingApproval();
      if (pending) pending.outcome = 'declined';
    }
  }
  return calls;
}
