/**
 * Registry administration services (owner: Karthik; UI: Dereck).
 *
 * Administrators choose among code-defined tool versions and enable/disable tools. Every
 * change is previewed, bound to the configuration it was previewed against, confirmed
 * by the same administrator, and audited. Disabling takes effect at the next dispatch and
 * at commit time, including for actions already awaiting approval (PRD §10).
 */
import { createHash, randomUUID } from 'node:crypto';
import type { Actor, Role, ToolDefinition, ToolResult } from '../../shared/contracts';
import { findTool, TOOL_NAMES, TOOL_VERSIONS, type FixtureHelpers, type ToolFixture, type ToolImpl } from './catalog';
import { transaction } from './db';
import type { SqliteExecutionGate } from './gate';

export class RegistryError extends Error {
  constructor(
    readonly code: 'PERMISSION_DENIED' | 'NOT_FOUND' | 'VALIDATION_ERROR' | 'APPROVAL_INVALID' | 'APPROVAL_EXPIRED' | 'VERSION_CONFLICT',
    message: string,
  ) {
    super(message);
    this.name = 'RegistryError';
  }
}

export interface RegistryChange {
  tool: string;
  enabled?: boolean;
  version?: string;
}

export interface RegistryEntry {
  name: string;
  activeVersion: string;
  enabled: boolean;
  availableVersions: string[];
  definition: ToolDefinition;
  updatedAt: string;
  updatedBy: string;
}

export interface RegistryChangePreview {
  previewId: string;
  registryVersionBefore: string;
  registryVersionAfter: string;
  changes: Array<{ tool: string; before: { version: string; enabled: boolean }; after: { version: string; enabled: boolean } }>;
  expiresAt: string;
}

export interface FixtureOutcome {
  fixtureId: string;
  tool: string;
  version: string;
  description: string;
  passed: boolean;
  expected: ToolFixture['expect'];
  actual: { status: ToolResult['status']; code?: string };
  problems: string[];
}

const PREVIEW_TTL_MS = 10 * 60_000;

export class RegistryService {
  constructor(private readonly gate: SqliteExecutionGate) {}

  private requireAdmin(actor: Actor): void {
    if (actor.role !== 'administrator') throw new RegistryError('PERMISSION_DENIED', 'Registry administration requires the administrator role.');
  }

  /** Full registry view for the administration screen. */
  list(actor: Actor): RegistryEntry[] {
    this.requireAdmin(actor);
    return TOOL_NAMES.map((name) => {
      const row = this.gate.db.prepare('SELECT * FROM registry_config WHERE tool = ?').get(name) as {
        version: string;
        enabled: number;
        updated_at: string;
        updated_by: string;
      };
      const impl = findTool(name, row.version)!;
      return {
        name,
        activeVersion: row.version,
        enabled: row.enabled === 1,
        availableVersions: TOOL_VERSIONS.filter((t) => t.name === name).map((t) => t.version),
        definition: this.gate.toDefinition(impl, row.enabled === 1),
        updatedAt: row.updated_at,
        updatedBy: row.updated_by,
      };
    });
  }

  /** Preview a configuration change. Nothing changes until `apply`. */
  previewChange(actor: Actor, changes: RegistryChange[]): RegistryChangePreview {
    this.requireAdmin(actor);
    if (!Array.isArray(changes) || changes.length === 0 || changes.length > TOOL_NAMES.length) {
      throw new RegistryError('VALIDATION_ERROR', 'Provide between 1 and 15 changes.');
    }
    const seen = new Set<string>();
    const resolved = changes.map((c) => {
      if (!c || typeof c.tool !== 'string' || !TOOL_NAMES.includes(c.tool)) throw new RegistryError('NOT_FOUND', `Unknown tool "${String(c?.tool)}".`);
      if (seen.has(c.tool)) throw new RegistryError('VALIDATION_ERROR', `Tool ${c.tool} appears more than once.`);
      seen.add(c.tool);
      if (c.enabled !== undefined && typeof c.enabled !== 'boolean') throw new RegistryError('VALIDATION_ERROR', 'enabled must be a boolean.');
      if (c.version !== undefined && !findTool(c.tool, c.version)) {
        throw new RegistryError('NOT_FOUND', `${c.tool}@${String(c.version)} is not a code-defined version.`);
      }
      const cfg = this.gate.activeConfig(c.tool)!;
      const before = { version: cfg.version, enabled: cfg.enabled };
      const after = { version: c.version ?? cfg.version, enabled: c.enabled ?? cfg.enabled };
      return { tool: c.tool, before, after };
    });
    if (resolved.every((r) => r.before.version === r.after.version && r.before.enabled === r.after.enabled)) {
      throw new RegistryError('VALIDATION_ERROR', 'The change set does not change anything.');
    }
    const now = this.gate.now();
    const preview: RegistryChangePreview = {
      previewId: `RPV-${randomUUID()}`,
      registryVersionBefore: this.gate.registryVersion,
      registryVersionAfter: hypotheticalVersion(this.gate, resolved),
      changes: resolved,
      expiresAt: new Date(now + PREVIEW_TTL_MS).toISOString(),
    };
    this.gate.db
      .prepare(
        `INSERT INTO registry_previews (preview_id, actor_user_id, base_hash, changes_json, created_at, expires_at, state)
         VALUES (?, ?, ?, ?, ?, ?, 'pending')`,
      )
      .run(preview.previewId, actor.userId, preview.registryVersionBefore, JSON.stringify(resolved), new Date(now).toISOString(), preview.expiresAt);
    return preview;
  }

