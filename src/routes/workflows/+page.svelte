<script lang="ts">
  import { onMount } from 'svelte';
  import { goto } from '$app/navigation';
  import type { Workflow } from '#lib/shared/application.ts';
  import type { TaskView } from '#lib/server/api/tasks.ts';
  import { api, message, date, requestKey, clearRequestKey } from '#lib/client/api.ts';
  import Icon from '#lib/components/Icon.svelte';
  import Modal from '#lib/components/Modal.svelte';
  let workflows = $state<Workflow[]>([]);
  let error = $state('');
  let loading = $state(true);
  let selected = $state<Workflow>();
  let busy = $state(false);
  async function load() { error = ''; loading = true; try { workflows = (await api<{ workflows: Workflow[] }>('/api/workflows')).workflows; } catch(e) { error = message(e); } finally { loading = false; } }
  onMount(() => { void load(); });
  async function replay() {
    if (!selected || busy) return;
    busy = true; error = '';
    const scope = `replay:${selected.id}`;
    try {
      const task = await api<TaskView>(`/api/workflows/${selected.id}/replay`, { requestKey: requestKey(scope) });
      await goto(`/tasks/${task.taskId}`); clearRequestKey(scope);
    } catch(e) { error = message(e); } finally { busy = false; }
  }
</script>
<svelte:head><title>Saved workflows · ToolPilot</title></svelte:head>
<div class="page-heading"><div><div class="eyebrow">REPEAT THE PROCESS. KEEP THE EVIDENCE.</div><h1>Saved workflows</h1><p>Replay a request in a fresh sandbox, then compare what changed.</p></div><a href="/history" class="button secondary"><Icon name="history" size={18} />Browse runs</a></div>
{#if error}<div class="error-banner" role="alert">{error}<button class="text-button" onclick={load}>Refresh workflows</button></div>{/if}
<div class="info-banner"><Icon name="shield" /><p>Replays use the saved starting fixture and the current registry. Every replay gets a new run, isolated business state and fresh approvals.</p></div>
{#if loading}<div class="panel empty-state" role="status">Loading saved workflows…</div>{:else if !workflows.length}<div class="panel empty-state"><Icon name="workflow" size={36} /><h2>Make a useful process repeatable</h2><p>Open a finished run and choose “Save workflow” to capture its request, starting snapshot and configuration.</p><a href="/" class="button primary">Start a task</a></div>{:else}<div class="workflow-grid">{#each workflows as workflow}<article class="panel workflow-card"><div class="workflow-card-top"><span class="sample-icon"><Icon name="workflow" /></span><span class="pill">Isolated replay</span></div><h2>{workflow.name}</h2><p class="workflow-prompt">{workflow.input}</p><dl class="workflow-config"><div><dt>Original registry</dt><dd>{workflow.config.registryVersion}</dd></div><div><dt>Starting fixture</dt><dd>{workflow.snapshot.fixtureSeed}</dd></div><div><dt>Saved</dt><dd>{date(workflow.createdAt)}</dd></div></dl><div class="workflow-actions"><button class="button primary small" onclick={() => { selected = workflow; }}><Icon name="play" size={15} />Replay workflow</button><a href={`/tasks/${workflow.sourceTaskId}`} class="subtle-link">Original run</a></div></article>{/each}</div>{/if}
{#if selected}<Modal title={`Replay “${selected.name}”?`} {busy} close={() => { selected = undefined; }}><p>The agent will start from the saved <strong>{selected.snapshot.fixtureSeed}</strong> fixture using the current tool registry. The original run stays unchanged.</p><p>Previous confirmations are never copied. You will review any new action preview.</p><div class="decision-actions"><button class="button primary" disabled={busy} onclick={replay}>{busy ? 'Starting…' : 'Start isolated replay'}</button><button class="button secondary" disabled={busy} onclick={() => { selected = undefined; }}>Cancel</button></div>{#if error}<p class="error-text" role="alert">{error}</p>{/if}</Modal>{/if}
