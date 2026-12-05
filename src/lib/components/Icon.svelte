<script lang="ts">
  let { name, size = 20 }: { name: string; size?: number } = $props();
  const paths: Record<string, string> = {
    workspace: 'M3 4h18v16H3z M3 9h18 M9 9v11',
    workflow: 'M4 3h6v6H4z M14 15h6v6h-6z M7 9v8h7 M10 6h7v9',
    tools: 'M14 6a5 5 0 0 0-6 6L3 17l4 4 5-5a5 5 0 0 0 6-6l-4 3-3-3z',
    history: 'M3 11a9 9 0 1 1 2 7 M3 4v7h7 M12 7v5l3 2',
    compare: 'M4 4h6v16H4z M14 4h6v16h-6z M4 9h6 M14 15h6',
    plus: 'M12 5v14 M5 12h14',
    play: 'm8 5 11 7-11 7z',
    check: 'm5 12 4 4L19 6',
    shield: 'm12 3 8 3v6c0 5-8 9-8 9s-8-4-8-9V6z m-4 9 3 3 5-6',
    clock: 'M12 8v5l3 2 M21 12a9 9 0 1 1-18 0 9 9 0 0 1 18 0',
    code: 'm8 7-5 5 5 5 M16 7l5 5-5 5 M14 4l-4 16',
    search: 'M15 15l6 6 M17 10a7 7 0 1 1-14 0 7 7 0 0 1 14 0',
    save: 'M5 3h12l4 4v14H3V3z M7 3v6h10V3 M7 21v-8h10v8',
    close: 'm6 6 12 12 M6 18 18 6',
    activity: 'M3 12h4l3-8 4 16 3-8h4',
    book: 'M12 6c-3-3-9-2-9-2v15s6-1 9 2c3-3 9-2 9-2V4s-6-1-9 2z M12 6v15',
  };
</script>
<svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d={paths[name] ?? paths.workspace} /></svg>
