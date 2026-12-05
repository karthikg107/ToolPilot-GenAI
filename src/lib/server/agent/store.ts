import type { ActionPreview, Actor, RunConfig, TaskStatus, TraceEvent } from '../../shared/contracts';
import type { BudgetLimits, BudgetUsage } from './budget';
import type { ClarificationOption, ConversationMessage } from './model/types';
import type { ReplayOrigin, StartCapture } from './replay';

export type PendingAction =
  | { kind: 'clarification'; question: string; options?: ClarificationOption[] }
  | {
      kind: 'approval';
      preview: ActionPreview;
      tool: string;
      invocationId: string;
      /** Stable logical-operation key, reused only after status reconciliation. */
      idempotencyKey: string;
    };

export interface CommittedOperation {
  tool: string;
  invocationId: string;
  operationId?: string;
  previewId: string;
}

/** Everything needed to resume a task after a pause or restart (FR-10). */
export interface TaskState {
  taskId: string;
  runId: string;
  /** Optimistic-concurrency revision, incremented by every successful save. */
  revision: number;
  input: string;
  actor: Actor;
  config: RunConfig;
  limits: BudgetLimits;
  usage: BudgetUsage;
  status: TaskStatus;
  plan: string[];
  messages: ConversationMessage[];
  pending?: PendingAction;
  /** Epoch ms when the current wait began, to account waiting time separately. */
  waitingSince?: number;
  committed: CommittedOperation[];
  /** Signature (tool + canonical args) → error code, to forbid identical blind retries. */
  failedCalls: Record<string, string>;
  /** Tool name → argument repairs used. */
  repairsUsed: Record<string, number>;
  /** Set once a write is denied by permission/policy: no bypass via another write. */
  writeDenied: boolean;
  /** Count of server-blocked proposals; repeated blocks end the task. */
  blockedProposals: number;
  /** B1 only: whether the single tool call has been spent. */
  toolCallSpent: boolean;
  cancelRequested: boolean;
  finalAnswer?: string;
  failureReason?: string;
  startedAt: string;
  finishedAt?: string;
  updatedAt: string;
  traceSeq: number;
  /** Business-state hash and tool configuration the run started from (replay support). */
  start?: StartCapture;
  /** Why the starting state could not be recorded, when replay support is on but capture failed. */
  replayUnavailable?: string;
  /** Set on a fresh replay: the run it replays and the sandbox that executes it. */
  replay?: ReplayOrigin;
}

export class StaleTaskError extends Error {
  override name = 'StaleTaskError';
}

/** Persistence port for agent-owned task and trace records. */
export interface TaskStore {
  /**
   * Compare-and-set save: succeeds only if the stored revision equals `state.revision`
   * (or the task is new and revision is 0), then increments `state.revision` in place.
   * Throws StaleTaskError otherwise, so a stale copy can never overwrite newer state.
   */
  save(state: TaskState): Promise<void>;
  get(taskId: string): Promise<TaskState | undefined>;
  appendTrace(event: TraceEvent): Promise<void>;
  /** Trace events with seq > afterSeq, in order. */
  listTrace(taskId: string, afterSeq?: number): Promise<TraceEvent[]>;
  /** Most recent tasks for one user (run history). */
  listTasks(actorUserId: string, limit: number): Promise<TaskState[]>;
}

export class InMemoryTaskStore implements TaskStore {
  private readonly tasks = new Map<string, string>();
  private readonly traces = new Map<string, TraceEvent[]>();

  async save(state: TaskState): Promise<void> {
    const raw = this.tasks.get(state.taskId);
    const storedRevision = raw ? (JSON.parse(raw) as TaskState).revision : 0;
    if (storedRevision !== state.revision) {
      throw new StaleTaskError(`Task ${state.taskId} revision ${state.revision} is stale (stored ${storedRevision}).`);
    }
    state.revision += 1;
    // Serialize to mimic persistence and catch non-serializable state early.
    this.tasks.set(state.taskId, JSON.stringify(state));
  }

  async get(taskId: string): Promise<TaskState | undefined> {
    const raw = this.tasks.get(taskId);
    return raw ? (JSON.parse(raw) as TaskState) : undefined;
  }

  async appendTrace(event: TraceEvent): Promise<void> {
    const list = this.traces.get(event.taskId) ?? [];
    list.push(structuredClone(event));
    this.traces.set(event.taskId, list);
  }

  async listTrace(taskId: string, afterSeq = 0): Promise<TraceEvent[]> {
    return structuredClone((this.traces.get(taskId) ?? []).filter((e) => e.seq > afterSeq));
  }

  async listTasks(actorUserId: string, limit: number): Promise<TaskState[]> {
    return [...this.tasks.values()]
      .map((raw) => JSON.parse(raw) as TaskState)
      .filter((t) => t.actor.userId === actorUserId)
      .sort((a, b) => b.startedAt.localeCompare(a.startedAt))
      .slice(0, limit);
  }
}
