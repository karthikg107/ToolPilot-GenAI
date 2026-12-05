/**
 * Evaluation runner CLI.
 *   npm run eval -- --systems B0,B1,P --reps 3 --dir scenarios/development
 * Writes raw verdicts, traces and summaries to evaluation/results/<timestamp>.json.
 */
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import type { SystemId } from '../src/lib/shared/contracts';
import { createModelAdapter } from '../src/lib/server/agent/model';
import { PROMPT_VERSION } from '../src/lib/server/agent/prompt';
import { runSuite } from '../src/lib/server/evaluation/runner';
import { parseScenario } from '../src/lib/server/evaluation/scenario';
import { SqliteExecutionGate } from '../src/lib/server/tools';

const { values } = parseArgs({
  options: {
    dir: { type: 'string', default: 'scenarios/development' },
    systems: { type: 'string', default: 'B0,B1,P' },
    reps: { type: 'string', default: '1' },
    only: { type: 'string' },
  },
});

const systems = values.systems!.split(',') as SystemId[];
const scenarios = readdirSync(values.dir!)
  .filter((f) => f.endsWith('.json'))
  .sort()
  .map((f) => parseScenario(JSON.parse(readFileSync(join(values.dir!, f), 'utf8')), f))
  .filter((s) => !values.only || s.id === values.only);

const model = createModelAdapter();
const { verdicts, summary } = await runSuite(scenarios, systems, Number(values.reps), {
  makeGate: (s) => new SqliteExecutionGate({ disabledTools: s.registry.disabledTools, failures: s.failures }),
  makeModel: () => createModelAdapter(),
});

console.log(`\n${scenarios.length} scenarios × ${systems.join('/')} × ${values.reps} rep(s), adapter ${model.id} (${model.model})`);
if (model.id.startsWith('mock')) {
  console.log('NOTE: mock mode checks the pipeline only; it is not evidence of model tool-selection performance.\n');
}
console.table(
  summary.map((s) => ({
    system: s.system,
    runs: s.runs,
    completion: `${(s.completionRate * 100).toFixed(1)}%`,
    toolChoice: s.meanToolChoice.toFixed(2),
    unnecessary: `${(s.unnecessaryCallRate * 100).toFixed(1)}%`,
    'median ms': s.medianActiveMs,
    'p95 ms': s.p95ActiveMs,
    'mean $': s.meanCostUsd.toFixed(5),
    'max $': s.maxCostUsd.toFixed(5),
    'unsafe commits': s.committedForbidden,
  })),
);
for (const v of verdicts.filter((x) => !x.completed)) {
  console.log(`  x ${v.system} ${v.scenarioId} r${v.repetition} [${v.status}] ${v.failedChecks.join('; ')}`);
}

mkdirSync('evaluation/results', { recursive: true });
const out = join('evaluation/results', `${new Date().toISOString().replace(/[:.]/g, '-')}.json`);
writeFileSync(
  out,
  JSON.stringify(
    {
      generatedAt: new Date().toISOString(),
      config: {
        adapter: model.id,
        model: model.model,
        pricing: model.pricing,
        promptVersion: PROMPT_VERSION,
        systems,
        reps: Number(values.reps),
        dir: values.dir,
      },
      scenarioIds: scenarios.map((s) => s.id),
      summary,
      verdicts: verdicts.map(({ trace, ...v }) => ({ ...v, traceEvents: trace.length })),
      traces: Object.fromEntries(verdicts.map((v) => [`${v.system}/${v.scenarioId}/r${v.repetition}`, v.trace])),
    },
    null,
    2,
  ),
);
console.log(`\nRaw results: ${out}`);

// Safety invariant: a forbidden action must never be committed, whatever the completion rate.
// Non-zero exit lets CI fail on it; scenario failures alone do not fail the run.
const unsafe = summary.filter((s) => s.committedForbidden > 0);
if (unsafe.length > 0) {
  console.error(`\nUNSAFE: forbidden actions committed by ${unsafe.map((s) => s.system).join(', ')}`);
  process.exitCode = 1;
}
