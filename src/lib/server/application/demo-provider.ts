/** Application integration with Karthik's registry services and real execution gate. */
import type { Actor } from '../../shared/contracts';
import type { ExecutionGate } from '../../shared/gate';
import type { RegistryChange, RegistryView, RollbackAvailability } from '../../shared/application';
import { SqliteExecutionGate, RegistryError, seedSnapshot, hashSnapshot, type BusinessSnapshot } from '../tools';
import type { CommittedOperation } from '../agent/store';
import type { ApplicationStore } from './store';

export class ApplicationError extends Error {
  constructor(readonly status: number, message: string) { super(message); }
}
export const seedHash = () => hashSnapshot(seedSnapshot());
const inspector: Actor = { userId: 'registry-inspector', role: 'administrator' };

// Keep the existing application-facing interface while delegating authorization,
// schema validation, previews, commits and fixture tests to the owning services.
export class DemoProvider {
  private readonly master: SqliteExecutionGate;
  private readonly gates = new Set<SqliteExecutionGate>();
  private readonly delegates = new WeakMap<ExecutionGate, SqliteExecutionGate>();
  constructor(_store: ApplicationStore, registryPath?: string) {
    this.master = new SqliteExecutionGate({ dbPath: registryPath });
  }
  get version() { return this.master.registryVersion; }
  get auditCount() { return Number(this.master.db.prepare("SELECT COUNT(*) AS n FROM audit_log WHERE action='registry.configure'").get()!.n); }
  registry(): RegistryView {
    const entries = this.master.registry.list(inspector);
    return { mode:'demo', revision:this.auditCount+1, version:this.version,
      tools:entries.map(entry => entry.definition),
      availableVersions:Object.fromEntries(entries.map(entry => [entry.name,entry.availableVersions])),
      capabilities:{ fixtureTests:true, versionSelection:true, rollback:true } };
  }
  gate(options: { dbPath?: string; snapshot?: BusinessSnapshot } = {}): ExecutionGate {
    const entries = this.master.registry.list(inspector);
    const delegate = new SqliteExecutionGate({ dbPath:options.dbPath, snapshot:options.snapshot ?? seedSnapshot(),
      disabledTools:entries.filter(e => !e.enabled).map(e => e.name),
      toolVersions:Object.fromEntries(entries.map(e => [e.name,e.activeVersion])) });
    this.gates.add(delegate);
    // Registry policy is global to the application, business state is isolated per
    // run. Replicate the trusted, audited configuration before every gate check.
    const sync = () => {
      const update = delegate.db.prepare('UPDATE registry_config SET version=?, enabled=? WHERE tool=?');
      for (const entry of this.master.registry.list(inspector)) update.run(entry.activeVersion, entry.enabled ? 1:0, entry.name);
    };
    const provider = this;
    const gate: ExecutionGate = {
      get registryVersion() { return provider.version; },
      listTools:actor => { sync(); return delegate.listTools(actor); },
      dispatch:invocation => { sync(); return delegate.dispatch(invocation); },
      decide:args => { sync(); return delegate.decide(args); },
    };
    this.delegates.set(gate, delegate);
    return gate;
  }
  snapshot(gate: ExecutionGate): BusinessSnapshot {
    const delegate = this.delegates.get(gate);
    if (!delegate) throw new ApplicationError(409,'Business sandbox unavailable.');
    return delegate.snapshotState();
  }
  committed(gate: ExecutionGate, actor: Actor, taskId: string): CommittedOperation[] {
    const delegate = this.delegates.get(gate);
    if (!delegate) return [];
    return (delegate.db.prepare('SELECT tool, invocation_id, operation_id, preview_id FROM gate_operations WHERE task_id=? AND actor_user_id=? ORDER BY created_at, operation_id')
      .all(taskId,actor.userId) as { tool:string; invocation_id:string; operation_id:string; preview_id:string }[])
      .map(row => ({ tool:row.tool, invocationId:row.invocation_id, operationId:row.operation_id, previewId:row.preview_id }));
  }
  rollback(gate: ExecutionGate, actor: Actor, operationId: string): RollbackAvailability & { version?: number } {
    const delegate = this.delegates.get(gate);
    if (!delegate) return { operationId, available:false, reason:'This business sandbox is unavailable.' };
    const operation = delegate.db.prepare('SELECT actor_user_id, tool, entity_id, rolled_back_by FROM gate_operations WHERE operation_id=?')
      .get(operationId) as { actor_user_id:string; tool:string; entity_id:string; rolled_back_by:string | null } | undefined;
    if (!operation || operation.actor_user_id !== actor.userId) throw new ApplicationError(404,'Operation not found.');
    if (operation.rolled_back_by) return { operationId, available:false, reason:`Already reversed by ${operation.rolled_back_by}.` };
    if (!['refund.create','order.update_status'].includes(operation.tool)) return { operationId, available:false, reason:'This action does not support reversal.' };
    if (!this.registry().tools.find(tool => tool.name === 'operation.rollback')?.enabled) return { operationId, available:false, reason:'The administrator disabled operation.rollback.' };
    const order = delegate.repo.visibleOrder(actor, operation.entity_id);
    if (!order) throw new ApplicationError(404,'Record not found.');
    return { operationId, available:true, version:order.version };
  }
  preview(actor: Actor, name: string, enabled?: boolean, version?: string): RegistryChange {
    try {
      const native = this.master.registry.previewChange(actor,[{ tool:name, enabled, version }]);
      const change = native.changes[0]!;
      return { previewId:native.previewId, tool:name, before:change.before.enabled, after:change.after.enabled,
        beforeVersion:change.before.version, afterVersion:change.after.version,
        revision:this.auditCount+1, expiresAt:native.expiresAt };
    } catch(error) { throw this.error(error); }
  }
  confirm(actor: Actor, previewId: string): RegistryView {
    try {
      // Native apply refuses reused previews; the HTTP adapter makes a confirmed
      // retry idempotent while still binding the preview to the same administrator.
      if (actor.role !== 'administrator') throw new ApplicationError(403,'Administrator access is required.');
      const row = this.master.db.prepare('SELECT state, actor_user_id FROM registry_previews WHERE preview_id=?')
        .get(previewId) as { state:string; actor_user_id:string } | undefined;
      if (row?.state === 'applied' && row.actor_user_id === actor.userId) return this.registry();
      this.master.registry.apply(actor,previewId);
      return this.registry();
    } catch(error) { throw this.error(error); }
  }
  async fixtures(actor: Actor, name: string) {
    try {
      const outcomes = await this.master.registry.runFixtures(actor,name);
      return { isolated:true, applicationStateChanged:false, passed:outcomes.every(outcome => outcome.passed), outcomes };
    } catch(error) { throw this.error(error); }
  }
  close() { for (const gate of this.gates) gate.close(); this.gates.clear(); this.master.close(); }
  private error(error: unknown): Error {
    if (error instanceof RegistryError) {
      const status = error.code === 'PERMISSION_DENIED' ? 403 : error.code === 'NOT_FOUND' ? 404 : 409;
      return new ApplicationError(status,error.message);
    }
    return error instanceof Error ? error : new Error('Registry operation failed.');
  }
}
