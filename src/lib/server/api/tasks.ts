/**
 * Task and trace API (handoff: Ashok → Dereck, PRD §15).
 *
 * Framework-neutral: a Web-standard `(Request) => Promise<Response>` handler that a
 * SvelteKit `+server.ts` route (or any fetch-style server) can call directly.
 *
 *   POST /api/tasks                     { input, system? }           → 202 TaskView
 *   GET  /api/tasks                                                   → { tasks: TaskSummary[] }
 *   GET  /api/tasks/:id                                               → TaskView
 *   GET  /api/tasks/:id/trace?after=N                                 → { events: TraceEvent[] }
 *   GET  /api/tasks/:id/events          (SSE; Last-Event-ID or ?after) → live TraceEvents
 *   POST /api/tasks/:id/clarification   { answer }                    → 202 TaskView
 *   POST /api/tasks/:id/approval        { decision, previewId }       → 202 TaskView
 *   POST /api/tasks/:id/cancel                                        → 200 TaskView
 *   POST /api/tasks/:id/resume                                        → 202 TaskView
 *
 * POSTs return as soon as the request is accepted; execution continues in the
 * background and is observed through /events or by polling.
 */
import type { ActionPreview, Actor, SystemId, TaskStatus, TraceEvent } from '../../shared/contracts';
import { TERMINAL_STATUSES } from '../../shared/contracts';
import type { ClarificationOption } from '../agent/model/types';
import {
  Orchestrator,
  TaskConflictError,
  TaskInputError,
  TaskNotFoundError,
  type TaskHandle,
} from '../agent/orchestrator';
import type { CommittedOperation, TaskState, TaskStore } from '../agent/store';
import { StaleTaskError } from '../agent/store';
import { parseRegistryChanges, ReplayPermissionError, type ReplayService } from '../agent/replay';
import { compareRuns } from '../evaluation/compare';

export interface TaskApiDeps {
  orchestrator: Orchestrator;
  store: TaskStore;
  /** Resolve the authenticated actor from the session. Never from the request body. */
  resolveActor: (request: Request) => Promise<Actor | undefined>;
  /** Origins allowed to call mutating routes (CSRF protection). */
  allowedOrigins: string[];
  /** Systems a caller may select. Defaults to the product configuration only. */
  allowedSystems?: SystemId[];
  onBackgroundError?: (err: unknown, taskId: string) => void;
  heartbeatMs?: number;
  /** Enables /replay, /history and /compare. */
  replay?: ReplayService;
}

export interface TaskView {
  taskId: string;
  runId: string;
  status: TaskStatus;
  input: string;
  plan: string[];
  pending?:
    | { kind: 'clarification'; question: string; options: ClarificationOption[] }
    | { kind: 'approval'; preview: ActionPreview };
  finalAnswer?: string;
  failureReason?: string;
  resumable: boolean;
  committed: CommittedOperation[];
  config: TaskState['config'];
  usage: {
    toolAttempts: number;
    modelRequests: number;
    activeMs: number;
    waitingMs: number;
    inputTokens: number;
    outputTokens: number;
    costUsd: number;
    mutationsCommitted: number;
  };
  remaining: { toolAttempts: number; modelRequests: number; activeMs: number; spendUsd: number; mutations: number };
  startedAt: string;
  updatedAt: string;
  finishedAt?: string;
  lastTraceSeq: number;
  /** Starting business state and tool configuration; present when the run can be replayed. */
  start?: { stateHash: string; registryVersion: string; businessClock?: string };
  /** Why this run cannot be replayed, when replay is enabled but its start was not recorded. */
  replayUnavailable?: string;
  /** Set on a fresh replay. */
  replayOf?: { taskId: string; runId: string; registryChanges: Array<{ tool: string; enabled?: boolean; version?: string }> };
}

export type TaskSummary = Pick<TaskView, 'taskId' | 'status' | 'input' | 'startedAt' | 'updatedAt' | 'finalAnswer'>;

