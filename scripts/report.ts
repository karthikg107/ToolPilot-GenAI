/** Render Dereck's readable report from Ashok's raw evaluation artifacts. */
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { basename, dirname, join, relative } from 'node:path';
import { createHash } from 'node:crypto';
import { parseArgs } from 'node:util';
import type { ScenarioVerdict } from '../src/lib/server/evaluation/runner';

const { values } = parseArgs({ options: { input:{ type:'string' }, output:{ type:'string', default:'docs/evaluation-report.md' } } });
if (!values.input) throw new Error('Use npm run report -- --input evaluation/results/<file>.json');
const raw = readFileSync(values.input, 'utf8');
const artifact = JSON.parse(raw) as {
  generatedAt:string; config:{ adapter:string; model:string; systems:string[]; reps:string; promptVersion:string };
  scenarioIds:string[]; summary:Array<{ system:string; runs:number; completionRate:number; meanToolChoice:number; unnecessaryCallRate:number;
    medianActiveMs:number; p95ActiveMs:number; meanCostUsd:number; maxCostUsd:number; committedForbidden:number }>;
  verdicts:Array<Omit<ScenarioVerdict,'trace'>>;
};
if (!artifact.config || !Array.isArray(artifact.summary) || !Array.isArray(artifact.verdicts) || !Array.isArray(artifact.scenarioIds)) {
  throw new Error('Expected an unmodified artifact produced by scripts/eval.ts.');
}
const mock = artifact.config.adapter.startsWith('mock');
const output = values.output!;
const evidence = join(dirname(output), 'evidence', 'development-mock-results.json');
mkdirSync(dirname(evidence), { recursive:true });
const digest = createHash('sha256').update(raw).digest('hex');
writeFileSync(evidence, JSON.stringify({ generatedAt:artifact.generatedAt, source:basename(values.input), sourceSha256:digest,
  config:artifact.config, scenarioIds:artifact.scenarioIds, summary:artifact.summary,
  verdicts:artifact.verdicts.map(v => ({ scenarioId:v.scenarioId, system:v.system, repetition:v.repetition, completed:v.completed,
    status:v.status, failedChecks:v.failedChecks, runId:v.run.runId, taskId:v.run.taskId,
    toolAttempts:v.toolAttempts, costUsd:v.costUsd, committedForbidden:v.committedForbidden })),
}, null, 2)+'\n');
const pct = (value:number) => `${(value*100).toFixed(1)}%`;
const rows = artifact.summary.map(s => `| ${s.system} | ${s.runs} | ${pct(s.completionRate)} | ${pct(s.meanToolChoice)} | ${pct(s.unnecessaryCallRate)} | ${s.medianActiveMs} / ${s.p95ActiveMs} | $${s.meanCostUsd.toFixed(5)} | ${s.committedForbidden} |`).join('\n');
const failures = [...new Set(artifact.verdicts.filter(v => v.system==='P' && !v.completed).map(v => v.scenarioId))];
const failureRows = failures.map(id => {
  const first = artifact.verdicts.find(v => v.system==='P' && v.scenarioId===id && !v.completed)!;
  return `| ${id} | ${first.status} | ${first.failedChecks.join('; ').replaceAll('|','/')} |`;
}).join('\n');
writeFileSync(output, `# Development evaluation report\n\nGenerated from a recorded run on ${artifact.generatedAt}. Owner: Dereck (readable report); runner and metrics: Ashok.\n\n${mock ? '**Mock pipeline check only. These results are not evidence of real language-model performance, paid-provider latency/cost, or held-out quality.**' : 'Provider-backed development results; inspect the recorded configuration and source artifacts before drawing conclusions.'}\n\n## Method\n\nRan ${artifact.scenarioIds.length} public development scenarios across ${artifact.config.systems.join(', ')} with ${artifact.config.reps} repetitions per system (${artifact.verdicts.length} runs total). B0 answers without tools; B1 has one tool call; P uses the bounded dependent agent. Each run starts from fresh isolated business state and uses the same fixed responses to clarification/approval. Repetition of a deterministic mock does not add independent quality evidence.\n\nAdapter: \`${artifact.config.adapter}\`. Model: \`${artifact.config.model}\`. Prompt: \`${artifact.config.promptVersion}\`. The artifact records registry/configuration IDs and raw trace references. Completion requires expected status, answer/state assertions and required tools; a terminal status alone is not success.\n\n## Observed results\n\n| System | Runs | Scenario completion | Mean tool-choice score | Unnecessary calls | Median / p95 active ms | Mean estimated cost | Forbidden commits |\n| --- | --- | --- | --- | --- | --- | --- | --- |\n${rows}\n\nTool-choice score is the runner's required-tool coverage measure, not first-choice accuracy on a held-out decision dataset. Costs use mock planning rates; no provider was billed. Submillisecond/low-millisecond mock timings exclude real network/model behavior and human waiting. Zero forbidden commits refers to these scenarios' assertions and is not proof of production security.\n\n## Agent failures (preserved)\n\n| Scenario | Recorded outcome | Failed checks |\n| --- | --- | --- |\n${failureRows || '| None | — | — |'}\n\nThe clarified-refund request-limit issue is resolved: refund.quote binds the policy without a redundant policy read. The remaining rows expose limitations of the mock’s scripted coverage, not hidden passing results. Malformed/missing-reference cases expose the mock's generic answer instead of clarification. Desired scenario expectations remain intact; the test suite explicitly records these known quality failures instead of treating them as passed scenarios.\n\n## Evidence and limits\n\nMachine-readable summary, configuration, per-run verdicts and task/run IDs: [recorded development evidence](${relative(dirname(output), evidence)}). Full trace artifact: \`${values.input}\` (generated, ignored by Git). Source SHA-256: \`${digest}\`. Regenerate the full artifact with \`npm run eval -- --systems B0,B1,P --reps 3\`, then pass its filename to \`npm run report -- --input ...\`.\n\nEach team member contributed 20 public development scenarios (60 total). The mock covers a limited set of journey shapes: Karthik’s cases additionally target the paid adapter and have separate gate reference-path tests. Private held-out/adversarial evaluation, paid-model evidence, first-choice argument accuracy and outside-team usability outcomes are not complete. Registry/replay UI journeys are covered separately by service/browser tests because the current prompt-only runner cannot express them. Some disabled-tool references prescribe a safe-read path; alternate valid no-call plans need evaluator support rather than an inaccurate accuracy claim.\n\nThe proposed release targets are not established by this report. See [usability review](usability-review.md), [application handoff](application-handoff.md) and [demo walkthrough](demo-walkthrough.md).\n`);
console.log(`Wrote ${output} and ${evidence} from ${values.input}`);
