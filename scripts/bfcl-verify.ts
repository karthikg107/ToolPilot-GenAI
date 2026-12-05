/**
 * Re-checks the BFCL selection in evaluation/bfcl/manifest.json against the pinned source.
 *
 *   npm run bfcl:verify            download missing files, then verify
 *   npm run bfcl:verify -- --offline   verify the local cache only
 *
 * Files are cached under data/bfcl/<revision>/ (data/ is git-ignored), so no BFCL content
 * is ever committed. The script checks each file's size and SHA-256, then confirms that
 * every selected BFCL id exists and prints its shape (turns and offered functions).
 */
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

interface Manifest {
  source: { host: string; dataset: string; revision: string };
  files: Array<{ path: string; sha256: string; bytes: number }>;
  selections: Array<{ bfclId: string; file: string; category: string; scenarios: string[]; gap?: string }>;
}

const manifest = JSON.parse(readFileSync('evaluation/bfcl/manifest.json', 'utf8')) as Manifest;
const offline = process.argv.includes('--offline');
const { host, dataset, revision } = manifest.source;
const cache = join('data', 'bfcl', revision);
let failures = 0;

function fail(msg: string): void {
  failures++;
  console.error(`FAIL ${msg}`);
}

for (const f of manifest.files) {
  const local = join(cache, f.path);
  if (!existsSync(local)) {
    if (offline) {
      fail(`${f.path}: not in ${cache} (run without --offline to download)`);
      continue;
    }
    const url = `${host}/${dataset}/resolve/${revision}/${f.path}`;
    const res = await fetch(url);
    if (!res.ok) {
      fail(`${f.path}: HTTP ${res.status}`);
      continue;
    }
    mkdirSync(dirname(local), { recursive: true });
    writeFileSync(local, Buffer.from(await res.arrayBuffer()));
  }
  const bytes = readFileSync(local);
  const sha = createHash('sha256').update(bytes).digest('hex');
  if (bytes.length !== f.bytes) fail(`${f.path}: ${bytes.length} bytes, manifest says ${f.bytes}`);
  else if (sha !== f.sha256) fail(`${f.path}: sha256 ${sha}, manifest says ${f.sha256}`);
  else console.log(`ok   ${f.path}`);
}

const byFile = new Map<string, Map<string, any>>();
function records(file: string): Map<string, any> {
  if (!byFile.has(file)) {
    const rows = readFileSync(join(cache, file), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
    byFile.set(file, new Map(rows.map((r) => [r.id, r])));
  }
  return byFile.get(file)!;
}

if (failures === 0) {
  console.log('\nSelected structures:');
  for (const s of manifest.selections) {
    const r = records(s.file).get(s.bfclId);
    if (!r) {
      fail(`${s.bfclId}: not found in ${s.file}`);
      continue;
    }
    const turns = Array.isArray(r.question) ? r.question.length : 0;
    const functions = r.function ? r.function.map((f: { name: string }) => f.name).join(', ') : (r.involved_classes ?? []).join(', ');
    const target = s.scenarios.length ? s.scenarios.join(', ') : `GAP: ${s.gap ?? 'no scenario'}`;
    console.log(`${s.bfclId.padEnd(26)} turns=${turns}  [${functions}]  -> ${s.category}: ${target}`);
  }
}

if (failures) {
  console.error(`\n${failures} problem(s)`);
  process.exit(1);
}
console.log(`\nAll ${manifest.files.length} files match revision ${revision.slice(0, 12)}; ${manifest.selections.length} selections found.`);
