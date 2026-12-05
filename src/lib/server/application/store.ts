import type { DatabaseSync } from 'node:sqlite';
import type { RegistryChange, SandboxContext, Workflow } from '../../shared/application';
import { hashSnapshot, type BusinessSnapshot } from '../tools';

/** Application-owned tables; deliberately separate from agent and business schemas. */
export class ApplicationStore {
  constructor(readonly db: DatabaseSync) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS app_workflows (
        id TEXT PRIMARY KEY, owner_id TEXT NOT NULL, created_at TEXT NOT NULL, json TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS app_workflows_owner ON app_workflows(owner_id, created_at);
      CREATE TABLE IF NOT EXISTS app_sandboxes (task_id TEXT PRIMARY KEY, json TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS app_snapshots (hash TEXT PRIMARY KEY, json TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS app_task_requests (
        owner_id TEXT NOT NULL, request_key TEXT NOT NULL, task_id TEXT NOT NULL,
        fingerprint TEXT NOT NULL, PRIMARY KEY(owner_id, request_key)
      );
      CREATE TABLE IF NOT EXISTS app_registry (id INTEGER PRIMARY KEY CHECK(id=1), revision INTEGER NOT NULL, json TEXT NOT NULL);
      INSERT OR IGNORE INTO app_registry VALUES (1, 1, '[]');
      CREATE TABLE IF NOT EXISTS app_registry_previews (
        id TEXT PRIMARY KEY, owner_id TEXT NOT NULL, json TEXT NOT NULL, applied INTEGER NOT NULL DEFAULT 0
      );
      CREATE TABLE IF NOT EXISTS app_registry_audit (
        id INTEGER PRIMARY KEY, actor_id TEXT NOT NULL, preview_id TEXT NOT NULL UNIQUE,
        at TEXT NOT NULL, json TEXT NOT NULL
      );
    `);
  }
  registry(): { revision: number; disabled: string[] } {
    const row = this.db.prepare('SELECT revision, json FROM app_registry WHERE id=1').get() as { revision: number; json: string };
    return { revision: row.revision, disabled: JSON.parse(row.json) };
  }
  saveSandbox(context: SandboxContext): void {
    this.db.prepare('INSERT INTO app_sandboxes VALUES (?, ?)').run(context.taskId, JSON.stringify(context));
  }
  saveSnapshot(snapshot: BusinessSnapshot): string {
    const hash = hashSnapshot(snapshot);
    this.db.prepare('INSERT OR IGNORE INTO app_snapshots VALUES (?, ?)').run(hash,JSON.stringify(snapshot));
    return hash;
  }
  snapshot(hash: string): BusinessSnapshot | undefined {
    const row = this.db.prepare('SELECT json FROM app_snapshots WHERE hash=?').get(hash) as { json:string } | undefined;
    if (!row) return undefined;
    const snapshot = JSON.parse(row.json) as BusinessSnapshot;
    if (hashSnapshot(snapshot) !== hash) throw new Error('Stored starting snapshot failed its integrity check.');
    return snapshot;
  }
  sandbox(taskId: string): SandboxContext | undefined {
    const row = this.db.prepare('SELECT json FROM app_sandboxes WHERE task_id=?').get(taskId) as { json: string } | undefined;
    return row && JSON.parse(row.json);
  }
  saveWorkflow(workflow: Workflow): void {
    this.db.prepare('INSERT INTO app_workflows VALUES (?, ?, ?, ?)')
      .run(workflow.id, workflow.ownerId, workflow.createdAt, JSON.stringify(workflow));
  }
  workflows(ownerId: string): Workflow[] {
    return (this.db.prepare('SELECT json FROM app_workflows WHERE owner_id=? ORDER BY created_at DESC')
      .all(ownerId) as { json: string }[]).map(row => JSON.parse(row.json) as Workflow);
  }
  workflow(id: string, ownerId: string): Workflow | undefined {
    const row = this.db.prepare('SELECT json FROM app_workflows WHERE id=? AND owner_id=?').get(id, ownerId) as { json: string } | undefined;
    return row && JSON.parse(row.json);
  }
  savePreview(ownerId: string, preview: RegistryChange): void {
    this.db.prepare('INSERT INTO app_registry_previews(id, owner_id, json) VALUES (?, ?, ?)')
      .run(preview.previewId, ownerId, JSON.stringify(preview));
  }
}
