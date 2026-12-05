import { HttpModelAdapter, type HttpAdapterConfig, type ProviderMapping } from './http';
import { RuleBasedMockAdapter } from './mock';
import type { ModelAdapter } from './types';

export * from './types';
export { RuleBasedMockAdapter, ScriptedModelAdapter, MOCK_PRICING } from './mock';
export {
  HttpModelAdapter,
  parseDecision,
  toNeutralTurns,
  DECISION_SCHEMA,
  type HttpAdapterConfig,
  type NeutralTurn,
  type ParsedProviderResponse,
  type ProviderMapping,
} from './http';

/**
 * Provider mappings available in paid mode, keyed by TOOLPILOT_PROVIDER. Empty until the
 * team chooses the provider (PRD §18): add exactly one mapping here then.
 */
export const PROVIDER_MAPPINGS: Readonly<Record<string, ProviderMapping>> = {};

export class ModelConfigError extends Error {
  override name = 'ModelConfigError';
}

type Env = Record<string, string | undefined>;

/**
 * Read and validate paid-mode configuration. Every problem is reported at once, and no
 * message ever contains the API key. Paid mode has no default prices: rates and their
 * effective date must come from the provider's price list.
 */
export function loadPaidConfig(env: Env, mappings: Readonly<Record<string, ProviderMapping>> = PROVIDER_MAPPINGS): HttpAdapterConfig {
  const problems: string[] = [];
  const get = (name: string) => env[name]?.trim() || undefined;
  const required = (name: string) => {
    const v = get(name);
    if (!v) problems.push(`${name} is required in paid mode.`);
    return v ?? '';
  };
  const number = (name: string, opts: { required: boolean; min: number; max: number }) => {
    const raw = get(name);
    if (raw === undefined) {
      if (opts.required) problems.push(`${name} is required in paid mode.`);
      return undefined;
    }
    const n = Number(raw);
    if (!Number.isFinite(n) || n < opts.min || n > opts.max) {
      problems.push(`${name} must be a number between ${opts.min} and ${opts.max}.`);
      return undefined;
    }
    return n;
  };

  const provider = required('TOOLPILOT_PROVIDER');
  if (provider && !mappings[provider]) {
    const known = Object.keys(mappings);
    problems.push(
      `TOOLPILOT_PROVIDER "${provider}" has no mapping. ${known.length ? `Available: ${known.join(', ')}.` : 'No provider has been added yet (team decision pending).'}`,
    );
  }
  const model = required('TOOLPILOT_MODEL');
  const apiKey = required('TOOLPILOT_API_KEY');
  const baseUrl = required('TOOLPILOT_BASE_URL');
  if (baseUrl) {
    try {
      const u = new URL(baseUrl);
      const local = u.hostname === 'localhost' || u.hostname === '127.0.0.1' || u.hostname === '::1';
      if (u.protocol !== 'https:' && !(u.protocol === 'http:' && local)) {
        problems.push('TOOLPILOT_BASE_URL must use https (plain http is allowed only for localhost).');
      }
      if (u.username || u.password) problems.push('TOOLPILOT_BASE_URL must not contain credentials.');
    } catch {
      problems.push('TOOLPILOT_BASE_URL is not a valid URL.');
    }
  }
  const inputRate = number('TOOLPILOT_INPUT_RATE_PER_M', { required: true, min: 0, max: 1000 });
  const outputRate = number('TOOLPILOT_OUTPUT_RATE_PER_M', { required: true, min: 0, max: 1000 });
  const pricingDate = required('TOOLPILOT_PRICING_DATE');
  if (pricingDate && !/^\d{4}-\d{2}-\d{2}$/.test(pricingDate)) problems.push('TOOLPILOT_PRICING_DATE must be YYYY-MM-DD.');
  const temperature = number('TOOLPILOT_TEMPERATURE', { required: false, min: 0, max: 2 }) ?? 0;
  const topP = number('TOOLPILOT_TOP_P', { required: false, min: 0, max: 1 });
  const seed = number('TOOLPILOT_SEED', { required: false, min: 0, max: 2 ** 31 - 1 });

  if (problems.length > 0) throw new ModelConfigError(`Paid model configuration is incomplete:\n- ${problems.join('\n- ')}`);
  return {
    provider,
    model,
    apiKey,
    baseUrl,
    pricing: { inputPerMillionUsd: inputRate!, outputPerMillionUsd: outputRate!, effectiveDate: pricingDate },
    sampling: { temperature, ...(topP === undefined ? {} : { topP }), ...(seed === undefined ? {} : { seed: Math.trunc(seed) }) },
  };
}

/**
 * Select the model adapter from configuration: the deterministic mock (default), or the
 * paid HTTP adapter with the configured provider mapping.
 */
export function createModelAdapter(
  env: Env = process.env,
  options: { mappings?: Readonly<Record<string, ProviderMapping>>; fetch?: typeof fetch } = {},
): ModelAdapter {
  const mode = env.TOOLPILOT_MODEL_MODE ?? 'mock';
  if (mode === 'mock') return new RuleBasedMockAdapter();
  if (mode === 'paid') {
    const mappings = options.mappings ?? PROVIDER_MAPPINGS;
    const config = loadPaidConfig(env, mappings);
    return new HttpModelAdapter(config, mappings[config.provider]!, options.fetch);
  }
  throw new ModelConfigError(`Unknown TOOLPILOT_MODEL_MODE "${mode}" (use "mock" or "paid").`);
}
