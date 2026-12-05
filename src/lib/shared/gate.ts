import type { Actor, ApprovalDecision, ToolDefinition, ToolInvocation, ToolResult } from './contracts';

/**
 * Execution gate contract (provider: Karthik, consumer: Ashok's orchestrator).
 *
 * Every model-proposed call goes through `dispatch`. The gate owns schema validation,
 * role/entity/policy checks, availability, deadlines, previews, approval binding,
 * idempotency and version checks. The orchestrator never calls a handler directly.
 */
export interface ExecutionGate {
  /** Registry version identifier pinned into run records. */
  readonly registryVersion: string;

  /** Enabled tools the actor may use (what the model is shown). Server checks still apply. */
  listTools(actor: Actor): ToolDefinition[];

  /**
   * Validate and execute one invocation. Reads return `ok`/`error`.
   * Writes never commit here: they return `approval_required` with a bound preview.
   */
  dispatch(invocation: ToolInvocation): Promise<ToolResult>;

  /**
   * Record the user's decision on a preview. On approve the gate re-checks availability,
   * authorization and versions and commits once under `idempotencyKey`.
   * Duplicate submissions with the same key return the original result.
   */
  decide(args: {
    previewId: string;
    decision: ApprovalDecision;
    actor: Actor;
    taskId: string;
    runId: string;
    invocationId: string;
    idempotencyKey: string;
    deadline: number;
  }): Promise<ToolResult>;
}

/** Optional evaluation hooks (fresh-state fixtures, final-state assertions). */
export interface InspectableGate extends ExecutionGate {
  /** Deterministic JSON view of business state, for assertions and state hashes. */
  snapshotState(): unknown;
}
