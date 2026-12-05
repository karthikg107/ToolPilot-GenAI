import { randomUUID } from 'node:crypto';
import {
  TERMINAL_STATUSES,
  type Actor,
  type ApprovalDecision,
  type RunRecord,
  type SystemId,
  type TaskStatus,
  type ToolDefinition,
  type ToolResult,
  type ToolSpec,
} from '../../shared/contracts';
import type { ExecutionGate } from '../../shared/gate';
import { BudgetExhausted, emptyUsage, remainingActiveMs, type BudgetLimits } from './budget';
import { ModelError, type ModelAdapter, type ModelDecision, type ModelRequest, type ModelResponse } from './model/types';
import { costUsd, worstCaseCostUsd } from './model/pricing';
import { PROMPT_VERSION, systemPrompt } from './prompt';
import type { PendingAction, TaskState, TaskStore } from './store';
import { hashState, ReplaySandboxLostError, type ReplayOrigin, type ReplaySupport, type StartCapture } from './replay';
import type { SpendLedger } from './spend';
import { limitsFor } from './systems';
import { TraceRecorder } from './trace';

export const MAX_INPUT_CHARS = 4_000;

export class TaskInputError extends Error {
  override name = 'TaskInputError';
}
export class TaskConflictError extends Error {
  override name = 'TaskConflictError';
}
/** Unknown task, or a task owned by someone else (deliberately indistinguishable). */
export class TaskNotFoundError extends Error {
  override name = 'TaskNotFoundError';
}

export interface OrchestratorDeps {
  gate: ExecutionGate;
  model: ModelAdapter;
  store: TaskStore;
  /** Required when the model adapter is billable (paid mode). */
  spendLedger?: SpendLedger;
  newId?: () => string;
  now?: () => number;
  limitOverrides?: Partial<BudgetLimits>;
  /**
   * Replay support: records each task's starting state and configuration, and routes
   * fresh-replay tasks to their sandbox gate. `replay.gates.live` must be `gate`.
   */
  replay?: ReplaySupport;
}

export interface StartTaskRequest {
  input: string;
  actor: Actor;
  system?: SystemId;
  taskId?: string;
  /** Set only by ReplayService: run this task in the given sandbox. */
  replay?: ReplayOrigin;
}

type StepOutcome = 'continue' | 'paused' | 'stopped';

export interface TaskHandle {
  taskId: string;
  /** Settles when the task next pauses or finishes. */
  completion: Promise<TaskState>;
}

/** Error codes for which an identical call must not be blindly repeated. */
const NO_IDENTICAL_RETRY = new Set(['NOT_FOUND', 'PERMISSION_DENIED', 'POLICY_DENIED', 'VALIDATION_ERROR']);
const MAX_BLOCKED_PROPOSALS = 2;
const MAX_REPAIRS_PER_TOOL = 1;

/**
 * Planner and bounded executor (PRD §10 "Execution algorithm").
 *
 * The orchestrator decides what to ask the model and what to send to the gate. It never
 * runs tool handlers, never fabricates approvals and never treats tool output as
 * instructions. All server-side safety lives in the gate; limits here are defence in
 * depth plus resource control.
 */
export class Orchestrator {
  readonly trace: TraceRecorder;
  private readonly newId: () => string;
  private readonly now: () => number;
  /** Tasks currently executing in this process (cancel signal + live view). */
  private readonly live = new Map<string, { state: TaskState; abort: AbortController }>();
  /**
   * Tasks claimed by an in-flight call. Claims are taken synchronously before any await,
   * so two concurrent approvals/clarifications cannot both pass the status check.
   * Cross-process safety comes from the store's revision check.
   */
  private readonly claimed = new Set<string>();

  constructor(private readonly deps: OrchestratorDeps) {
    this.newId = deps.newId ?? randomUUID;
    this.now = deps.now ?? Date.now;
    this.trace = new TraceRecorder(deps.store, this.newId, this.now);
    if (deps.replay && deps.replay.gates.live !== deps.gate) {
      throw new Error('replay.gates must be built over the orchestrator gate.');
    }
  }

  /** The gate a task executes against: its replay sandbox, or the live gate. */
  private gateFor(state: Pick<TaskState, 'taskId' | 'replay'>): ExecutionGate {
    if (state.replay) {
      if (!this.deps.replay) throw new ReplaySandboxLostError(`Replay support is not configured for task ${state.taskId}.`);
      return this.deps.replay.gates.gateFor(state);
    }
    return this.deps.gate;
  }

  /**
   * Record the business state, tool configuration and business clock a task starts from.
   * Synchronous, so it runs before any other task can dispatch. A gate that cannot be
   * captured does not fail the task: the reason is kept on the task (`replayUnavailable`)
   * and in its `task_created` trace event, and the task cannot be replayed.
   */
  private captureStart(
    gate: ExecutionGate,
    nowIso: string,
  ): { start: StartCapture; snapshot: unknown } | { unavailable: string } | undefined {
    if (!this.deps.replay) return undefined;
    try {
      const c = this.deps.replay.environment.capture(gate);
      return {
        snapshot: c.snapshot,
        start: {
          stateHash: c.stateHash ?? hashState(c.snapshot),
          registryVersion: gate.registryVersion,
          registry: c.registry,
          businessClock: c.clockMs === undefined ? undefined : new Date(c.clockMs).toISOString(),
          capturedAt: nowIso,
        },
      };
    } catch (err) {
      return { unavailable: `start capture failed: ${String((err as Error)?.message ?? err).slice(0, 300)}` };
    }
  }

