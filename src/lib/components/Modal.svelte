<script lang="ts">
  import { onMount, type Snippet } from 'svelte';
  import Icon from './Icon.svelte';
  let { title, busy = false, close, children }: { title: string; busy?: boolean; close: () => void; children: Snippet } = $props();
  let dialog: HTMLDialogElement;
  onMount(() => { dialog.showModal(); });
</script>
<dialog bind:this={dialog} class="modal panel" aria-label={title} oncancel={event => { event.preventDefault(); if (!busy) close(); }}>
  <div class="panel-heading"><h2>{title}</h2><button class="icon-button" aria-label="Close dialog" disabled={busy} onclick={close}><Icon name="close" /></button></div>
  <div class="modal-body">{@render children()}</div>
</dialog>
