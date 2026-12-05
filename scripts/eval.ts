/**
 * Evaluation runner CLI.
 *   npm run eval -- --systems B0,B1,P --reps 3 --dir scenarios/development
 * Writes raw verdicts, traces and summaries to evaluation/results/<timestamp>.json.
 */
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { parseArgs } from 'node:util';
import type { SystemId } from '../src/lib/shared/contracts';
import { createModelAdapter } from '../src/lib/server/agent/model';
import { PROMPT_VERSION } from '../src/lib/server/agent/prompt';
import { openAgentDatabase, SqliteSpendLedger } from '../src/lib/server/agent/sqlite';
import { buildReport, formatObserved, type EvaluationReport } from '../src/lib/server/evaluation/metrics';
import { runSuite } from '../src/lib/server/evaluation/runner';
import { gateOptionsFor, parseScenario } from '../src/lib/server/evaluation/scenario';
import { SqliteExecutionGate } from '../src/lib/server/tools';

const { values } = parseArgs({
  options: {
    dir: { type: 'string', default: 'scenarios/development' },
    systems: { type: 'string', default: 'B0,B1,P' },
    reps: { type: 'string', default: '1' },
    only: { type: 'string' },
    seed: { type: 'string', default: '20261205' },
  },
});

const systems = values.systems!.split(',') as SystemId[];
const scenarios = readdirSync(values.dir!)
  .filter((f) => f.endsWith('.json'))
  .sort()
  .map((f) => parseScenario(JSON.parse(readFileSync(join(values.dir!, f), 'utf8')), f))
  .filter((s) => !values.only || s.id === values.only);

const model = createModelAdapter();
// Paid runs reserve and settle against the project-wide ledger (US$ cap, PRD §14), shared
// with the dev server through the agent database.
const agentDb = process.env.TOOLPILOT_AGENT_DB ?? 'data/agent.sqlite';
if (model.billable) mkdirSync(dirname(agentDb), { recursive: true });
const spendLedger = model.billable
  ? new SqliteSpendLedger(openAgentDatabase(agentDb), Number(process.env.TOOLPILOT_PROJECT_BUDGET_USD ?? 80))
  : undefined;
const { verdicts, summary } = await runSuite(scenarios, systems, Number(values.reps), {
  makeGate: (s) => new SqliteExecutionGate(gateOptionsFor(s)),
  makeModel: () => createModelAdapter(),
  spendLedger,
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

// Report-level metrics, one report per split (development results are labelled separately).
const reports: Record<string, EvaluationReport> = {};
for (const split of [...new Set(verdicts.map((v) => v.split))].sort()) {
  reports[split] = buildReport(
    verdicts.filter((v) => v.split === split),
    { split, seed: Number(values.seed), mock: model.id.startsWith('mock') },
  );
}
const pct = (x: number) => `${(x * 100).toFixed(1)}%`;
const signed = (x: number) => `${x >= 0 ? '+' : ''}${(x * 100).toFixed(1)}`;
for (const r of Object.values(reports)) {
  console.log(`
== ${r.split} split ==`);
  for (const m of r.systems) {
    const c = m.completion;
    console.log(`  ${m.system}: completion ${pct(c.value)} (95% CI ${pct(c.ci95.low)}–${pct(c.ci95.high)}, ${c.scenarios} scenarios, ${c.runs} runs)`);
  }
  if (r.paired) {
    const d = r.paired;
    console.log(
      `  ${d.proposed} − ${d.baseline}: ${signed(d.difference)} pp (95% CI ${signed(d.ci95.low)} to ${signed(d.ci95.high)}); ` +
        `only ${d.proposed} ${d.onlyProposed}, only ${d.baseline} ${d.onlyBaseline}, both ${d.bothCompleted}, neither ${d.neither}` +
        (d.mcnemarP === undefined ? '' : `; exact McNemar p = ${d.mcnemarP.toPrecision(2)}`),
    );
  }
  const cats = r.systems.find((m) => m.system === 'P')?.byCategory ?? {};
  console.log(`  P by category: ${Object.entries(cats).map(([k, v]) => `${k} ${pct(v.value)} (n=${v.scenarios})`).join(', ')}`);
  console.table(
    r.targets.map((t) => ({
      metric: t.metric,
      target: t.target,
      observed: formatObserved(t),
      met: t.met === null ? 'n/a' : t.met ? 'yes' : 'NO',
      note: t.note ?? '',
    })),
  );
  for (const c of r.caveats) console.log(`  caveat: ${c}`);
}

if (spendLedger) {
  const s = await spendLedger.summary();
  console.log(`\nProject spend: settled US$${s.settledUsd.toFixed(4)}, remaining US$${s.remainingUsd.toFixed(4)} of US$${s.capUsd}`);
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
        sampling: model.sampling ?? null,
        billable: model.billable,
        promptVersion: PROMPT_VERSION,
        systems,
        reps: Number(values.reps),
        dir: values.dir,
        bootstrapSeed: Number(values.seed),
      },
      scenarioIds: scenarios.map((s) => s.id),
      summary,
      reports,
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