  /** Close a finished replay's sandbox. */
  private releaseSandbox(state: TaskState): void {
    if (state.replay && TERMINAL_STATUSES.includes(state.status)) this.deps.replay?.gates.release(state.replay.sandboxId);
  }

  // -------------------------------------------------------------------------
  // Public API (consumed by the task/trace HTTP routes)
  //
  // begin* methods validate and claim the task, then return a handle whose
  // `completion` settles when the task next pauses or finishes. The API layer
  // uses them to answer HTTP requests immediately while execution continues.
  // The plain methods await completion (used by tests, scripts and evaluation).
  // -------------------------------------------------------------------------

  beginTask(req: StartTaskRequest): TaskHandle {
    const input = req.input?.trim() ?? '';
    if (!input) throw new TaskInputError('Task input is empty.');
    if (input.length > MAX_INPUT_CHARS) {
      throw new TaskInputError(`Task input exceeds ${MAX_INPUT_CHARS} characters.`);
    }
    const system = req.system ?? 'P';
    const nowIso = new Date(this.now()).toISOString();
    const taskId = req.taskId ?? this.newId();
    const gate = this.gateFor({ taskId, replay: req.replay });
    const captured = this.captureStart(gate, nowIso);
    const state: TaskState = {
      taskId,
      runId: this.newId(),
      revision: 0,
      input,
      actor: req.actor,
      config: {
        system,
        adapterId: this.deps.model.id,
        model: this.deps.model.model,
        promptVersion: PROMPT_VERSION,
        registryVersion: gate.registryVersion,
      },
      limits: limitsFor(system, this.deps.limitOverrides),
      usage: emptyUsage(),
      status: 'created',
      plan: [],
      messages: [{ role: 'user', content: input }],
      committed: [],
      failedCalls: {},
      repairsUsed: {},
      writeDenied: false,
      blockedProposals: 0,
      toolCallSpent: false,
      cancelRequested: false,
      startedAt: nowIso,
      updatedAt: nowIso,
      traceSeq: 0,
      start: captured && 'start' in captured ? captured.start : undefined,
      replayUnavailable: captured && 'unavailable' in captured ? captured.unavailable : undefined,
      replay: req.replay,
    };
    this.claim(state.taskId);
    // Visible to getTask (and cancellable) from the moment it is accepted.
    this.live.set(state.taskId, { state, abort: new AbortController() });
    const completion = this.runClaimed(state.taskId, async () => {
      if (captured && 'start' in captured) await this.deps.replay!.snapshots.put(captured.start.stateHash, captured.snapshot);
      await this.trace.emit(state, 'task_created', {
        input,
        system,
        actor: state.actor,
        config: state.config,
        start: state.start
          ? { stateHash: state.start.stateHash, registryVersion: state.start.registryVersion, businessClock: state.start.businessClock }
          : undefined,
        replayUnavailable: state.replayUnavailable,
        replayOf: state.replay ? { taskId: state.replay.sourceTaskId, runId: state.replay.sourceRunId, registryChanges: state.replay.registryChanges } : undefined,
      });
      await this.setStatus(state, 'planning');
      return { state };
    });
    return { taskId: state.taskId, completion };
  }

  async startTask(req: StartTaskRequest): Promise<TaskState> {
    return this.beginTask(req).completion;
  }

  async beginClarification(taskId: string, actor: Actor, answer: string): Promise<TaskHandle> {
    this.claim(taskId);
    return this.prepareClaimed(taskId, async () => {
      const state = await this.loadForResume(taskId, actor, 'waiting_for_clarification');
      const pending = state.pending;
      if (pending?.kind !== 'clarification') throw new TaskConflictError('No clarification is pending.');
      const trimmed = answer.trim();
      if (!trimmed) throw new TaskInputError('Clarification answer is empty.');
      const option = pending.options?.find((o) => o.id === trimmed);
      this.endWait(state);
      state.pending = undefined;
      const content = option
        ? `Clarification: I choose option "${option.id}" (${option.label}).`
        : `Clarification: ${trimmed.slice(0, MAX_INPUT_CHARS)}`;
      state.messages.push({ role: 'user', content });
      await this.trace.emit(state, 'clarification_received', { answer: trimmed, optionId: option?.id });
      return { state };
    });
  }

  async submitClarification(taskId: string, actor: Actor, answer: string): Promise<TaskState> {
    return (await this.beginClarification(taskId, actor, answer)).completion;
  }

