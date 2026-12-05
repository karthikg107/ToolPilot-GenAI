import { readFileSync, writeFileSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { summarizeUsability } from '../src/lib/server/evaluation/usability';

const { values } = parseArgs({ options:{ input:{ type:'string', default:'docs/usability-observations.template.json' },
  output:{ type:'string', default:'docs/usability-results.md' } } });
const summary = summarizeUsability(JSON.parse(readFileSync(values.input!,'utf8')));
const escape = (text:string) => text.replaceAll('|','/').replaceAll('\n',' ');
const rows = summary.observations.map(record => `| ${record.participant} | ${record.read.completed && !record.read.assisted ? 'Yes' : 'No'} | ${record.approvedChange.completed && !record.approvedChange.assisted ? 'Yes' : 'No'} | ${escape(record.findings.join('; '))} |`).join('\n');
writeFileSync(values.output!,`# Participant usability results\n\nStatus: **${summary.status}**. Recorded participants: ${summary.participants}. Both required tasks completed unaided: ${summary.bothUnaided}.\n\n${summary.targetMeasured ? `The two-thirds target is ${summary.targetMet ? 'met' : 'not met'} in these facilitator-recorded observations.` : 'The three-participant target has not been measured. Empty templates and automated browser checks do not count as participant sessions.'}\n\n| Participant | Read task unaided | Approved change unaided | Observed findings |\n| --- | --- | --- | --- |\n${rows || '| None recorded | Pending | Pending | Actual outside-team sessions still required |'}\n\nSource: \`${values.input}\`. Keep participant identities out of reports. Retain the actual run IDs, dates, consent/assistance records and retest notes in the private observation file. See [protocol](usability-review.md) and [session sheet](usability-session-sheet.md).\n`);
console.log(`Wrote ${values.output}: ${summary.status}; ${summary.participants} actual recorded participant(s).`);