const MAX_BODY_BYTES = 16 * 1024;
const MUTATING = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

export function toTaskView(s: TaskState): TaskView {
  const { usage: u, limits: l } = s;
  return {
    taskId: s.taskId,
    runId: s.runId,
    status: s.status,
    input: s.input,
    plan: s.plan,
    pending:
      s.pending?.kind === 'clarification'
        ? { kind: 'clarification', question: s.pending.question, options: s.pending.options ?? [] }
        : s.pending?.kind === 'approval'
          ? { kind: 'approval', preview: s.pending.preview }
          : undefined,
    finalAnswer: s.finalAnswer,
    failureReason: s.failureReason,
    resumable: s.status === 'failed' && (s.failureReason?.startsWith('MODEL_UNAVAILABLE') ?? false),
    committed: s.committed,
    config: s.config,
    usage: {
      toolAttempts: u.toolDispatches,
      modelRequests: u.modelRequests,
      activeMs: u.activeMs,
      waitingMs: u.waitingMs,
      inputTokens: u.inputTokens,
      outputTokens: u.outputTokens,
      costUsd: u.spendUsd,
      mutationsCommitted: u.mutationsCommitted,
    },
    remaining: {
      toolAttempts: Math.max(0, l.maxToolDispatches - u.toolDispatches),
      modelRequests: Math.max(0, l.maxModelRequests - u.modelRequests),
      activeMs: Math.max(0, l.maxActiveMs - u.activeMs),
      spendUsd: Math.max(0, l.maxSpendUsd - u.spendUsd),
      mutations: Math.max(0, l.maxMutations - u.mutationsCommitted),
    },
    startedAt: s.startedAt,
    updatedAt: s.updatedAt,
    finishedAt: s.finishedAt,
    lastTraceSeq: s.traceSeq,
    start: s.start
      ? { stateHash: s.start.stateHash, registryVersion: s.start.registryVersion, businessClock: s.start.businessClock }
      : undefined,
    replayUnavailable: s.replayUnavailable,
    replayOf: s.replay
      ? { taskId: s.replay.sourceTaskId, runId: s.replay.sourceRunId, registryChanges: s.replay.registryChanges }
      : undefined,
  };
}

class HttpError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

const json = (status: number, body: unknown, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', ...headers },
  });

