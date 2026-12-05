<script lang="ts">
  import { page } from '$app/state';
  import Workspace from '#lib/components/Workspace.svelte';
</script>
{#key page.params.id}<Workspace taskId={page.params.id} />{/key}
