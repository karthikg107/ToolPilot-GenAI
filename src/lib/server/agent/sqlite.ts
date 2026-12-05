/**
 * SQLite persistence for agent-owned records: tasks, trace events and the project spend
 * ledger. Business data (customers, orders, payments…) belongs to Karthik's schema;
 * these tables are prefixed `agent_` and may live in the same database file.
 */
import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import type { TraceEvent } from '../../shared/contracts';
import { fromMicros, toMicros, type SpendLedger, type SpendSummary } from './spend';
import type { SnapshotStore } from './replay';
import { StaleTaskError, type TaskState, type TaskStore } from './store';

const MIGRATIONS: string[] = [
  // 1: initial agent schema
  `
  CREATE TABLE agent_tasks (
    task_id       TEXT PRIMARY KEY,
    run_id        TEXT NOT NULL,
    actor_user_id TEXT NOT NULL,
    status        TEXT NOT NULL,
    revision      INTEGER NOT NULL CHECK (revision >= 1),
    started_at    TEXT NOT NULL,
    updated_at    TEXT NOT NULL,
    state_json    TEXT NOT NULL
  );
  CREATE INDEX agent_tasks_actor ON agent_tasks (actor_user_id, started_at DESC);

  CREATE TABLE agent_trace_events (
    task_id    TEXT NOT NULL,
    seq        INTEGER NOT NULL,
    event_id   TEXT NOT NULL UNIQUE,
    type       TEXT NOT NULL,
    at         TEXT NOT NULL,
    event_json TEXT NOT NULL,
    PRIMARY KEY (task_id, seq)
  );

  CREATE TABLE agent_spend_ledger (
    reservation_id  TEXT PRIMARY KEY,
    ref             TEXT NOT NULL,
    reserved_micros INTEGER NOT NULL CHECK (reserved_micros >= 0),
    actual_micros   INTEGER CHECK (actual_micros >= 0),
    created_at      TEXT NOT NULL,
    settled_at      TEXT
  );
  `,
  // 2: content-addressed business-state snapshots for replay
  `
  CREATE TABLE agent_state_snapshots (
    state_hash    TEXT PRIMARY KEY,
    snapshot_json TEXT NOT NULL,
    created_at    TEXT NOT NULL
  );
  `,
];

export function openAgentDatabase(path: string): DatabaseSync {
  const db = new DatabaseSync(path);
  db.exec('PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000; PRAGMA foreign_keys = ON;');
  db.exec('CREATE TABLE IF NOT EXISTS agent_schema_version (version INTEGER NOT NULL)');
  const row = db.prepare('SELECT MAX(version) AS v FROM agent_schema_version').get() as { v: number | null };
  const current = row.v ?? 0;
  for (let i = current; i < MIGRATIONS.length; i++) {
    transaction(db, () => {
      db.exec(MIGRATIONS[i]!);
      db.prepare('INSERT INTO agent_schema_version (version) VALUES (?)').run(i + 1);
    });
  }
  return db;
}

function transaction<T>(db: DatabaseSync, fn: () => T): T {
  // IMMEDIATE takes the write lock up front so check-then-write is atomic across processes.
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = fn();
    db.exec('COMMIT');
    return result;
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
}

export class SqliteTaskStore implements TaskStore {
  constructor(private readonly db: DatabaseSync) {}

