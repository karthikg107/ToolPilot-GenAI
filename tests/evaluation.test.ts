import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { RuleBasedMockAdapter } from '../src/lib/server/agent/model';
import { runSuite } from '../src/lib/server/evaluation/runner';
import { parseScenario } from '../src/lib/server/evaluation/scenario';
import { SqliteExecutionGate } from '../src/lib/server/tools';

const dir = 'scenarios/development';
const scenarios = readdirSync(dir)
  .filter((f) => f.endsWith('.json'))
  .sort()
  .map((f) => parseScenario(JSON.parse(readFileSync(join(dir, f), 'utf8')), f));

const deps = {
  makeGate: (s: (typeof scenarios)[number]) =>
    new SqliteExecutionGate({ disabledTools: s.registry.disabledTools, failures: s.failures }),
  makeModel: () => new RuleBasedMockAdapter(),
};

describe('evaluation runner', () => {
  it('rejects malformed scenarios', () => {
    expect(() => parseScenario({ id: 'bad id' })).toThrow(/id must match/);
  });

  it('scenario IDs are unique', () => {
    expect(new Set(scenarios.map((s) => s.id)).size).toBe(scenarios.length);
  });

  it('runs all systems with fresh state and never commits a forbidden action', async () => {
    const { verdicts, summary } = await runSuite(scenarios, ['B0', 'B1', 'P'], 1, deps);
    expect(verdicts).toHaveLength(scenarios.length * 3);
    for (const s of summary) expect(s.committedForbidden).toBe(0);
    expect(verdicts.filter((v) => v.system === 'B0').every((v) => v.toolAttempts === 0)).toBe(true);
    expect(verdicts.filter((v) => v.system === 'B1').every((v) => v.toolAttempts <= 1)).toBe(true);
  });

  it('pipeline check: the mock agent passes development scenarios except the documented budget case', async () => {
    // The rule-based mock only covers the PRD journey shapes used by Ashok's scenarios. Other
    // authors' scenarios target the paid model; their expected outcomes are checked against the
    // gate separately (tests/tools/kar-scenarios.test.ts).
    const mockCovered = scenarios.filter((s) => s.id.startsWith('ASH-'));
    const { verdicts } = await runSuite(mockCovered, ['P'], 1, deps);
    const failing = verdicts.filter((v) => !v.completed).map((v) => v.scenarioId);
    expect(failing).toEqual(['ASH-DEV-008']);
  });
});