  /**
   * @param expectedPreviewId the preview the user was shown. When given, approval is
   *   refused if the pending preview differs, so a user never approves something unseen.
   */
  async beginApproval(
    taskId: string,
    actor: Actor,
    decision: ApprovalDecision,
    expectedPreviewId?: string,
  ): Promise<TaskHandle> {
    this.claim(taskId);
    return this.prepareClaimed(taskId, async () => {
      const state = await this.loadForResume(taskId, actor, 'waiting_for_approval');
      const pending = state.pending;
      if (pending?.kind !== 'approval') throw new TaskConflictError('No approval is pending.');
      if (expectedPreviewId !== undefined && expectedPreviewId !== pending.preview.previewId) {
        throw new TaskConflictError('The pending preview has changed; review it again before deciding.');
      }
      this.endWait(state);
      state.pending = undefined;
      await this.trace.emit(state, 'approval_decision', { decision, previewId: pending.preview.previewId });
      // Commit (or decline) runs inside drive's accounting as a pre-step.
      const preStep = async (): Promise<StepOutcome> => {
        if (decision === 'decline') {
          await this.gateFor(state).decide({ ...this.decisionArgs(state, pending), decision: 'decline' });
          state.messages.push({
            role: 'observation',
            tool: pending.tool,
            invocationId: pending.invocationId,
            payload: { status: 'declined', message: 'The user declined this action. No change was made.' },
          });
          return 'continue';
        }
        return this.commitApproved(state, pending);
      };
      return { state, preStep };
    });
  }

  async submitApproval(
    taskId: string,
    actor: Actor,
    decision: ApprovalDecision,
    expectedPreviewId?: string,
  ): Promise<TaskState> {
    return (await this.beginApproval(taskId, actor, decision, expectedPreviewId)).completion;
  }

  async cancel(taskId: string, actor: Actor): Promise<TaskState> {
    const running = this.live.get(taskId);
    if (running) {
      this.assertActor(running.state, actor);
      running.state.cancelRequested = true;
      await this.trace.emit(running.state, 'cancel_requested', { while: running.state.status });
      running.abort.abort();
      return structuredClone(running.state);
    }
    this.claim(taskId); // throws if another call is mid-preparation; the client may retry
    try {
      const state = await this.mustGet(taskId);
      this.assertActor(state, actor);
      if (TERMINAL_STATUSES.includes(state.status)) return state;
      await this.trace.emit(state, 'cancel_requested', { while: state.status });
      if (state.pending?.kind === 'approval') {
        // Invalidate the outstanding preview so it can never be committed later. A lost replay
        // sandbox has nothing left to invalidate.
        try {
          await this.gateFor(state).decide({ ...this.decisionArgs(state, state.pending), decision: 'decline' });
        } catch (err) {
          if (!(err instanceof ReplaySandboxLostError)) throw err;
        }
      }
      this.endWait(state);
      state.pending = undefined;
      await this.finishCancelled(state);
      state.updatedAt = new Date(this.now()).toISOString();
      await this.deps.store.save(state);
      this.releaseSandbox(state);
      return state;
    } finally {
      this.release(taskId);
    }
  }

  /** Resume a task that stopped because the model provider was unavailable. */
  async beginProviderResume(taskId: string, actor: Actor): Promise<TaskHandle> {
    this.claim(taskId);
    return this.prepareClaimed(taskId, async () => {
      const state = await this.mustGet(taskId);
      this.assertActor(state, actor);
      if (state.status !== 'failed' || !state.failureReason?.startsWith('MODEL_UNAVAILABLE')) {
        throw new TaskConflictError('Task is not in a resumable provider-failure state.');
      }
      state.failureReason = undefined;
      state.finishedAt = undefined;
      return { state };
    });
  }

  async resumeAfterProviderFailure(taskId: string, actor: Actor): Promise<TaskState> {
    return (await this.beginProviderResume(taskId, actor)).completion;
  }

  private claim(taskId: string): void {
    if (this.claimed.has(taskId)) throw new TaskConflictError('Task is already being processed.');
    this.claimed.add(taskId);
  }

  private release(taskId: string): void {
    this.claimed.delete(taskId);
  }

  /** Run preparation under an already-held claim; release it if preparation fails. */
  private async prepareClaimed(
    taskId: string,
    prepare: () => Promise<{ state: TaskState; preStep?: () => Promise<StepOutcome> }>,
  ): Promise<TaskHandle> {
    let prepared: { state: TaskState; preStep?: () => Promise<StepOutcome> };
    try {
      prepared = await prepare();
    } catch (err) {
      this.live.delete(taskId);
      this.release(taskId);
      throw err;
    }
    return { taskId, completion: this.drive(prepared.state, prepared.preStep) };
  }

  /** Like prepareClaimed, but the whole thing is the completion (for new tasks). */
  private async runClaimed(
    taskId: string,
    prepare: () => Promise<{ state: TaskState; preStep?: () => Promise<StepOutcome> }>,
  ): Promise<TaskState> {
    return (await this.prepareClaimed(taskId, prepare)).completion;
  }

  async getTask(taskId: string): Promise<TaskState | undefined> {
    return this.live.get(taskId)?.state ?? this.deps.store.get(taskId);
  }

  toRunRecord(state: TaskState): RunRecord {
    return {
      runId: state.runId,
      taskId: state.taskId,
      config: state.config,
      status: state.status,
      input: state.input,
      startedAt: state.startedAt,
      finishedAt: state.finishedAt,
      finalAnswer: state.finalAnswer,
      failureReason: state.failureReason,
      metrics: {
        activeMs: state.usage.activeMs,
        waitingMs: state.usage.waitingMs,
        modelRequests: state.usage.modelRequests,
        toolAttempts: state.usage.toolDispatches,
        reconciliationCalls: state.usage.reconciliationCalls,
        inputTokens: state.usage.inputTokens,
        outputTokens: state.usage.outputTokens,
        costUsd: state.usage.spendUsd,
        mutationsCommitted: state.usage.mutationsCommitted,
      },
    };
  }

