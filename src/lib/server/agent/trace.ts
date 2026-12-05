import type { TraceEvent, TraceEventType } from '../../shared/contracts';
import type { TaskState, TaskStore } from './store';

export type TraceListener = (event: TraceEvent) => void;

const SECRET_PATTERNS: RegExp[] = [
  /sk-[A-Za-z0-9_-]{16,}/g,
  /(api[_-]?key|authorization|bearer)\s*[:=]\s*["']?[A-Za-z0-9._-]{8,}/gi,
];

/** Redact obvious secrets before anything reaches persisted traces (PRD §8). */
export function redact<T>(value: T): T {
  const text = JSON.stringify(value);
  if (text === undefined) return value;
  let out = text;
  for (const pattern of SECRET_PATTERNS) out = out.replace(pattern, '[REDACTED]');
  return out === text ? value : (JSON.parse(out) as T);
}

/** Emits the trace/event contract consumed by Dereck's UI. */
export class TraceRecorder {
  private readonly listeners = new Set<TraceListener>();

  constructor(
    private readonly store: TaskStore,
    private readonly newId: () => string,
    private readonly now: () => number,
  ) {}

  subscribe(listener: TraceListener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  async emit(
    state: TaskState,
    type: TraceEventType,
    data: Record<string, unknown>,
    extra: Pick<TraceEvent, 'costUsd' | 'durationMs' | 'invocationId'> = {},
  ): Promise<TraceEvent> {
    state.traceSeq += 1;
    const event: TraceEvent = {
      eventId: this.newId(),
      taskId: state.taskId,
      runId: state.runId,
      seq: state.traceSeq,
      at: new Date(this.now()).toISOString(),
      type,
      ...extra,
      data: redact(data),
    };
    await this.store.appendTrace(event);
    for (const listener of this.listeners) {
      try {
        listener(event);
      } catch {
        // A faulty subscriber must never break execution.
      }
    }
    return event;
  }
}
