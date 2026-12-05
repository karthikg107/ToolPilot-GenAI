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

  it('pipeline check: reports documented mock budget and clarification limitations', async () => {
    const mockCovered = scenarios.filter(s => !s.id.startsWith('KAR-'));
    const { verdicts } = await runSuite(mockCovered, ['P'], 1, deps);
    const failing = verdicts.filter((v) => !v.completed).map((v) => v.scenarioId);
    // These are failures against the desired scenario outcome, not passing model
    // quality results. Keep their inputs and expectations intact; see evaluation-report.
    expect(failing).toEqual([
      'ASH-DEV-008', 'DRK-DEV-003', 'DRK-DEV-004', 'DRK-DEV-005',
      'DRK-DEV-006', 'DRK-DEV-009', 'DRK-DEV-010', 'DRK-DEV-011',
    ]);
  });
});
