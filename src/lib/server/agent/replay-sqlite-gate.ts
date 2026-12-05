/**
 * ReplayEnvironment for Karthik's SqliteExecutionGate: capture uses the gate's snapshot and
 * active registry configuration; isolate builds a new in-memory gate from a snapshot.
 * This is wiring only; the gate's behaviour is unchanged.
 */
import type { ExecutionGate } from '../../shared/gate';
import { SqliteExecutionGate, TOOL_NAMES, type BusinessSnapshot, type GateOptions } from '../tools';
import type { RegistryConfig, ReplayEnvironment } from './replay';

export function sqliteGateReplayEnvironment(
  sandboxOptions: Omit<GateOptions, 'snapshot' | 'dbPath' | 'toolVersions' | 'disabledTools'> = {},
): ReplayEnvironment {
  return {
    capture(gate: ExecutionGate) {
      if (!(gate instanceof SqliteExecutionGate)) throw new Error('Replay capture needs a SqliteExecutionGate.');
      const registry: RegistryConfig = {};
      for (const name of TOOL_NAMES) {
        const cfg = gate.activeConfig(name);
        if (cfg) registry[name] = { version: cfg.version, enabled: cfg.enabled };
      }
      return { snapshot: gate.snapshotState(), registry };
    },
    isolate(snapshot: unknown, registry: RegistryConfig) {
      const toolVersions: Record<string, string> = {};
      const disabledTools: string[] = [];
      for (const [name, cfg] of Object.entries(registry)) {
        toolVersions[name] = cfg.version;
        if (!cfg.enabled) disabledTools.push(name);
      }
      return new SqliteExecutionGate({
        ...sandboxOptions,
        snapshot: snapshot as BusinessSnapshot,
        toolVersions,
        disabledTools,
      });
    },
  };
}
