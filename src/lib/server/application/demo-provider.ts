/**
 * Temporary application integration adapter, not Karthik's production gate.
 * Each run receives a fresh seed-v1 sandbox. Never hydrate an old pending run
 * into a fresh seed after restart: its in-memory quotes and business state are gone.
 * Replace this factory with Karthik's snapshot/registry services at integration.
 */
import { createHash, randomUUID } from 'node:crypto';
import type { Actor, ToolInvocation, ToolResult } from '../../shared/contracts';
import type { ExecutionGate } from '../../shared/gate';
import type { RegistryChange, RegistryView } from '../../shared/application';
import { StubExecutionGate } from '../tools-stub/gate';
import { seedState, FIXTURE_CLOCK } from '../tools-stub/fixtures';
import { ApplicationStore } from './store';

export class ApplicationError extends Error {
  constructor(readonly status: number, message: string) { super(message); }
}
export const seedHash = () => createHash('sha256').update(JSON.stringify(seedState())).digest('hex');
const administrator: Actor = { userId: 'registry-inspector', role: 'administrator' };

export class DemoProvider {
  private readonly catalog = new StubExecutionGate().listTools(administrator);
  constructor(private readonly store: ApplicationStore) {}
  get version(): string { return `demo-registry-${this.store.registry().revision}`; }
  registry(): RegistryView {
    const state = this.store.registry();
    return {
      mode: 'demo', revision: state.revision, version: this.version,
      tools: this.catalog.map(tool => ({ ...tool, enabled: !state.disabled.includes(tool.name) })),
      capabilities: { fixtureTests: true, versionSelection: false, rollback: false },
    };
  }
  gate(): ExecutionGate {
    const delegate = new StubExecutionGate();
    const previewTools = new Map<string, string>();
    const provider = this;
    return {
      get registryVersion() { return provider.version; },
      listTools: actor => delegate.listTools(actor).filter(tool => !this.store.registry().disabled.includes(tool.name)),
      dispatch: async invocation => {
        if (this.store.registry().disabled.includes(invocation.tool)) return this.disabled(invocation);
        const result = await delegate.dispatch(invocation);
        if (result.status === 'approval_required') previewTools.set(result.preview.previewId, result.tool);
        return result;
      },
      decide: async args => {
        const tool = previewTools.get(args.previewId);
        if (args.decision === 'approve' && tool && this.store.registry().disabled.includes(tool)) {
          return { invocationId: args.invocationId, tool, durationMs: 0, status: 'error',
            error: { code: 'TOOL_DISABLED', transient: false, message: `${tool} was disabled after this preview. Nothing was committed.` } };
        }
        return delegate.decide(args);
      },
    };
  }
  private disabled(invocation: ToolInvocation): ToolResult {
    return { invocationId: invocation.envelope.invocationId, tool: invocation.tool, durationMs: 0,
      status: 'error', error: { code: 'TOOL_DISABLED', transient: false, message: `${invocation.tool} is disabled by the administrator.` } };
  }
  preview(actor: Actor, name: string, enabled: boolean): RegistryChange {
    this.requireAdmin(actor);
    const registry = this.registry();
    const tool = registry.tools.find(t => t.name === name);
    if (!tool) throw new ApplicationError(404, 'Tool not found.');
    if (tool.enabled === enabled) throw new ApplicationError(409, 'This tool already has the requested state. Refresh the registry.');
    const preview: RegistryChange = { previewId: randomUUID(), tool: name, before: tool.enabled, after: enabled,
      revision: registry.revision, expiresAt: new Date(Date.now() + 600_000).toISOString() };
    this.store.savePreview(actor.userId, preview);
    return preview;
  }
  confirm(actor: Actor, previewId: string): RegistryView {
    this.requireAdmin(actor);
    const db = this.store.db;
    db.exec('BEGIN IMMEDIATE');
    try {
      const row = db.prepare('SELECT json, applied FROM app_registry_previews WHERE id=? AND owner_id=?')
        .get(previewId, actor.userId) as { json: string; applied: number } | undefined;
      if (!row) throw new ApplicationError(404, 'Registry preview not found.');
      const preview = JSON.parse(row.json) as RegistryChange;
      if (!row.applied) {
        const state = this.store.registry();
        if (Date.parse(preview.expiresAt) <= Date.now()) throw new ApplicationError(409, 'This preview expired. Preview the change again.');
        if (state.revision !== preview.revision) throw new ApplicationError(409, 'The registry changed. Refresh and preview the change again.');
        const disabled = new Set(state.disabled);
        if (preview.after) disabled.delete(preview.tool); else disabled.add(preview.tool);
        db.prepare('UPDATE app_registry SET revision=revision+1, json=? WHERE id=1').run(JSON.stringify([...disabled].sort()));
        db.prepare('UPDATE app_registry_previews SET applied=1 WHERE id=?').run(previewId);
        db.prepare('INSERT INTO app_registry_audit(actor_id, preview_id, at, json) VALUES (?, ?, ?, ?)')
          .run(actor.userId, previewId, new Date().toISOString(), JSON.stringify(preview));
      }
      db.exec('COMMIT');
      return this.registry();
    } catch (error) { db.exec('ROLLBACK'); throw error; }
  }
  async fixtures(actor: Actor, name: string): Promise<unknown> {
    this.requireAdmin(actor);
    const tool = this.catalog.find(t => t.name === name);
    if (!tool) throw new ApplicationError(404, 'Tool not found.');
    if (!tool.enabled || this.store.registry().disabled.includes(name)) throw new ApplicationError(409, 'Enable this tool before testing it.');
    const fixtures: Record<string, unknown> = {
      'customer.search': { query: 'Alex' }, 'customer.get': { customer_id: 'CUS-0001' },
      'order.search': { customer_id: 'CUS-0001' }, 'order.get': { order_id: 'ORD-1002' },
      'invoice.get': { order_id: 'ORD-1002' }, 'payment.list': { order_id: 'ORD-1002' },
      'policy.get_refund': { policy_id: 'POL-STD' }, 'math.calculate': { operation: 'subtract', a: 120, b: 20 },
      'refund.quote': { order_id: 'ORD-1002' }, 'operation.status': { invocation_id: 'INV-fixture' },
    };
    const gate = new StubExecutionGate();
    const envelope = { actor, taskId: randomUUID(), runId: randomUUID(), invocationId: randomUUID(), deadline: Date.now() + 5000 };
    let args = fixtures[name];
    if (name === 'refund.create') {
      const quote = await gate.dispatch({ tool: 'refund.quote', arguments: { order_id: 'ORD-1002' }, reason: 'Prepare isolated fixture', envelope });
      if (quote.status !== 'ok') throw new ApplicationError(500, 'Fixture preparation failed.');
      args = { quote_token: (quote.output as { quote_token: string }).quote_token, reason: 'Isolated fixture test' };
    }
    const good = await gate.dispatch({ tool: name, arguments: args ?? {}, reason: 'Isolated success fixture', envelope });
    const bad = await gate.dispatch({ tool: name, arguments: { unexpected: true }, reason: 'Invalid-argument fixture', envelope: { ...envelope, invocationId: randomUUID() } });
    return { isolated: true, committed: false, frozenClock: new Date(FIXTURE_CLOCK).toISOString(),
      passed: good.status !== 'error' && bad.status === 'error' && bad.error.code === 'VALIDATION_ERROR',
      success: good, invalidArguments: bad };
  }
  private requireAdmin(actor: Actor) {
    if (actor.role !== 'administrator') throw new ApplicationError(403, 'Administrator access is required.');
  }
}
