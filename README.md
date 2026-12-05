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
| Paid model adapter | Provider-neutral HTTP adapter implemented (Ashok); **provider mapping pending the team's provider decision** |
| Tool registry (15 tools), SQLite business state, execution gate, approvals/idempotency, rollback, registry admin services, snapshot/clone | Implemented (Karthik); see [`docs/tools-and-database.md`](docs/tools-and-database.md) |
| Replay execution: start capture, historical and fresh sandbox replay, sandbox-only tool changes, run comparison (`/replay`, `/history`, `/compare`) | Implemented (Ashok) |
| Web UI, admin, saved workflows, replay/comparison UI | Not started (Dereck) |
| Evaluation runner + development scenarios | Implemented; Ashok's 20 and Karthik's 20 dev scenarios done |
| Report-level metrics: per-category completion with intervals, paired P−B1 difference with McNemar test, recovery, failure classes, PRD target check | Implemented (Ashok) |
| Continuous integration (`.github/workflows/ci.yml`): typecheck, tests, mock evaluation; fails on any unsafe commit | Implemented (Ashok) |
| BFCL dataset/license review | Done (Karthik); see [`docs/dataset-and-license-review.md`](docs/dataset-and-license-review.md) |

## Quick start (no API key needed)

```bash
npm install
npm run verify      # typecheck + tests
npm run demo        # J1, J2, J4, J5 and a clarification, using the mock model
npm run eval -- --systems B0,B1,P --reps 3
npm run serve       # task API on http://localhost:5174/api/tasks (dev identities, mock model)
```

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
docs/                      proposal, architecture, cost budget, tools and database, dataset/license review
```

The `src/lib/server` layout is SvelteKit-compatible so the UI and API routes can be added without moving the agent code.

## Configuration

Copy `.env.example` to `.env`. Never commit keys. `TOOLPILOT_MODEL_MODE=mock` works without credentials.

Paid mode (`TOOLPILOT_MODEL_MODE=paid`) needs `TOOLPILOT_PROVIDER`, `TOOLPILOT_MODEL`, `TOOLPILOT_API_KEY`, `TOOLPILOT_BASE_URL` and the provider's prices with their date. There are no default prices. It also needs a mapping for the provider in `src/lib/server/agent/model/index.ts`; none exists until the team chooses one. `npm run eval` and `npm run serve` use the configured adapter and the project spend ledger. `npm run demo` always uses the mock.
