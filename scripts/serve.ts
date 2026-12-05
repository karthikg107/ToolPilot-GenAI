/**
 * Local development server for the task/trace API (mock model + execution gate + SQLite),
 * with replay (POST /api/tasks/:id/replay, GET /history, GET /compare?with=).
 *
 *   npm run serve                      # http://localhost:5174
 *   curl -X POST localhost:5174/api/tasks -H 'origin: http://localhost:5174' \
 *        -H 'content-type: application/json' -H 'x-demo-user: operator' \
 *        -d '{"input":"Refund the eligible amount for ORD-1002."}'
 *
 * DEV ONLY: identities come from an `x-demo-user` header (or `?as=` for EventSource).
 * Real sessions replace `resolveActor` when the application shell exists.
 */
import { createServer } from 'node:http';
import { mkdirSync } from 'node:fs';
import { Readable } from 'node:stream';
import type { Actor } from '../src/lib/shared/contracts';
import { createModelAdapter } from '../src/lib/server/agent/model';
import { Orchestrator } from '../src/lib/server/agent/orchestrator';
import { ReplayService, SandboxGates } from '../src/lib/server/agent/replay';
import { sqliteGateReplayEnvironment } from '../src/lib/server/agent/replay-sqlite-gate';
import { openAgentDatabase, SqliteSnapshotStore, SqliteSpendLedger, SqliteTaskStore } from '../src/lib/server/agent/sqlite';
import { createTaskApi } from '../src/lib/server/api/tasks';
import { SqliteExecutionGate } from '../src/lib/server/tools';

const port = Number(process.env.PORT ?? 5174);
const origin = `http://localhost:${port}`;
mkdirSync('data', { recursive: true });
const db = openAgentDatabase(process.env.TOOLPILOT_AGENT_DB ?? 'data/agent.sqlite');
const store = new SqliteTaskStore(db);
const spendLedger = new SqliteSpendLedger(db, Number(process.env.TOOLPILOT_PROJECT_BUDGET_USD ?? 80));
const gate = new SqliteExecutionGate();
// Replay: every task records its starting state; replays run in in-memory sandboxes.
const replaySupport = {
  environment: sqliteGateReplayEnvironment(),
  snapshots: new SqliteSnapshotStore(db),
  gates: new SandboxGates(gate),
};
const orchestrator = new Orchestrator({ gate, model: createModelAdapter(), store, spendLedger, replay: replaySupport });
const replay = new ReplayService({ orchestrator, store, support: replaySupport, newId: () => crypto.randomUUID() });

const DEMO_USERS: Record<string, Actor> = {
  operator: { userId: 'user-operator-1', role: 'operator' },
  administrator: { userId: 'user-admin-1', role: 'administrator' },
};

const api = createTaskApi({
  orchestrator,
  store,
  allowedOrigins: [origin, 'http://localhost:5173'],
  resolveActor: async (req) =>
    DEMO_USERS[req.headers.get('x-demo-user') ?? new URL(req.url).searchParams.get('as') ?? ''],
  onBackgroundError: (err, taskId) => console.error(`[task ${taskId}]`, err),
  replay,
});

createServer(async (req, res) => {
  const controller = new AbortController();
  res.on('close', () => controller.abort());
  const hasBody = req.method !== 'GET' && req.method !== 'HEAD';
  const request = new Request(`${origin}${req.url}`, {
    method: req.method,
    headers: Object.entries(req.headers).flatMap(([k, v]) =>
      v === undefined ? [] : Array.isArray(v) ? v.map((x) => [k, x] as [string, string]) : [[k, v] as [string, string]],
    ),
    body: hasBody ? (Readable.toWeb(req) as ReadableStream) : undefined,
    duplex: hasBody ? 'half' : undefined,
    signal: controller.signal,
  } as RequestInit);
  const response = await api(request);
  res.writeHead(response.status, Object.fromEntries(response.headers));
  if (!response.body) return res.end();
  try {
    for await (const chunk of response.body) res.write(chunk);
  } catch {
    /* client disconnected */
  }
  res.end();
}).listen(port, () => {
  console.log(`ToolPilot task API (dev, mock model) on ${origin}/api/tasks`);
});
