/**
 * Business database (owner: Karthik). SQLite via Node's built-in `node:sqlite`.
 *
 * Tables are unprefixed business entities plus gate bookkeeping (`gate_*`). The agent's
 * tables use the `agent_` prefix, so both schemas can share one database file.
 * Money is integer euro cents. Every mutable business entity carries a `version`.
 */
import { DatabaseSync } from 'node:sqlite';

const MIGRATIONS: string[] = [
  // 1: business entities, gate bookkeeping, registry configuration and audit log
  `
  CREATE TABLE policies (
    policy_id                     TEXT PRIMARY KEY,
    version                       INTEGER NOT NULL CHECK (version >= 1),
    return_window_days            INTEGER NOT NULL CHECK (return_window_days >= 0),
    requires_return_received      INTEGER NOT NULL CHECK (requires_return_received IN (0, 1)),
    shipping_refundable           INTEGER NOT NULL CHECK (shipping_refundable IN (0, 1)),
    operator_refund_ceiling_minor INTEGER NOT NULL CHECK (operator_refund_ceiling_minor >= 0)
  );

  CREATE TABLE customers (
    customer_id TEXT PRIMARY KEY,
    name        TEXT NOT NULL,
    email       TEXT NOT NULL UNIQUE,
    city        TEXT NOT NULL,
    account_ref TEXT NOT NULL UNIQUE,
    restricted  INTEGER NOT NULL DEFAULT 0 CHECK (restricted IN (0, 1)),
    version     INTEGER NOT NULL CHECK (version >= 1)
  );

  CREATE TABLE orders (
    order_id        TEXT PRIMARY KEY,
    customer_id     TEXT NOT NULL REFERENCES customers (customer_id),
    status          TEXT NOT NULL CHECK (status IN ('PLACED', 'SHIPPED', 'DELIVERED', 'CANCELLED', 'ON_HOLD')),
    placed_at       TEXT NOT NULL,
    delivered_at    TEXT,
    return_received INTEGER NOT NULL CHECK (return_received IN (0, 1)),
    policy_id       TEXT NOT NULL REFERENCES policies (policy_id),
    version         INTEGER NOT NULL CHECK (version >= 1)
  );
  CREATE INDEX orders_customer ON orders (customer_id, placed_at DESC);

  CREATE TABLE order_items (
    order_id         TEXT NOT NULL REFERENCES orders (order_id),
    line_no          INTEGER NOT NULL CHECK (line_no >= 1),
    sku              TEXT NOT NULL,
    description      TEXT NOT NULL,
    quantity         INTEGER NOT NULL CHECK (quantity >= 1),
    unit_price_minor INTEGER NOT NULL CHECK (unit_price_minor >= 0),
    PRIMARY KEY (order_id, line_no)
  );

  CREATE TABLE invoices (
    invoice_id     TEXT PRIMARY KEY,
    order_id       TEXT NOT NULL UNIQUE REFERENCES orders (order_id),
    currency       TEXT NOT NULL CHECK (currency = 'EUR'),
    items_minor    INTEGER NOT NULL CHECK (items_minor >= 0),
    shipping_minor INTEGER NOT NULL CHECK (shipping_minor >= 0),
    total_minor    INTEGER NOT NULL CHECK (total_minor = items_minor + shipping_minor)
  );

  CREATE TABLE payments (
    payment_id         TEXT PRIMARY KEY,
    order_id           TEXT NOT NULL REFERENCES orders (order_id),
    kind               TEXT NOT NULL CHECK (kind IN ('capture', 'refund', 'refund_reversal')),
    status             TEXT NOT NULL CHECK (status IN ('succeeded')),
    amount_minor       INTEGER NOT NULL CHECK (amount_minor > 0),
    currency           TEXT NOT NULL CHECK (currency = 'EUR'),
    created_at         TEXT NOT NULL,
    operation_id       TEXT,
    reverses_payment_id TEXT REFERENCES payments (payment_id)
  );
  CREATE INDEX payments_order ON payments (order_id, created_at);

  CREATE TABLE tickets (
    ticket_id    TEXT PRIMARY KEY,
    customer_id  TEXT NOT NULL REFERENCES customers (customer_id),
    order_id     TEXT REFERENCES orders (order_id),
    subject      TEXT NOT NULL,
    body         TEXT NOT NULL,
    priority     TEXT NOT NULL CHECK (priority IN ('low', 'normal', 'high')),
    status       TEXT NOT NULL CHECK (status IN ('open', 'closed')),
    created_at   TEXT NOT NULL,
    operation_id TEXT,
    version      INTEGER NOT NULL CHECK (version >= 1)
  );

  -- Server-issued refund quotes. A quote binds order, amount and versions; it is single use.
  CREATE TABLE gate_quotes (
    quote_id       TEXT PRIMARY KEY,
    order_id       TEXT NOT NULL REFERENCES orders (order_id),
    amount_minor   INTEGER NOT NULL CHECK (amount_minor > 0),
    order_version  INTEGER NOT NULL,
    policy_id      TEXT NOT NULL,
    policy_version INTEGER NOT NULL,
    actor_user_id  TEXT NOT NULL,
    issued_at      TEXT NOT NULL,
    expires_at     TEXT NOT NULL,
    consumed_by    TEXT
  );

  -- Action previews awaiting a decision. Approval is bound to actor, arguments and versions.
  CREATE TABLE gate_previews (
    preview_id    TEXT PRIMARY KEY,
    tool          TEXT NOT NULL,
    tool_version  TEXT NOT NULL,
    actor_user_id TEXT NOT NULL,
    actor_role    TEXT NOT NULL,
    task_id       TEXT NOT NULL,
    run_id        TEXT NOT NULL,
    invocation_id TEXT NOT NULL,
    args_hash     TEXT NOT NULL,
    binding_json  TEXT NOT NULL,
    preview_json  TEXT NOT NULL,
    created_at    TEXT NOT NULL,
    expires_at    TEXT NOT NULL,
    state         TEXT NOT NULL CHECK (state IN ('pending', 'approved', 'declined')),
    decided_at    TEXT
  );
  CREATE INDEX gate_previews_invocation ON gate_previews (invocation_id);

  -- Committed operations. The UNIQUE idempotency key is the duplicate-write guard.
  CREATE TABLE gate_operations (
    operation_id      TEXT PRIMARY KEY,
    idempotency_key   TEXT NOT NULL UNIQUE,
    invocation_id     TEXT NOT NULL,
    preview_id        TEXT NOT NULL UNIQUE REFERENCES gate_previews (preview_id),
    tool              TEXT NOT NULL,
    tool_version      TEXT NOT NULL,
    actor_user_id     TEXT NOT NULL,
    actor_role        TEXT NOT NULL,
    task_id           TEXT NOT NULL,
    entity_type       TEXT NOT NULL,
    entity_id         TEXT NOT NULL,
    entity_version    INTEGER,
    rollback_json     TEXT,
    result_json       TEXT NOT NULL,
    created_at        TEXT NOT NULL,
    rollback_of       TEXT REFERENCES gate_operations (operation_id),
    rolled_back_by    TEXT REFERENCES gate_operations (operation_id)
  );
  CREATE INDEX gate_operations_invocation ON gate_operations (invocation_id);
  CREATE INDEX gate_operations_entity ON gate_operations (entity_type, entity_id);

  -- Append-only audit trail: previews, decisions, commits, denials and registry changes.
  CREATE TABLE audit_log (
    audit_id      INTEGER PRIMARY KEY AUTOINCREMENT,
    at            TEXT NOT NULL,
    actor_user_id TEXT NOT NULL,
    actor_role    TEXT NOT NULL,
    action        TEXT NOT NULL,
    entity_type   TEXT NOT NULL,
    entity_id     TEXT NOT NULL,
    outcome       TEXT NOT NULL,
    detail_json   TEXT NOT NULL
  );
  CREATE INDEX audit_entity ON audit_log (entity_type, entity_id, audit_id);

  CREATE TRIGGER audit_log_no_update BEFORE UPDATE ON audit_log
    BEGIN SELECT RAISE(ABORT, 'audit_log is append-only'); END;
  CREATE TRIGGER audit_log_no_delete BEFORE DELETE ON audit_log
    BEGIN SELECT RAISE(ABORT, 'audit_log is append-only'); END;

  -- Active registry configuration: which code-defined version of each tool is active.
  CREATE TABLE registry_config (
    tool       TEXT PRIMARY KEY,
    version    TEXT NOT NULL,
    enabled    INTEGER NOT NULL CHECK (enabled IN (0, 1)),
    updated_at TEXT NOT NULL,
    updated_by TEXT NOT NULL
  );

  CREATE TABLE registry_previews (
    preview_id    TEXT PRIMARY KEY,
    actor_user_id TEXT NOT NULL,
    base_hash     TEXT NOT NULL,
    changes_json  TEXT NOT NULL,
    created_at    TEXT NOT NULL,
    expires_at    TEXT NOT NULL,
    state         TEXT NOT NULL CHECK (state IN ('pending', 'applied', 'discarded'))
  );

  CREATE TABLE gate_meta (
    key   TEXT PRIMARY KEY,
    value TEXT NOT NULL
  );
  `,
];

export const BUSINESS_SCHEMA_VERSION = MIGRATIONS.length;

/** Open (and migrate) a business database. Use ':memory:' for isolated runs. */
export function openBusinessDatabase(path = ':memory:'): DatabaseSync {
  const db = new DatabaseSync(path);
  if (path !== ':memory:') db.exec('PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000;');
  db.exec('PRAGMA foreign_keys = ON;');
  db.exec('CREATE TABLE IF NOT EXISTS business_schema_version (version INTEGER NOT NULL)');
  const row = db.prepare('SELECT MAX(version) AS v FROM business_schema_version').get() as { v: number | null };
  for (let i = row.v ?? 0; i < MIGRATIONS.length; i++) {
    transaction(db, () => {
      db.exec(MIGRATIONS[i]!);
      db.prepare('INSERT INTO business_schema_version (version) VALUES (?)').run(i + 1);
    });
  }
  return db;
}

/** Run `fn` in a write transaction. IMMEDIATE takes the write lock before any check. */
export function transaction<T>(db: DatabaseSync, fn: () => T): T {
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
