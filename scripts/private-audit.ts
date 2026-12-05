import { readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { auditPrivateSplit, type FreezeEvidence } from '../src/lib/server/evaluation/private-split';

const { values } = parseArgs({ options:{ dir:{ type:'string', default:'scenarios/private' }, freeze:{ type:'string' },
  output:{ type:'string', default:'docs/evidence/dereck-private-audit.json' } } });
const files = ['heldout','adversarial'].flatMap(split => readdirSync(join(values.dir!,split)).filter(name => /^DRK-.*\.json$/.test(name)).map(name => ({ name:`${split}/${name}`, text:readFileSync(join(values.dir!,split,name),'utf8') }))); 
const freeze = values.freeze ? JSON.parse(readFileSync(values.freeze,'utf8')) as FreezeEvidence : undefined;
const manifest = auditPrivateSplit(files,freeze);
writeFileSync(values.output!,JSON.stringify(manifest,null,2)+'\n');
console.log(`${manifest.status}: ${manifest.normal} normal + ${manifest.adversarial} adversarial cases. Wrote hashes/provenance only to ${values.output}.`);
