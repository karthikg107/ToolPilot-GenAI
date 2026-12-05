/**
 * Replay execution support (PRD §10 "Replay semantics", J6, FR-12). Owner: Ashok.
 *
 * - Every task records the business-state hash and full tool configuration it started
 *   from. The state itself is stored once per distinct hash (content-addressed).
 * - Historical replay reads the saved run record and trace. It never calls a tool.
 * - Fresh replay starts a new task (new task and run IDs) with the same input, on an
 *   isolated sandbox gate built from the recorded start state, optionally with
 *   sandbox-only tool changes (disable a tool, select a version). Mutations need fresh
 *   approvals because the sandbox issues its own previews. The live gate and the
 *   original task's records are never touched.
 *
 * This module is gate-agnostic: the application supplies a ReplayEnvironment that knows
 * how to capture and isolate its gate (see replay-sqlite-gate.ts for Karthik's gate).
 */
import { createHash } from 'node:crypto';
import type { Actor, RunRecord, SystemId, TraceEvent } from '../../shared/contracts';
import type { ExecutionGate } from '../../shared/gate';
import { Orchestrator, TaskConflictError, TaskInputError, TaskNotFoundError, type TaskHandle } from './orchestrator';
import type { TaskState, TaskStore } from './store';

export interface ToolConfig {
  version: string;
  enabled: boolean;
}

/** Active configuration of every registered tool, enabled or not. */
export type RegistryConfig = Record<string, ToolConfig>;

/** A sandbox-only change applied to the recorded configuration for one replay. */
export interface RegistryChange {
  tool: string;
  enabled?: boolean;
  version?: string;
}

/** What a run started from: enough to rebuild the same environment later. */
export interface StartCapture {
  /** Hash of the starting business state, in the gate's own format when it provides one. */
  stateHash: string;
  registryVersion: string;
  registry: RegistryConfig;
  /**
   * The gate's business clock at the start (ISO). Refund eligibility and quote/preview
   * expiry depend on it, so a fresh replay's sandbox runs at this time.
   */
  businessClock?: string;
  capturedAt: string;
}

/** What a gate-specific capture returns. */
export interface CapturedState {
  snapshot: unknown;
  registry: RegistryConfig;
  /** The gate's own state hash; `hashState(snapshot)` is used when omitted. */
  stateHash?: string;
  /** The gate's business clock, epoch ms. */
  clockMs?: number;
}

/** Link from a fresh replay back to the run it replays. */
export interface ReplayOrigin {
  sourceTaskId: string;
  sourceRunId: string;
  /** In-process sandbox that executes this replay; lost on restart. */
  sandboxId: string;
  registryChanges: RegistryChange[];
}

/** A gate the replay layer can close when the sandbox is released. */
export type SandboxGate = ExecutionGate & { close?(): void };

/** Gate-specific capture and isolation, supplied by the application wiring. */
export interface ReplayEnvironment {
  /**
   * Business state, full tool configuration and business clock of `gate`, read
   * synchronously before any dispatch. Throw with a readable reason when the gate cannot
   * be captured; the task then runs normally but is marked as not replayable.
   */
  capture(gate: ExecutionGate): CapturedState;
  /**
   * A new gate over its own copy of `snapshot`, configured with `registry`, whose business
   * clock is `context.clockMs` when given. It must share no state with any other gate.
   * Throw for an unknown tool or version.
   */
  isolate(snapshot: unknown, registry: RegistryConfig, context: { clockMs?: number }): SandboxGate;
}

/**
 * A gate wrapper (for example an application adapter around a per-run gate) can expose the
 * concrete gate it delegates to under this key, so replay capture can reach it.
 */
export const REPLAY_TARGET: unique symbol = Symbol.for('toolpilot.replay.target');

/** The concrete gate behind `gate`, following REPLAY_TARGET links. */
export function replayTarget(gate: ExecutionGate): ExecutionGate {
  let current: ExecutionGate = gate;
  for (let i = 0; i < 5; i++) {
    const next = (current as { [REPLAY_TARGET]?: ExecutionGate })[REPLAY_TARGET];
    if (!next || next === current) break;
    current = next;
  }
  return current;
}

/** Content-addressed storage for captured business states. */
export interface SnapshotStore {
  put(hash: string, snapshot: unknown): Promise<void>;
  get(hash: string): Promise<unknown | undefined>;
}

