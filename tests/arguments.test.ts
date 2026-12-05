import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import type { TraceEvent } from '../src/lib/shared/contracts';
import { ScriptedModelAdapter } from '../src/lib/server/agent/model';
import { matches, scoreArguments, validateExpectedArguments } from '../src/lib/server/evaluation/arguments';
import { buildReport } from '../src/lib/server/evaluation/metrics';
import { runScenario } from '../src/lib/server/evaluation/runner';
import { gateOptionsFor, parseScenario } from '../src/lib/server/evaluation/scenario';
import { SqliteExecutionGate } from '../src/lib/server/tools';

let seq = 0;
const ev = (type: string, data: Record<string, unknown>): TraceEvent =>
  ({ eventId: `e${seq}`, taskId: 't', runId: 'r', seq: seq++, at: '2026-12-05T00:00:00Z', type, data }) as TraceEvent;
const proposed = (tool: string, args: unknown) => ev('tool_proposed', { tool, arguments: args });
const result = (tool: string, status: 'ok' | 'error', code?: string) =>
  ev('tool_result', { tool, status, ...(code ? { error: { code } } : {}) });

describe('argument matching', () => {
  it('needs exact keys and values, ignoring key order', () => {
    expect(matches({ b: 2, a: 1 }, { a: 1, b: 2 })).toBe(true);
    expect(matches({ a: 1 }, { a: 1, b: 2 })).toBe(false); // missing key
    expect(matches({ a: 1, b: 2, c: 3 }, { a: 1, b: 2 })).toBe(false); // extra key
    expect(matches({ a: '1' }, { a: 1 })).toBe(false); // type differs
    expect(matches({ a: { x: [1, 2] } }, { a: { x: [1, 2] } })).toBe(true);
    expect(matches([], {})).toBe(false);
  });

  it('accepts any value or absence for "$any" keys', () => {
    expect(matches({ query: 'Alex' }, { query: 'Alex', limit: '$any' })).toBe(true);
    expect(matches({ query: 'Alex', limit: 5 }, { query: 'Alex', limit: '$any' })).toBe(true);
  });
});

describe('scoreArguments', () => {
  const expected = {
    'order.get': [{ order_id: 'ORD-1001' }],
    'refund.quote': [{ order_id: 'ORD-1001' }, { order_id: 'ORD-1001', requested_amount_minor: 5000 }],
  };

  it('scores only the first proposal of each listed tool', () => {
    const s = scoreArguments(
      [
        proposed('order.get', { order_id: 'ORD-1002' }), // wrong entity
        result('order.get', 'ok'),
        proposed('order.get', { order_id: 'ORD-1001' }), // repair does not count
        result('order.get', 'ok'),
        proposed('refund.quote', { order_id: 'ORD-1001', requested_amount_minor: 5000 }),
        result('refund.quote', 'ok'),
        proposed('payment.list', { order_id: 'ORD-1001' }), // not listed, not scored
      ],
      expected,
    );
    expect(s.scored).toBe(2);
    expect(s.correct).toBe(1);
    expect(s.checks[0]).toMatchObject({ tool: 'order.get', correct: false, reason: 'no_alternative_matched' });
  });

  it('marks a schema-rejected first proposal as incorrect', () => {
    const s = scoreArguments([proposed('order.get', { order_id: 'ORD-1001' }), result('order.get', 'error', 'VALIDATION_ERROR')], expected);
    expect(s.checks).toEqual([{ tool: 'order.get', correct: false, arguments: { order_id: 'ORD-1001' }, reason: 'schema_rejected' }]);
  });

  it('does not penalise business errors or unproposed tools', () => {
    const s = scoreArguments([proposed('order.get', { order_id: 'ORD-1001' }), result('order.get', 'error', 'NOT_FOUND')], expected);
    expect(s).toMatchObject({ scored: 1, correct: 1 });
    expect(scoreArguments([], expected).scored).toBe(0);
    expect(scoreArguments([proposed('order.get', {})], undefined).scored).toBe(0);
  });

  it('scores blocked proposals by their arguments', () => {
    const s = scoreArguments([ev('tool_blocked', { tool: 'refund.quote', arguments: { order_id: 'ORD-1001' } })], expected);
    expect(s).toMatchObject({ scored: 1, correct: 1 });
  });
});

describe('scenario format', () => {
  it('validates expectedArguments', () => {
    expect(validateExpectedArguments(undefined)).toEqual([]);
    expect(validateExpectedArguments([])).toHaveLength(1);
    expect(validateExpectedArguments({ 'order.get': [] })[0]).toMatch(/non-empty array/);
    expect(validateExpectedArguments({ orderget: [{}] })[0]).toMatch(/not a tool name/);
    const raw = JSON.parse(readFileSync('scenarios/development/ASH-DEV-001.json', 'utf8'));
    raw.expected.expectedArguments = { 'order.get': 'ORD-1001' };
    expect(() => parseScenario(raw, 'x.json')).toThrow(/expectedArguments\.order\.get must be/);
  });
});

describe('argument accuracy end to end', () => {
  const scenario = parseScenario(JSON.parse(readFileSync('scenarios/development/ASH-DEV-018.json', 'utf8')), 'ASH-DEV-018.json');
  const run = (orderId: string) =>
    runScenario(scenario, 'P', 1, {
      makeGate: (s) => new SqliteExecutionGate(gateOptionsFor(s)),
      makeModel: () =>
        new ScriptedModelAdapter([
          { type: 'tool_call', tool: 'order.get', arguments: { order_id: orderId }, reason: 'Read the order.' },
          { type: 'tool_call', tool: 'order.get', arguments: { order_id: 'ORD-1004' }, reason: 'Read the right order.' },
          { type: 'final', answer: 'ORD-1004 is ON_HOLD.' },
        ]),
    });

  it('counts a wrong first entity even when the run recovers', async () => {
    const wrong = await run('ORD-1003');
    expect(wrong.argumentChecks).toEqual([
      { tool: 'order.get', correct: false, arguments: { order_id: 'ORD-1003' }, reason: 'no_alternative_matched' },
    ]);
    const right = await run('ORD-1004');
    const report = buildReport([wrong, { ...right, repetition: 2 }], {
      split: 'development',
      proposed: 'P',
      baseline: 'B1',
      bootstrapSamples: 100,
      seed: 1,
      mock: true,
    });
    const p = report.systems.find((s) => s.system === 'P')!;
    expect(p.argumentAccuracy).toEqual({ correct: 1, scored: 2, rate: 0.5 });
    const target = report.targets.find((t) => t.metric === 'Argument accuracy')!;
    expect(target).toMatchObject({ observed: 0.5, met: false, unit: 'rate' });
    expect(target.note).toMatch(/1 of 2 first proposals/);
  });
});
