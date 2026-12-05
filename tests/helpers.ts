import type { Actor } from '../src/lib/shared/contracts';
import { RuleBasedMockAdapter, ScriptedModelAdapter, type ModelDecision } from '../src/lib/server/agent/model';
import { Orchestrator } from '../src/lib/server/agent/orchestrator';
import { InMemoryTaskStore } from '../src/lib/server/agent/store';
import type { BudgetLimits } from '../src/lib/server/agent/budget';
import type { ModelAdapter } from '../src/lib/server/agent/model/types';
import { StubExecutionGate, type StubGateOptions } from '../src/lib/server/tools-stub/gate';

export const operator: Actor = { userId: 'user-operator-1', role: 'operator' };
export const admin: Actor = { userId: 'user-admin-1', role: 'administrator' };

export function setup(
  opts: { gate?: StubGateOptions; model?: ModelAdapter; script?: ModelDecision[]; limits?: Partial<BudgetLimits> } = {},
) {
  const gate = new StubExecutionGate(opts.gate);
  const store = new InMemoryTaskStore();
  const model = opts.model ?? (opts.script ? new ScriptedModelAdapter(opts.script) : new RuleBasedMockAdapter());
  const agent = new Orchestrator({ gate, model, store, limitOverrides: opts.limits });
  return { gate, store, model, agent };
}

export const tool = (name: string, args: unknown, reason = 'test'): ModelDecision => ({
  type: 'tool_call',
  tool: name,
  arguments: args,
  reason,
});
export const final = (answer: string): ModelDecision => ({ type: 'final', answer });
