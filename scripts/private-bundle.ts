/**
 * Encrypted bundle of an author's private cases (PRD §11: private cases never appear in
 * readable form in repository history). The bundle in scenarios/private-sealed/ is a backup
 * and a way to hand the cases to a co-author or the instructor; only the passphrase holder
 * can open it.
 *
 *   npm run private:seal -- --author Karthik    encrypt scenarios/private/ files by that author
 *   npm run private:open -- --author Karthik    decrypt into scenarios/private/ (never overwrites changes)
 *
 * The passphrase comes from TOOLPILOT_PRIVATE_PASSPHRASE or the file named by
 * TOOLPILOT_PRIVATE_PASSPHRASE_FILE (default ~/.toolpilot-private-passphrase). It is never
 * taken from the command line, printed or written into the repository.
 *
 * Format: JSON {format, author, kdf: scrypt(N=2^17,r=8,p=1), salt, iv, tag, ciphertext}, AES-256-GCM.
 * The plaintext is a JSON map of paths relative to scenarios/private/ → file contents. The
 * author name is bound as additional authenticated data.
 */
import { createCipheriv, createDecipheriv, createHash, randomBytes, scryptSync } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, relative } from 'node:path';
import { parseArgs } from 'node:util';

const ROOT = 'scenarios/private';
const SEALED = 'scenarios/private-sealed';
const FORMAT = 'toolpilot-private-bundle-v1';
const KDF = { N: 2 ** 17, r: 8, p: 1, maxmem: 256 * 1024 * 1024 };

const [command] = process.argv.slice(2).filter((a) => !a.startsWith('-'));
const { values } = parseArgs({ options: { author: { type: 'string' } }, allowPositionals: true });
const author = values.author;
if (!author || !/^[A-Za-z]+$/.test(author)) throw new Error('--author <Name> is required (letters only).');
const bundlePath = join(SEALED, `${author.toLowerCase()}.bundle.json`);

function passphrase(): string {
  const fromEnv = process.env.TOOLPILOT_PRIVATE_PASSPHRASE;
  const file = process.env.TOOLPILOT_PRIVATE_PASSPHRASE_FILE ?? join(homedir(), '.toolpilot-private-passphrase');
  const value = fromEnv ?? (existsSync(file) ? readFileSync(file, 'utf8').trim() : '');
  if (value.length < 20) throw new Error(`No passphrase of at least 20 characters in TOOLPILOT_PRIVATE_PASSPHRASE or ${file}.`);
  return value;
}

function files(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const p = join(dir, name);
    return statSync(p).isDirectory() ? files(p) : [p];
  });
}

/** Files that belong to the author: their scenarios plus their own tooling (name contains the author). */
function authorFiles(): Record<string, string> {
  const out: Record<string, string> = {};
  for (const p of files(ROOT).sort()) {
    const rel = relative(ROOT, p);
    const text = readFileSync(p, 'utf8');
    const isScenario = rel.endsWith('.json') && /^(heldout|adversarial)\//.test(rel);
    const mine = isScenario ? JSON.parse(text).author === author : rel.toLowerCase().includes(author!.toLowerCase().slice(0, 3));
    if (mine) out[rel] = text;
  }
  return out;
}

if (command === 'seal') {
  const contents = authorFiles();
  if (!Object.keys(contents).length) throw new Error(`No private files by ${author} under ${ROOT}/.`);
  const salt = randomBytes(16);
  const iv = randomBytes(12);
  const key = scryptSync(passphrase(), salt, 32, KDF);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  cipher.setAAD(Buffer.from(`${FORMAT}:${author}`));
  const ciphertext = Buffer.concat([cipher.update(JSON.stringify(contents), 'utf8'), cipher.final()]);
  const bundle = {
    format: FORMAT,
    author,
    files: Object.keys(contents).length,
    kdf: { name: 'scrypt', N: KDF.N, r: KDF.r, p: KDF.p },
    salt: salt.toString('base64'),
    iv: iv.toString('base64'),
    tag: cipher.getAuthTag().toString('base64'),
    ciphertext: ciphertext.toString('base64'),
  };
  mkdirSync(SEALED, { recursive: true });
  writeFileSync(bundlePath, `${JSON.stringify(bundle, null, 2)}\n`);
  console.log(`Sealed ${bundle.files} files by ${author} into ${bundlePath}.`);
} else if (command === 'open') {
  const bundle = JSON.parse(readFileSync(bundlePath, 'utf8'));
  if (bundle.format !== FORMAT || bundle.author !== author) throw new Error(`${bundlePath} is not a ${FORMAT} bundle for ${author}.`);
  const key = scryptSync(passphrase(), Buffer.from(bundle.salt, 'base64'), 32, { ...KDF, N: bundle.kdf.N, r: bundle.kdf.r, p: bundle.kdf.p });
  const decipher = createDecipheriv('aes-256-gcm', key, Buffer.from(bundle.iv, 'base64'));
  decipher.setAAD(Buffer.from(`${FORMAT}:${author}`));
  decipher.setAuthTag(Buffer.from(bundle.tag, 'base64'));
  let plain: string;
  try {
    plain = Buffer.concat([decipher.update(Buffer.from(bundle.ciphertext, 'base64')), decipher.final()]).toString('utf8');
  } catch {
    throw new Error('Wrong passphrase or damaged bundle; nothing was written.');
  }
  const contents = JSON.parse(plain) as Record<string, string>;
  let written = 0;
  let same = 0;
  const conflicts: string[] = [];
  for (const [rel, text] of Object.entries(contents)) {
    if (rel.includes('..') || rel.startsWith('/')) throw new Error(`Refusing path ${rel}`);
    const p = join(ROOT, rel);
    if (existsSync(p)) {
      const local = readFileSync(p, 'utf8');
      if (local === text) same++;
      else conflicts.push(rel);
      continue;
    }
    mkdirSync(dirname(p), { recursive: true });
    writeFileSync(p, text);
    written++;
  }
  console.log(`Opened ${bundlePath}: ${written} written, ${same} already identical, ${conflicts.length} differing (left untouched).`);
  for (const c of conflicts) console.log(`  differs locally: ${c}`);
  const digest = createHash('sha256').update(plain).digest('hex').slice(0, 12);
  console.log(`Bundle content digest ${digest}. Run npm run private:manifest -- --check to verify against the published hashes.`);
} else {
  throw new Error('Usage: private:seal|private:open -- --author <Name>');
}
