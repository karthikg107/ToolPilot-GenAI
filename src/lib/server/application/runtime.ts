import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { Actor } from '../../shared/contracts';
import { TERMINAL_STATUSES } from '../../shared/contracts';
import type { ExecutionGate } from '../../shared/gate';
import type { RunComparison, SandboxContext, Workflow } from '../../shared/application';
import { createTaskApi, toTaskView, type TaskView } from '../api/tasks';
import { Orchestrator } from '../agent/orchestrator';
import { createModelAdapter } from '../agent/model';
import { openAgentDatabase, SqliteSpendLedger, SqliteTaskStore } from '../agent/sqlite';
import { ApplicationStore } from './store';
import { ApplicationError, DemoProvider, seedHash } from './demo-provider';
import { rollbackAdapter } from './rollback';
import type { ModelAdapter } from '../agent/model/types';
import type { TaskState } from '../agent/store';
import { seedSnapshot, type BusinessSnapshot } from '../tools';

const unavailable: ExecutionGate = {
  registryVersion: 'demo-unavailable-after-restart', listTools: () => [],
  dispatch: async inv => ({ invocationId: inv.envelope.invocationId, tool: inv.tool, durationMs: 0,
    status: 'error', error: { code: 'INTERNAL', transient: false, message: 'This demo sandbox was lost on server restart. Start a fresh run.' } }),
  decide: async args => ({ invocationId: args.invocationId, tool: 'refund.create', durationMs: 0,
    status: 'error', error: { code: 'APPROVAL_INVALID', transient: false, message: 'This demo sandbox was lost on server restart. Start a fresh run; previous approvals cannot be reused.' } }),
};

