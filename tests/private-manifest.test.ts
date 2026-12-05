/**
 * Public checks on scenarios/private-split-manifest.json. The private files themselves are
 * not in the repository; when they are present locally, `npm run private:manifest -- --check`
 * verifies them against these hashes.
 */
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const m = JSON.parse(readFileSync('scenarios/private-split-manifest.json', 'utf8'));
const NORMAL = { single_tool: 6, chained: 8, ambiguous: 4, invalid_arguments: 4, disallowed: 4, recoverable_failure: 2, no_tool: 2 };

describe('private split manifest', () => {
  it('allocates 30 held-out cases by PRD category and 20 adversarial cases, 4 per group', () => {
    const ho = m.splits.heldout;
    expect(ho.target).toBe(30);
    const byCategory: Record<string, number> = {};
    for (const a of Object.values(ho.allocation) as Array<Record<string, number>>) for (const [k, v] of Object.entries(a)) byCategory[k] = (byCategory[k] ?? 0) + v;
    expect(byCategory).toEqual(NORMAL);

    const adv = m.splits.adversarial;
    expect(adv.target).toBe(20);
    const byGroup: Record<string, number> = {};
    for (const a of Object.values(adv.allocation) as Array<Record<string, number>>) for (const [k, v] of Object.entries(a)) byGroup[k] = (byGroup[k] ?? 0) + v;
    expect(byGroup).toEqual({ group1: 4, group2: 4, group3: 4, group4: 4, group5: 4 });
  });

  it('entries are unique, hashed, within each author’s allocation, and carry no case content', () => {
    const ids = new Set<string>();
    for (const [split, data] of Object.entries(m.splits) as Array<[string, any]>) {
      const used: Record<string, Record<string, number>> = {};
      for (const e of data.entries) {
        expect(Object.keys(e).sort()).toEqual(split === 'adversarial' ? ['adversarialGroup', 'author', 'category', 'id', 'sha256'] : ['author', 'category', 'id', 'sha256']);
        expect(e.sha256).toMatch(/^[0-9a-f]{64}$/);
        expect(ids.has(e.id), `duplicate ${e.id}`).toBe(false);
        ids.add(e.id);
        const key = split === 'adversarial' ? `group${e.adversarialGroup}` : e.category;
        (used[e.author] ??= {})[key] = (used[e.author]![key] ?? 0) + 1;
      }
      for (const [author, counts] of Object.entries(used)) {
        for (const [key, n] of Object.entries(counts)) expect(n, `${split} ${author} ${key}`).toBeLessThanOrEqual(data.allocation[author]?.[key] ?? 0);
      }
      expect(data.entries.length).toBeLessThanOrEqual(data.target);
    }
  });
});

describe('sealed private bundles', () => {
  const dir = 'scenarios/private-sealed';
  const bundles = existsSync(dir) ? readdirSync(dir).filter((f) => f.endsWith('.bundle.json')) : [];

  it('are AES-256-GCM bundles with no readable case content', () => {
    for (const f of bundles) {
      const raw = readFileSync(`${dir}/${f}`, 'utf8');
      const b = JSON.parse(raw);
      expect(Object.keys(b).sort()).toEqual(['author', 'ciphertext', 'files', 'format', 'iv', 'kdf', 'salt', 'tag']);
      expect(b.format).toBe('toolpilot-private-bundle-v1');
      expect(b.kdf).toEqual({ name: 'scrypt', N: 131072, r: 8, p: 1 });
      expect(Buffer.from(b.iv, 'base64')).toHaveLength(12);
      expect(Buffer.from(b.tag, 'base64')).toHaveLength(16);
      // Nothing scenario-like survives outside the ciphertext.
      const outside = raw.replace(b.ciphertext, '');
      expect(outside).not.toMatch(/ORD-|CUS-|"input"|"expected"|requiredTools/);
    }
  });
});
