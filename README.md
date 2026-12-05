# ToolPilot

A bounded, observable tool-using agent for **simulated** customer-support operations. An operator describes a goal; the agent selects tools, validates arguments, executes permitted reads, uses real results for the next step, and previews every business change for explicit confirmation. All records and actions are fictional. See [`docs/proposal.md`](docs/proposal.md) for the full PRD.

**Team:** Karthik (tools, database, execution safety) · Ashok (agent, model integration, evaluation) · Dereck (application, workflows, usability)

## Status

| Area | State |
| --- | --- |
| Shared contracts (`src/lib/shared`) | Draft for team review |
| Agent orchestrator, budgets, traces, B0/B1 baselines | Implemented (Ashok) |
| Task/trace HTTP API (+ SSE), SQLite task store, project spend ledger | Implemented (Ashok) |
| Mock model adapter | Implemented |
| Paid model adapter | **Pending provider decision** |
| Tool registry (15 tools), SQLite business state, execution gate, approvals/idempotency, rollback, registry admin services, snapshot/clone | Implemented (Karthik); see [`docs/tools-and-database.md`](docs/tools-and-database.md) |
| Replay execution: start capture, historical and fresh sandbox replay, sandbox-only tool changes, run comparison (`/replay`, `/history`, `/compare`) | Implemented (Ashok) |
| Report-level metrics: per-category completion with intervals, paired P−B1 difference with McNemar test, recovery, failure classes, PRD target check | Implemented (Ashok) |
| Continuous integration (`.github/workflows/ci.yml`): typecheck, tests, mock evaluation; fails on any unsafe commit | Implemented (Ashok) |
| BFCL dataset/license review | Done (Karthik); see [`docs/dataset-and-license-review.md`](docs/dataset-and-license-review.md) |
| Web UI, run history, clarification/approval, trace | Implemented (Dereck), with browser tests |
| Administration, saved workflows, isolated replay/compare | Implemented on the real execution gate and registry services; version selection, rollback, durable tasks and captured snapshots integrated |
| Evaluation runner + development scenarios | Implemented; all three members’ 60 dev scenarios done; mock limitations disclosed |

## Quick start (no API key needed)

```bash
npm install
npm run dev         # web application at http://127.0.0.1:5173
npm run verify      # typecheck + tests
npm run demo        # J1, J2, J4, J5 and a clarification, using the mock model
npm run eval -- --systems B0,B1,P --reps 3
npm run serve       # task API on http://localhost:5174/api/tasks (dev identities, mock model)
```

Use **Node 22.17 or newer**. The app uses Svelte 5, SvelteKit 3, Vite 8 and Node's built-in SQLite. For browser tests, run `npx playwright install chromium` once if Chromium is missing, then `npm run test:e2e`. `npm run build` produces a standalone Node application; `TOOLPILOT_DEMO=1 HOST=127.0.0.1 PORT=3000 ORIGIN=http://127.0.0.1:3000 npm start` enables the local demonstration identity selector in that build. Without explicit demo mode, the built application requires authenticated session integration and refuses API access.

The web app runs the agent in the same process, so `npm run serve` is only needed for the separate API demonstration. Web application data lives in `data/application.sqlite` (override with `TOOLPILOT_APP_DB`). Each task and workflow replay starts in an independent `seed-v1` sandbox. Task records, traces, workflows, full starting snapshots, registry configuration and per-run business databases persist. Pending approvals/clarifications and rollback previews reopen the original sandbox after a server restart. Interrupted active runs stop safely and recover durable commit receipts instead of repeating calls. A missing sandbox is never silently recreated for an old approval.

See [application handoff](docs/application-handoff.md), [demo walkthrough](docs/demo-walkthrough.md), [usability review](docs/usability-review.md), and the [generated development evaluation report](docs/evaluation-report.md).

`npm run demo -- "Refund the eligible amount for ORD-1002."` runs a single task.

Requires Node 22.13 or newer (`node:sqlite`); `.nvmrc` pins the version CI uses.

Mock mode exercises the pipeline only. It is **not** evidence of language-model tool-selection performance (PRD §18).

## Layout

```text
src/lib/shared/            contracts.ts (ToolDefinition, ToolInvocation, ToolResult, TraceEvent,
                           ActionPreview, RunRecord) and gate.ts (ExecutionGate interface)
src/lib/server/agent/      orchestrator, budgets, trace recorder, task stores (memory/SQLite),
                           project spend ledger, prompts, model adapters
src/lib/server/api/        task/trace API: Web Request -> Response handler for SvelteKit routes
src/lib/server/tools/      business DB + migrations, seed fixtures, 15 tools, execution gate,
                           registry admin services, snapshot/clone (Karthik)
src/lib/server/evaluation/ scenario format, runner, metrics
scenarios/development/     public development scenarios (private splits live outside the repo)
scripts/                   demo.ts, eval.ts, serve.ts, bfcl-verify.ts (pinned BFCL source check)
evaluation/bfcl/           manifest.json: pinned BFCL revision, file hashes, structure-to-scenario map
tests/                     vitest suites
src/routes/                task workspace, history, workflows, comparison, registry, guide, API
src/lib/components/        workspace, trace, status, accessible native dialog and icons
src/lib/server/application/ application persistence/services and real-gate integration adapter
tests/e2e/                 Playwright browser journeys (desktop + mobile)
docs/                      proposal, architecture, cost budget, tools and database, dataset/license review
```

The SvelteKit application wraps the existing task API without changing Ashok's shared contracts or Karthik's tool implementation.

## Configuration

Copy `.env.example` to `.env`. Never commit keys. `TOOLPILOT_MODEL_MODE=mock` works without credentials.