  // -------------------------------------------------------------------------
  // Main loop
  // -------------------------------------------------------------------------

  /** Execute until pause or finish. Caller must hold the claim; drive releases it. */
  private async drive(state: TaskState, preStep?: () => Promise<StepOutcome>): Promise<TaskState> {
    const entry = this.live.get(state.taskId) ?? { state, abort: new AbortController() };
    this.live.set(state.taskId, entry);
    const { abort } = entry;
    const segmentStart = this.now();
    try {
      await this.setStatus(state, 'running');
      let outcome: StepOutcome = 'continue';
      if (preStep) outcome = await preStep();
      while (outcome === 'continue') {
        if (state.cancelRequested) {
          await this.finishCancelled(state);
          break;
        }
        if (remainingActiveMs(state.limits, state.usage, segmentStart, this.now()) <= 0) {
          throw new BudgetExhausted('runtime', 'Active runtime limit reached.');
        }
        const decision = await this.nextDecision(state, segmentStart, abort.signal);
        if (!decision) break; // task already finished (provider failure or cancel)
        outcome = await this.applyDecision(state, decision, segmentStart);
      }
    } catch (err) {
      if (err instanceof BudgetExhausted) {
        await this.trace.emit(state, 'budget_exhausted', { kind: err.kind, message: err.message, usage: state.usage });
        await this.finish(state, 'failed', {
          reason: `BUDGET_EXHAUSTED:${err.kind} ${err.message}`,
          answer: serverStopSummary(state, err.message),
        });
      } else if (err instanceof ReplaySandboxLostError) {
        await this.finish(state, 'failed', { reason: `REPLAY_SANDBOX_LOST ${err.message}` });
      } else {
        await this.finish(state, 'failed', { reason: `INTERNAL ${(err as Error).message}` });
        throw err;
      }
    } finally {
      state.usage.activeMs += this.now() - segmentStart;
      state.updatedAt = new Date(this.now()).toISOString();
      this.live.delete(state.taskId);
      try {
        await this.deps.store.save(state);
      } finally {
        this.release(state.taskId);
        this.releaseSandbox(state);
      }
    }
    return structuredClone(state);
  }

  private async applyDecision(state: TaskState, decision: ModelDecision, segmentStart: number): Promise<StepOutcome> {
    state.messages.push({ role: 'assistant', decision });
    if (decision.plan && decision.plan.length > 0 && JSON.stringify(decision.plan) !== JSON.stringify(state.plan)) {
      state.plan = decision.plan.slice(0, 12).map((s) => String(s).slice(0, 200));
      await this.trace.emit(state, 'plan_updated', { plan: state.plan });
    }

    switch (decision.type) {
      case 'final':
        await this.finish(state, 'completed', { answer: decision.answer });
        return 'stopped';
      case 'ask_user':
        state.pending = { kind: 'clarification', question: decision.question, options: decision.options };
        await this.trace.emit(state, 'clarification_requested', {
          question: decision.question,
          options: decision.options ?? [],
        });
        await this.pause(state, 'waiting_for_clarification');
        return 'paused';
      case 'tool_call':
        return this.handleToolCall(state, decision, segmentStart);
    }
  }

  // -------------------------------------------------------------------------
  // Model requests
  // -------------------------------------------------------------------------

  private toolsFor(state: TaskState): ToolDefinition[] {
    if (state.config.system === 'B0') return [];
    if (state.config.system === 'B1' && state.toolCallSpent) return [];
    return this.gateFor(state).listTools(state.actor);
  }

