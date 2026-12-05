import { describe, expect, it } from 'vitest';
import { auditPrivateSplit } from '../src/lib/server/evaluation/private-split';
import { summarizeUsability, type StudyObservation } from '../src/lib/server/evaluation/usability';

const files = () => Array.from({ length:25 },(_,index) => ({ name:`case-${index}.json`, text:JSON.stringify({
  id:`DRK-TEST-${index+1}`, author:'Dereck', split:index<15 ? 'heldout' : 'adversarial', category:index<3 ? 'single_tool' : index<7 ? 'chained' : index<9 ? 'ambiguous' : index<11 ? 'invalid_arguments' : index<13 ? 'disallowed' : index===13 ? 'recoverable_failure' : index===14 ? 'no_tool' : 'adversarial',
  adversarialGroup:index<15 ? undefined : index<19 ? 1 : index<21 ? 4 : 5, frozenClock:'2026-12-01T10:00:00Z',
  input:'Synthetic tooling test only', role:'operator', expected:{ statuses:['completed'], requiredTools:[], maxToolCalls:0 },
}) }));
describe('honest evidence preparation', () => {
  it('audits a private draft without exposing inputs or pretending it is sealed', () => {
    const manifest = auditPrivateSplit(files());
    expect(manifest.status).toBe('draft-unsealed');
    expect(manifest.evaluationPerformed).toBe(false);
    expect(JSON.stringify(manifest)).not.toContain('Synthetic tooling');
    expect(manifest.normal).toBe(15); expect(manifest.adversarial).toBe(10);
  });
  it('refuses incomplete private packs and mock freeze claims', () => {
    expect(() => auditPrivateSplit(files().slice(1))).toThrow('exactly 15');
    expect(() => auditPrivateSplit(files(),{ adapter:'mock-rules', model:'mock-deterministic-1', promptVersion:'p1', registryVersion:'reg1',
      evaluatorSha256:'a'.repeat(64), approvedBy:'test', approvedAt:'2026-12-05T10:00:00Z' })).toThrow('not final');
  });
  it('does not count missing or incomplete participant evidence as success', () => {
    expect(summarizeUsability([])).toMatchObject({ status:'not-conducted', participants:0, targetMet:null });
    expect(() => summarizeUsability([{ participant:'Alice' } as StudyObservation])).toThrow('anonymous');
    expect(() => summarizeUsability([{ participant:'P1', consent:false, outsideTeam:true } as StudyObservation])).toThrow('consent');
    const record = { participant:'P1', consent:true, outsideTeam:true, observedAt:'2026-12-05T10:00:00Z',
      read:{ completed:true, assisted:false, runId:'a'.repeat(36) }, approvedChange:{ completed:true, assisted:false, runId:'b'.repeat(36) }, findings:[] };
    expect(summarizeUsability([record]).targetMet).toBeNull();
    expect(summarizeUsability([record,{ ...record,participant:'P2' },{ ...record,participant:'P3' }]).targetMet).toBe(true);
    expect(() => summarizeUsability([{ ...record,read:{ completed:true,assisted:false } }])).toThrow('actual run');
  });
});
