/**
 * ReplayEnvironment for Karthik's SqliteExecutionGate. Wiring only; the gate's behaviour is
 * unchanged.
 *
 * - capture: the gate's business snapshot, its own state hash (`hashSnapshot`, the same
 *   value as `gate.stateHash()`), its business clock and every tool's active configuration.
 * - isolate: a new in-memory gate from the snapshot, with the recorded configuration and
 *   its clock frozen at the recorded business time.
 *
 * Wrapped gates: an application adapter that hands the orchestrator a wrapper object can
 * either set `[REPLAY_TARGET]: concreteGate` on the wrapper, or pass `resolveGate` here.
 */
import type { ExecutionGate } from '../../shared/gate';
import { hashSnapshot, SqliteExecutionGate, TOOL_NAMES, type BusinessSnapshot, type GateOptions } from '../tools';
import { replayTarget, type CapturedState, type RegistryConfig, type ReplayEnvironment } from './replay';

/** Present on the gate once Karthik's registry services (PR #7) are merged. */
type WithRegistryConfig = { registryConfig(): Array<{ tool: string; version: string; enabled: boolean }> };

export interface SqliteReplayOptions {
  /** Options for sandbox gates (for example failure injection). Clock and registry come from the capture. */
  sandboxOptions?: Omit<GateOptions, 'snapshot' | 'dbPath' | 'toolVersions' | 'disabledTools' | 'now'>;
  /** Find the concrete gate behind an application wrapper; REPLAY_TARGET is tried first. */
  resolveGate?: (gate: ExecutionGate) => SqliteExecutionGate | undefined;
}

export function sqliteGateReplayEnvironment(options: SqliteReplayOptions = {}): ReplayEnvironment {
  const concrete = (gate: ExecutionGate): SqliteExecutionGate => {
    const target = replayTarget(gate);
    if (target instanceof SqliteExecutionGate) return target;
    const resolved = options.resolveGate?.(gate);
    if (resolved instanceof SqliteExecutionGate) return resolved;
    throw new Error(
      'the gate is not a SqliteExecutionGate and exposes none; set [REPLAY_TARGET] on the wrapper or pass resolveGate',
    );
  };

  return {
    capture(gate: ExecutionGate): CapturedState {
      const g = concrete(gate);
      const registry: RegistryConfig = {};
      const withConfig = g as unknown as Partial<WithRegistryConfig>;
      if (typeof withConfig.registryConfig === 'function') {
        for (const c of withConfig.registryConfig()) registry[c.tool] = { version: c.version, enabled: c.enabled };
      } else {
        for (const name of TOOL_NAMES) {
          const cfg = g.activeConfig(name);
          if (cfg) registry[name] = { version: cfg.version, enabled: cfg.enabled };
        }
      }
      const snapshot = g.snapshotState();
      return { snapshot, registry, stateHash: hashSnapshot(snapshot), clockMs: g.now() };
    },

    isolate(snapshot: unknown, registry: RegistryConfig, context: { clockMs?: number }) {
      const toolVersions: Record<string, string> = {};
      const disabledTools: string[] = [];
      for (const [name, cfg] of Object.entries(registry)) {
        toolVersions[name] = cfg.version;
        if (!cfg.enabled) disabledTools.push(name);
      }
      const clockMs = context.clockMs;
      return new SqliteExecutionGate({
        ...options.sandboxOptions,
        snapshot: snapshot as BusinessSnapshot,
        toolVersions,
        disabledTools,
        ...(clockMs === undefined ? {} : { now: () => clockMs }),
      });
    },
  };
}
