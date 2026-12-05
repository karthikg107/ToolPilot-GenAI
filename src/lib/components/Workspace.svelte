<script lang="ts">
  import { onMount } from 'svelte';
  import { goto } from '$app/navigation';
  import type { TaskView, TaskSummary } from '../server/api/tasks';
  import type { RollbackAvailability } from '../shared/application';
  import type { TraceEvent, TraceEventType } from '../shared/contracts';
  import { TERMINAL_STATUSES } from '../shared/contracts';
  import { api, ApiError, message, duration, money, date, requestKey, clearRequestKey } from '../client/api';
  import Icon from './Icon.svelte';
  import Status from './Status.svelte';
  import Trace from './Trace.svelte';

  let { taskId }: { taskId?: string } = $props();
  let input = $state('');
  let task = $state<TaskView>();
  let events = $state<TraceEvent[]>([]);
  let recent = $state<TaskSummary[]>([]);
  let error = $state('');
  let notice = $state('');
  let busy = $state('');
  let loading = $state(true);
  let answer = $state('');
  let workflowName = $state('');
  let showSave = $state(false);
  let available = $state(true);
  let reversals = $state<RollbackAvailability[]>([]);
  let connection = $state('Connecting');
  let source: EventSource | undefined;
  let stopped = false;
  let refreshing = false;
  const terminal = $derived(task ? TERMINAL_STATUSES.includes(task.status) : false);
  const samples = [
    { label: 'Understand an order', text: 'For ORD-1001, show the invoice total, total captured payments, refunded amount and net paid.', icon: 'search', description: 'Read records and calculate net paid' },
    { label: 'Prepare a refund', text: 'Refund the eligible amount for ORD-1002.', icon: 'shield', description: 'Review a preview before anything changes' },
    { label: 'Clarify a customer', text: 'Refund Alex’s last order.', icon: 'workflow', description: 'Resolve ambiguity before taking action' },
  ];
  const eventTypes: TraceEventType[] = ['task_created','status_changed','plan_updated','model_request','model_response','model_error','tool_proposed','tool_blocked','tool_result','tool_retry','clarification_requested','clarification_received','approval_requested','approval_decision','operation_reconciled','budget_exhausted','cancel_requested','final_answer'];

  async function history() {
    const result = await api<{ tasks: TaskSummary[] }>('/api/tasks');
    if (!stopped) recent = result.tasks;
  }
  async function refresh() {
    if (!taskId || refreshing || stopped) return;
    refreshing = true;
    try {
      const currentSeq = events.at(-1)?.seq ?? 0;
      const [next, trace, context] = await Promise.all([
        api<TaskView>(`/api/tasks/${taskId}`),
        api<{ events: TraceEvent[] }>(`/api/tasks/${taskId}/trace?after=${currentSeq}`),
        api<{ available: boolean; rollback: { operations: RollbackAvailability[] } }>(`/api/tasks/${taskId}/context`),
      ]);
      if (stopped) return;
      task = next; available = context.available; reversals = context.rollback.operations;
      const merged = new Map([...events, ...trace.events].map(event => [event.seq, event]));
      events = [...merged.values()].sort((a,b) => a.seq - b.seq);
      loading = false;
      if (TERMINAL_STATUSES.includes(next.status)) { source?.close(); connection = 'Run retained'; }
    } catch (e) { if (!stopped) { error = message(e); loading = false; connection = 'Connection interrupted'; } }
    finally { refreshing = false; }
  }
  function connect() {
    if (!taskId || stopped || terminal) return;
    source = new EventSource(`/api/tasks/${taskId}/events?after=${events.at(-1)?.seq ?? 0}`);
    source.onopen = () => { connection = 'Live updates'; };
    source.onerror = () => { if (!terminal) connection = 'Polling for updates'; };
    for (const type of eventTypes) source.addEventListener(type, raw => {
      if (stopped) return;
      try {
        const event = JSON.parse((raw as MessageEvent).data) as TraceEvent;
        if (!events.some(old => old.seq === event.seq)) events = [...events, event].sort((a,b) => a.seq-b.seq);
        if (type === 'status_changed' || type === 'final_answer') void refresh();
      } catch { connection = 'Polling for updates'; }
    });
  }
  onMount(() => {
    void history().catch(e => { error = message(e); });
    if (taskId) void refresh().then(connect);
    const interval = setInterval(() => { if (taskId && !terminal) void refresh(); }, 1500);
    return () => { stopped = true; source?.close(); clearInterval(interval); };
  });
  async function start() {
    if (busy || !input.trim()) return;
    busy = 'start'; error = '';
    const scope = `task:${input.trim()}`;
    try {
      const next = await api<TaskView>('/api/tasks', { input: input.trim(), requestKey: requestKey(scope) });
      await goto(`/tasks/${next.taskId}`);
      clearRequestKey(scope);
    } catch (e) { error = message(e); }
    finally { busy = ''; }
  }
  async function action(kind: string, body: unknown = {}) {
    if (busy || !task) return;
    busy = kind; error = ''; notice = '';
    try {
      task = await api<TaskView>(`/api/tasks/${task.taskId}/${kind}`, body);
      answer = '';
      await refresh();
      void history().catch(e => { if (!stopped) error = message(e); });
    } catch (e) {
      error = e instanceof ApiError && e.status === 409 ? `${e.message} The latest task state is shown below.` : message(e);
      await refresh();
    } finally { busy = ''; }
  }
  async function prepareRollback(operationId: string) {
    if (busy || !task) return;
    busy = 'rollback'; error = '';
    const scope = `rollback:${task.taskId}:${operationId}`;
    try {
      const next = await api<TaskView>(`/api/tasks/${task.taskId}/rollback`, { operationId, requestKey: requestKey(scope) });
      await goto(`/tasks/${next.taskId}`); clearRequestKey(scope);
    } catch (e) { error = message(e); await refresh(); } finally { busy = ''; }
  }
  async function saveWorkflow() {
    if (busy || !task) return;
    busy = 'save'; error = '';
    try {
      await api('/api/workflows', { taskId: task.taskId, name: workflowName });
      notice = 'Workflow saved with its starting snapshot and original configuration.'; showSave = false;
    } catch (e) { error = message(e); } finally { busy = ''; }
  }