export class InMemorySnapshotStore implements SnapshotStore {
  private readonly items = new Map<string, string>();
  async put(hash: string, snapshot: unknown): Promise<void> {
    if (!this.items.has(hash)) this.items.set(hash, JSON.stringify(snapshot));
  }
  async get(hash: string): Promise<unknown | undefined> {
    const raw = this.items.get(hash);
    return raw === undefined ? undefined : JSON.parse(raw);
  }
}

/** Raised when a replay task's sandbox no longer exists (for example after a restart). */
export class ReplaySandboxLostError extends Error {
  override name = 'ReplaySandboxLostError';
}

/** Raised when an actor may see a run but not change its tool configuration. */
export class ReplayPermissionError extends Error {
  override name = 'ReplayPermissionError';
}

const MAX_SANDBOXES = 50;
const MAX_REGISTRY_CHANGES = 20;

/**
 * Routes each task to its gate: the live gate for normal tasks, its own sandbox for a
 * fresh replay. A replay task never falls back to the live gate.
 */
export class SandboxGates {
  private readonly sandboxes = new Map<string, SandboxGate>();

  constructor(readonly live: ExecutionGate, private readonly max = MAX_SANDBOXES) {}

  gateFor(state: Pick<TaskState, 'taskId' | 'replay'>): ExecutionGate {
    if (!state.replay) return this.live;
    const gate = this.sandboxes.get(state.replay.sandboxId);
    if (!gate) {
      throw new ReplaySandboxLostError(
        `The replay sandbox for task ${state.taskId} no longer exists (sandboxes do not survive a restart). Start a new replay.`,
      );
    }
    return gate;
  }

  register(sandboxId: string, gate: SandboxGate): void {
    if (this.sandboxes.size >= this.max) {
      throw new TaskConflictError(`Too many active replays (${this.max}). Finish or cancel one first.`);
    }
    this.sandboxes.set(sandboxId, gate);
  }

  release(sandboxId: string): void {
    const gate = this.sandboxes.get(sandboxId);
    this.sandboxes.delete(sandboxId);
    gate?.close?.();
  }

  get active(): number {
    return this.sandboxes.size;
  }
}

/** Orchestrator dependency enabling start capture and sandbox routing. */
export interface ReplaySupport {
  environment: ReplayEnvironment;
  snapshots: SnapshotStore;
  gates: SandboxGates;
}

/** SHA-256 of canonical JSON (object keys sorted), so equal states hash equally. */
export function hashState(snapshot: unknown): string {
  return `sha256:${createHash('sha256').update(canonical(snapshot)).digest('hex')}`;
}

function canonical(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'null';
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  const obj = value as Record<string, unknown>;
  return `{${Object.keys(obj)
    .sort()
    .filter((k) => obj[k] !== undefined)
    .map((k) => `${JSON.stringify(k)}:${canonical(obj[k])}`)
    .join(',')}}`;
}

/** Apply sandbox-only changes to a recorded configuration. Unknown tools are rejected. */
export function applyRegistryChanges(base: RegistryConfig, changes: RegistryChange[]): RegistryConfig {
  if (changes.length > MAX_REGISTRY_CHANGES) throw new TaskInputError(`At most ${MAX_REGISTRY_CHANGES} tool changes.`);
  const next: RegistryConfig = structuredClone(base);
  for (const c of changes) {
    const current = next[c.tool];
    if (!current) throw new TaskInputError(`Unknown tool "${c.tool}" in replay configuration.`);
    if (c.enabled === undefined && c.version === undefined) {
      throw new TaskInputError(`Change for "${c.tool}" sets neither "enabled" nor "version".`);
    }
    if (c.version !== undefined && !/^\d+\.\d+\.\d+$/.test(c.version)) {
      throw new TaskInputError(`Version "${c.version}" for "${c.tool}" is not a semantic version.`);
    }
    next[c.tool] = { version: c.version ?? current.version, enabled: c.enabled ?? current.enabled };
  }
  return next;
}

