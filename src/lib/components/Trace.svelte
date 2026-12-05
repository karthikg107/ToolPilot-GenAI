<script lang="ts">
  import type { TraceEvent } from '../shared/contracts';
  import { date, duration, money } from '../client/api';
  import Icon from './Icon.svelte';
  let { events }: { events: TraceEvent[] } = $props();
  let filter = $state('all');
  const labels: Record<string, string> = {
    task_created: 'Task created', status_changed: 'Status updated', plan_updated: 'Plan updated', model_request: 'Model request',
    model_response: 'Model response', model_error: 'Model error', tool_proposed: 'Tool selected', tool_blocked: 'Call blocked',
    tool_result: 'Tool result', tool_retry: 'Retrying read', clarification_requested: 'Clarification requested',
    clarification_received: 'Clarification received', approval_requested: 'Approval requested', approval_decision: 'Approval decision',
    operation_reconciled: 'Operation reconciled', budget_exhausted: 'Budget reached', cancel_requested: 'Cancellation requested', final_answer: 'Final answer',
  };
  const visible = $derived(events.filter(event => filter === 'all' || (filter === 'tools' ? event.type.startsWith('tool_') : ['model_error', 'tool_blocked', 'budget_exhausted'].includes(event.type) || (event.type === 'tool_result' && JSON.stringify(event.data).includes('"status":"error"')))));
</script>
<section class="panel trace-panel" aria-labelledby="trace-title">
  <div class="panel-heading"><div class="heading-with-icon"><Icon name="activity" /><h2 id="trace-title">Execution trace <span class="count">{events.length}</span></h2></div><label><span class="sr-only">Filter trace</span><select aria-label="Filter trace" bind:value={filter}><option value="all">All events</option><option value="tools">Tool calls</option><option value="errors">Errors & limits</option></select></label></div>
  {#if visible.length === 0}<p class="empty-inline">{events.length ? 'No events match this filter.' : 'Tool calls, decisions and results will appear here.'}</p>{/if}
  <div class="trace-list">
    {#each visible as event (event.eventId)}
      <details class="trace-event">
        <summary><span class="trace-number">{String(event.seq).padStart(2, '0')}</span><span class="trace-label"><strong>{labels[event.type] ?? event.type}</strong><span>{typeof event.data.tool === 'string' ? event.data.tool : typeof event.data.to === 'string' ? event.data.to.replaceAll('_', ' ') : date(event.at)}</span></span><span class="trace-meta">{event.durationMs !== undefined ? duration(event.durationMs) : ''}{event.costUsd !== undefined ? ` · ${money(event.costUsd)}` : ''}</span><span class="expand-marker">+</span></summary>
        <div class="trace-details">{#if event.invocationId}<p class="mono">Invocation: {event.invocationId}</p>{/if}<pre>{JSON.stringify(event.data, null, 2)}</pre></div>
      </details>
    {/each}
  </div>
</section>
