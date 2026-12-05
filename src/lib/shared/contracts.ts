/**
 * Shared ToolPilot contracts (PRD §15 "Interfaces and integration handoffs").
 *
 * ToolDefinition, ToolInvocation, ToolResult, TraceEvent, ActionPreview and RunRecord
 * are used by all three subsystems: tools/gate (Karthik), agent (Ashok), UI (Dereck).
 * Change these only through a reviewed PR that all three owners approve.
 */

export type JsonSchema = Record<string, unknown>;

// ---------------------------------------------------------------------------
// Identity and envelope (server-controlled, never model-controlled)
// ---------------------------------------------------------------------------

export type Role = 'operator' | 'administrator';

export interface Actor {
  userId: string;
  role: Role;
}

/** Trusted server envelope attached to every invocation. The model cannot set it. */
export interface InvocationEnvelope {
  actor: Actor;
  taskId: string;
  runId: string;
  invocationId: string;
  /** Absolute epoch-ms deadline for this attempt. */
  deadline: number;
  /** Logical-operation key, present for mutations only. */
  idempotencyKey?: string;
}

// ---------------------------------------------------------------------------
// Tools
// ---------------------------------------------------------------------------

export type SideEffect = 'read' | 'pure' | 'write';

export interface RetryPolicy {
  /** Extra attempts allowed after the first, for transient failures only. */
  maxRetries: number;
}

export interface ToolDefinition {
  name: string;
  /** Semantic version, e.g. "1.0.0". */
  version: string;
  description: string;
  inputSchema: JsonSchema;
  outputSchema: JsonSchema;
  enabled: boolean;
  handlerId: string;
  allowedRoles: Role[];
  sideEffect: SideEffect;
  timeoutMs: number;
  retry: RetryPolicy;
  rollbackSupported: boolean;
  /** Estimated external cost per call; zero for local tools. */
  costUsd: number;
  fixtureRefs: string[];
}

/** The subset of a definition the model is allowed to see. */
export interface ToolSpec {
  name: string;
  version: string;
  description: string;
  inputSchema: JsonSchema;
  sideEffect: SideEffect;
}

export interface ToolInvocation {
  tool: string;
  /** Model-proposed business arguments (untrusted until validated). */
  arguments: unknown;
  /** Short, user-facing selection reason. Not chain-of-thought. */
  reason: string;
  envelope: InvocationEnvelope;
}

export type ToolErrorCode =
  | 'VALIDATION_ERROR'
  | 'UNKNOWN_TOOL'
  | 'TOOL_DISABLED'
  | 'PERMISSION_DENIED'
  | 'POLICY_DENIED'
  | 'NOT_FOUND'
  | 'TIMEOUT'
  | 'TRANSIENT'
  | 'MALFORMED_OUTPUT'
  | 'VERSION_CONFLICT'
  | 'APPROVAL_INVALID'
  | 'APPROVAL_EXPIRED'
  | 'WRITE_UNCERTAIN'
  | 'INTERNAL';

export interface FieldError {
  path: string;
  message: string;
}

export interface ToolError {
  code: ToolErrorCode;
  message: string;
  transient: boolean;
  fields?: FieldError[];
  /** e.g. "administrator" when PERMISSION_DENIED. */
  requiredRole?: Role;
}

interface ToolResultBase {
  invocationId: string;
  tool: string;
  toolVersion?: string;
  durationMs: number;
  validatedArguments?: unknown;
}

export type ToolResult =
  | (ToolResultBase & { status: 'ok'; output: unknown; operationId?: string })
  | (ToolResultBase & { status: 'error'; error: ToolError })
  | (ToolResultBase & { status: 'approval_required'; preview: ActionPreview });

// ---------------------------------------------------------------------------
// Mutations
// ---------------------------------------------------------------------------

export interface ActionPreview {
  previewId: string;
  tool: string;
  toolVersion: string;
  entity: { type: string; id: string };
  before: Record<string, unknown>;
  after: Record<string, unknown>;
  amountMinor?: number;
  currency?: 'EUR';
  reason: string;
  permission: { allowed: boolean; requiredRole?: Role; explanation: string };
  rollbackAvailable: boolean;
  /** ISO timestamp. */
  expiresAt: string;
}

export type ApprovalDecision = 'approve' | 'decline';

// ---------------------------------------------------------------------------
// Tasks, traces and runs
// ---------------------------------------------------------------------------

export type TaskStatus =
  | 'created'
  | 'planning'
  | 'running'
  | 'waiting_for_clarification'
  | 'waiting_for_approval'
  | 'completed'
  | 'failed'
  | 'cancelled'
  | 'partially_completed';

export const TERMINAL_STATUSES: readonly TaskStatus[] = [
  'completed',
  'failed',
  'cancelled',
  'partially_completed',
];

export type SystemId = 'B0' | 'B1' | 'P';

export type TraceEventType =
  | 'task_created'
  | 'status_changed'
  | 'plan_updated'
  | 'model_request'
  | 'model_response'
  | 'model_error'
  | 'tool_proposed'
  | 'tool_blocked'
  | 'tool_result'
  | 'tool_retry'
  | 'clarification_requested'
  | 'clarification_received'
  | 'approval_requested'
  | 'approval_decision'
  | 'operation_reconciled'
  | 'budget_exhausted'
  | 'cancel_requested'
  | 'final_answer';

export interface TraceEvent {
  eventId: string;
  taskId: string;
  runId: string;
  /** Monotonic per task. */
  seq: number;
  at: string;
  type: TraceEventType;
  /** Attributed estimated provider cost for this event, US$. */
  costUsd?: number;
  durationMs?: number;
  invocationId?: string;
  data: Record<string, unknown>;
}

export interface RunConfig {
  system: SystemId;
  adapterId: string;
  model: string;
  promptVersion: string;
  registryVersion: string;
  seed?: number;
}

export interface RunMetrics {
  activeMs: number;
  waitingMs: number;
  modelRequests: number;
  toolAttempts: number;
  reconciliationCalls: number;
  inputTokens: number;
  outputTokens: number;
  costUsd: number;
  mutationsCommitted: number;
}

export interface RunRecord {
  runId: string;
  taskId: string;
  config: RunConfig;
  status: TaskStatus;
  input: string;
  startedAt: string;
  finishedAt?: string;
  finalAnswer?: string;
  failureReason?: string;
  metrics: RunMetrics;
}
