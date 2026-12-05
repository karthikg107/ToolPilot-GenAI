<script lang="ts">
  import type { TaskStatus } from '../shared/contracts';
  let { status }: { status: TaskStatus } = $props();
  const labels: Record<TaskStatus, string> = {
    created: 'Created', planning: 'Planning', running: 'Running', waiting_for_clarification: 'Needs your input',
    waiting_for_approval: 'Awaiting approval', completed: 'Completed', failed: 'Failed',
    cancelled: 'Cancelled', partially_completed: 'Partially completed',
  };
</script>
<span class="status" class:success={status === 'completed'} class:attention={status.startsWith('waiting') || status === 'partially_completed'} class:failure={status === 'failed'}><span class="status-dot"></span>{labels[status]}</span>