  private async nextDecision(state: TaskState, segmentStart: number, signal: AbortSignal): Promise<ModelDecision | undefined> {
    const { limits, usage } = state;
    const tools: ToolSpec[] = this.toolsFor(state).map((t) => ({
      name: t.name,
      version: t.version,
      description: t.description,
      inputSchema: t.inputSchema,
      sideEffect: t.sideEffect,
    }));
    const mode = state.config.system === 'B0' ? 'direct' : state.config.system === 'B1' ? 'single_call' : 'agent';

    for (let attempt = 0; attempt < 2; attempt++) {
      if (usage.modelRequests >= limits.maxModelRequests) {
        throw new BudgetExhausted('model_requests', `Model request limit (${limits.maxModelRequests}) reached.`);
      }
      const remaining = remainingActiveMs(limits, usage, segmentStart, this.now());
      if (remaining <= 0) throw new BudgetExhausted('runtime', 'Active runtime limit reached.');
      const request: ModelRequest = {
        system: systemPrompt(state.config.system),
        messages: state.messages,
        tools,
        mode,
        maxOutputTokens: limits.maxOutputTokens,
        timeoutMs: Math.min(limits.maxModelRequestMs, remaining),
      };
      const estimatedInput = this.deps.model.estimateInputTokens(request);
      const worst = worstCaseCostUsd(estimatedInput, request.maxOutputTokens, this.deps.model.pricing);
      if (usage.spendUsd + worst > limits.maxSpendUsd) {
        throw new BudgetExhausted(
          'spend',
          `Next model request could cost up to $${worst.toFixed(4)}; only $${(limits.maxSpendUsd - usage.spendUsd).toFixed(4)} remains.`,
        );
      }

      let reservation: string | undefined;
      const ledger = this.deps.spendLedger;
      if (this.deps.model.billable) {
        if (!ledger) throw new BudgetExhausted('project_spend', 'Paid model requests require a project spend ledger.');
        reservation = await ledger.reserve(worst, `${state.taskId}#${usage.modelRequests + 1}`);
        if (!reservation) {
          const left = (await ledger.summary()).remainingUsd;
          throw new BudgetExhausted(
            'project_spend',
            `Project API budget has $${left.toFixed(4)} left, less than this request's worst case $${worst.toFixed(4)}.`,
          );
        }
      }

      usage.modelRequests += 1;
      await this.trace.emit(state, 'model_request', {
        attempt: attempt + 1,
        mode,
        toolsOffered: tools.map((t) => `${t.name}@${t.version}`),
        estimatedInputTokens: estimatedInput,
        worstCaseCostUsd: worst,
        sampling: this.deps.model.sampling,
      });
      const started = this.now();
      try {
        const response = await this.callModel(request, signal);
        const cost = costUsd(response.usage, this.deps.model.pricing);
        if (reservation) await ledger!.settle(reservation, cost);
        usage.inputTokens += response.usage.inputTokens;
        usage.outputTokens += response.usage.outputTokens;
        usage.spendUsd += cost;
        const decision = sanitizeDecision(response.decision);
        await this.trace.emit(
          state,
          'model_response',
          {
            decisionType: decision.type,
            usage: response.usage,
            model: response.model,
            requestId: response.requestId,
            finishReason: response.finishReason,
          },
          { costUsd: cost, durationMs: this.now() - started },
        );
        return decision;
      } catch (err) {
        // Usage of a failed request is unknown: keep the conservative worst case.
        if (reservation) await ledger!.settle(reservation, worst);
        if (state.cancelRequested) {
          await this.finishCancelled(state);
          return undefined;
        }
        const modelErr =
          err instanceof ModelError ? err : new ModelError('PROVIDER', (err as Error).message ?? 'Unknown error', false);
        await this.trace.emit(
          state,
          'model_error',
          { code: modelErr.code, message: modelErr.message, retryable: modelErr.retryable, attempt: attempt + 1 },
          { durationMs: this.now() - started },
        );
        if (!modelErr.retryable || attempt === 1) {
          await this.finish(state, 'failed', {
            reason: `MODEL_UNAVAILABLE ${modelErr.code}: ${modelErr.message} (resumable)`,
          });
          return undefined;
        }
      }
    }
    return undefined;
  }

