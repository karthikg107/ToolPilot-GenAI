import { createHash } from 'node:crypto';
import { parseScenario } from './scenario';

export interface FreezeEvidence {
  adapter: string;
  model: string;
  promptVersion: string;
  registryVersion: string;
  evaluatorSha256: string;
  approvedBy: string;
  approvedAt: string;
}
/** Hashes/provenance only. Never return private inputs or expected answers. */
export function auditPrivateSplit(files: { name:string; text:string }[], freeze?: FreezeEvidence) {
  const ids = new Set<string>();
  let normal = 0, adversarial = 0;
  const manifest = files.sort((a,b) => a.name.localeCompare(b.name)).map(file => {
    const scenario = parseScenario(JSON.parse(file.text),file.name);
    if (scenario.author !== 'Dereck') throw new Error('Private pack must contain only Dereck-owned cases.');
    if (ids.has(scenario.id)) throw new Error('Duplicate private scenario ID.');
    ids.add(scenario.id);
    if (scenario.split === 'heldout') normal++;
    else if (scenario.split === 'adversarial') adversarial++;
    else throw new Error('Development scenarios cannot be sealed as private cases.');
    return { id:scenario.id, split:scenario.split, sha256:createHash('sha256').update(file.text).digest('hex') };
  });
  if (normal !== 15 || adversarial !== 10) throw new Error('Expected exactly 15 private normal and 10 private adversarial cases.');
  if (freeze) {
    for (const key of ['adapter','model','promptVersion','registryVersion','evaluatorSha256','approvedBy','approvedAt'] as const) {
      if (typeof freeze[key] !== 'string' || !freeze[key].trim()) throw new Error(`Missing freeze evidence: ${key}.`);
    }
    if (freeze.adapter.startsWith('mock') || freeze.model.startsWith('mock')) throw new Error('A mock adapter is not final paid-model freeze evidence.');
    if (!/^[a-f0-9]{64}$/.test(freeze.evaluatorSha256)) throw new Error('Invalid evaluator hash.');
    if (!Number.isFinite(Date.parse(freeze.approvedAt))) throw new Error('Invalid freeze approval timestamp.');
  }
  return { owner:'Dereck', status:freeze ? 'sealed' : 'draft-unsealed', normal, adversarial,
    packSha256:createHash('sha256').update(JSON.stringify(manifest)).digest('hex'), cases:manifest,
    freeze:freeze ?? null, evaluationPerformed:false,
    note:freeze ? 'Keep private inputs outside public Git and model tuning; disclose any post-freeze changes.'
      : 'Draft preparation only. Independent review and actual model/prompt/evaluator freeze are still required before final sealing or evaluation.' };
}
