<script lang="ts">
  import { onMount } from 'svelte';
  import { page } from '$app/state';
  import type { RegistryView, RegistryChange } from '#lib/shared/application.ts';
  import { api, message } from '#lib/client/api.ts';
  import Icon from '#lib/components/Icon.svelte';
  import Modal from '#lib/components/Modal.svelte';
  let registry = $state<RegistryView>();
  let preview = $state<RegistryChange>();
  let fixture = $state<{ tool: string; result: unknown }>();
  let error = $state(''); let notice = $state(''); let busy = $state(''); let search = $state('');
  let draftVersions = $state<Record<string,string>>({});
  const admin = $derived(page.data.actor?.role === 'administrator');
  const tools = $derived(registry?.tools.filter(tool => `${tool.name} ${tool.description}`.toLowerCase().includes(search.toLowerCase())) ?? []);
  async function load() { error = ''; try { registry = await api<RegistryView>('/api/registry'); } catch(e) { error = message(e); } }
  onMount(() => { if (admin) void load(); });
  async function change(tool: string, enabled?: boolean, version?: string) {
    if (busy) return; busy = tool; error = ''; notice = '';
    try { preview = await api<RegistryChange>('/api/registry/preview', { tool, enabled, version }); }
    catch(e) { error = message(e); } finally { busy = ''; }
  }
  async function confirm() {
    if (!preview || busy) return; busy = 'confirm'; error = '';
    try { registry = await api<RegistryView>('/api/registry/confirm', { previewId: preview.previewId }); notice = 'Registry updated. Future calls use the new availability rules; retained traces are unchanged.'; preview = undefined; }
    catch(e) { error = message(e); } finally { busy = ''; }
  }
  async function test(tool: string) {
    if (busy) return; busy = tool; error = '';
    try { fixture = { tool, result: await api('/api/registry/fixtures', { tool }) }; }
    catch(e) { error = message(e); } finally { busy = ''; }
  }
</script>
<svelte:head><title>Tool registry · ToolPilot</title></svelte:head>
<div class="page-heading"><div><div class="eyebrow">THE TOOLS BEHIND THE TASK</div><h1>Tool registry</h1><p>Inspect schemas, test fixtures and control what the agent can use.</p></div>{#if registry}<span class="pill">{registry.version}</span>{/if}</div>
{#if !admin}<div class="panel empty-state"><Icon name="shield" size={36} /><h2>Administrator access required</h2><p>Use the demo identity selector to explore administration as the local administrator.</p></div>{:else}
{#if error}<div class="error-banner" role="alert">{error}<button class="text-button" onclick={load}>Refresh registry</button></div>{/if}{#if notice}<div class="success-banner" role="status">{notice}</div>{/if}
<div class="info-banner"><Icon name="tools" /><p>This demo exposes {registry?.tools.length ?? 'the available'} registered tools. Availability and version changes are previewed, confirmed and audited. Pending actions are checked again against the current configuration. Fixture tests use isolated copies and never change task state.</p></div>
<section class="panel"><div class="table-toolbar"><label class="search-input"><Icon name="search" size={18} /><input aria-label="Search tools" bind:value={search} placeholder="Search tools…" /></label><span class="muted small-text">{tools.length} registered tools</span></div><div class="registry-list">{#each tools as tool}<article class="registry-tool"><div class="registry-tool-heading"><span class="tool-icon"><Icon name={tool.sideEffect === 'write' ? 'shield' : 'code'} /></span><div><h2>{tool.name} <span class="version-tag">v{tool.version}</span></h2><p>{tool.description}</p></div><span class="pill" class:enabled={tool.enabled}>{tool.enabled ? 'Enabled' : 'Disabled'}</span></div><div class="tool-metadata"><span>{tool.sideEffect === 'write' ? 'Confirmed write' : tool.sideEffect === 'pure' ? 'Calculation' : 'Read only'}</span><span>{tool.allowedRoles.join(', ')}</span><span>{tool.timeoutMs / 1000}s timeout</span><span>Version {tool.version}</span></div><div class="version-controls"><label for={`version-${tool.name}`}>Tool version</label><select id={`version-${tool.name}`} aria-label={`Version for ${tool.name}`} value={draftVersions[tool.name] ?? tool.version} onchange={event => { draftVersions[tool.name] = event.currentTarget.value; }} disabled={!!busy}>{#each registry?.availableVersions[tool.name] ?? [tool.version] as version}<option value={version}>{version}</option>{/each}</select><button class="button small secondary" disabled={!!busy || !draftVersions[tool.name] || draftVersions[tool.name] === tool.version} onclick={() => change(tool.name, undefined, draftVersions[tool.name])}>Preview version</button></div><div class="tool-actions"><details><summary>Inspect schemas & configuration</summary><pre>{JSON.stringify(tool, null, 2)}</pre></details><div><button class="button small secondary" disabled={!!busy || !tool.enabled} onclick={() => test(tool.name)}>{busy === tool.name ? 'Working…' : 'Run fixtures'}</button><button class="button small secondary" disabled={!!busy} onclick={() => change(tool.name, !tool.enabled)}>{tool.enabled ? 'Preview disable' : 'Preview enable'}</button></div></div></article>{/each}{#if registry && !tools.length}<p class="empty-inline">No tools match your search.</p>{/if}</div></section>
{#if fixture}<section class="panel fixture-result"><div class="panel-heading"><h2>Fixture result · {fixture.tool}</h2><button class="icon-button" aria-label="Close fixture result" onclick={() => { fixture = undefined; }}><Icon name="close" /></button></div><pre>{JSON.stringify(fixture.result, null, 2)}</pre></section>{/if}
{#if preview}<Modal title="Review registry change" busy={!!busy} close={() => { preview = undefined; }}><h3>{preview.tool}</h3><div class="diff-grid"><div><span class="section-label">BEFORE</span><p>v{preview.beforeVersion} · {preview.before ? 'Enabled' : 'Disabled'}</p></div><div><span class="section-label">AFTER CONFIRMATION</span><p>v{preview.afterVersion} · {preview.after ? 'Enabled' : 'Disabled'}</p></div></div><p>This affects subsequent tool calls, including a pending approval. Existing results and traces remain saved.</p><p class="muted small-text">Bound to registry revision {preview.revision}. Expires {new Date(preview.expiresAt).toLocaleTimeString()}.</p><div class="decision-actions"><button class="button primary" disabled={!!busy} onclick={confirm}>{busy ? 'Applying…' : 'Confirm registry change'}</button><button class="button secondary" disabled={!!busy} onclick={() => { preview = undefined; }}>Cancel</button></div>{#if error}<p class="error-text" role="alert">{error}</p>{/if}</Modal>{/if}
{/if}
