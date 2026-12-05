/**
 * Offline checks for the BFCL dataset/license manifest (docs/dataset-and-license-review.md).
 * Network verification of the pinned files is `npm run bfcl:verify`.
 */
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { parseScenario } from '../src/lib/server/evaluation/scenario';

const manifest = JSON.parse(readFileSync('evaluation/bfcl/manifest.json', 'utf8'));
const scenarios = new Map(
  readdirSync('scenarios/development')
    .filter((f) => f.endsWith('.json'))
    .map((f) => parseScenario(JSON.parse(readFileSync(join('scenarios/development', f), 'utf8')), f))
    .map((s) => [s.id, s]),
);

describe('BFCL manifest', () => {
  it('pins an exact revision and an Apache-2.0 license', () => {
    expect(manifest.source.revision).toMatch(/^[0-9a-f]{40}$/);
    expect(manifest.source.license).toBe('Apache-2.0');
    expect(manifest.source.citation).toMatch(/Berkeley Function Calling Leaderboard/);
  });

  it('lists every source file with a size and SHA-256', () => {
    const paths = manifest.files.map((f: { path: string }) => f.path);
    expect(new Set(paths).size).toBe(paths.length);
    for (const f of manifest.files) {
      expect(f.sha256).toMatch(/^[0-9a-f]{64}$/);
      expect(f.bytes).toBeGreaterThan(0);
    }
    for (const s of manifest.selections) expect(paths).toContain(s.file);
  });

  it('selects 10–15 distinct structures', () => {
    const ids = manifest.selections.map((s: { bfclId: string }) => s.bfclId);
    expect(ids.length).toBeGreaterThanOrEqual(10);
    expect(ids.length).toBeLessThanOrEqual(15);
    expect(new Set(ids).size).toBe(ids.length);
  });

  it('maps each structure to existing scenarios of the same category, or records the gap', () => {
    for (const s of manifest.selections) {
      if (s.scenarios.length === 0) {
        expect(s.gap, `${s.bfclId} needs a scenario or a gap note`).toBeTruthy();
        continue;
      }
      for (const id of s.scenarios) {
        const sc = scenarios.get(id);
        expect(sc, `${s.bfclId} -> ${id} exists`).toBeDefined();
        expect(sc!.category, `${s.bfclId} -> ${id} category`).toBe(s.category);
      }
    }
  });

  it('commits no BFCL source content', () => {
    // The verify script caches downloads under data/bfcl/, which must stay ignored.
    expect(readFileSync('.gitignore', 'utf8')).toMatch(/^data\/$/m);
    expect(readdirSync('evaluation/bfcl')).toEqual(['manifest.json']);
  });
});