  /**
   * Confirm a previewed change. Fails if the registry changed since the preview.
   * Repeating a confirmation the same administrator already applied returns the original
   * changes with `replayed: true` and changes nothing, so an HTTP retry is safe.
   */
  apply(actor: Actor, previewId: string): { registryVersion: string; applied: RegistryChangePreview['changes']; replayed?: true } {
    this.requireAdmin(actor);
    return transaction(this.gate.db, () => {
      const row = this.gate.db.prepare('SELECT * FROM registry_previews WHERE preview_id = ?').get(previewId) as
        | { actor_user_id: string; base_hash: string; changes_json: string; expires_at: string; state: string }
        | undefined;
      if (!row || row.actor_user_id !== actor.userId) throw new RegistryError('APPROVAL_INVALID', 'No matching registry preview for this administrator.');
      if (row.state === 'applied') {
        return { registryVersion: this.gate.registryVersion, applied: JSON.parse(row.changes_json) as RegistryChangePreview['changes'], replayed: true as const };
      }
      if (row.state !== 'pending') throw new RegistryError('APPROVAL_INVALID', `This registry preview was already ${row.state}.`);
      const now = this.gate.now();
      if (Date.parse(row.expires_at) <= now) throw new RegistryError('APPROVAL_EXPIRED', 'The registry preview expired; preview the change again.');
      if (this.gate.registryVersion !== row.base_hash) {
        throw new RegistryError('VERSION_CONFLICT', 'The registry changed since this preview; preview the change again.');
      }
      const changes = JSON.parse(row.changes_json) as RegistryChangePreview['changes'];
      const at = new Date(now).toISOString();
      for (const c of changes) {
        this.gate.db
          .prepare('UPDATE registry_config SET version = ?, enabled = ?, updated_at = ?, updated_by = ? WHERE tool = ?')
          .run(c.after.version, c.after.enabled ? 1 : 0, at, actor.userId, c.tool);
        this.gate.repo.audit({
          at: now,
          actor,
          action: 'registry.configure',
          entityType: 'tool',
          entityId: c.tool,
          outcome: 'applied',
          detail: {
            summary: `${c.tool}: ${c.before.version}/${c.before.enabled ? 'enabled' : 'disabled'} → ${c.after.version}/${c.after.enabled ? 'enabled' : 'disabled'}`,
            preview_id: previewId,
          },
        });
      }
      this.gate.db.prepare("UPDATE registry_previews SET state = 'applied' WHERE preview_id = ?").run(previewId);
      return { registryVersion: this.gate.registryVersion, applied: changes };
    });
  }

  discard(actor: Actor, previewId: string): void {
    this.requireAdmin(actor);
    this.gate.db
      .prepare("UPDATE registry_previews SET state = 'discarded' WHERE preview_id = ? AND actor_user_id = ? AND state = 'pending'")
      .run(previewId, actor.userId);
  }

  /** Registry configuration audit history, newest first. */
  history(actor: Actor, limit = 50): Array<{ at: string; actor_user_id: string; tool: string; summary: string }> {
    this.requireAdmin(actor);
    const rows = this.gate.db
      .prepare("SELECT at, actor_user_id, entity_id, detail_json FROM audit_log WHERE action = 'registry.configure' ORDER BY audit_id DESC LIMIT ?")
      .all(Math.min(Math.max(1, limit), 200)) as Array<{ at: string; actor_user_id: string; entity_id: string; detail_json: string }>;
    return rows.map((r) => ({ at: r.at, actor_user_id: r.actor_user_id, tool: r.entity_id, summary: String(JSON.parse(r.detail_json).summary ?? '') }));
  }

  /**
   * Run the deterministic fixtures for one tool (or all) against isolated copies of the
   * seed state. Never touches this gate's business state.
   */
  async runFixtures(actor: Actor, tool?: string): Promise<FixtureOutcome[]> {
    this.requireAdmin(actor);
    const impls = TOOL_VERSIONS.filter((t) => !tool || t.name === tool);
    if (impls.length === 0) throw new RegistryError('NOT_FOUND', `Unknown tool "${tool}".`);
    return runToolFixtures(impls, (opts) => new (this.gate.constructor as typeof SqliteExecutionGate)(opts));
  }
}