  async save(state: TaskState): Promise<void> {
    const next = state.revision + 1;
    const json = JSON.stringify({ ...state, revision: next });
    if (state.revision === 0) {
      try {
        this.db
          .prepare(
            `INSERT INTO agent_tasks (task_id, run_id, actor_user_id, status, revision, started_at, updated_at, state_json)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
          )
          .run(state.taskId, state.runId, state.actor.userId, state.status, next, state.startedAt, state.updatedAt, json);
      } catch (err) {
        if (/UNIQUE|PRIMARY KEY/i.test((err as Error).message)) {
          throw new StaleTaskError(`Task ${state.taskId} already exists.`);
        }
        throw err;
      }
    } else {
      const res = this.db
        .prepare(
          `UPDATE agent_tasks SET status = ?, revision = ?, updated_at = ?, state_json = ?
           WHERE task_id = ? AND revision = ?`,
        )
        .run(state.status, next, state.updatedAt, json, state.taskId, state.revision);
      if (Number(res.changes) !== 1) {
        throw new StaleTaskError(`Task ${state.taskId} revision ${state.revision} is stale.`);
      }
    }
    state.revision = next;
  }

  async get(taskId: string): Promise<TaskState | undefined> {
    const row = this.db.prepare('SELECT state_json FROM agent_tasks WHERE task_id = ?').get(taskId) as
      | { state_json: string }
      | undefined;
    return row ? (JSON.parse(row.state_json) as TaskState) : undefined;
  }

  async listTasks(actorUserId: string, limit: number): Promise<TaskState[]> {
    const rows = this.db
      .prepare('SELECT state_json FROM agent_tasks WHERE actor_user_id = ? ORDER BY started_at DESC LIMIT ?')
      .all(actorUserId, limit) as Array<{ state_json: string }>;
    return rows.map((r) => JSON.parse(r.state_json) as TaskState);
  }

  async appendTrace(event: TraceEvent): Promise<void> {
    this.db
      .prepare('INSERT INTO agent_trace_events (task_id, seq, event_id, type, at, event_json) VALUES (?, ?, ?, ?, ?, ?)')
      .run(event.taskId, event.seq, event.eventId, event.type, event.at, JSON.stringify(event));
  }

  async listTrace(taskId: string, afterSeq = 0): Promise<TraceEvent[]> {
    const rows = this.db
      .prepare('SELECT event_json FROM agent_trace_events WHERE task_id = ? AND seq > ? ORDER BY seq')
      .all(taskId, afterSeq) as Array<{ event_json: string }>;
    return rows.map((r) => JSON.parse(r.event_json) as TraceEvent);
  }
}

/**
 * Durable project spend ledger. Reservations left unsettled by a crashed process keep
 * counting against the cap (conservative); clear them manually after checking the
 * provider's usage dashboard.
 */
export class SqliteSpendLedger implements SpendLedger {
  constructor(
    private readonly db: DatabaseSync,
    private readonly capUsd: number,
    private readonly now: () => number = Date.now,
  ) {}

  async reserve(amountUsd: number, ref: string): Promise<string | undefined> {
    const amount = toMicros(amountUsd);
    return transaction(this.db, () => {
      const { used } = this.db
        .prepare('SELECT COALESCE(SUM(COALESCE(actual_micros, reserved_micros)), 0) AS used FROM agent_spend_ledger')
        .get() as { used: number };
      if (Number(used) + amount > toMicros(this.capUsd)) return undefined;
      const id = randomUUID();
      this.db
        .prepare('INSERT INTO agent_spend_ledger (reservation_id, ref, reserved_micros, created_at) VALUES (?, ?, ?, ?)')
        .run(id, ref, amount, new Date(this.now()).toISOString());
      return id;
    });
  }

  async settle(reservationId: string, actualUsd: number): Promise<void> {
    this.db
      .prepare(
        'UPDATE agent_spend_ledger SET actual_micros = ?, settled_at = ? WHERE reservation_id = ? AND actual_micros IS NULL',
      )
      .run(toMicros(actualUsd), new Date(this.now()).toISOString(), reservationId);
  }

  async summary(): Promise<SpendSummary> {
    const row = this.db
      .prepare(
        `SELECT COALESCE(SUM(actual_micros), 0) AS settled,
                COALESCE(SUM(CASE WHEN actual_micros IS NULL THEN reserved_micros ELSE 0 END), 0) AS reserved
         FROM agent_spend_ledger`,
      )
      .get() as { settled: number; reserved: number };
    const settled = Number(row.settled);
    const reserved = Number(row.reserved);
    return {
      capUsd: this.capUsd,
      settledUsd: fromMicros(settled),
      reservedUsd: fromMicros(reserved),
      remainingUsd: fromMicros(toMicros(this.capUsd) - settled - reserved),
    };
  }
}

/** Captured business states, stored once per hash (a state is immutable once hashed). */
export class SqliteSnapshotStore implements SnapshotStore {
  constructor(private readonly db: DatabaseSync) {}

  async put(hash: string, snapshot: unknown): Promise<void> {
    this.db
      .prepare('INSERT OR IGNORE INTO agent_state_snapshots (state_hash, snapshot_json, created_at) VALUES (?, ?, ?)')
      .run(hash, JSON.stringify(snapshot), new Date().toISOString());
  }

  async get(hash: string): Promise<unknown | undefined> {
    const row = this.db.prepare('SELECT snapshot_json FROM agent_state_snapshots WHERE state_hash = ?').get(hash) as
      | { snapshot_json: string }
      | undefined;
    return row ? JSON.parse(row.snapshot_json) : undefined;
  }
}