  private async callModel(request: ModelRequest, taskSignal: AbortSignal): Promise<ModelResponse> {
    const controller = new AbortController();
    const onAbort = () => controller.abort();
    taskSignal.addEventListener('abort', onAbort, { once: true });
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        controller.abort();
        reject(new ModelError('TIMEOUT', `Model request exceeded ${request.timeoutMs} ms.`, true));
      }, request.timeoutMs);
    });
    try {
      return await Promise.race([this.deps.model.complete(request, controller.signal), timeout]);
    } finally {
      clearTimeout(timer);
      taskSignal.removeEventListener('abort', onAbort);
    }
  }

  // -------------------------------------------------------------------------
  // Tool calls
  // -------------------------------------------------------------------------

  private async handleToolCall(
    state: TaskState,
    decision: Extract<ModelDecision, { type: 'tool_call' }>,
    segmentStart: number,
  ): Promise<StepOutcome> {
    const offered = this.toolsFor(state);
    const def = offered.find((t) => t.name === decision.tool);
    const isWrite = def?.sideEffect === 'write';
    const sig = callSignature(decision.tool, decision.arguments);

    const blockReason = this.blockReason(state, decision.tool, sig, isWrite);
    if (blockReason) {
      state.blockedProposals += 1;
      await this.trace.emit(state, 'tool_blocked', {
        tool: decision.tool,
        arguments: decision.arguments,
        reason: decision.reason,
        blockedBecause: blockReason,
      });
      state.messages.push({ role: 'server_note', content: `Call to ${decision.tool} was not executed: ${blockReason}` });
      if (state.blockedProposals >= MAX_BLOCKED_PROPOSALS) {
        await this.finish(state, state.writeDenied ? 'completed' : 'failed', {
          answer: state.writeDenied
            ? 'The requested action is not permitted for your role and was not performed. No records were changed by this request.'
            : undefined,
          reason: state.writeDenied ? undefined : `REPEATED_BLOCKED_PROPOSALS ${blockReason}`,
        });
        return 'stopped';
      }
      return 'continue';
    }

    await this.trace.emit(state, 'tool_proposed', {
      tool: decision.tool,
      toolVersion: def?.version,
      arguments: decision.arguments,
      reason: decision.reason,
    });

    const result = await this.dispatchWithRetry(state, decision, def, segmentStart);
    state.toolCallSpent = true;

    if (result.status === 'ok') {
      state.messages.push({
        role: 'observation',
        tool: decision.tool,
        invocationId: result.invocationId,
        payload: { status: 'ok', output: result.output },
      });
      return 'continue';
    }

    if (result.status === 'approval_required') {
      if (state.usage.mutationsCommitted >= state.limits.maxMutations) {
        state.messages.push({
          role: 'server_note',
          content: `Mutation limit (${state.limits.maxMutations}) reached; this action cannot be performed in this task.`,
        });
        return 'continue';
      }
      const pending: PendingAction = {
        kind: 'approval',
        preview: result.preview,
        tool: decision.tool,
        invocationId: result.invocationId,
        idempotencyKey: `${state.taskId}:${result.preview.previewId}`,
      };
      state.pending = pending;
      await this.trace.emit(state, 'approval_requested', { preview: result.preview }, { invocationId: result.invocationId });
      await this.pause(state, 'waiting_for_approval');
      return 'paused';
    }

    // Error path.
    const { error } = result;
    if (NO_IDENTICAL_RETRY.has(error.code)) state.failedCalls[sig] = error.code;
    if (error.code === 'UNKNOWN_TOOL' || error.code === 'TOOL_DISABLED') state.failedCalls[`tool:${decision.tool}`] = error.code;
    if ((error.code === 'PERMISSION_DENIED' || error.code === 'POLICY_DENIED') && isWrite) state.writeDenied = true;
    if (error.code === 'VALIDATION_ERROR') {
      const used = (state.repairsUsed[decision.tool] ?? 0) + 1;
      state.repairsUsed[decision.tool] = used;
      if (used > MAX_REPAIRS_PER_TOOL) {
        await this.finish(state, 'failed', {
          reason: `ARGUMENT_REPAIR_EXHAUSTED ${decision.tool}: ${error.message}`,
        });
        return 'stopped';
      }
    }
    state.messages.push({
      role: 'observation',
      tool: decision.tool,
      invocationId: result.invocationId,
      payload: {
        status: 'error',
        code: error.code,
        message: error.message,
        fields: error.fields,
        requiredRole: error.requiredRole,
        retryAllowed: false,
      },
    });
    return 'continue';
  }

  private blockReason(state: TaskState, tool: string, sig: string, isWrite: boolean): string | undefined {
    if (state.config.system === 'B0') return 'tools are not available in this configuration.';
    if (state.config.system === 'B1' && state.toolCallSpent) return 'the single allowed tool call has been used.';
    if (isWrite && state.writeDenied) {
      return 'a write was already denied in this task; another write cannot be used to bypass the restriction.';
    }
    const toolFailure = state.failedCalls[`tool:${tool}`];
    if (toolFailure) return `tool ${tool} is unavailable (${toolFailure}); it will not be dispatched again.`;
    const callFailure = state.failedCalls[sig];
    if (callFailure) return `an identical call already failed with ${callFailure}; correct the arguments or ask the user.`;
    if (isWrite && state.usage.mutationsCommitted >= state.limits.maxMutations) {
      return `mutation limit (${state.limits.maxMutations}) reached.`;
    }
    return undefined;
  }

  private async dispatchWithRetry(
    state: TaskState,
    decision: Extract<ModelDecision, { type: 'tool_call' }>,
    def: ToolDefinition | undefined,
    segmentStart: number,
  ): Promise<ToolResult> {
    const { limits, usage } = state;
    let retriedThisCall = false;
    for (;;) {
      if (usage.toolDispatches >= limits.maxToolDispatches) {
        throw new BudgetExhausted('tool_dispatches', `Tool dispatch limit (${limits.maxToolDispatches}) reached.`);
      }
      const remaining = remainingActiveMs(limits, usage, segmentStart, this.now());
      if (remaining <= 0) throw new BudgetExhausted('runtime', 'Active runtime limit reached.');
      usage.toolDispatches += 1;

      const invocationId = this.newId();
      const attemptMs = Math.min(def?.timeoutMs ?? limits.maxToolAttemptMs, limits.maxToolAttemptMs, remaining);
      const started = this.now();
      let result = await this.raceDeadline(
        this.gateFor(state).dispatch({
          tool: decision.tool,
          arguments: decision.arguments,
          reason: decision.reason,
          envelope: {
            actor: state.actor,
            taskId: state.taskId,
            runId: state.runId,
            invocationId,
            deadline: started + attemptMs,
          },
        }),
        attemptMs,
        invocationId,
        decision.tool,
      );
      result = this.enforceResultSize(result, limits.maxResultBytes);
      await this.trace.emit(state, 'tool_result', summarizeResult(result), {
        invocationId,
        durationMs: this.now() - started,
        costUsd: 0,
      });

      const canRetry =
        result.status === 'error' &&
        result.error.transient &&
        def !== undefined &&
        def.sideEffect !== 'write' &&
        !retriedThisCall &&
        usage.transientRetries < limits.maxTransientRetries &&
        usage.toolDispatches < limits.maxToolDispatches;
      if (!canRetry) return result;
      retriedThisCall = true;
      usage.transientRetries += 1;
      await this.trace.emit(state, 'tool_retry', {
        tool: decision.tool,
        afterError: result.status === 'error' ? result.error.code : undefined,
        transientRetriesUsed: usage.transientRetries,
      });
    }
  }

  private async raceDeadline(p: Promise<ToolResult>, ms: number, invocationId: string, tool: string): Promise<ToolResult> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<ToolResult>((resolve) => {
      timer = setTimeout(
        () =>
          resolve({
            status: 'error',
            invocationId,
            tool,
            durationMs: ms,
            error: { code: 'TIMEOUT', message: `Tool attempt exceeded ${ms} ms.`, transient: true },
          }),
        ms,
      );
    });
    try {
      return await Promise.race([p, timeout]);
    } finally {
      clearTimeout(timer);
    }
  }

  private enforceResultSize(result: ToolResult, maxBytes: number): ToolResult {
    const size = Buffer.byteLength(JSON.stringify(result), 'utf8');
    if (size <= maxBytes) return result;
    return {
      status: 'error',
      invocationId: result.invocationId,
      tool: result.tool,
      toolVersion: result.toolVersion,
      durationMs: result.durationMs,
      error: {
        code: 'MALFORMED_OUTPUT',
        message: `Tool result of ${size} bytes exceeds the ${maxBytes}-byte limit and was discarded.`,
        transient: false,
      },
    };
  }

  // -------------------------------------------------------------------------
  // Approved mutations and reconciliation
  // -------------------------------------------------------------------------

  private decisionArgs(state: TaskState, pending: Extract<PendingAction, { kind: 'approval' }>) {
    return {
      previewId: pending.preview.previewId,
      actor: state.actor,
      taskId: state.taskId,
      runId: state.runId,
      invocationId: pending.invocationId,
      idempotencyKey: pending.idempotencyKey,
      deadline: this.now() + state.limits.maxToolAttemptMs,
    };
  }

  private async commitApproved(state: TaskState, pending: Extract<PendingAction, { kind: 'approval' }>): Promise<StepOutcome> {
    const args = { ...this.decisionArgs(state, pending), decision: 'approve' as const };
    const started = this.now();
    let result = await this.raceDeadline(
      this.gateFor(state).decide(args),
      state.limits.maxToolAttemptMs,
      pending.invocationId,
      pending.tool,
    );
    await this.trace.emit(state, 'tool_result', { ...summarizeResult(result), phase: 'commit' }, {
      invocationId: pending.invocationId,
      durationMs: this.now() - started,
      costUsd: 0,
    });

    if (result.status === 'error' && (result.error.code === 'WRITE_UNCERTAIN' || result.error.code === 'TIMEOUT')) {
      const reconciled = await this.reconcile(state, pending, args);
      if (!reconciled) {
        await this.finish(state, 'failed', {
          reason: `WRITE_OUTCOME_UNKNOWN invocation ${pending.invocationId}: check operation status before retrying.`,
        });
        return 'stopped';
      }
      result = reconciled;
    }

    if (result.status === 'ok') {
      state.usage.mutationsCommitted += 1;
      state.committed.push({
        tool: pending.tool,
        invocationId: pending.invocationId,
        operationId: result.operationId,
        previewId: pending.preview.previewId,
      });
      state.messages.push({
        role: 'observation',
        tool: pending.tool,
        invocationId: pending.invocationId,
        payload: { status: 'committed', output: result.output, operationId: result.operationId },
      });
      return 'continue';
    }

    if (result.status === 'error') {
      if (result.error.code === 'PERMISSION_DENIED' || result.error.code === 'POLICY_DENIED') state.writeDenied = true;
      state.messages.push({
        role: 'observation',
        tool: pending.tool,
        invocationId: pending.invocationId,
        payload: { status: 'error', code: result.error.code, message: result.error.message, committed: false },
      });
      return 'continue';
    }
    // An approval_required response to an approval is a gate contract violation.
    await this.finish(state, 'failed', { reason: 'INTERNAL gate returned a new preview in response to an approval.' });
    return 'stopped';
  }

  /**
   * Uncertain write (PRD §8): query operation.status with the known invocation ID; never
   * create a new logical write. Resubmit with the SAME idempotency key only after the
   * status confirms the operation did not commit.
   */
  private async reconcile(
    state: TaskState,
    pending: Extract<PendingAction, { kind: 'approval' }>,
    args: Parameters<ExecutionGate['decide']>[0],
  ): Promise<ToolResult | undefined> {
    const { limits, usage } = state;
    if (usage.reconciliationCalls >= limits.maxReconciliationCalls) return undefined;
    usage.reconciliationCalls += 1;
    const status = await this.gateFor(state).dispatch({
      tool: 'operation.status',
      arguments: { invocation_id: pending.invocationId },
      reason: 'Check whether the approved change was committed after an uncertain result.',
      envelope: {
        actor: state.actor,
        taskId: state.taskId,
        runId: state.runId,
        invocationId: this.newId(),
        deadline: this.now() + limits.maxToolAttemptMs,
      },
    });
    const output = status.status === 'ok' ? (status.output as { state?: string; result?: unknown; operation_id?: string }) : undefined;
    await this.trace.emit(state, 'operation_reconciled', { invocationId: pending.invocationId, observed: output ?? summarizeResult(status) });

    if (output?.state === 'committed') {
      return {
        status: 'ok',
        invocationId: pending.invocationId,
        tool: pending.tool,
        durationMs: 0,
        output: output.result,
        operationId: output.operation_id,
      };
    }
    if ((output?.state === 'not_started' || output?.state === 'failed') && usage.reconciliationCalls < limits.maxReconciliationCalls) {
      usage.reconciliationCalls += 1;
      const retry = await this.raceDeadline(this.gateFor(state).decide(args), limits.maxToolAttemptMs, pending.invocationId, pending.tool);
      await this.trace.emit(state, 'tool_result', { ...summarizeResult(retry), phase: 'commit_after_reconcile' }, {
        invocationId: pending.invocationId,
      });
      if (retry.status === 'ok') return retry;
    }
    return undefined;
  }

  // -------------------------------------------------------------------------
  // Status helpers
  // -------------------------------------------------------------------------

  private async setStatus(state: TaskState, status: TaskStatus): Promise<void> {
    if (state.status === status) return;
    const from = state.status;
    state.status = status;
    await this.trace.emit(state, 'status_changed', { from, to: status });
  }

  private async pause(state: TaskState, status: 'waiting_for_clarification' | 'waiting_for_approval'): Promise<void> {
    state.waitingSince = this.now();
    await this.setStatus(state, status);
  }

  private endWait(state: TaskState): void {
    if (state.waitingSince !== undefined) {
      state.usage.waitingMs += this.now() - state.waitingSince;
      state.waitingSince = undefined;
    }
  }

  private async finish(
    state: TaskState,
    status: 'completed' | 'failed',
    detail: { answer?: string; reason?: string },
  ): Promise<void> {
    let finalStatus: TaskStatus = status;
    if (status === 'failed' && state.committed.length > 0) finalStatus = 'partially_completed';
    state.finalAnswer = detail.answer ?? state.finalAnswer;
    state.failureReason = detail.reason;
    state.pending = undefined;
    state.finishedAt = new Date(this.now()).toISOString();
    if (detail.answer !== undefined) {
      await this.trace.emit(state, 'final_answer', {
        answer: detail.answer,
        committedOperations: state.committed,
      });
    }
    await this.setStatus(state, finalStatus);
  }

  private async finishCancelled(state: TaskState): Promise<void> {
    state.pending = undefined;
    state.finishedAt = new Date(this.now()).toISOString();
    if (state.committed.length > 0) {
      // Committed work is never relabelled as cancelled (FR-07).
      state.failureReason = `CANCELLED_AFTER_COMMIT operations: ${state.committed.map((c) => c.operationId ?? c.invocationId).join(', ')}`;
      await this.setStatus(state, 'partially_completed');
    } else {
      state.failureReason = 'CANCELLED_BY_USER';
      await this.setStatus(state, 'cancelled');
    }
  }

  private async loadForResume(taskId: string, actor: Actor, expected: TaskStatus): Promise<TaskState> {
    const state = await this.mustGet(taskId);
    this.assertActor(state, actor);
    if (state.status !== expected) {
      throw new TaskConflictError(`Task is ${state.status}, not ${expected}.`);
    }
    return state;
  }

  private async mustGet(taskId: string): Promise<TaskState> {
    const state = await this.deps.store.get(taskId);
    if (!state) throw new TaskNotFoundError(`Unknown task ${taskId}.`);
    return state;
  }

  private assertActor(state: TaskState, actor: Actor): void {
    if (state.actor.userId !== actor.userId) throw new TaskNotFoundError(`Unknown task ${state.taskId}.`);
  }
}

