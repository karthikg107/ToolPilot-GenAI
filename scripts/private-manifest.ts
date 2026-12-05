/**
 * Maintains scenarios/private-split-manifest.json: public hashes and metadata for the private
 * held-out and adversarial cases (PRD §11: keep cases private, publish hashes and split data).
 *
 *   npm run private:manifest           add or update entries for the private files on this machine
 *   npm run private:manifest -- --check   fail if a local private file differs from its entry
 *
 * Only id, author, category/group and the SHA-256 of the file bytes are published. Entries
 * for files that are not on this machine (e.g. another author's) are kept unchanged.
 */
import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseScenario } from '../src/lib/server/evaluation/scenario';

const MANIFEST = 'scenarios/private-split-manifest.json';
const ROOT = 'scenarios/private';
const SPLITS = ['heldout', 'adversarial'] as const;

interface Entry {
  id: string;
  author: string;
  category: string;
  adversarialGroup?: number;
  sha256: string;
}
interface Manifest {
  manifestVersion: 1;
  description: string;
  hash: string;
  splits: Record<(typeof SPLITS)[number], { target: number; allocation: Record<string, Record<string, number>>; entries: Entry[] }>;
}

const manifest = JSON.parse(readFileSync(MANIFEST, 'utf8')) as Manifest;
const check = process.argv.includes('--check');
let problems = 0;
let changed = 0;

for (const split of SPLITS) {
  const dir = join(ROOT, split);
  if (!existsSync(dir)) continue;
  const entries = new Map(manifest.splits[split].entries.map((e) => [e.id, e]));
  for (const file of readdirSync(dir).filter((f) => f.endsWith('.json')).sort()) {
    const bytes = readFileSync(join(dir, file));
    const s = parseScenario(JSON.parse(bytes.toString('utf8')), file);
    if (s.split !== split) throw new Error(`${file}: split is ${s.split} but the file is in ${split}/`);
    if (`${s.id}.json` !== file) throw new Error(`${file}: file name must be ${s.id}.json`);
    const entry: Entry = {
      id: s.id,
      author: s.author,
      category: s.category,
      ...(s.adversarialGroup ? { adversarialGroup: s.adversarialGroup } : {}),
      sha256: createHash('sha256').update(bytes).digest('hex'),
    };
    const old = entries.get(s.id);
    if (JSON.stringify(old) === JSON.stringify(entry)) continue;
    if (check) {
      problems++;
      console.error(`${old ? 'CHANGED' : 'MISSING'} ${split}/${file}`);
    } else {
      entries.set(s.id, entry);
      changed++;
      console.log(`${old ? 'updated' : 'added  '} ${split}/${s.id}`);
    }
  }
  manifest.splits[split].entries = [...entries.values()].sort((a, b) => a.id.localeCompare(b.id));
}

if (check) {
  if (problems) {
    console.error(`${problems} private file(s) differ from the manifest; run npm run private:manifest after review.`);
    process.exit(1);
  }
  console.log('Local private files match the manifest.');
} else {
  writeFileSync(MANIFEST, `${JSON.stringify(manifest, null, 2)}\n`);
  console.log(`${changed} entr${changed === 1 ? 'y' : 'ies'} changed.`);
}
