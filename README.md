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
| Tool registry, SQLite state, execution gate | **Stub only** in `src/lib/server/tools-stub` until Karthik's implementation lands |
| Web UI, run history, clarification/approval, trace | Implemented (Dereck), with browser tests |
| Administration, saved workflows, isolated replay/compare | Implemented against an explicit demo adapter; real registry/version/rollback integration pending |
| Evaluation runner + development scenarios | Implemented; Ashok's 20 and Dereck's 20 dev scenarios done; mock limitations disclosed |

## Quick start (no API key needed)

```bash
npm install
npm run dev         # web application at http://127.0.0.1:5173
npm run verify      # typecheck + tests
npm run demo        # J1, J2, J4, J5 and a clarification, using the mock model
npm run eval -- --systems B0,B1,P --reps 3
npm run serve       # task API on http://localhost:5174/api/tasks (dev identities, mock model)
```

Use **Node 22.17 or newer**. The app uses Svelte 5, SvelteKit 3, Vite 8 and Node's built-in SQLite. For browser tests, run `npx playwright install chromium` once if Chromium is missing, then `npm run test:e2e`. `npm run build` produces a standalone Node application; `TOOLPILOT_DEMO=1 HOST=127.0.0.1 PORT=3000 npm start` enables the local demonstration identity selector in that build. Without explicit demo mode, the built application requires authenticated session integration and refuses API access.

The web app runs the agent in the same process, so `npm run serve` is only needed for the separate API demonstration. Web application data lives in `data/application.sqlite` (override with `TOOLPILOT_APP_DB`). Each task and workflow replay starts in an independent `seed-v1` sandbox. Task records, traces, workflow metadata and registry changes persist; the stub's business state and pending quotes do not survive a server restart. The UI refuses to resume a lost sandbox and offers a fresh task instead.

See [application handoff](docs/application-handoff.md), [demo walkthrough](docs/demo-walkthrough.md), [usability review](docs/usability-review.md), and the [generated development evaluation report](docs/evaluation-report.md).

`npm run demo -- "Refund the eligible amount for ORD-1002."` runs a single task.

Mock mode exercises the pipeline only. It is **not** evidence of language-model tool-selection performance (PRD §18).

## Layout

```text
src/lib/shared/            contracts.ts (ToolDefinition, ToolInvocation, ToolResult, TraceEvent,
                           ActionPreview, RunRecord) and gate.ts (ExecutionGate interface)
src/lib/server/agent/      orchestrator, budgets, trace recorder, task stores (memory/SQLite),
                           project spend ledger, prompts, model adapters
src/lib/server/api/        task/trace API: Web Request -> Response handler for SvelteKit routes
src/lib/server/tools-stub/ TEMPORARY in-memory gate + fixtures (to be replaced by Karthik's)
src/lib/server/evaluation/ scenario format, runner, metrics
scenarios/development/     public development scenarios (private splits live outside the repo)
scripts/                   demo.ts, eval.ts, serve.ts
tests/                     vitest suites
src/routes/                task workspace, history, workflows, comparison, registry, guide, API
src/lib/components/        workspace, trace, status, accessible native dialog and icons
src/lib/server/application/ application persistence/services and temporary demo provider
tests/e2e/                 Playwright browser journeys (desktop + mobile)
docs/                      proposal, architecture, cost budget
```

The SvelteKit application wraps the existing task API without changing Ashok's shared contracts or Karthik's stub implementation.

## Configuration

Copy `.env.example` to `.env`. Never commit keys. `TOOLPILOT_MODEL_MODE=mock` works without credentials.