/** Validate untrusted JSON into RegistryChange[] (API input). */
export function parseRegistryChanges(raw: unknown): RegistryChange[] {
  if (raw === undefined) return [];
  if (!Array.isArray(raw)) throw new TaskInputError('"registryChanges" must be an array.');
  return raw.map((item, i) => {
    if (item === null || typeof item !== 'object' || Array.isArray(item)) {
      throw new TaskInputError(`registryChanges[${i}] must be an object.`);
    }
    const { tool, enabled, version, ...rest } = item as Record<string, unknown>;
    if (Object.keys(rest).length > 0) throw new TaskInputError(`registryChanges[${i}] has unknown fields.`);
    if (typeof tool !== 'string' || tool.length > 64) throw new TaskInputError(`registryChanges[${i}].tool must be a tool name.`);
    if (enabled !== undefined && typeof enabled !== 'boolean') throw new TaskInputError(`registryChanges[${i}].enabled must be a boolean.`);
    if (version !== undefined && (typeof version !== 'string' || version.length > 32)) {
      throw new TaskInputError(`registryChanges[${i}].version must be a version string.`);
    }
    return { tool, ...(enabled === undefined ? {} : { enabled }), ...(version === undefined ? {} : { version }) };
  });
}

export interface HistoricalRun {
  run: RunRecord;
  start?: StartCapture;
  replay?: ReplayOrigin;
  trace: TraceEvent[];
}

export interface FreshReplayRequest {
  sourceTaskId: string;
  actor: Actor;
  /** Sandbox-only tool changes; administrators only. */
  registryChanges?: RegistryChange[];
  /** Compared system for the replay; defaults to the source run's system. */
  system?: SystemId;
}

/**
 * Historical and fresh replay. Visibility: the run's owner, or any administrator (J6:
 * administrators compare executions). Changing the tool configuration of a replay is
 * administrator-only, and affects only the sandbox.
 */
export class ReplayService {
  constructor(
    private readonly deps: {
      orchestrator: Orchestrator;
      store: TaskStore;
      support: ReplaySupport;
      newId: () => string;
    },
  ) {}

  /** Saved run record and trace. Never invokes a tool or the model. */
  async historical(taskId: string, actor: Actor): Promise<HistoricalRun> {
    const state = await this.visible(taskId, actor);
    return {
      run: this.deps.orchestrator.toRunRecord(state),
      start: state.start,
      replay: state.replay,
      trace: await this.deps.store.listTrace(taskId),
    };
  }

  /** A task the actor may inspect (owner or administrator); 404 otherwise. */
  async visible(taskId: string, actor: Actor): Promise<TaskState> {
    const state = (await this.deps.orchestrator.getTask(taskId)) ?? undefined;
    if (!state || (state.actor.userId !== actor.userId && actor.role !== 'administrator')) {
      throw new TaskNotFoundError(`Unknown task ${taskId}.`);
    }
    return structuredClone(state);
  }

  /**
   * Start a fresh replay of `sourceTaskId` in an isolated sandbox. Returns the new task's
   * handle; it runs like any task (clarifications, approvals and cancel use the normal API)
   * and is owned by the replaying actor.
   */
  async beginFresh(req: FreshReplayRequest): Promise<TaskHandle> {
    const source = await this.visible(req.sourceTaskId, req.actor);
    const changes = req.registryChanges ?? [];
    if (changes.length > 0 && req.actor.role !== 'administrator') {
      throw new ReplayPermissionError('Only administrators can change the tool configuration of a replay.');
    }
    if (!source.start) {
      throw new TaskConflictError(
        `This run cannot be replayed: its starting state was not recorded${source.replayUnavailable ? ` (${source.replayUnavailable})` : ''}.`,
      );
    }
    const snapshot = await this.deps.support.snapshots.get(source.start.stateHash);
    if (snapshot === undefined) {
      throw new TaskConflictError('This run cannot be replayed: its recorded starting state is missing.');
    }
    const registry = applyRegistryChanges(source.start.registry, changes);

    let sandbox: SandboxGate;
    try {
      const clockMs = source.start.businessClock ? Date.parse(source.start.businessClock) : undefined;
      sandbox = this.deps.support.environment.isolate(snapshot, registry, { clockMs });
    } catch (err) {
      throw new TaskInputError(`Replay configuration rejected: ${(err as Error).message}`);
    }
    const sandboxId = `sbx-${this.deps.newId()}`;
    try {
      this.deps.support.gates.register(sandboxId, sandbox);
    } catch (err) {
      sandbox.close?.();
      throw err;
    }
    try {
      return this.deps.orchestrator.beginTask({
        input: source.input,
        actor: req.actor,
        system: req.system ?? source.config.system,
        replay: { sourceTaskId: source.taskId, sourceRunId: source.runId, sandboxId, registryChanges: changes },
      });
    } catch (err) {
      this.deps.support.gates.release(sandboxId);
      throw err;
    }
  }

  async startFresh(req: FreshReplayRequest): Promise<TaskState> {
    return (await this.beginFresh(req)).completion;
  }
}
