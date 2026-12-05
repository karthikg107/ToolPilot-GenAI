export interface StudyObservation {
  participant: string;
  outsideTeam: boolean;
  consent: boolean;
  observedAt: string;
  read: { completed:boolean; assisted:boolean; runId?:string; seconds?:number };
  approvedChange: { completed:boolean; assisted:boolean; runId?:string; seconds?:number };
  findings: string[];
  retest?: { finding:string; change:string; outcome:string; observedAt:string };
}
export function summarizeUsability(records: StudyObservation[]) {
  if (!Array.isArray(records)) throw new Error('Observations must be an array.');
  const seen = new Set<string>();
  for (const record of records) {
    if (!record || !/^P[1-9][0-9]*$/.test(record.participant) || seen.has(record.participant)) throw new Error('Use unique anonymous participant codes P1, P2, ...');
    seen.add(record.participant);
    if (record.consent !== true || record.outsideTeam !== true) throw new Error('Actual consent and outside-team participation must be recorded.');
    if (!Number.isFinite(Date.parse(record.observedAt))) throw new Error('Record the actual observation date.');
    for (const result of [record.read,record.approvedChange]) {
      if (!result || typeof result.completed !== 'boolean' || typeof result.assisted !== 'boolean') throw new Error('Record completion and assistance for both tasks.');
      if (result.completed && (!result.runId || !/^[a-f0-9-]{36}$/.test(result.runId))) throw new Error('Completed tasks require an actual run UUID.');
      if (result.seconds !== undefined && (!Number.isFinite(result.seconds) || result.seconds < 0)) throw new Error('Elapsed time must be non-negative.');
    }
    if (!Array.isArray(record.findings) || record.findings.some(finding => typeof finding !== 'string')) throw new Error('Record findings as text.');
  }
  const bothUnaided = records.filter(record => record.read.completed && !record.read.assisted && record.approvedChange.completed && !record.approvedChange.assisted).length;
  return { participants:records.length, bothUnaided, targetMeasured:records.length >= 3,
    targetMet:records.length >= 3 ? bothUnaided / records.length >= 2/3 : null,
    status:records.length ? 'facilitator-recorded-human-observations' : 'not-conducted',
    observations:records };
}
