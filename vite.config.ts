import { sveltekit } from '@sveltejs/kit/vite';
import { defineConfig, loadEnv } from 'vite';
import adapter from '@sveltejs/adapter-node';
import { vitePreprocess } from '@sveltejs/vite-plugin-svelte';

export default defineConfig(({ mode }) => {
  // Keep project settings server-side and let explicit process values win.
  const local = loadEnv(mode, process.cwd(), 'TOOLPILOT_');
  for (const [name, value] of Object.entries(local)) process.env[name] ??= value;
  return { plugins: [sveltekit({ adapter: adapter(), preprocess: vitePreprocess() })], ssr: { external: ['node:sqlite'] } };
});
