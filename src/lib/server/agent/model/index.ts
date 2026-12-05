import { RuleBasedMockAdapter } from './mock';
import type { ModelAdapter } from './types';

export * from './types';
export { RuleBasedMockAdapter, ScriptedModelAdapter, MOCK_PRICING } from './mock';

/**
 * Select the model adapter from configuration. The paid provider is not chosen yet
 * (team decision pending, PRD §18); add its adapter here behind the same interface.
 */
export function createModelAdapter(env: Record<string, string | undefined> = process.env): ModelAdapter {
  const mode = env.TOOLPILOT_MODEL_MODE ?? 'mock';
  if (mode === 'mock') return new RuleBasedMockAdapter();
  if (mode === 'paid') {
    throw new Error(
      'Paid model mode is not available yet: the provider has not been chosen. Set TOOLPILOT_MODEL_MODE=mock.',
    );
  }
  throw new Error(`Unknown TOOLPILOT_MODEL_MODE "${mode}".`);
}
