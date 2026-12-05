import { afterEach, describe, expect, it } from 'vitest';
import { ApplicationRuntime } from '../src/lib/server/application/runtime';
import { ApplicationError } from '../src/lib/server/application/demo-provider';
import type { TaskView } from '../src/lib/server/api/tasks';
import type { Actor } from '../src/lib/shared/contracts';
import type { ExecutionGate } from '../src/lib/shared/gate';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { seedSnapshot } from '../src/lib/server/tools';

const operator: Actor = { userId: 'app-operator', role: 'operator' };
const admin: Actor = { userId: 'app-admin', role: 'administrator' };
const runtimes: ApplicationRuntime[] = [];
function setup() { const app = new ApplicationRuntime(':memory:'); runtimes.push(app); return app; }
afterEach(() => { for (const app of runtimes.splice(0)) app.close(); });
const active = ['created', 'planning', 'running'];
async function settled(app: ApplicationRuntime, task: TaskView, actor = operator) {
  for (let i=0; i<200; i++) {
    const view = await app.task(task.taskId, actor);
    if (!active.includes(view.status)) return view;
    await new Promise(resolve => setTimeout(resolve, 1));
  }
  throw new Error('Task did not settle.');
}
async function approve(app: ApplicationRuntime, task: TaskView, actor = operator) {
  if (task.pending?.kind !== 'approval') throw new Error('Expected approval');
  const response = await app.taskApi(new Request(`http://localhost/api/tasks/${task.taskId}/approval`, {
    method:'POST', headers: { origin: 'http://localhost', 'content-type':'application/json' },
    body: JSON.stringify({ decision:'approve', previewId: task.pending.preview.previewId }),
  }), actor);
  expect(response.status).toBe(202);
  return settled(app, await response.json() as TaskView, actor);
}