</script>

<div class="page-heading"><div><div class="eyebrow">YOUR OPERATIONS, IN FOCUS</div><h1>{taskId ? 'Task workspace' : 'What can we help resolve?'}</h1><p>{taskId ? 'Follow every decision. Review every change.' : 'Turn a customer request into a clear, controlled workflow.'}</p></div><span class="page-tag"><Icon name="shield" size={16} />Approval-first execution</span></div>
{#if error}<div class="error-banner" role="alert"><strong>Something needs your attention.</strong> {error}<button class="text-button" onclick={() => { error = ''; if (taskId) void refresh(); else void history().catch(e => { error = message(e); }); }}>Refresh</button></div>{/if}
{#if notice}<div class="success-banner" role="status">{notice} <a href="/workflows">View workflows</a></div>{/if}
<div class="workspace-grid">
  <div class="workspace-primary">
    {#if !taskId}
      <form class="panel composer" onsubmit={event => { event.preventDefault(); void start(); }}>
        <div class="composer-heading"><span class="small-brand"><Icon name="workflow" size={21} /></span><label for="task-input">Describe your task</label></div>
        <textarea id="task-input" bind:value={input} maxlength="4000" rows="5" placeholder="e.g. Check order ORD-1002 and prepare the eligible refund for my review." required></textarea>
        <div class="composer-footer"><span><Icon name="shield" size={16} />Changes wait for your approval</span><button class="button primary" disabled={!!busy || !input.trim()}><Icon name="play" size={16} />{busy ? 'Starting…' : 'Start task'}</button></div>
      </form>
      <div class="section-label">A GOOD PLACE TO START</div>
      <div class="sample-grid">{#each samples as sample}<button class="sample-card" onclick={() => { input = sample.text; document.getElementById('task-input')?.focus(); }}><span class="sample-icon"><Icon name={sample.icon} /></span><strong>{sample.label}</strong><span>{sample.description}</span></button>{/each}</div>
      <section class="panel how-it-works"><div class="panel-heading"><h2>A little autonomy. A lot of visibility.</h2><Icon name="activity" /></div><div class="process-grid"><div><span class="process-dot"></span><h3>Describe the goal</h3><p>Ask in plain language. The agent plans the steps.</p></div><div><span class="process-dot"></span><h3>Follow the evidence</h3><p>Inspect tool calls and the actual records returned.</p></div><div><span class="process-dot"></span><h3>Stay in control</h3><p>Confirm changes or cancel before they happen.</p></div></div></section>
    {:else if loading}<div class="panel empty-state" role="status">Loading your retained task…</div>
    {:else if task}
      <section class="panel task-overview"><div class="panel-heading"><div class="heading-with-icon"><Icon name="workspace" /><h2>Customer request</h2></div><Status status={task.status} /></div><p class="task-prompt">{task.input}</p><div class="task-id mono">Run {task.runId}</div>
        <div class="task-toolbar"><span class="live-label"><span class:live={!terminal}></span>{connection}</span><div>{#if !terminal}<button class="button small secondary" disabled={!!busy} onclick={() => action('cancel')}>Cancel task</button>{:else}<a href="/" class="button small secondary"><Icon name="plus" size={16} />New task</a><button class="button small secondary" onclick={() => { showSave = !showSave; workflowName ||= task?.input.slice(0, 60) ?? ''; }}><Icon name="save" size={16} />Save workflow</button>{/if}</div></div>
        {#if showSave}<form class="inline-form" onsubmit={event => { event.preventDefault(); void saveWorkflow(); }}><label for="workflow-name">Workflow name</label><input id="workflow-name" bind:value={workflowName} maxlength="100" required /><button class="button primary small" disabled={!!busy}>Save</button></form>{/if}
      </section>
      {#if !available && !terminal}<div class="error-banner" role="alert">The demo server restarted. The retained trace is available, but this sandbox cannot resume. <a href="/">Start a fresh task</a>.</div>{/if}
      {#if task.pending?.kind === 'clarification'}
        <section class="panel decision-panel" aria-labelledby="clarify-title"><span class="eyebrow">YOUR INPUT IS NEEDED</span><h2 id="clarify-title">{task.pending.question}</h2><p>Select the matching customer or provide more detail. The agent will continue from here.</p><div class="clarification-options">{#each task.pending.options as option}<button class="option-button" disabled={!!busy || !available} onclick={() => action('clarification', { answer: option.id })}>{option.label}</button>{/each}</div><form class="inline-form" onsubmit={event => { event.preventDefault(); void action('clarification', { answer }); }}><label class="sr-only" for="clarification">Your clarification</label><input id="clarification" bind:value={answer} maxlength="4000" placeholder="Add a clarification…" required /><button class="button primary small" disabled={!!busy || !answer.trim() || !available}>Continue</button></form></section>
      {:else if task.pending?.kind === 'approval'}
        {@const preview = task.pending.preview}
        <section class="panel decision-panel" aria-labelledby="approval-title"><div class="approval-kicker"><Icon name="shield" size={18} /><span class="eyebrow">PAUSED FOR YOUR APPROVAL</span></div><h2 id="approval-title">Review the proposed change</h2><p>{preview.reason}</p><div class="approval-summary"><div><span>Action</span><strong>{preview.tool}</strong></div><div><span>Record</span><strong>{preview.entity.id}</strong></div>{#if preview.amountMinor !== undefined}<div><span>{preview.tool === 'operation.rollback' ? 'Reversal amount' : 'Refund amount'}</span><strong class="approval-amount">{new Intl.NumberFormat('en-IE', { style: 'currency', currency: preview.currency ?? 'EUR' }).format(preview.amountMinor / 100)}</strong></div>{/if}</div>
          <div class="diff-grid"><div><span class="section-label">BEFORE</span><pre>{JSON.stringify(preview.before, null, 2)}</pre></div><div><span class="section-label">AFTER APPROVAL</span><pre>{JSON.stringify(preview.after, null, 2)}</pre></div></div><p class="permission-note"><Icon name="shield" size={16} />{preview.permission.explanation}</p><p class="muted small-text">No change has been committed. The server checks availability, permission and record versions again when you confirm. Demo expiry uses the frozen fixture clock.</p><div class="decision-actions"><button class="button primary" disabled={!!busy || !available || !preview.permission.allowed} onclick={() => action('approval', { decision: 'approve', previewId: preview.previewId })}><Icon name="check" size={18} />{busy === 'approval' ? 'Submitting…' : 'Confirm change'}</button><button class="button secondary" disabled={!!busy || !available} onclick={() => action('approval', { decision: 'decline', previewId: preview.previewId })}>Decline change</button></div>
        </section>
      {/if}
      {#if task.plan.length}<section class="panel plan-panel"><div class="panel-heading"><h2>Execution plan</h2><span class="muted small-text">{task.plan.length} steps</span></div><ol>{#each task.plan as step}<li>{step}</li>{/each}</ol></section>{/if}
      {#if task.finalAnswer || task.failureReason}<section class="panel result-panel" aria-labelledby="result-title"><div class="panel-heading"><div class="heading-with-icon"><Icon name={task.status === 'completed' ? 'check' : 'activity'} /><h2 id="result-title">{task.status === 'partially_completed' ? 'Partially completed' : 'Run outcome'}</h2></div><Status status={task.status} /></div>{#if task.finalAnswer}<p class="answer-text">{task.finalAnswer}</p>{/if}{#if task.failureReason}<p class="failure-reason">{task.failureReason}</p>{/if}{#if task.resumable}<button class="button secondary" disabled={!!busy || !available} onclick={() => action('resume')}>Retry provider connection</button>{/if}
        {#if task.committed.length}<div class="committed-list"><h3>Committed changes</h3>{#each task.committed as operation}<div><strong>{operation.tool}</strong><code>{operation.operationId ?? operation.invocationId}</code>{#if operation.operationId}{@const reversal = reversals.find(item => item.operationId === operation.operationId)}<button class="button small secondary" disabled={!!busy || !terminal || !reversal?.available} onclick={() => prepareRollback(operation.operationId!)}>Prepare rollback</button>{#if reversal?.reason}<p class="muted small-text">{reversal.reason}</p>{/if}{/if}</div>{/each}<p class="muted small-text">Reversals require a separate preview and confirmation. Original operations and audit history are retained.</p></div>{/if}</section>{/if}
      <Trace {events} />
    {/if}
  </div>
  <aside class="workspace-secondary">
    <section class="panel context-panel"><div class="panel-heading"><h2>{task ? 'Run at a glance' : 'Your control center'}</h2><Icon name="activity" size={18} /></div>
      {#if task}<dl class="run-stats"><div><dt>Tool calls</dt><dd>{task.usage.toolAttempts}<span> / {task.usage.toolAttempts + task.remaining.toolAttempts}</span></dd></div><div><dt>Active time</dt><dd>{duration(task.usage.activeMs)}</dd></div><div><dt>Estimated cost</dt><dd>{money(task.usage.costUsd)}</dd></div><div><dt>Committed changes</dt><dd>{task.usage.mutationsCommitted}</dd></div></dl><div class="context-note">Cost is simulated using mock rates.</div><details class="config-details"><summary>Run configuration</summary><pre>{JSON.stringify(task.config, null, 2)}</pre></details>
      {:else}<div class="control-row"><span class="control-icon"><Icon name="shield" size={18} /></span><div><strong>Approval required</strong><p>Every business change is previewed.</p></div></div><div class="control-row"><span class="control-icon"><Icon name="clock" size={18} /></span><div><strong>Bounded by design</strong><p>12 tool calls. 90 seconds active time.</p></div></div><div class="control-row"><span class="control-icon"><Icon name="code" size={18} /></span><div><strong>Nothing hidden</strong><p>Arguments, results and errors in view.</p></div></div>{/if}
    </section>
    <section class="panel recent-panel"><div class="panel-heading"><h2>Recent runs</h2><a href="/history" class="subtle-link">View all</a></div>{#if recent.length === 0}<div class="recent-empty"><Icon name="history" size={28} /><p>A fresh workspace.</p><span>Your runs will be saved here.</span></div>{:else}<div class="recent-list">{#each recent.slice(0, 5) as run}<a href={`/tasks/${run.taskId}`}><strong>{run.input}</strong><span><Status status={run.status} /><time>{date(run.startedAt)}</time></span></a>{/each}</div>{/if}</section>
    <div class="quiet-note"><Icon name="shield" size={18} /><p>Each demo run starts in its own sandbox. No real money moves and no customers are contacted.</p></div>
  </aside>
</div>