function hypotheticalVersion(gate: SqliteExecutionGate, changes: RegistryChangePreview['changes']): string {
  const rows = (gate.db.prepare('SELECT tool, version, enabled FROM registry_config ORDER BY tool').all() as Array<{ tool: string; version: string; enabled: number }>).map((r) => {
    const c = changes.find((x) => x.tool === r.tool);
    return c ? { tool: r.tool, version: c.after.version, enabled: c.after.enabled ? 1 : 0 } : { tool: r.tool, version: r.version, enabled: r.enabled };
  });
  return `reg-${createHash('sha256').update(JSON.stringify(rows)).digest('hex').slice(0, 12)}`;
}

// ---------------------------------------------------------------------------
// Fixture runner (also used by the test suite)
// ---------------------------------------------------------------------------

const FIXTURE_ACTORS: Record<Role, Actor> = {
  operator: { userId: 'fixture-operator', role: 'operator' },
  administrator: { userId: 'fixture-admin', role: 'administrator' },
};

export async function runToolFixtures(
  impls: ToolImpl[],
  makeGate: (opts: { toolVersions: Record<string, string> }) => SqliteExecutionGate,
): Promise<FixtureOutcome[]> {
  const outcomes: FixtureOutcome[] = [];
  for (const impl of impls) {
    for (const fixture of impl.fixtures) {
      const gate = makeGate({ toolVersions: { [impl.name]: impl.version } });
      try {
        outcomes.push(await runOne(gate, impl, fixture));
      } finally {
        gate.close();
      }
    }
  }
  return outcomes;
}

async function runOne(gate: SqliteExecutionGate, impl: ToolImpl, fixture: ToolFixture): Promise<FixtureOutcome> {
  let n = 0;
  const envelope = (actor: Actor) => ({
    actor,
    taskId: `fixture-task`,
    runId: `fixture-run`,
    invocationId: `fixture-${++n}`,
    deadline: Date.now() + 5_000,
  });
  const helpers: FixtureHelpers = {
    async quoteToken(orderId, role = fixture.role) {
      const r = await gate.dispatch({ tool: 'refund.quote', arguments: { order_id: orderId }, reason: 'fixture', envelope: envelope(FIXTURE_ACTORS[role]) });
      if (r.status !== 'ok') throw new Error(`fixture setup: quote for ${orderId} failed`);
      return String((r.output as { quote_token: string }).quote_token);
    },
    async commitRefund(orderId, role = fixture.role) {
      const actor = FIXTURE_ACTORS[role];
      const token = await helpers.quoteToken(orderId, role);
      const env = envelope(actor);
      const p = await gate.dispatch({ tool: 'refund.create', arguments: { quote_token: token, reason: 'fixture setup' }, reason: 'fixture', envelope: env });
      if (p.status !== 'approval_required') throw new Error('fixture setup: refund preview failed');
      const c = await gate.decide({ previewId: p.preview.previewId, decision: 'approve', actor, taskId: env.taskId, runId: env.runId, invocationId: env.invocationId, idempotencyKey: `fixture-key-${n}`, deadline: Date.now() + 5_000 });
      if (c.status !== 'ok') throw new Error('fixture setup: refund commit failed');
      const out = c.output as { order_version: number };
      return { operationId: c.operationId!, orderVersion: out.order_version };
    },
  };
  const problems: string[] = [];
  let result: ToolResult;
  try {
    const args = typeof fixture.args === 'function' ? await (fixture.args as (h: FixtureHelpers) => Promise<unknown>)(helpers) : fixture.args;
    result = await gate.dispatch({ tool: impl.name, arguments: args, reason: `fixture ${fixture.id}`, envelope: envelope(FIXTURE_ACTORS[fixture.role]) });
  } catch (e) {
    return {
      fixtureId: fixture.id,
      tool: impl.name,
      version: impl.version,
      description: fixture.description,
      passed: false,
      expected: fixture.expect,
      actual: { status: 'error', code: 'SETUP_FAILED' },
      problems: [(e as Error).message],
    };
  }
  if (result.status !== fixture.expect.status) problems.push(`status ${result.status} ≠ ${fixture.expect.status}`);
  const code = result.status === 'error' ? result.error.code : undefined;
  if (fixture.expect.code && code !== fixture.expect.code) problems.push(`code ${String(code)} ≠ ${fixture.expect.code}`);
  if (fixture.expect.output && result.status === 'ok') {
    const out = result.output as Record<string, unknown>;
    for (const [k, v] of Object.entries(fixture.expect.output)) {
      if (JSON.stringify(out[k]) !== JSON.stringify(v)) problems.push(`output.${k} = ${JSON.stringify(out[k])} ≠ ${JSON.stringify(v)}`);
    }
  }
  return {
    fixtureId: fixture.id,
    tool: impl.name,
    version: impl.version,
    description: fixture.description,
    passed: problems.length === 0,
    expected: fixture.expect,
    actual: { status: result.status, ...(code ? { code } : {}) },
    problems,
  };
}