describe('application workflow and history services', () => {
  it('replays a captured non-default snapshot without depending on the current seed', async () => {
    const app = setup();
    const source = await approve(app,await settled(app,await app.start('Refund the eligible amount for ORD-1002.',operator,'snapshot-source')));
    const workflow = await app.saveWorkflow(operator,source.taskId,'Captured non-default fixture');
    const snapshot = seedSnapshot();
    snapshot.payments.find(payment => payment.order_id === 'ORD-1002')!.amount_minor = 10000;
    const invoice = snapshot.invoices.find(invoice => invoice.order_id === 'ORD-1002')!;
    invoice.items_minor = 9000; invoice.total_minor = 10000;
    snapshot.order_items.find(item => item.order_id === 'ORD-1002')!.unit_price_minor = 9000;
    workflow.snapshot.snapshotHash = app.application.saveSnapshot(snapshot);
    const replay = await settled(app,await app.start(workflow.input,operator,'custom-snapshot',workflow));
    expect(replay.pending?.kind === 'approval' && replay.pending.preview.amountMinor).toBe(9000);
    expect(replay.committed).toHaveLength(0);
    expect((await app.task(source.taskId,operator)).committed).toEqual(source.committed);
  });
  it('resumes a pending reversal after restart and recovers interrupted commit receipts', async () => {
    const directory = mkdtempSync(join(tmpdir(),'toolpilot-durable-'));
    const path = join(directory,'application.sqlite');
    let app = new ApplicationRuntime(path);
    try {
      const source = await approve(app,await settled(app,await app.start('Refund the eligible amount for ORD-1002.',operator,'durable-refund')));
      const reversal = await settled(app,await app.prepareRollback(operator,source.taskId,source.committed[0]!.operationId!,'durable-reversal'));
      app.close(); app = new ApplicationRuntime(path);
      const done = await approve(app,reversal);
      expect(done.finalAnswer).toContain('Reversal completed');
      expect((await app.context(operator,source.taskId)).rollback.operations[0]?.available).toBe(false);
      // Simulate a crash after the gate commit but before the task checkpoint.
      const checkpoint = (await app.store.get(done.taskId))!;
      checkpoint.status = 'running'; checkpoint.committed = []; checkpoint.usage.mutationsCommitted = 0;
      await app.store.save(checkpoint);
      app.close(); app = new ApplicationRuntime(path);
      const recovered = await app.task(done.taskId,operator);
      expect(recovered.status).toBe('partially_completed');
      expect(recovered.committed).toHaveLength(1);
      expect(recovered.failureReason).toContain('INTERRUPTED_BY_RESTART');
      expect((await app.store.listTrace(done.taskId)).at(-1)?.data.to).toBe('partially_completed');
    } finally { app.close(); rmSync(directory,{ recursive:true, force:true }); }
  });
  it('never recreates a missing sandbox for an old approval', async () => {
    const directory = mkdtempSync(join(tmpdir(),'toolpilot-missing-'));
    const path = join(directory,'application.sqlite');
    let app = new ApplicationRuntime(path);
    try {
      const pending = await settled(app,await app.start('Refund the eligible amount for ORD-1002.',operator,'missing'));
      const context = app.application.sandbox(pending.taskId)!;
      app.close();
      rmSync(join(`${path}.sandboxes`,`${context.sandboxId}.sqlite`));
      app = new ApplicationRuntime(path);
      expect((await app.context(operator,pending.taskId)).available).toBe(false);
      const request = new Request(`http://localhost/api/tasks/${pending.taskId}/approval`,{ method:'POST' });
      await expect(app.taskApi(request,operator)).rejects.toMatchObject({ status:409 });
    } finally { app.close(); rmSync(directory,{ recursive:true, force:true }); }
  });
  it('creates a separately approved rollback, preserves the original trace and refuses a second reversal', async () => {
    const app = setup();
    const original = await approve(app, await settled(app, await app.start('Refund the eligible amount for ORD-1002.', operator, 'refund')));
    const operationId = original.committed[0]!.operationId!;
    const trace = await app.store.listTrace(original.taskId);
    const reversal = await settled(app, await app.prepareRollback(operator,original.taskId,operationId,'reverse'));
    expect(reversal.pending?.kind === 'approval' && reversal.pending.preview.tool).toBe('operation.rollback');
    expect(reversal.committed).toHaveLength(0);
    const duplicate = await app.prepareRollback(operator,original.taskId,operationId,'reverse');
    expect(duplicate.taskId).toBe(reversal.taskId);
    await expect(app.prepareRollback(admin,original.taskId,operationId,'stolen')).rejects.toMatchObject({ status:404 });
    await expect(app.saveWorkflow(operator,reversal.taskId,'Unsafe standalone reversal')).rejects.toMatchObject({ status:409 });
    const done = await approve(app,reversal);
    expect(done.finalAnswer).toContain('Reversal completed');
    expect(done.committed).toHaveLength(1);
    expect(await app.store.listTrace(original.taskId)).toEqual(trace);
    await expect(app.prepareRollback(operator,original.taskId,operationId,'again')).rejects.toThrow('Already reversed');
    const context = await app.context(operator,original.taskId);
    expect(context.rollback.operations[0]?.available).toBe(false);
  });
  it('refuses rollback when disabled and does not create an alternate mutation', async () => {
    const app = setup();
    const original = await approve(app, await settled(app, await app.start('Refund the eligible amount for ORD-1002.', operator, 'refund-disabled')));
    app.provider.confirm(admin,app.provider.preview(admin,'operation.rollback',false).previewId);
    await expect(app.prepareRollback(operator,original.taskId,original.committed[0]!.operationId!,'reverse-disabled')).rejects.toThrow('disabled');
    expect((await app.task(original.taskId,operator)).committed).toHaveLength(1);
  });
  it('creates an evidence-backed read run and retains its full trace', async () => {
    const app = setup();
    const run = await settled(app, await app.start('For ORD-1001 show invoice total, payments and net paid.', operator, 'read'));
    expect(run.status).toBe('completed');
    expect(run.finalAnswer).toContain('€100.00');
    expect(run.usage.mutationsCommitted).toBe(0);
    const trace = await app.store.listTrace(run.taskId);
    expect(trace.some(event => event.type === 'tool_result')).toBe(true);
    expect(trace.at(-1)?.type).toBe('status_changed');
    expect((await app.store.listTasks(operator.userId, 20))[0]?.taskId).toBe(run.taskId);
  });
  it('deduplicates task creation and rejects reuse for different inputs', async () => {
    const app = setup();
    const [a,b] = await Promise.all([app.start('Hello', operator, 'same'), app.start('Hello', operator, 'same')]);
    expect(a.taskId).toBe(b.taskId);
    await settled(app, a);
    await expect(app.start('Different', operator, 'same')).rejects.toMatchObject({ status:409 });
  });
  it('replays the captured starting fixture with fresh identities and approvals', async () => {
    const app = setup();
    let original = await settled(app, await app.start('Refund the eligible amount for ORD-1002.', operator, 'original'));
    original = await approve(app, original);
    const savedTrace = await app.store.listTrace(original.taskId);
    const workflow = await app.saveWorkflow(operator, original.taskId, 'Eligible refund');
    const replay = await settled(app, await app.start(workflow.input, operator, 'replay', workflow));
    expect(replay.taskId).not.toBe(original.taskId);
    expect(replay.runId).not.toBe(original.runId);
    expect(replay.status).toBe('waiting_for_approval');
    expect(replay.committed).toHaveLength(0);
    expect(replay.pending?.kind === 'approval' && replay.pending.preview.amountMinor).toBe(8000);
    expect(app.application.sandbox(replay.taskId)?.sandboxId).not.toBe(workflow.snapshot.sandboxId);
    expect(await app.store.listTrace(original.taskId)).toEqual(savedTrace);
    const replayDone = await approve(app, replay);
    expect(replayDone.committed).toHaveLength(1);
    expect((await app.task(original.taskId, operator)).committed).toEqual(original.committed);
  });
  it('uses the current registry for replay and compares pinned revisions', async () => {
    const app = setup();
    const original = await settled(app, await app.start('What is the status of order ORD-1002?', operator, 'before'));
    const workflow = await app.saveWorkflow(operator, original.taskId, 'Order lookup');
    const preview = app.provider.preview(admin, 'order.get', false);
    app.provider.confirm(admin, preview.previewId);
    const replay = await settled(app, await app.start(workflow.input, operator, 'after', workflow));
    const comparison = await app.compare(operator, original.taskId, replay.taskId);
    expect(comparison.differences.some(diff => diff.field === 'Registry')).toBe(true);
    expect(replay.usage.mutationsCommitted).toBe(0);
    expect(workflow.config.registryVersion).toBe(original.config.registryVersion);
  });
  it('requires an owned, finished run and a captured snapshot to save a workflow', async () => {
    const app = setup();
    const pending = await settled(app, await app.start('Refund the eligible amount for ORD-1002.', operator, 'pending'));
    await expect(app.saveWorkflow(operator, pending.taskId, 'Pending')).rejects.toMatchObject({ status:409 });
    await expect(app.saveWorkflow(admin, pending.taskId, 'Stolen')).rejects.toMatchObject({ status:404 });
    await expect(app.task(pending.taskId, admin)).rejects.toMatchObject({ status:404 });
    await expect(app.compare(admin, pending.taskId, pending.taskId)).rejects.toMatchObject({ status:404 });
    expect(app.application.workflows(admin.userId)).toEqual([]);
  });
  it('rejects invalid input and tampered fixture hashes', async () => {
    const app = setup();
    await expect(app.start(' ', operator, 'bad')).rejects.toBeInstanceOf(ApplicationError);
    await expect(app.start('x'.repeat(4001), operator, 'long')).rejects.toMatchObject({ status:400 });
    const run = await settled(app, await app.start('Hello', operator, 'valid'));
    const workflow = await app.saveWorkflow(operator, run.taskId, 'Hello');
    workflow.snapshot.snapshotHash = 'tampered';
    await expect(app.start(workflow.input, operator, 'tampered', workflow)).rejects.toMatchObject({ status:409 });
  });
  it('resumes a pending approval from the original durable sandbox after restart', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'toolpilot-restart-'));
    const path = join(directory, 'application.sqlite');
    let app = new ApplicationRuntime(path);
    try {
      const read = await settled(app, await app.start('Hello', operator, 'saved'));
      const workflow = await app.saveWorkflow(operator, read.taskId, 'Retained workflow');
      const pending = await settled(app, await app.start('Refund the eligible amount for ORD-1002.', operator, 'waiting'));
      app.close();
      app = new ApplicationRuntime(path);
      expect(app.application.workflows(operator.userId)[0]?.id).toBe(workflow.id);
      expect((await app.context(operator, pending.taskId)).available).toBe(true);
      const done = await approve(app,pending);
      expect(done.committed).toHaveLength(1);
      expect(done.finalAnswer).toContain('€80.00');
      const replay = await settled(app, await app.start(workflow.input, operator, 'fresh', workflow));
      expect(replay.status).toBe('completed');
      expect(replay.runId).not.toBe(read.runId);
    } finally { app.close(); rmSync(directory, { recursive:true, force:true }); }
  });
});

