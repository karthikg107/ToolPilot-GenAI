/**
 * SQLite execution gate (owner: Karthik). Implements the shared `ExecutionGate` contract.
 *
 * dispatch: registry lookup → availability → role → input schema → deadline → (injected
 *           failure) → handler → per-tool timeout and deadline → output schema + size.
 *           Writes stop at a persisted preview. A handler that overran its budget has its
 *           result discarded (TIMEOUT) and stores no preview.
 * decide:   one IMMEDIATE transaction: idempotency → preview binding (actor, invocation,
 *           expiry, state) → registry/role recheck → re-derive the plan and compare the bound
 *           versions → apply → operation record → audit → deadline check before COMMIT.
 *           Duplicate keys return the original. A commit that would land after the deadline
 *           is rolled back and reported as TIMEOUT with nothing changed; the preview stays
 *           pending so the same approval can be retried.
 */
import { createHash, createHmac, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import Ajv, { type ValidateFunction } from 'ajv';
import type {
  ActionPreview,
  Actor,
  ToolDefinition,
  ToolError,
  ToolErrorCode,
  ToolInvocation,
  ToolResult,
} from '../../shared/contracts';
import type { InspectableGate } from '../../shared/gate';
import { findTool, TOOL_NAMES, TOOL_VERSIONS, type ToolContext, type ToolImpl, type WritePlan } from './catalog';
import { openBusinessDatabase, transaction } from './db';
import { Repo } from './domain';
import { RegistryService } from './registry';
import { exportSnapshot, FIXTURE_CLOCK, hashSnapshot, loadSnapshot, seedSnapshot, type BusinessSnapshot } from './seed';

/**
 * Injected failures. MALFORMED* replace a read's output before validation, so the gate
 * returns MALFORMED_OUTPUT: an extra field (MALFORMED), a missing required field, a type
 * mismatch, or a value that is not a JSON object at all.
 */
export type InjectedFailure = 'TIMEOUT' | 'TRANSIENT' | 'MALFORMED' | 'MALFORMED_MISSING_FIELD' | 'MALFORMED_TYPE' | 'MALFORMED_NOT_JSON';

export interface FailureScheduleEntry {
  tool: string;
  /** 1-based attempt number for that tool (counted after input validation passes). */
  attempt: number;
  kind: InjectedFailure;
}

export interface GateOptions {
  /** SQLite file path; defaults to an isolated in-memory database. */
  dbPath?: string;
  /** Initial business state for a new database; defaults to the seed fixtures. */
  snapshot?: BusinessSnapshot;
  /** Scenario registry configuration: tools disabled from the start. */
  disabledTools?: string[];
  /** Scenario registry configuration: active version per tool. */
  toolVersions?: Record<string, string>;
  /** Deterministic failure injection (PRD §11, J4). */
  failures?: FailureScheduleEntry[];
  /** Simulate a lost response after a successful commit (uncertain write). */
  uncertainCommitAfterWrite?: boolean;
  /** Business clock; defaults to the frozen fixture clock. */
  now?: () => number;
  /** Test-only: simulated handler time per tool (ms), added to the measured time in dispatch. */
  handlerLatencyMs?: Record<string, number>;
  /** Test-only: simulated commit time per tool (ms), checked against the deadline before COMMIT. */
  commitLatencyMs?: Record<string, number>;
}

/** Registry configuration row, as exported by one gate and adopted by another. */
export interface RegistryConfigEntry {
  tool: string;
  version: string;
  enabled: boolean;
}

/** A committed operation as shown to a user, with whether it can be reversed now. */
export interface OperationSummary {
  operationId: string;
  tool: string;
  toolVersion: string;
  taskId: string;
  actorUserId: string;
  entity: { type: string; id: string };
  createdAt: string;
  result: unknown;
  rollbackOf: string | null;
  rolledBackBy: string | null;
  rollback:
    | { available: true; expectedEntityVersion: number; preview: { before: Record<string, unknown>; after: Record<string, unknown>; reason: string; amountMinor?: number } }
    | { available: false; code: ToolErrorCode; reason: string; requiredRole?: Actor['role'] };
}

/** Thrown inside the decide transaction to roll back a commit that missed its deadline. */
class DeadlineExceeded extends Error {}

export const MAX_RESULT_BYTES = 64 * 1024;
const PREVIEW_TTL_MS = 10 * 60_000;
const SYSTEM_ACTOR: Actor = { userId: 'system', role: 'administrator' };

interface PreviewRow {
  preview_id: string;
  tool: string;
  tool_version: string;
  actor_user_id: string;
  actor_role: string;
  task_id: string;
  run_id: string;
  invocation_id: string;
  args_hash: string;
  binding_json: string;
  preview_json: string;
  created_at: string;
  expires_at: string;
  state: 'pending' | 'approved' | 'declined';
}

export class SqliteExecutionGate implements InspectableGate {
  readonly db: DatabaseSync;
  readonly repo: Repo;
  readonly registry: RegistryService;
  /** Handler executions, to prove rejected calls never reach a handler. */
  handlerExecutions = 0;

  private readonly inputValidators = new Map<string, ValidateFunction>();
  private readonly outputValidators = new Map<string, ValidateFunction>();
  private readonly attempts = new Map<string, number>();
  private readonly secret: Buffer;
  private clockOffset = 0;

  constructor(private readonly opts: GateOptions = {}) {
    this.db = openBusinessDatabase(opts.dbPath);
    this.repo = new Repo(this.db);
    const ajv = new Ajv({ allErrors: true, strict: true, allowUnionTypes: true });
    for (const t of TOOL_VERSIONS) {
      this.inputValidators.set(key(t), ajv.compile(t.inputSchema));
      this.outputValidators.set(key(t), ajv.compile(t.outputSchema));
    }
    transaction(this.db, () => {
      const empty = (this.db.prepare('SELECT COUNT(*) AS n FROM customers').get() as { n: number }).n === 0;
      if (empty) loadSnapshot(this.db, opts.snapshot ?? seedSnapshot());
      this.initRegistry();
    });
    this.secret = this.loadSecret();
    this.registry = new RegistryService(this);
  }

  // -------------------------------------------------------------------------
  // Clock
  // -------------------------------------------------------------------------

  /** Business clock: the frozen fixture time (or injected clock) plus any test advance. */
  now(): number {
    return (this.opts.now?.() ?? FIXTURE_CLOCK) + this.clockOffset;
  }
  advanceClock(ms: number): void {
    this.clockOffset += ms;
  }

  // -------------------------------------------------------------------------
  // Registry view
  // -------------------------------------------------------------------------

  get registryVersion(): string {
    const rows = this.db.prepare('SELECT tool, version, enabled FROM registry_config ORDER BY tool').all();
    return `reg-${createHash('sha256').update(JSON.stringify(rows)).digest('hex').slice(0, 12)}`;
  }

  /** Active configuration row for a tool, or undefined if the name is not registered. */
  activeConfig(tool: string): { tool: string; version: string; enabled: boolean } | undefined {
    const row = this.db.prepare('SELECT tool, version, enabled FROM registry_config WHERE tool = ?').get(tool) as
      | { tool: string; version: string; enabled: number }
      | undefined;
    return row ? { ...row, enabled: row.enabled === 1 } : undefined;
  }

  toDefinition(impl: ToolImpl, enabled: boolean): ToolDefinition {
    return {
      name: impl.name,
      version: impl.version,
      description: impl.description,
      inputSchema: impl.inputSchema,
      outputSchema: impl.outputSchema,
      enabled,
      handlerId: key(impl),
      allowedRoles: [...impl.allowedRoles],
      sideEffect: impl.sideEffect,
      timeoutMs: impl.timeoutMs,
      retry: { maxRetries: impl.maxRetries },
      rollbackSupported: impl.rollbackSupported,
      costUsd: 0,
      fixtureRefs: impl.fixtures.map((f) => f.id),
    };
  }

  listTools(actor: Actor): ToolDefinition[] {
    const out: ToolDefinition[] = [];
    for (const name of TOOL_NAMES) {
      const cfg = this.activeConfig(name);
      const impl = cfg && findTool(name, cfg.version);
      if (!cfg?.enabled || !impl || !impl.allowedRoles.includes(actor.role)) continue;
      out.push(this.toDefinition(impl, true));
    }
    return out;
  }

  // -------------------------------------------------------------------------
  // Dispatch
  // -------------------------------------------------------------------------

  async dispatch(inv: ToolInvocation): Promise<ToolResult> {
    const started = Date.now();
    const { actor, invocationId } = inv.envelope;
    const base = { invocationId, tool: inv.tool };
    const fail = (error: ToolError, extra: { toolVersion?: string; validatedArguments?: unknown } = {}): ToolResult => ({
      ...base,
      ...extra,
      status: 'error',
      error,
      durationMs: Date.now() - started,
    });

    const cfg = typeof inv.tool === 'string' ? this.activeConfig(inv.tool) : undefined;
    const impl = cfg && findTool(cfg.tool, cfg.version);
    if (!cfg || !impl) return fail(err('UNKNOWN_TOOL', `Tool "${String(inv.tool).slice(0, 60)}" is not registered.`));
    const toolVersion = impl.version;

    if (!cfg.enabled) {
      this.auditDenial(actor, inv, 'TOOL_DISABLED');
      return fail(err('TOOL_DISABLED', `Tool "${inv.tool}" is disabled by the administrator.`), { toolVersion });
    }
    if (!impl.allowedRoles.includes(actor.role)) {
      this.auditDenial(actor, inv, 'PERMISSION_DENIED');
      return fail(
        err('PERMISSION_DENIED', `Role ${actor.role} may not use ${inv.tool}; it requires ${impl.allowedRoles.join(' or ')}.`, {
          requiredRole: 'administrator',
        }),
        { toolVersion },
      );
    }
    const validate = this.inputValidators.get(key(impl))!;
    if (!validate(inv.arguments)) {
      return fail(
        err('VALIDATION_ERROR', 'Arguments do not match the tool input schema.', {
          fields: (validate.errors ?? []).slice(0, 20).map((e) => ({
            path: e.instancePath || '/',
            message: `${e.message ?? 'invalid'}${e.params && 'additionalProperty' in e.params ? `: ${String(e.params.additionalProperty)}` : ''}`,
          })),
        }),
        { toolVersion },
      );
    }
    const validatedArguments = structuredClone(inv.arguments) as Record<string, unknown>;
    const done = { toolVersion, validatedArguments };

    if (Date.now() >= inv.envelope.deadline) {
      return fail(err('TIMEOUT', `Deadline passed before ${inv.tool} could run.`, { transient: true }), done);
    }

    const attempt = (this.attempts.get(inv.tool) ?? 0) + 1;
    this.attempts.set(inv.tool, attempt);
    const injected = this.opts.failures?.find((f) => f.tool === inv.tool && f.attempt === attempt)?.kind;
    if (injected === 'TIMEOUT' || injected === 'TRANSIENT') {
      return fail(err(injected, `Simulated ${injected.toLowerCase()} from ${inv.tool}.`, { transient: true }), done);
    }

    const ctx = this.context(actor);
    this.handlerExecutions += 1;
    const handlerStarted = Date.now();
    const overran = (): ToolResult | undefined => {
      const elapsed = Date.now() - handlerStarted + (this.opts.handlerLatencyMs?.[inv.tool] ?? 0);
      if (elapsed > impl.timeoutMs) {
        return fail(err('TIMEOUT', `${inv.tool} took ${elapsed} ms, above its ${impl.timeoutMs} ms limit; the result was discarded and nothing changed.`, { transient: true }), done);
      }
      if (handlerStarted + elapsed >= inv.envelope.deadline) {
        return fail(err('TIMEOUT', `${inv.tool} finished after the task deadline; the result was discarded and nothing changed.`, { transient: true }), done);
      }
      return undefined;
    };
    try {
      if (impl.sideEffect !== 'write') {
        const out = impl.run!(validatedArguments, ctx);
        const late = overran();
        if (late) return late;
        if ('error' in out) {
          this.auditHandlerError(actor, inv, out.error);
          return fail(out.error, done);
        }
        const output = injected?.startsWith('MALFORMED') ? malform(out.output, injected) : out.output;
        const bad = this.checkOutput(impl, output);
        if (bad) return fail(bad, done);
        return { ...base, ...done, status: 'ok', output, durationMs: Date.now() - started };
      }

      const prepared = impl.prepare!(validatedArguments, ctx);
      const late = overran();
      if (late) return late;
      if ('error' in prepared) {
        this.auditHandlerError(actor, inv, prepared.error);
        return fail(prepared.error, done);
      }
      const preview = this.storePreview(impl, inv, validatedArguments, prepared.plan);
      return { ...base, ...done, status: 'approval_required', preview, durationMs: Date.now() - started };
    } catch (e) {
      return fail(err('INTERNAL', `${inv.tool} failed unexpectedly.`), done);
    }
  }

  // -------------------------------------------------------------------------
  // Decide
  // -------------------------------------------------------------------------

  async decide(args: Parameters<InspectableGate['decide']>[0]): Promise<ToolResult> {
    const started = Date.now();
    const pvTool = (this.db.prepare('SELECT tool, tool_version FROM gate_previews WHERE preview_id = ?').get(args.previewId) ?? {}) as {
      tool?: string;
      tool_version?: string;
    };
    const base = { invocationId: args.invocationId, tool: pvTool.tool ?? 'unknown', toolVersion: pvTool.tool_version };
    const fail = (code: ToolErrorCode, message: string, extra: Partial<ToolError> = {}): ToolResult => ({
      ...base,
      status: 'error',
      error: err(code, message, extra),
      durationMs: Date.now() - started,
    });

    if (Date.now() >= args.deadline) return fail('TIMEOUT', 'Deadline passed before the decision was processed; nothing was committed.', { transient: true });

    let result: ToolResult;
    try {
      result = transaction(this.db, () => this.decideInTransaction(args, base, fail, started));
    } catch (e) {
      if (e instanceof DeadlineExceeded) {
        return fail('TIMEOUT', 'The commit could not finish before the deadline and was rolled back; nothing was changed. The preview is still pending.', { transient: true });
      }
      return fail('INTERNAL', 'The commit failed and was rolled back; nothing was changed.');
    }

    if (result.status === 'ok' && result.operationId && this.opts.uncertainCommitAfterWrite) {
      this.opts.uncertainCommitAfterWrite = false;
      return fail('WRITE_UNCERTAIN', 'The commit response was lost; the outcome is unknown. Check operation.status.', { transient: true });
    }
    return result;
  }

  private decideInTransaction(
    args: Parameters<InspectableGate['decide']>[0],
    base: { invocationId: string; tool: string; toolVersion?: string },
    fail: (code: ToolErrorCode, message: string, extra?: Partial<ToolError>) => ToolResult,
    started: number,
  ): ToolResult {
    const { actor } = args;
    const now = this.now();

    // 1. Idempotency: a repeated key returns the original result, never a second effect.
    const existing = this.db.prepare('SELECT * FROM gate_operations WHERE idempotency_key = ?').get(args.idempotencyKey) as
      | { preview_id: string; actor_user_id: string; operation_id: string; result_json: string }
      | undefined;
    if (existing) {
      if (existing.preview_id !== args.previewId || existing.actor_user_id !== actor.userId) {
        return fail('APPROVAL_INVALID', 'This idempotency key was already used for a different action.');
      }
      return { ...base, status: 'ok', operationId: existing.operation_id, output: JSON.parse(existing.result_json), durationMs: Date.now() - started };
    }

    // 2. Preview binding: same actor, same invocation, pending, not expired.
    const pv = this.db.prepare('SELECT * FROM gate_previews WHERE preview_id = ?').get(args.previewId) as PreviewRow | undefined;
    if (!pv || pv.actor_user_id !== actor.userId || pv.task_id !== args.taskId || pv.invocation_id !== args.invocationId) {
      return fail('APPROVAL_INVALID', 'No matching preview for this user and action.');
    }
    if (pv.state !== 'pending') return fail('APPROVAL_INVALID', `This preview was already ${pv.state}.`);
    const preview = JSON.parse(pv.preview_json) as ActionPreview;
    const entity = preview.entity;
    if (Date.parse(pv.expires_at) <= now) {
      return fail('APPROVAL_EXPIRED', 'The preview expired; refresh the records and prepare the action again.');
    }

    if (args.decision === 'decline') {
      this.db.prepare("UPDATE gate_previews SET state = 'declined', decided_at = ? WHERE preview_id = ?").run(iso(now), pv.preview_id);
      this.repo.audit({ at: now, actor, action: `${pv.tool}.decline`, entityType: entity.type, entityId: entity.id, outcome: 'declined', detail: { summary: `Declined: ${preview.reason}`, preview_id: pv.preview_id } });
      return { ...base, status: 'ok', output: { declined: true, preview_id: pv.preview_id }, durationMs: Date.now() - started };
    }

    // 3. Re-check availability and authorization at commit time.
    const cfg = this.activeConfig(pv.tool);
    if (!cfg?.enabled) {
      this.repo.audit({ at: now, actor, action: pv.tool, entityType: entity.type, entityId: entity.id, outcome: 'TOOL_DISABLED', detail: { summary: `${pv.tool} was disabled before commit.` } });
      return fail('TOOL_DISABLED', `${pv.tool} was disabled before commit; nothing was changed.`);
    }
    if (cfg.version !== pv.tool_version) {
      return fail('APPROVAL_INVALID', `The registry now uses ${pv.tool}@${cfg.version} instead of ${pv.tool_version}; prepare the action again.`);
    }
    const impl = findTool(pv.tool, pv.tool_version)!;
    if (!impl.allowedRoles.includes(actor.role)) {
      return fail('PERMISSION_DENIED', `Role ${actor.role} may not use ${pv.tool}.`, { requiredRole: 'administrator' });
    }

    // 4. Re-derive the plan from current state; any difference from the bound plan is a conflict.
    const stored = JSON.parse(pv.binding_json) as { args: Record<string, unknown>; binding: Record<string, unknown> };
    const ctx = this.context(actor);
    const again = impl.prepare!(stored.args, ctx);
    if ('error' in again) {
      this.repo.audit({ at: now, actor, action: pv.tool, entityType: entity.type, entityId: entity.id, outcome: again.error.code, detail: { summary: again.error.message } });
      return { ...base, status: 'error', error: again.error, durationMs: Date.now() - started };
    }
    if (canonical(again.plan.binding) !== canonical(stored.binding)) {
      return fail('VERSION_CONFLICT', `${entity.type} ${entity.id} changed since the preview; refresh it and confirm again.`);
    }

    // 5. Apply, record the operation and audit, atomically.
    const operationId = `OP-${randomBytes(6).toString('hex')}`;
    const committed = impl.apply!(stored.args, again.plan, ctx, operationId);
    if (!this.outputValidators.get(key(impl))!(committed.output)) throw new Error(`${pv.tool} produced invalid commit output`);
    this.db
      .prepare(
        `INSERT INTO gate_operations (operation_id, idempotency_key, invocation_id, preview_id, tool, tool_version, actor_user_id, actor_role,
           task_id, entity_type, entity_id, entity_version, rollback_json, result_json, created_at, rollback_of)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        operationId,
        args.idempotencyKey,
        args.invocationId,
        pv.preview_id,
        pv.tool,
        pv.tool_version,
        actor.userId,
        actor.role,
        args.taskId,
        entity.type,
        entity.id,
        committed.entityVersion,
        committed.rollbackData ? JSON.stringify(committed.rollbackData) : null,
        JSON.stringify(committed.output),
        iso(now),
        committed.compensates ?? null,
      );
    if (committed.compensates) {
      this.db.prepare('UPDATE gate_operations SET rolled_back_by = ? WHERE operation_id = ? AND rolled_back_by IS NULL').run(operationId, committed.compensates);
      this.repo.audit({ at: now, actor, action: 'operation.rollback', entityType: 'operation', entityId: committed.compensates, outcome: 'reversed', detail: { summary: `Reversed by ${operationId}.` } });
    }
    this.db.prepare("UPDATE gate_previews SET state = 'approved', decided_at = ? WHERE preview_id = ?").run(iso(now), pv.preview_id);
    const summary = `${pv.tool} committed as ${operationId}: ${preview.reason}`.slice(0, 300);
    this.repo.audit({ at: now, actor, action: pv.tool, entityType: entity.type, entityId: entity.id, outcome: 'committed', detail: { summary, operation_id: operationId } });
    this.repo.audit({ at: now, actor, action: pv.tool, entityType: 'operation', entityId: operationId, outcome: 'committed', detail: { summary, task_id: args.taskId } });
    // Last check before COMMIT: a write that would land after the deadline is undone.
    if (Date.now() + (this.opts.commitLatencyMs?.[pv.tool] ?? 0) >= args.deadline) throw new DeadlineExceeded();
    return { ...base, status: 'ok', operationId, output: committed.output, durationMs: Date.now() - started };
  }

  // -------------------------------------------------------------------------
  // State inspection, snapshot and clone
  // -------------------------------------------------------------------------

  /** Full business state in deterministic order (excludes audit and gate bookkeeping). */
  snapshotState(): BusinessSnapshot {
    return exportSnapshot(this.db);
  }
  stateHash(): string {
    return hashSnapshot(this.snapshotState());
  }

  /**
   * An isolated gate over a copy of the current business state, for fresh replay (J6).
   * Approvals, quotes and operations are not copied: replays need fresh approvals.
   */
  clone(opts: Omit<GateOptions, 'snapshot' | 'dbPath'> = {}): SqliteExecutionGate {
    const toolVersions: Record<string, string> = {};
    const disabled: string[] = [];
    for (const name of TOOL_NAMES) {
      const cfg = this.activeConfig(name)!;
      toolVersions[name] = cfg.version;
      if (!cfg.enabled) disabled.push(name);
    }
    return new SqliteExecutionGate({ toolVersions, disabledTools: disabled, now: this.opts.now, ...opts, snapshot: this.snapshotState() });
  }

  close(): void {
    this.db.close();
  }

  // -------------------------------------------------------------------------
  // Application services (trusted server code only; never exposed as tools)
  // -------------------------------------------------------------------------

  /** The active registry configuration, for copying into per-run gates. */
  registryConfig(): RegistryConfigEntry[] {
    return TOOL_NAMES.map((name) => this.activeConfig(name)!).map(({ tool, version, enabled }) => ({ tool, version, enabled }));
  }

  /**
   * Make this gate follow another gate's registry configuration, e.g. a per-run sandbox
   * following the application's audited registry. Only catalog versions are accepted.
   * Previews pinned to a version that is no longer active fail at decide, as usual.
   */
  adoptRegistry(config: RegistryConfigEntry[], by = 'registry-sync'): void {
    for (const c of config) {
      if (!TOOL_NAMES.includes(c.tool) || !findTool(c.tool, c.version)) throw new Error(`Unknown tool version ${c.tool}@${c.version}`);
    }
    transaction(this.db, () => {
      const at = iso(this.now());
      const update = this.db.prepare('UPDATE registry_config SET version = ?, enabled = ?, updated_at = ?, updated_by = ? WHERE tool = ? AND (version <> ? OR enabled <> ?)');
      for (const c of config) update.run(c.version, c.enabled ? 1 : 0, at, by, c.tool, c.version, c.enabled ? 1 : 0);
    });
  }

  /**
   * Committed operations the actor may see (their own; administrators see all), newest
   * first, each with its current rollback availability. Availability uses the same checks
   * as operation.rollback, so the UI can show "Reverse" only when a reversal can succeed;
   * the reversal itself still goes through dispatch → preview → decide.
   */
  operations(actor: Actor, filter: { taskId?: string; limit?: number } = {}): OperationSummary[] {
    const limit = Math.min(Math.max(filter.limit ?? 50, 1), 200);
    const rows = this.db
      .prepare(
        `SELECT * FROM gate_operations
         WHERE (? = 'administrator' OR actor_user_id = ?) AND (? IS NULL OR task_id = ?)
         ORDER BY created_at DESC, rowid DESC LIMIT ?`,
      )
      .all(actor.role, actor.userId, filter.taskId ?? null, filter.taskId ?? null, limit) as Array<{
      operation_id: string;
      tool: string;
      tool_version: string;
      task_id: string;
      actor_user_id: string;
      entity_type: string;
      entity_id: string;
      result_json: string;
      created_at: string;
      rollback_of: string | null;
      rolled_back_by: string | null;
    }>;
    const rollbackCfg = this.activeConfig('operation.rollback')!;
    const rollbackImpl = findTool('operation.rollback', rollbackCfg.version)!;
    return rows.map((r) => {
      let rollback: OperationSummary['rollback'];
      if (!rollbackCfg.enabled) {
        rollback = { available: false, code: 'TOOL_DISABLED', reason: 'operation.rollback is disabled by the administrator.' };
      } else if (!rollbackImpl.allowedRoles.includes(actor.role)) {
        rollback = { available: false, code: 'PERMISSION_DENIED', reason: `Role ${actor.role} may not use operation.rollback.`, requiredRole: 'administrator' };
      } else {
        const order = r.entity_type === 'order' ? this.repo.visibleOrder(actor, r.entity_id) : undefined;
        const prepared = rollbackImpl.prepare!({ operation_id: r.operation_id, expected_entity_version: order?.version ?? 0 }, this.context(actor));
        rollback =
          'error' in prepared
            ? { available: false, code: prepared.error.code, reason: prepared.error.message, ...(prepared.error.requiredRole ? { requiredRole: prepared.error.requiredRole } : {}) }
            : {
                available: true,
                expectedEntityVersion: order!.version,
                preview: {
                  before: prepared.plan.before,
                  after: prepared.plan.after,
                  reason: prepared.plan.reason,
                  ...(prepared.plan.amountMinor !== undefined ? { amountMinor: prepared.plan.amountMinor } : {}),
                },
              };
      }
      return {
        operationId: r.operation_id,
        tool: r.tool,
        toolVersion: r.tool_version,
        taskId: r.task_id,
        actorUserId: r.actor_user_id,
        entity: { type: r.entity_type, id: r.entity_id },
        createdAt: r.created_at,
        result: JSON.parse(r.result_json),
        rollbackOf: r.rollback_of,
        rolledBackBy: r.rolled_back_by,
        rollback,
      };
    });
  }

  // -------------------------------------------------------------------------
  // Internals
  // -------------------------------------------------------------------------

  /** Validate a read output against its schema and the 64 KiB ingestion limit. */
  checkOutput(impl: ToolImpl, output: unknown): ToolError | undefined {
    const size = Buffer.byteLength(JSON.stringify(output) ?? '', 'utf8');
    if (size > MAX_RESULT_BYTES) return err('MALFORMED_OUTPUT', `${impl.name} returned ${size} bytes, above the ${MAX_RESULT_BYTES}-byte limit.`);
    const validate = this.outputValidators.get(key(impl))!;
    if (!validate(output)) {
      const first = validate.errors?.[0];
      return err('MALFORMED_OUTPUT', `${impl.name} returned output that failed its schema (${first?.instancePath || '/'} ${first?.message ?? ''}).`.slice(0, 300));
    }
    return undefined;
  }

  context(actor: Actor): ToolContext {
    return {
      repo: this.repo,
      actor,
      now: this.now(),
      quotes: { sign: (id) => `QT-${id}.${this.sign(id)}`, verify: (t) => this.verifyQuote(t) },
      newOperationId: () => `OP-${randomBytes(6).toString('hex')}`,
    };
  }

  private storePreview(impl: ToolImpl, inv: ToolInvocation, args: Record<string, unknown>, plan: WritePlan): ActionPreview {
    const now = this.now();
    const { actor, taskId, runId, invocationId } = inv.envelope;
    const expiresAt = Math.min(now + PREVIEW_TTL_MS, plan.expiresAt ?? Infinity);
    const preview: ActionPreview = {
      previewId: `PV-${randomUUID()}`,
      tool: impl.name,
      toolVersion: impl.version,
      entity: plan.entity,
      before: plan.before,
      after: plan.after,
      ...(plan.amountMinor !== undefined ? { amountMinor: plan.amountMinor, currency: 'EUR' as const } : {}),
      reason: plan.reason,
      permission: { allowed: true, explanation: plan.permissionExplanation },
      rollbackAvailable: plan.rollbackAvailable,
      expiresAt: iso(expiresAt),
    };
    transaction(this.db, () => {
      this.db
        .prepare(
          `INSERT INTO gate_previews (preview_id, tool, tool_version, actor_user_id, actor_role, task_id, run_id, invocation_id,
             args_hash, binding_json, preview_json, created_at, expires_at, state)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending')`,
        )
        .run(
          preview.previewId,
          impl.name,
          impl.version,
          actor.userId,
          actor.role,
          taskId,
          runId,
          invocationId,
          createHash('sha256').update(canonical(args)).digest('hex'),
          JSON.stringify({ args, binding: plan.binding }),
          JSON.stringify(preview),
          iso(now),
          preview.expiresAt,
        );
      this.repo.audit({
        at: now,
        actor,
        action: impl.name,
        entityType: plan.entity.type,
        entityId: plan.entity.id,
        outcome: 'previewed',
        detail: { summary: `Preview ${preview.previewId}: ${plan.reason}`.slice(0, 300), task_id: taskId },
      });
    });
    return preview;
  }

  /** Audit entity for a call; a quote token resolves to its order. */
  private entityFor(args: unknown): [string, string] {
    const token = (args as { quote_token?: unknown } | null)?.quote_token;
    if (typeof token === 'string') {
      const id = this.verifyQuote(token);
      const q = id ? (this.db.prepare('SELECT order_id FROM gate_quotes WHERE quote_id = ?').get(id) as { order_id: string } | undefined) : undefined;
      if (q) return ['order', q.order_id];
    }
    return entityOf(args);
  }

  private auditDenial(actor: Actor, inv: ToolInvocation, outcome: string): void {
    const [entityType, entityId] = this.entityFor(inv.arguments);
    this.repo.audit({ at: this.now(), actor, action: String(inv.tool).slice(0, 60), entityType, entityId, outcome, detail: { summary: `${inv.tool} denied: ${outcome}`, task_id: inv.envelope.taskId } });
  }

  private auditHandlerError(actor: Actor, inv: ToolInvocation, error: ToolError): void {
    if (error.code !== 'PERMISSION_DENIED' && error.code !== 'POLICY_DENIED') return;
    const [entityType, entityId] = this.entityFor(inv.arguments);
    this.repo.audit({ at: this.now(), actor, action: inv.tool, entityType, entityId, outcome: error.code, detail: { summary: error.message.slice(0, 300), task_id: inv.envelope.taskId } });
  }

  private initRegistry(): void {
    const now = iso(this.now());
    for (const name of TOOL_NAMES) {
      const exists = this.db.prepare('SELECT 1 FROM registry_config WHERE tool = ?').get(name);
      const version = this.opts.toolVersions?.[name] ?? TOOL_VERSIONS.find((t) => t.name === name)!.version;
      if (!findTool(name, version)) throw new Error(`Unknown version ${name}@${version}`);
      if (!exists) {
        this.db.prepare('INSERT INTO registry_config (tool, version, enabled, updated_at, updated_by) VALUES (?, ?, 1, ?, ?)').run(name, version, now, SYSTEM_ACTOR.userId);
      } else if (this.opts.toolVersions?.[name]) {
        this.db.prepare('UPDATE registry_config SET version = ? WHERE tool = ?').run(version, name);
      }
    }
    for (const name of this.opts.disabledTools ?? []) {
      this.db.prepare("UPDATE registry_config SET enabled = 0, updated_at = ?, updated_by = 'scenario-config' WHERE tool = ?").run(now, name);
    }
  }

  private loadSecret(): Buffer {
    const row = this.db.prepare("SELECT value FROM gate_meta WHERE key = 'quote_secret'").get() as { value: string } | undefined;
    if (row) return Buffer.from(row.value, 'hex');
    const secret = randomBytes(32);
    this.db.prepare("INSERT INTO gate_meta (key, value) VALUES ('quote_secret', ?)").run(secret.toString('hex'));
    return secret;
  }

  private sign(id: string): string {
    return createHmac('sha256', this.secret).update(id).digest('hex').slice(0, 32);
  }

  private verifyQuote(token: string): string | undefined {
    const m = /^QT-([0-9a-f]{32})\.([0-9a-f]{32})$/.exec(token);
    if (!m) return undefined;
    const expected = Buffer.from(this.sign(m[1]!), 'hex');
    const given = Buffer.from(m[2]!, 'hex');
    return expected.length === given.length && timingSafeEqual(expected, given) ? m[1] : undefined;
  }
}

