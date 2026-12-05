<script lang="ts">
  import { onMount } from 'svelte';
  import { page } from '$app/state';
  import { api, message, money, duration } from '#lib/client/api.ts';
  import type { TaskSummary } from '#lib/server/api/tasks.ts';
  import type { RunComparison } from '#lib/shared/application.ts';
  import type { TraceEvent } from '#lib/shared/contracts.ts';
  import Status from '#lib/components/Status.svelte';
  import Trace from '#lib/components/Trace.svelte';
  import Icon from '#lib/components/Icon.svelte';
  let tasks = $state<TaskSummary[]>([]);
  let left = $state(''); let right = $state('');
  let comparison = $state<RunComparison>();
  let leftTrace = $state<TraceEvent[]>([]); let rightTrace = $state<TraceEvent[]>([]);
  let loading = $state(false); let error = $state('');
  onMount(() => { void (async () => { try {
    tasks = (await api<{ tasks: TaskSummary[] }>('/api/tasks?limit=100')).tasks;
    left = page.url.searchParams.get('left') ?? tasks[1]?.taskId ?? '';
    right = page.url.searchParams.get('right') ?? tasks[0]?.taskId ?? '';
    if (left && right && left !== right) await compare();
  } catch(e) { error = message(e); } })(); });
  async function compare() {
    if (loading || !left || !right || left === right) return;
    loading = true; error = ''; comparison = undefined;
    try {
      const [result, l, r] = await Promise.all([
        api<RunComparison>(`/api/compare?left=${encodeURIComponent(left)}&right=${encodeURIComponent(right)}`),
        api<{ events: TraceEvent[] }>(`/api/tasks/${left}/trace`), api<{ events: TraceEvent[] }>(`/api/tasks/${right}/trace`),
      ]);
      comparison = result; leftTrace = l.events; rightTrace = r.events;
    } catch(e) { error = message(e); } finally { loading = false; }
  }
</script>
<svelte:head><title>Compare runs · ToolPilot</title></svelte:head>
<div class="page-heading"><div><div class="eyebrow">FROM CHANGES TO UNDERSTANDING</div><h1>Compare runs</h1><p>Inspect configuration, decisions, cost and outcomes side by side.</p></div><Icon name="compare" size={30} /></div>
{#if error}<div class="error-banner" role="alert">{error}</div>{/if}
<form class="panel compare-selectors" onsubmit={event => { event.preventDefault(); void compare(); }}><label>Original run<select bind:value={left}><option value="">Select a run</option>{#each tasks as task}<option value={task.taskId}>{task.input.slice(0, 65)} · {task.taskId.slice(0, 8)}</option>{/each}</select></label><label>Comparison run<select bind:value={right}><option value="">Select a run</option>{#each tasks as task}<option value={task.taskId}>{task.input.slice(0, 65)} · {task.taskId.slice(0, 8)}</option>{/each}</select></label><button class="button primary" disabled={loading || !left || !right || left === right}>{loading ? 'Comparing…' : 'Compare runs'}</button></form>
{#if left && left === right}<p class="muted">Choose two different runs to compare.</p>{/if}
{#if comparison}
  <section class="panel differences-panel"><div class="panel-heading"><h2>What changed</h2><span class="count">{comparison.differences.length} differences</span></div>{#if comparison.differences.length}<div class="table-scroll"><table><thead><tr><th>Measure</th><th>Original</th><th>Comparison</th></tr></thead><tbody>{#each comparison.differences as diff}<tr><th>{diff.field}</th><td class="comparison-value">{diff.left}</td><td class="comparison-value">{diff.right}</td></tr>{/each}</tbody></table></div>{:else}<p class="empty-inline">The recorded configurations, usage and outcomes match.</p>{/if}</section>
  <div class="comparison-grid">{#each [comparison.left, comparison.right] as run, index}<div><section class="panel comparison-run"><div class="panel-heading"><h2>{index === 0 ? 'Original' : 'Comparison'}</h2><Status status={run.status} /></div><div class="comparison-body"><a class="table-title" href={`/tasks/${run.taskId}`}>{run.input}</a><dl class="run-stats"><div><dt>Tool calls</dt><dd>{run.usage.toolAttempts}</dd></div><div><dt>Active time</dt><dd>{duration(run.usage.activeMs)}</dd></div><div><dt>Estimated cost</dt><dd>{money(run.usage.costUsd)}</dd></div></dl><p class="answer-text">{run.finalAnswer ?? 'This run has no final response yet.'}</p><details class="config-details"><summary>Configuration</summary><pre>{JSON.stringify(run.config, null, 2)}</pre></details></div></section><Trace events={index === 0 ? leftTrace : rightTrace} /></div>{/each}</div>
{:else if !loading}<div class="panel empty-state"><Icon name="compare" size={36} /><h2>See the effect of a different configuration</h2><p>Choose two runs above. Saved workflows make it easy to repeat the same request in a fresh sandbox.</p><a href="/workflows" class="button secondary">Open saved workflows</a></div>{/if}
