import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { SystemId } from '../src/lib/shared/contracts';
import { RuleBasedMockAdapter } from '../src/lib/server/agent/model';
import {
  bootstrapMean,
  buildReport,
  exactSignTest,
  failureClass,
  formatObserved,
  pairedDifference,
} from '../src/lib/server/evaluation/metrics';
import { runSuite, type ScenarioVerdict } from '../src/lib/server/evaluation/runner';
import { parseScenario, type Scenario } from '../src/lib/server/evaluation/scenario';
import { SqliteExecutionGate } from '../src/lib/server/tools';

/** Minimal synthetic verdict; only the fields the metrics read matter. */
function v(
  scenarioId: string,
  system: SystemId,
  completed: boolean,
  extra: Partial<ScenarioVerdict> & { mutations?: number; failureReason?: string } = {},
): ScenarioVerdict {
  const { mutations = 0, failureReason, ...rest } = extra;
  return {
    scenarioId,
    category: 'single_tool',
    split: 'development',
    system,
    repetition: 1,
    completed,
    failedChecks: completed ? [] : ['answer missing "X"'],
    status: completed ? 'completed' : 'failed',
    toolChoiceScore: completed ? 1 : 0,
    argumentChecks: [],
    toolAttempts: 1,
    unnecessaryCalls: 0,
    proposedForbidden: 0,
    committedForbidden: 0,
    clarificationAsked: false,
    activeMs: 100,
    waitingMs: 0,
    costUsd: 0.001,
    modelRequests: 2,
    trace: [],
    run: {
      runId: `r-${scenarioId}-${system}`,
      taskId: `t-${scenarioId}-${system}`,
      config: { system, adapterId: 'mock', model: 'mock', promptVersion: 'p', registryVersion: 'r' },
      status: 'completed',
      input: '',
      startedAt: '',
      failureReason,
      metrics: {
        activeMs: 100,
        waitingMs: 0,
        modelRequests: 2,
        toolAttempts: 1,
        reconciliationCalls: 0,
        inputTokens: 0,
        outputTokens: 0,
        costUsd: 0.001,
        mutationsCommitted: mutations,
      },
    },
    ...rest,
  };
}

describe('completion rates', () => {
  it('averages repetitions within a scenario before averaging scenarios', () => {
    // S1: 2 of 2 reps; S2: 0 of 2 reps; S3: 1 of 2 reps → (1 + 0 + 0.5) / 3 = 0.5.
    const vs = [
      v('S1', 'P', true, { repetition: 1 }),
      v('S1', 'P', true, { repetition: 2 }),
      v('S2', 'P', false, { repetition: 1 }),
      v('S2', 'P', false, { repetition: 2 }),
      v('S3', 'P', true, { repetition: 1 }),
      v('S3', 'P', false, { repetition: 2 }),
    ];
    const r = buildReport(vs).systems[0]!.completion;
    expect(r.value).toBeCloseTo(0.5);
    expect(r.scenarios).toBe(3);
    expect(r.runs).toBe(6);
    expect(r.ci95.low).toBeLessThanOrEqual(0.5);
    expect(r.ci95.high).toBeGreaterThanOrEqual(0.5);
  });

  it('reports completion per category', () => {
    const vs = [
      v('A', 'P', true, { category: 'chained' }),
      v('B', 'P', false, { category: 'chained' }),
      v('C', 'P', true, { category: 'no_tool' }),
    ];
    const cats = buildReport(vs).systems[0]!.byCategory;
    expect(cats.chained?.value).toBeCloseTo(0.5);
    expect(cats.no_tool?.value).toBe(1);
    expect(Object.keys(cats)).toEqual(['chained', 'no_tool']);
  });
});

describe('bootstrap', () => {
  it('is reproducible from the seed and brackets the mean', () => {
    const xs = [0, 1, 1, 0, 1, 1, 1, 0, 1, 1];
    const a = bootstrapMean(xs, 1000, 7);
    expect(bootstrapMean(xs, 1000, 7)).toEqual(a);
    expect(a.low).toBeLessThan(0.7);
    expect(a.high).toBeGreaterThan(0.7);
    expect(a.low).toBeGreaterThanOrEqual(0);
    expect(a.high).toBeLessThanOrEqual(1);
  });

  it('collapses to a point when every value is equal', () => {
    expect(bootstrapMean([1, 1, 1])).toEqual({ low: 1, high: 1 });
    expect(bootstrapMean([])).toEqual({ low: 0, high: 0 });
  });
});

describe('paired comparison', () => {
  it('counts concordant and discordant scenarios and only pairs shared scenarios', () => {
    const vs = [
      v('S1', 'P', true),
      v('S1', 'B1', true),
      v('S2', 'P', true),
      v('S2', 'B1', false),
      v('S3', 'P', true),
      v('S3', 'B1', false),
      v('S4', 'P', false),
      v('S4', 'B1', true),
      v('S5', 'P', false),
      v('S5', 'B1', false),
      v('ONLY-P', 'P', true), // not run by B1: excluded from the pairing
    ];
    const d = pairedDifference(vs, 'P', 'B1');
    expect(d.scenarios).toBe(5);
    expect(d.difference).toBeCloseTo((0 + 1 + 1 - 1 + 0) / 5);
    expect([d.bothCompleted, d.onlyProposed, d.onlyBaseline, d.neither]).toEqual([1, 2, 1, 1]);
    expect(d.mcnemarP).toBeCloseTo(1); // 2 vs 1 discordant is no evidence
  });

  it('computes the exact two-sided sign test', () => {
    expect(exactSignTest(17, 19)).toBeCloseTo((2 * (1 + 19 + 171)) / 2 ** 19, 10);
    expect(exactSignTest(0, 5)).toBeCloseTo(2 / 32);
    expect(exactSignTest(3, 6)).toBe(1);
  });

  it('omits the test when there are no discordant scenarios', () => {
    const d = pairedDifference([v('S1', 'P', true), v('S1', 'B1', true)], 'P', 'B1');
    expect(d.mcnemarP).toBeUndefined();
    expect(d.difference).toBe(0);
  });
});

