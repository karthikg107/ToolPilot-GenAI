<script lang="ts">
  import { onMount } from 'svelte';
  import type { TaskSummary } from '#lib/server/api/tasks.ts';
  import { api, message, date } from '#lib/client/api.ts';
  import Icon from '#lib/components/Icon.svelte';
  import Status from '#lib/components/Status.svelte';
  let tasks = $state<TaskSummary[]>([]);
  let loading = $state(true);
  let error = $state('');
  let search = $state('');
  let filter = $state('all');
  const visible = $derived(tasks.filter(task => task.input.toLowerCase().includes(search.toLowerCase()) && (filter === 'all' || task.status === filter)));
  async function load() {
    error = ''; loading = true;
    try { tasks = (await api<{ tasks: TaskSummary[] }>('/api/tasks?limit=100')).tasks; }
    catch(e) { error = message(e); } finally { loading = false; }
  }
  onMount(() => { void load(); });
</script>
<svelte:head><title>Run history · ToolPilot</title></svelte:head>
<div class="page-heading"><div><div class="eyebrow">A RECORD OF EVERY DECISION</div><h1>Run history</h1><p>Pick up a task, inspect its evidence, or compare outcomes.</p></div><a class="button primary" href="/"><Icon name="plus" size={18} />New task</a></div>
{#if error}<div class="error-banner" role="alert">{error}<button class="text-button" onclick={load}>Try again</button></div>{/if}
<section class="panel"><div class="table-toolbar"><label class="search-input"><Icon name="search" size={18} /><input aria-label="Search runs" bind:value={search} placeholder="Search customer requests…" /></label><label><span class="sr-only">Filter status</span><select aria-label="Filter status" bind:value={filter}><option value="all">All statuses</option><option value="completed">Completed</option><option value="waiting_for_approval">Awaiting approval</option><option value="waiting_for_clarification">Needs input</option><option value="failed">Failed</option><option value="partially_completed">Partially completed</option><option value="cancelled">Cancelled</option></select></label><span class="muted small-text">{visible.length} runs</span></div>
  {#if loading}<p class="empty-state" role="status">Loading run history…</p>{:else if !visible.length}<div class="empty-state"><Icon name="history" size={32} /><h2>{tasks.length ? 'No matching runs' : 'Your history starts here'}</h2><p>{tasks.length ? 'Try another search or status.' : 'Start a task to build a searchable record of its decisions and results.'}</p><a href="/" class="button secondary">Open workspace</a></div>{:else}<div class="table-scroll"><table><thead><tr><th>Customer request</th><th>Status</th><th>Started</th><th>Run</th></tr></thead><tbody>{#each visible as task}<tr><td class="wide-cell"><a class="table-title" href={`/tasks/${task.taskId}`}>{task.input}</a><p class="table-excerpt">{task.finalAnswer ?? 'Open this run to view its current state.'}</p></td><td><Status status={task.status} /></td><td class="nowrap">{date(task.startedAt)}</td><td><a class="subtle-link" href={`/tasks/${task.taskId}`}>Inspect</a></td></tr>{/each}</tbody></table></div>{/if}
</section>