// ---------------------------------------------------------------------------

const key = (t: { name: string; version: string }) => `${t.name}@${t.version}`;
const iso = (ms: number) => new Date(ms).toISOString();

function err(code: ToolErrorCode, message: string, extra: Partial<ToolError> = {}): ToolError {
  return { code, message, transient: false, ...extra };
}

/** Deterministic JSON (sorted keys) for hashing and binding comparison. */
export function canonical(value: unknown): string {
  return JSON.stringify(value, (_k, v) =>
    v && typeof v === 'object' && !Array.isArray(v) ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => a.localeCompare(b))) : v,
  );
}

function malform(output: unknown, kind: InjectedFailure): unknown {
  const obj = { ...(output as Record<string, unknown>) };
  const first = Object.keys(obj)[0];
  switch (kind) {
    case 'MALFORMED_MISSING_FIELD':
      if (first !== undefined) delete obj[first];
      return obj;
    case 'MALFORMED_TYPE':
      if (first !== undefined) obj[first] = typeof obj[first] === 'number' ? String(obj[first]) : 12345;
      return obj;
    case 'MALFORMED_NOT_JSON':
      return `${JSON.stringify(output).slice(0, 40)}…<truncated`;
    default:
      return { ...obj, unexpected_field: 'injected' };
  }
}

/** Best-effort audit entity for a denied call (arguments may be invalid). */
function entityOf(args: unknown): [string, string] {
  const a = (args && typeof args === 'object' ? args : {}) as Record<string, unknown>;
  const pick = (k: string) => (typeof a[k] === 'string' ? (a[k] as string).slice(0, 40) : undefined);
  if (pick('order_id')) return ['order', pick('order_id')!];
  if (pick('customer_id')) return ['customer', pick('customer_id')!];
  if (pick('operation_id')) return ['operation', pick('operation_id')!];
  return ['task', 'unknown'];
}