export function createTaskApi(deps: TaskApiDeps): (request: Request) => Promise<Response> {
  const allowedSystems = deps.allowedSystems ?? ['P'];
  const heartbeatMs = deps.heartbeatMs ?? 15_000;

  const background = (handle: TaskHandle) => {
    handle.completion.catch((err) => deps.onBackgroundError?.(err, handle.taskId));
  };

  const requireReplay = (): ReplayService => {
    if (!deps.replay) throw new HttpError(404, 'not_found', 'Replay is not enabled on this server.');
    return deps.replay;
  };

  const view = async (taskId: string, actor: Actor): Promise<TaskView> => {
    const state = await deps.orchestrator.getTask(taskId);
    if (!state || state.actor.userId !== actor.userId) throw new HttpError(404, 'not_found', 'Task not found.');
    return toTaskView(state);
  };

  async function readBody(request: Request): Promise<Record<string, unknown>> {
    const type = request.headers.get('content-type') ?? '';
    if (!type.includes('application/json')) throw new HttpError(415, 'unsupported_media_type', 'Use application/json.');
    const text = await request.text();
    if (Buffer.byteLength(text, 'utf8') > MAX_BODY_BYTES) throw new HttpError(413, 'too_large', 'Request body too large.');
    try {
      const parsed = JSON.parse(text || '{}');
      if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error();
      return parsed as Record<string, unknown>;
    } catch {
      throw new HttpError(400, 'invalid_json', 'Body must be a JSON object.');
    }
  }

  function checkOrigin(request: Request): void {
    if (!MUTATING.has(request.method)) return;
    const origin = request.headers.get('origin');
    const self = new URL(request.url).origin;
    if (!origin || (origin !== self && !deps.allowedOrigins.includes(origin))) {
      throw new HttpError(403, 'bad_origin', 'Cross-origin request rejected.');
    }
  }

  function events(request: Request, taskId: string, afterSeq: number): Response {
    const encoder = new TextEncoder();
    let cleanup = () => {};
    const stream = new ReadableStream<Uint8Array>({
      start: async (controller) => {
        let lastSent = afterSeq;
        let closed = false;
        const close = () => {
          if (closed) return;
          closed = true;
          cleanup();
          try {
            controller.close();
          } catch {
            /* already closed */
          }
        };
        const send = (e: TraceEvent) => {
          if (closed || e.seq <= lastSent) return;
          lastSent = e.seq;
          controller.enqueue(encoder.encode(`id: ${e.seq}\nevent: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`));
          if (e.type === 'status_changed' && TERMINAL_STATUSES.includes(e.data.to as TaskStatus)) close();
        };
        // Subscribe first and buffer, then replay stored events, so nothing is lost in between.
        const buffered: TraceEvent[] = [];
        let replaying = true;
        const unsubscribe = deps.orchestrator.trace.subscribe((e) => {
          if (e.taskId !== taskId) return;
          if (replaying) buffered.push(e);
          else send(e);
        });
        const heartbeat = setInterval(() => {
          if (!closed) controller.enqueue(encoder.encode(': keep-alive\n\n'));
        }, heartbeatMs);
        cleanup = () => {
          unsubscribe();
          clearInterval(heartbeat);
        };
        request.signal.addEventListener('abort', close, { once: true });

        for (const e of await deps.store.listTrace(taskId, afterSeq)) send(e);
        replaying = false;
        for (const e of buffered.sort((a, b) => a.seq - b.seq)) send(e);

        const state = await deps.orchestrator.getTask(taskId);
        if (state && TERMINAL_STATUSES.includes(state.status)) close();
      },
      cancel: () => cleanup(),
    });
    return new Response(stream, {
      headers: {
        'content-type': 'text/event-stream; charset=utf-8',
        'cache-control': 'no-store',
        connection: 'keep-alive',
      },
    });
  }

  async function route(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const parts = url.pathname.replace(/\/+$/, '').split('/').filter(Boolean); // ['api','tasks',id?,action?]
    if (parts[0] !== 'api' || parts[1] !== 'tasks' || parts.length > 4) {
      throw new HttpError(404, 'not_found', 'No such route.');
    }
    checkOrigin(request);
    const actor = await deps.resolveActor(request);
    if (!actor) throw new HttpError(401, 'unauthenticated', 'Sign in required.');
    const [, , taskId, action] = parts;
    const { method } = request;
    const o = deps.orchestrator;

    if (!taskId) {
      if (method === 'GET') {
        const limit = Math.min(100, Math.max(1, Number(url.searchParams.get('limit') ?? 50) || 50));
        const tasks = (await deps.store.listTasks(actor.userId, limit)).map((t) => {
          const { taskId: id, status, input, startedAt, updatedAt, finalAnswer } = toTaskView(t);
          return { taskId: id, status, input, startedAt, updatedAt, finalAnswer } satisfies TaskSummary;
        });
        return json(200, { tasks });
      }
      if (method === 'POST') {
        const body = await readBody(request);
        if (typeof body.input !== 'string') throw new HttpError(400, 'invalid_input', '"input" must be a string.');
        const system = (body.system ?? 'P') as SystemId;
        if (!allowedSystems.includes(system)) throw new HttpError(400, 'invalid_system', `System ${system} is not available.`);
        const handle = o.beginTask({ input: body.input, actor, system });
        background(handle);
        return json(202, await view(handle.taskId, actor), { location: `/api/tasks/${handle.taskId}` });
      }
      throw new HttpError(405, 'method_not_allowed', 'Method not allowed.');
    }

    if (!action) {
      if (method !== 'GET') throw new HttpError(405, 'method_not_allowed', 'Method not allowed.');
      return json(200, await view(taskId, actor));
    }

    if (action === 'trace' || action === 'events') {
      if (method !== 'GET') throw new HttpError(405, 'method_not_allowed', 'Method not allowed.');
      await view(taskId, actor); // ownership check
      const after = Number(request.headers.get('last-event-id') ?? url.searchParams.get('after') ?? 0) || 0;
      if (action === 'trace') return json(200, { events: await deps.store.listTrace(taskId, after) });
      return events(request, taskId, after);
    }

    if (action === 'history' || action === 'compare') {
      if (method !== 'GET') throw new HttpError(405, 'method_not_allowed', 'Method not allowed.');
      const replay = requireReplay();
      if (action === 'history') return json(200, await replay.historical(taskId, actor));
      const other = url.searchParams.get('with');
      if (!other) throw new HttpError(400, 'invalid_input', 'Query parameter "with" (the other task ID) is required.');
      const [a, b] = await Promise.all([replay.historical(taskId, actor), replay.historical(other, actor)]);
      const [stateA, stateB] = await Promise.all([replay.visible(taskId, actor), replay.visible(other, actor)]);
      return json(200, compareRuns({ state: stateA, trace: a.trace }, { state: stateB, trace: b.trace }));
    }

    if (method !== 'POST') throw new HttpError(405, 'method_not_allowed', 'Method not allowed.');
    switch (action) {
      case 'replay': {
        const replay = requireReplay();
        const body = await readBody(request);
        const system = body.system === undefined ? undefined : (body.system as SystemId);
        if (system !== undefined && !allowedSystems.includes(system)) {
          throw new HttpError(400, 'invalid_system', `System ${String(system)} is not available.`);
        }
        const handle = await replay.beginFresh({
          sourceTaskId: taskId,
          actor,
          registryChanges: parseRegistryChanges(body.registryChanges),
          system,
        });
        background(handle);
        return json(202, await view(handle.taskId, actor), { location: `/api/tasks/${handle.taskId}` });
      }
      case 'clarification': {
        const body = await readBody(request);
        if (typeof body.answer !== 'string') throw new HttpError(400, 'invalid_input', '"answer" must be a string.');
        background(await o.beginClarification(taskId, actor, body.answer));
        return json(202, await view(taskId, actor));
      }
      case 'approval': {
        const body = await readBody(request);
        if (body.decision !== 'approve' && body.decision !== 'decline') {
          throw new HttpError(400, 'invalid_input', '"decision" must be "approve" or "decline".');
        }
        if (typeof body.previewId !== 'string') {
          throw new HttpError(400, 'invalid_input', '"previewId" of the preview shown to the user is required.');
        }
        background(await o.beginApproval(taskId, actor, body.decision, body.previewId));
        return json(202, await view(taskId, actor));
      }
      case 'cancel':
        await o.cancel(taskId, actor);
        return json(200, await view(taskId, actor));
      case 'resume':
        background(await o.beginProviderResume(taskId, actor));
        return json(202, await view(taskId, actor));
      default:
        throw new HttpError(404, 'not_found', 'No such route.');
    }
  }

  return async (request: Request): Promise<Response> => {
    try {
      return await route(request);
    } catch (err) {
      if (err instanceof HttpError) return json(err.status, { error: err.code, message: err.message });
      if (err instanceof TaskNotFoundError) return json(404, { error: 'not_found', message: 'Task not found.' });
      if (err instanceof TaskInputError) return json(400, { error: 'invalid_input', message: err.message });
      if (err instanceof ReplayPermissionError) return json(403, { error: 'forbidden', message: err.message });
      if (err instanceof TaskConflictError || err instanceof StaleTaskError) {
        return json(409, { error: 'conflict', message: err.message });
      }
      deps.onBackgroundError?.(err, 'request');
      return json(500, { error: 'internal', message: 'Internal error.' });
    }
  };
}
