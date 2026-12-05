<script lang="ts">
  import { page } from '$app/state';
  import type { Snippet } from 'svelte';
  import Icon from '#lib/components/Icon.svelte';
  import { api, message } from '#lib/client/api.ts';
  import '../app.css';
  let { data, children }: { data: { actor?: { userId: string; role: string }; demo: boolean }; children: Snippet } = $props();
  let changing = $state(false);
  let error = $state('');
  const links = [
    { href: '/', label: 'Workspace', icon: 'workspace' },
    { href: '/history', label: 'Run history', icon: 'history' },
    { href: '/workflows', label: 'Saved workflows', icon: 'workflow' },
    { href: '/compare', label: 'Compare runs', icon: 'compare' },
    { href: '/registry', label: 'Tool registry', icon: 'tools' },
  ];
  async function changeRole(role: string) {
    if (changing) return;
    changing = true;
    try { await api('/api/session', { role }); window.location.assign('/'); }
    catch (e) { error = message(e); changing = false; }
  }
</script>

<svelte:head><title>ToolPilot · Support operations</title><meta name="description" content="A transparent workspace for simulated, tool-assisted customer support." /></svelte:head>
<a href="#main" class="skip-link">Skip to content</a>
<div class="app-shell">
  <aside class="sidebar">
    <a class="brand" href="/"><span class="brand-symbol"><Icon name="workflow" size={24} /></span>ToolPilot<span class="brand-period">.</span></a>
    <div class="workspace-label">SUPPORT OPERATIONS</div>
    <nav aria-label="Main navigation">
      {#each links as link}
        {@const active = link.href === '/' ? page.url.pathname === '/' || page.url.pathname.startsWith('/tasks/') : page.url.pathname.startsWith(link.href)}
        <a href={link.href} class:active aria-current={active ? 'page' : undefined}><Icon name={link.icon} />{link.label}</a>
      {/each}
    </nav>
    <div class="sidebar-bottom">
      <div class="sandbox-note"><Icon name="shield" /><div><strong>Safe to explore</strong><p>Fictional records. Simulated actions. You stay in control.</p></div></div>
      <a class="guide-link" href="/guide"><Icon name="book" size={18} />Demo & project guide</a>
      <div class="profile"><span class="avatar">{data.actor?.role === 'administrator' ? 'AD' : 'OP'}</span><div><strong>Demo {data.actor?.role ?? 'visitor'}</strong><span>ToolPilot workspace</span></div></div>
    </div>
  </aside>
  <div class="app-main">
    <header class="topbar">
      <div class="breadcrumb">ToolPilot <span>/</span> <strong>{links.find(l => l.href !== '/' && page.url.pathname.startsWith(l.href))?.label ?? (page.url.pathname === '/guide' ? 'Project guide' : 'Workspace')}</strong></div>
      <div class="topbar-actions"><span class="environment"><span></span>Local simulation</span>
        {#if data.demo}<label class="role-select"><span class="sr-only">Demo identity</span><select aria-label="Demo identity" value={data.actor?.role} onchange={event => changeRole(event.currentTarget.value)} disabled={changing}><option value="operator">Operator</option><option value="administrator">Administrator</option></select></label>{/if}
      </div>
    </header>
    {#if error}<div class="error-banner" role="alert">{error}</div>{/if}
    <main id="main">{@render children()}</main>
    <footer class="app-footer"><span>ToolPilot · observable by design</span><span>Mock model · simulated data · approvals required</span></footer>
  </div>
</div>