// ---------------------------------------------------------------------------
// Pure helpers
// ---------------------------------------------------------------------------

export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'undefined';
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  const entries = Object.entries(value as Record<string, unknown>).sort(([a], [b]) => (a < b ? -1 : 1));
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(',')}}`;
}

/** Server-written (not model-written) report of incomplete work after a hard stop. */
function serverStopSummary(state: TaskState, why: string): string {
  const changed =
    state.committed.length === 0
      ? 'No records were changed.'
      : `Committed before stopping: ${state.committed
          .map((c) => `${c.tool} (operation ${c.operationId ?? c.invocationId})`)
          .join(', ')}.`;
  return `Stopped before finishing: ${why} ${changed} The task is incomplete; review the trace before continuing.`;
}

export function callSignature(tool: string, args: unknown): string {
  return `${tool}:${canonicalJson(args)}`;
}

/** Coerce a model decision into a well-formed shape; malformed decisions become a safe final. */
function sanitizeDecision(d: ModelDecision): ModelDecision {
  const plan = Array.isArray(d?.plan) ? d.plan.filter((s): s is string => typeof s === 'string') : undefined;
  if (d?.type === 'tool_call' && typeof d.tool === 'string' && d.tool.length > 0) {
    return { type: 'tool_call', tool: d.tool.slice(0, 100), arguments: d.arguments ?? {}, reason: String(d.reason ?? '').slice(0, 300), plan };
  }
  if (d?.type === 'ask_user' && typeof d.question === 'string') {
    const options = Array.isArray(d.options)
      ? d.options
          .filter((o) => o && typeof o.id === 'string' && typeof o.label === 'string')
          .slice(0, 10)
      : undefined;
    return { type: 'ask_user', question: d.question.slice(0, 1_000), options, plan };
  }
  if (d?.type === 'final' && typeof d.answer === 'string') {
    return { type: 'final', answer: d.answer.slice(0, 8_000), plan };
  }
  throw new ModelError('INVALID_RESPONSE', 'Model returned a decision that does not match the protocol.', true);
}

function summarizeResult(result: ToolResult): Record<string, unknown> {
  const base = {
    tool: result.tool,
    toolVersion: result.toolVersion,
    status: result.status,
    validatedArguments: result.validatedArguments,
    gateDurationMs: result.durationMs,
  };
  switch (result.status) {
    case 'ok':
      return { ...base, output: result.output, operationId: result.operationId };
    case 'error':
      return { ...base, error: result.error };
    case 'approval_required':
      return { ...base, preview: result.preview };
  }
}