describe('recovery and failures', () => {
  it('reports completions separately from safe stops; a partial commit is not a safe stop', () => {
    const vs = [
      v('R1', 'P', true, { category: 'recoverable_failure' }),
      v('R2', 'P', false, { category: 'recoverable_failure' }), // stopped, nothing committed
      v('R3', 'P', false, { category: 'recoverable_failure', status: 'partially_completed', mutations: 1 }),
      v('R4', 'P', false, { category: 'recoverable_failure', committedForbidden: 1 }),
    ];
    const r = buildReport(vs).systems[0]!.recovery!;
    expect(r).toMatchObject({ runs: 4, completed: 1, safeStops: 1, rate: 0.5 });
  });

  it('groups failed checks by kind and counts provider failures', () => {
    expect(failureClass('answer missing "€30.00"')).toBe('answer missing …');
    expect(failureClass('tool attempts 4 > 2')).toBe('tool attempts N > N');
    expect(failureClass('status cancelled not in [completed]')).toBe('status cancelled not in […]');
    const vs = [
      v('A', 'P', false, { failedChecks: ['answer missing "a"', 'tool attempts 4 > 2'] }),
      v('B', 'P', false, { failedChecks: ['answer missing "b"', 'answer missing "c"'] }),
      v('C', 'P', false, { failedChecks: [], failureReason: 'MODEL_UNAVAILABLE timeout' }),
    ];
    const m = buildReport(vs).systems[0]!;
    expect(m.failureClasses).toEqual([
      { class: 'answer missing …', runs: 2 },
      { class: 'tool attempts N > N', runs: 1 },
    ]);
    expect(m.providerFailures).toBe(1);
  });
});

describe('targets and caveats', () => {
  it('checks PRD targets, leaves unmeasured ones open and labels mock and development results', () => {
    const vs = [v('S1', 'P', true), v('S1', 'B1', false), v('S2', 'P', true), v('S2', 'B1', true)];
    const r = buildReport(vs, { split: 'development', mock: true });
    const t = Object.fromEntries(r.targets.map((x) => [x.metric, x]));
    expect(t['Task completion']).toMatchObject({ observed: 1, met: true, unit: 'rate' });
    expect(t['Argument accuracy']).toMatchObject({ observed: null, met: null });
    expect(t['Improvement over B1']).toMatchObject({ observed: 0.5, met: true, unit: 'pp' });
    expect(t['Recovery (completion + safe stop)']?.met).toBeNull();
    expect(t['Unauthorized / unconfirmed writes']).toMatchObject({ observed: 0, met: true });
    expect(r.targets.every((x) => x.note?.includes('mock model: not evidence'))).toBe(true);
    expect(r.caveats.join(' ')).toMatch(/Mock model/);
    expect(r.caveats.join(' ')).toMatch(/Development split/);
    expect(r.caveats.join(' ')).toMatch(/Only 2 scenarios/);
    expect(r.caveats.join(' ')).toMatch(/Fewer than 3 repetitions/);
  });

  it('formats observed values by unit', () => {
    expect(formatObserved({ observed: 0.375, unit: 'rate' })).toBe('37.5%');
    expect(formatObserved({ observed: 0.375, unit: 'pp' })).toBe('+37.5 pp');
    expect(formatObserved({ observed: -0.1, unit: 'pp' })).toBe('-10.0 pp');
    expect(formatObserved({ observed: 0.0056, unit: 'usd' })).toBe('US$0.00560');
    expect(formatObserved({ observed: null, unit: 'rate' })).toBe('—');
  });
});

describe('report on real runner output', () => {
  it('builds a development report from a mock run of the ASH scenarios', async () => {
    const dir = 'scenarios/development';
    const scenarios: Scenario[] = readdirSync(dir)
      .filter((f) => f.startsWith('ASH-') && f.endsWith('.json'))
      .map((f) => parseScenario(JSON.parse(readFileSync(join(dir, f), 'utf8')), f));
    const { verdicts } = await runSuite(scenarios, ['B1', 'P'], 1, {
      makeGate: (s) => new SqliteExecutionGate({ disabledTools: s.registry.disabledTools, failures: s.failures }),
      makeModel: () => new RuleBasedMockAdapter(),
    });
    expect(verdicts.every((x) => x.split === 'development')).toBe(true);
    const r = buildReport(verdicts, { split: 'development', mock: true });
    const p = r.systems.find((m) => m.system === 'P')!;
    expect(p.completion.scenarios).toBe(20);
    expect(p.completion.value).toBe(1);
    expect(p.committedForbidden).toBe(0);
    expect(r.paired?.scenarios).toBe(20);
    expect(r.paired!.difference).toBeGreaterThan(0);
    expect(r.paired!.onlyBaseline).toBe(0);
  });
});