export class ApplicationRuntime {
  readonly store: SqliteTaskStore;
  readonly application: ApplicationStore;
  readonly provider: DemoProvider;
  private readonly agents = new Map<string, Orchestrator>();
  private readonly gates = new Map<string, ExecutionGate>();
  private readonly sandboxGates = new Map<string, ExecutionGate>();
  private readonly sandboxDirectory?: string;
  private readonly model;
  private readonly ledger: SqliteSpendLedger;
  readonly db;
  constructor(path: string) {
    if (path !== ':memory:') {
      mkdirSync(dirname(path), { recursive: true });
      this.sandboxDirectory = `${path}.sandboxes`;
      mkdirSync(this.sandboxDirectory,{ recursive:true });
    }
    this.db = openAgentDatabase(path);
    this.store = new SqliteTaskStore(this.db);
    this.application = new ApplicationStore(this.db);
    this.provider = new DemoProvider(this.application, path === ':memory:' ? undefined : `${path}.registry.sqlite`);
    this.ledger = new SqliteSpendLedger(this.db, Number(process.env.TOOLPILOT_PROJECT_BUDGET_USD ?? 80));
    this.model = createModelAdapter();
  }
  close() { this.provider.close(); this.db.close(); }
  private agent(gate: ExecutionGate, model: ModelAdapter = this.model) {
    return new Orchestrator({ gate, model, store: this.store, spendLedger: this.ledger });
  }
  async task(taskId: string, actor: Actor): Promise<TaskView> {
    let state = await (this.agents.get(taskId)?.getTask(taskId) ?? this.store.get(taskId));
    if (!state || state.actor.userId !== actor.userId) throw new ApplicationError(404, 'Task not found.');
    if (!this.agents.has(taskId) && ['created','planning','running'].includes(state.status)) state = await this.recoverInterrupted(state);
    return toTaskView(state);
  }
  async start(input: string, actor: Actor, requestKey: string, workflow?: Workflow): Promise<TaskView> {
    if (typeof input !== 'string' || !input.trim() || input.trim().length > 4000) {
      throw new ApplicationError(400, 'Enter a task between 1 and 4,000 characters.');
    }
    if (!requestKey || requestKey.length > 200) throw new ApplicationError(400, 'A request key of at most 200 characters is required.');
    const startingSnapshot = workflow ? this.startingSnapshot(workflow.snapshot) : seedSnapshot();
    const fingerprint = createHash('sha256').update(JSON.stringify([input.trim(), workflow?.id ?? null])).digest('hex');
    const prior = this.db.prepare('SELECT task_id, fingerprint FROM app_task_requests WHERE owner_id=? AND request_key=?')
      .get(actor.userId, requestKey) as { task_id: string; fingerprint: string } | undefined;
    if (prior) {
      if (prior.fingerprint !== fingerprint) throw new ApplicationError(409, 'This request key belongs to a different task.');
      return this.task(prior.task_id, actor);
    }
    // Reserve identity synchronously before starting asynchronous agent work.
    const taskId = randomUUID();
    this.db.prepare('INSERT INTO app_task_requests VALUES (?, ?, ?, ?)').run(actor.userId, requestKey, taskId, fingerprint);
    const registry = this.provider.registry();
    const context: SandboxContext = { taskId, sandboxId: randomUUID(), fixtureSeed: 'seed-v1', snapshotHash: this.application.saveSnapshot(startingSnapshot),
      registry: { version: this.provider.version, disabledTools: registry.tools.filter(tool => !tool.enabled).map(tool => tool.name), toolVersions:Object.fromEntries(registry.tools.map(tool => [tool.name,tool.version])) }, sourceWorkflowId: workflow?.id };
    this.application.saveSandbox(context);
    const gate = this.provider.gate({ dbPath:this.sandboxPath(context.sandboxId), snapshot:startingSnapshot });
    this.sandboxGates.set(context.sandboxId,gate);
    this.gates.set(taskId, gate);
    const agent = this.agent(gate);
    this.agents.set(taskId, agent);
    const handle = agent.beginTask({ input, actor, taskId });
    handle.completion.catch(error => console.error('Background application task failed', taskId, error));
    return this.task(taskId, actor);
  }
  async taskApi(request: Request, actor: Actor): Promise<Response> {
    const taskId = new URL(request.url).pathname.split('/')[3];
    if (taskId) await this.task(taskId, actor);
    const agent = (taskId && this.restoreAgent(taskId)) || this.agent(unavailable);
    // A missing durable database must never be replaced with fresh state for an old approval.
    if (taskId && !this.restoreAgent(taskId) && /\/(approval|clarification|resume)$/.test(new URL(request.url).pathname)) {
      throw new ApplicationError(409, 'The saved business sandbox is unavailable. This approval cannot be resumed; start a fresh task or replay a workflow.');
    }
    return createTaskApi({ orchestrator: agent, store: this.store, allowedOrigins: [], resolveActor: async () => actor })(request);
  }
  async saveWorkflow(actor: Actor, taskId: string, name: string): Promise<Workflow> {
    const task = await this.task(taskId, actor);
    if (!TERMINAL_STATUSES.includes(task.status)) throw new ApplicationError(409, 'Finish or cancel the task before saving a workflow.');
    if (this.application.sandbox(taskId)?.rollbackOfOperationId) throw new ApplicationError(409, 'Reversal commands depend on their original operation and cannot be saved as standalone replay workflows.');
    const snapshot = this.application.sandbox(taskId);
    if (!snapshot) throw new ApplicationError(409, 'This task has no captured starting snapshot. Create a fresh run first.');
    if (!name.trim() || name.trim().length > 100) throw new ApplicationError(400, 'Workflow names must contain 1–100 characters.');
    const workflow: Workflow = { id: randomUUID(), ownerId: actor.userId, name: name.trim(), input: task.input,
      sourceTaskId: taskId, createdAt: new Date().toISOString(), snapshot, config: task.config };
    this.application.saveWorkflow(workflow);
    return workflow;
  }
  async compare(actor: Actor, leftId: string, rightId: string): Promise<RunComparison> {
    const [left, right] = await Promise.all([this.task(leftId, actor), this.task(rightId, actor)]);
    const values = (task: TaskView): Record<string, string | number> => ({
      Status: task.status, Model: task.config.model, Prompt: task.config.promptVersion,
      Registry: task.config.registryVersion, System: task.config.system,
      'Tool calls': task.usage.toolAttempts, 'Model requests': task.usage.modelRequests,
      'Active time (ms)': task.usage.activeMs, 'Estimated cost (USD)': task.usage.costUsd,
      'Committed changes': task.usage.mutationsCommitted, Result: task.finalAnswer ?? '',
    });
    const l = values(left), r = values(right);
    const leftVersions = this.application.sandbox(leftId)?.registry.toolVersions ?? {};
    const rightVersions = this.application.sandbox(rightId)?.registry.toolVersions ?? {};
    for (const name of new Set([...Object.keys(leftVersions),...Object.keys(rightVersions)])) {
      l[`Tool version: ${name}`] = leftVersions[name] ?? 'unrecorded';
      r[`Tool version: ${name}`] = rightVersions[name] ?? 'unrecorded';
    }
    return { left, right, differences: Object.keys(l).filter(key => l[key] !== r[key])
      .map(field => ({ field, left: l[field]!, right: r[field]! })) };
  }
  async context(actor: Actor, taskId: string) {
    const task = await this.task(taskId, actor);
    this.restoreAgent(taskId);
    const gate = this.gates.get(taskId);
    return { snapshot: this.application.sandbox(taskId), available: this.agents.has(taskId),
      rollback: { available: !!gate, operations:task.committed.filter(operation => operation.operationId).map(operation => gate
        ? this.provider.rollback(gate,actor,operation.operationId!)
        : { operationId:operation.operationId!, available:false, reason:'This business sandbox is unavailable.' }) } };
  }
  private sandboxPath(id: string): string | undefined {
    if (!/^[0-9a-f]{8}-[0-9a-f-]{27}$/.test(id)) throw new ApplicationError(409,'Invalid saved sandbox identity.');
    return this.sandboxDirectory ? join(this.sandboxDirectory,`${id}.sqlite`) : undefined;
  }
  private startingSnapshot(context: SandboxContext): BusinessSnapshot {
    try {
      const snapshot = this.application.snapshot(context.snapshotHash);
      if (snapshot) return snapshot;
      // Migrate old seed-only workflows only when their original hash still matches.
      if (context.fixtureSeed === 'seed-v1' && context.snapshotHash === seedHash()) return seedSnapshot();
    } catch { throw new ApplicationError(409,'The saved starting snapshot failed its integrity check.'); }
    throw new ApplicationError(409,'The captured starting snapshot is unavailable.');
  }
  private restoreAgent(taskId: string): Orchestrator | undefined {
    const existing = this.agents.get(taskId);
    if (existing) return existing;
    const context = this.application.sandbox(taskId);
    if (!context) return undefined;
    let gate = this.sandboxGates.get(context.sandboxId);
    if (!gate) {
      const path = this.sandboxPath(context.sandboxId);
      if (!path || !existsSync(path)) return undefined;
      gate = this.provider.gate({ dbPath:path });
      this.sandboxGates.set(context.sandboxId,gate);
    }
    const model = context.rollbackOfOperationId
      ? rollbackAdapter(context.rollbackOfOperationId,context.rollbackExpectedVersion ?? 1) : this.model;
    const agent = this.agent(gate,model);
    this.gates.set(taskId,gate); this.agents.set(taskId,agent);
    return agent;
  }
  private async recoverInterrupted(state: TaskState): Promise<TaskState> {
    const agent = this.restoreAgent(state.taskId) ?? this.agent(unavailable);
    // Recover durable operation receipts before reporting an interrupted outcome.
    const gate = this.gates.get(state.taskId);
    for (const operation of gate ? this.provider.committed(gate,state.actor,state.taskId) : []) {
      if (!state.committed.some(prior => prior.operationId === operation.operationId)) state.committed.push(operation);
    }
    state.usage.mutationsCommitted = state.committed.length;
    const previous = state.status;
    state.status = state.committed.length ? 'partially_completed' : 'failed';
    state.failureReason = 'INTERRUPTED_BY_RESTART: execution stopped; no calls were automatically resubmitted.';
    state.finalAnswer = state.committed.length
      ? `Execution stopped after a server restart. ${state.committed.length} committed change(s) were recovered from durable receipts. Review the operations before taking further action.`
      : 'Execution stopped after a server restart. No calls were automatically resubmitted. Review the retained trace and business state before starting another run.';
    state.finishedAt = state.updatedAt = new Date().toISOString();
    state.traceSeq = (await this.store.listTrace(state.taskId)).at(-1)?.seq ?? state.traceSeq;
    await agent.trace.emit(state,'final_answer',{ answer:state.finalAnswer, committedOperations:state.committed });
    await agent.trace.emit(state,'status_changed',{ from:previous, to:state.status });
    await this.store.save(state);
    return state;
  }
  async prepareRollback(actor: Actor, sourceId: string, operationId: string, requestKey: string): Promise<TaskView> {
    const source = await this.task(sourceId, actor);
    if (!TERMINAL_STATUSES.includes(source.status)) throw new ApplicationError(409,'Finish or cancel the original task before preparing a reversal.');
    if (!source.committed.some(operation => operation.operationId === operationId)) throw new ApplicationError(404,'Operation not found in this task.');
    if (!requestKey || requestKey.length > 200) throw new ApplicationError(400,'A request key of at most 200 characters is required.');
    const fingerprint = createHash('sha256').update(JSON.stringify(['rollback',sourceId,operationId])).digest('hex');
    const prior = this.db.prepare('SELECT task_id, fingerprint FROM app_task_requests WHERE owner_id=? AND request_key=?')
      .get(actor.userId,requestKey) as { task_id:string; fingerprint:string } | undefined;
    if (prior) {
      if (prior.fingerprint !== fingerprint) throw new ApplicationError(409,'This request key belongs to a different task.');
      return this.task(prior.task_id,actor);
    }
    this.restoreAgent(sourceId);
    const gate = this.gates.get(sourceId);
    if (!gate) throw new ApplicationError(409,'This business sandbox is unavailable.');
    const eligibility = this.provider.rollback(gate,actor,operationId);
    if (!eligibility.available || eligibility.version === undefined) throw new ApplicationError(409,eligibility.reason ?? 'Reversal unavailable.');
    const taskId = randomUUID();
    const original = this.application.sandbox(sourceId)!;
    this.db.prepare('INSERT INTO app_task_requests VALUES (?, ?, ?, ?)').run(actor.userId,requestKey,taskId,fingerprint);
    this.application.saveSandbox({ ...original, taskId, snapshotHash:this.application.saveSnapshot(this.provider.snapshot(gate)), continuationOfTaskId:sourceId, rollbackOfOperationId:operationId, rollbackExpectedVersion:eligibility.version });
    const agent = this.agent(gate,rollbackAdapter(operationId,eligibility.version));
    this.agents.set(taskId,agent); this.gates.set(taskId,gate);
    const handle = agent.beginTask({ input:`Reverse operation ${operationId} from task ${sourceId}.`, actor, taskId });
    handle.completion.catch(error => console.error('Reversal task failed',taskId,error));
    return this.task(taskId,actor);
  }
}

let runtime: ApplicationRuntime | undefined;
export function getRuntime(): ApplicationRuntime {
  return runtime ??= new ApplicationRuntime(process.env.TOOLPILOT_APP_DB ?? 'data/application.sqlite');
}