describe('demo registry adapter and safety boundaries', () => {
  it('previews code-defined versions and invalidates a preview pinned to the old tool version', async () => {
    const app = setup();
    const pending = await settled(app,await app.start('Refund the eligible amount for ORD-1002.',operator,'version-pending'));
    expect(app.provider.registry().availableVersions['refund.create']).toEqual(['1.0.0','1.1.0']);
    expect(() => app.provider.preview(operator,'refund.create',undefined,'1.1.0')).toThrow(/administrator/i);
    expect(() => app.provider.preview(admin,'refund.create',undefined,'file:///tmp/evil.js')).toThrow(/code-defined/i);
    const preview = app.provider.preview(admin,'refund.create',undefined,'1.1.0');
    expect(preview).toMatchObject({ beforeVersion:'1.0.0', afterVersion:'1.1.0', before:true, after:true });
    expect(app.provider.registry().tools.find(tool => tool.name === 'refund.create')?.version).toBe('1.0.0');
    app.provider.confirm(admin,preview.previewId);
    expect(app.provider.registry().tools.find(tool => tool.name === 'refund.create')?.version).toBe('1.1.0');
    const result = await approve(app,pending);
    expect(result.committed).toHaveLength(0);
    const commit = (await app.store.listTrace(result.taskId)).find(event => event.type === 'tool_result' && event.data.phase === 'commit');
    expect(commit?.data.error).toMatchObject({ code:'APPROVAL_INVALID', message:expect.stringContaining('registry now uses refund.create@1.1.0') });
  });
  it('rejects operator administration and unsupported tool names', () => {
    const app = setup();
    expect(() => app.provider.preview(operator, 'refund.create', false)).toThrow(/administrator/i);
    expect(() => app.provider.preview(admin, 'unknown', false)).toThrow(/Unknown tool/i);
  });
  it('previews without applying, commits once, audits and refuses stale previews', () => {
    const app = setup();
    const first = app.provider.preview(admin, 'refund.create', false);
    const stale = app.provider.preview(admin, 'order.get', false);
    expect(app.provider.registry().revision).toBe(1);
    expect(app.provider.registry().tools.find(tool => tool.name === 'refund.create')?.enabled).toBe(true);
    expect(app.provider.confirm(admin, first.previewId).revision).toBe(2);
    expect(app.provider.confirm(admin, first.previewId).revision).toBe(2);
    expect(() => app.provider.confirm(admin, stale.previewId)).toThrow('registry changed');
    expect(app.provider.auditCount).toBe(1);
    expect(app.provider.registry().tools.find(tool => tool.name === 'refund.create')?.enabled).toBe(false);
  });
  it('does not allow a preview to be confirmed by another administrator', () => {
    const app = setup();
    const preview = app.provider.preview(admin, 'refund.create', false);
    expect(() => app.provider.confirm({ userId:'other-admin', role:'administrator' }, preview.previewId)).toThrow('No matching registry preview');
  });
  it('blocks an already-pending approval after the tool is disabled', async () => {
    const app = setup();
    const pending = await settled(app, await app.start('Refund the eligible amount for ORD-1002.', operator, 'disable-pending'));
    app.provider.confirm(admin, app.provider.preview(admin, 'refund.create', false).previewId);
    const done = await approve(app, pending);
    expect(done.committed).toHaveLength(0);
    expect(JSON.stringify(await app.store.listTrace(done.taskId))).toContain('TOOL_DISABLED');
  });
  it('runs success and invalid-argument fixtures without approving writes', async () => {
    const app = setup();
    for (const tool of app.provider.registry().tools) {
      const result = await app.provider.fixtures(admin, tool.name) as { passed:boolean; applicationStateChanged:boolean };
      expect(result.passed, tool.name).toBe(true);
      expect(result.applicationStateChanged).toBe(false);
    }
  });
  it('keeps independently created business sandboxes isolated', async () => {
    const app = setup(); const a = app.provider.gate(), b = app.provider.gate();
    const invoke = (gate:ExecutionGate, tool:string, args:unknown) => gate.dispatch({ tool, arguments:args, reason:'test isolation', envelope: {
      actor:operator, taskId:'task-test', runId:'run-test', invocationId:crypto.randomUUID(), deadline:Date.now()+5000,
    } });
    const quote = await invoke(a, 'refund.quote', { order_id:'ORD-1002' });
    if (quote.status !== 'ok') throw new Error('Quote missing');
    const preview = await invoke(a, 'refund.create', { quote_token:(quote.output as { quote_token:string }).quote_token, reason:'Refund fixture' });
    if (preview.status !== 'approval_required') throw new Error('Preview missing');
    await a.decide({ actor:operator, taskId:'task-test', runId:'run-test', invocationId:preview.invocationId,
      previewId:preview.preview.previewId, decision:'approve', idempotencyKey:'commit-once', deadline:Date.now()+5000 });
    const source = await invoke(a, 'payment.list', { order_id:'ORD-1002' });
    const other = await invoke(b, 'payment.list', { order_id:'ORD-1002' });
    expect(source.status === 'ok' && (source.output as { refunded_total_minor:number }).refunded_total_minor).toBe(8000);
    expect(other.status === 'ok' && (other.output as { refunded_total_minor:number }).refunded_total_minor).toBe(0);
  });
});
