import type { ActionPreview, Actor, RunConfig, TaskStatus, TraceEvent } from '../../shared/contracts';
import type { BudgetLimits, BudgetUsage } from './budget';
import type { ClarificationOption, ConversationMessage } from './model/types';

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
}

/** Persistence port. SQLite implementation comes with the shared DB (Week 3–4). */
export interface TaskStore {
  save(state: TaskState): Promise<void>;
  get(taskId: string): Promise<TaskState | undefined>;
  appendTrace(event: TraceEvent): Promise<void>;
  listTrace(taskId: string): Promise<TraceEvent[]>;
}

export class InMemoryTaskStore implements TaskStore {
  private readonly tasks = new Map<string, string>();
  private readonly traces = new Map<string, TraceEvent[]>();

  async save(state: TaskState): Promise<void> {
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

  async listTrace(taskId: string): Promise<TraceEvent[]> {
    return structuredClone(this.traces.get(taskId) ?? []);
  }
}
