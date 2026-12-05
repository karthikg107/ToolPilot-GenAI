# Progress log

Dated entries, appended weekly by each contributor. Do not rewrite earlier entries.

## 2026-12-05 — Ashok (Week 1)

**Work completed**
- Repository setup: TypeScript project with pinned dependencies (ajv 8.20.0, typescript 5.9.3, vitest 5.1.2, tsx 4.23.15), `.env.example`, `.gitignore` covering secrets and private scenario splits.
- Committed the PRD as `docs/proposal.md`.
- Draft shared contracts (`src/lib/shared/contracts.ts`, `gate.ts`) for team review: ToolDefinition, ToolInvocation, ToolResult, TraceEvent, ActionPreview, RunRecord, ExecutionGate.
- Agent: provider-neutral `ModelAdapter`, deterministic scripted and rule-based mock adapters, bounded orchestrator (budgets, pre-flight spend, retries, argument repair, clarification/approval pause and resume, cancellation, uncertain-write reconciliation, trace events with redaction), B0/B1/P system configurations.
- Evaluation: scenario format and validation, runner with approval/clarification simulator, metrics (completion, tool choice, unnecessary calls, latency percentiles, cost, proposed vs committed forbidden actions), CLI writing raw results.
- 10 development scenarios (ASH-DEV-001…010).
- Temporary stub gate with the PRD fixtures so the agent runs end to end before the real gate exists.

**Experiments/results**
- `npm run verify`: typecheck clean, 35 tests passing.
- `npm run eval` (mock, 1 rep, pipeline check only): P 9/10, B1 2/10, B0 1/10; 0 forbidden commits. Not evidence of model performance.

**Design changes / obstacles**
- Found that clarification + refund + final summary needs 9 model requests, above the PRD's 8 (ASH-DEV-008 fails by design). Raised for team decision; see `docs/architecture.md`.
- Paid provider not yet chosen; `TOOLPILOT_MODEL_MODE=paid` fails with a clear message.

**Next**
- Team review of shared contracts; agree the gate interface with Karthik.
- Paid adapter once the provider is confirmed; project-level spend tracker.
- Remaining 10 development scenarios; SQLite `TaskStore` once the shared DB exists.

**Links**
- PR: [#1 Agent orchestrator, mock model, baselines and evaluation runner](https://github.com/karthikg107/ToolPilot-GenAI/pull/1)
- Commits: [effa14a](https://github.com/karthikg107/ToolPilot-GenAI/commit/effa14a) (proposal), [e73e1ea](https://github.com/karthikg107/ToolPilot-GenAI/commit/e73e1ea) (agent foundation), [e6fd0a6](https://github.com/karthikg107/ToolPilot-GenAI/commit/e6fd0a6) (progress links)

## 2026-12-05 — Ashok (Week 1, later)

**Work completed**
- Completed Ashok's 20 development scenarios (ASH-DEV-011…020): 3 no-tool, 4 chained (zero-refund net paid, quote-based refundable amount, policy-ineligible refund, administrator refund above the operator ceiling), 1 single-tool status lookup, 2 recoverable failures (two reads each retried once; third failure exceeding the per-task retry cap stops safely).
- Rule-based mock: added an order-status rule so single-tool status lookups stop after one read.

**Category allocation (needs team agreement)**
- Ashok's 20: chained 7, recoverable 4, no-tool 4, single-tool 3, disallowed 1, ambiguous 1.
- This uses all 4 development recoverable-failure and all 4 no-tool slots from PRD §11, leaving Karthik and Dereck 40 scenarios across single-tool 9, chained 9, ambiguous 7, invalid/missing arguments 8, disallowed 7.

**Experiments/results**
- `npm run eval` (mock, 1 rep, pipeline check only): P 19/20, B1 6/20, B0 4/20; 0 forbidden commits. ASH-DEV-008 still fails on the 8-request limit (open decision).

**Links**
- PR: [#1](https://github.com/karthikg107/ToolPilot-GenAI/pull/1)
- Commit: [b1b873c](https://github.com/karthikg107/ToolPilot-GenAI/commit/b1b873c) (scenarios ASH-DEV-011…020)

## 2026-12-05 — Ashok (Week 1–2, agent infrastructure)

**Work completed**
- Task/trace API for Dereck's UI (`src/lib/server/api/tasks.ts`): create/list/get tasks, trace paging, Server-Sent Events with `Last-Event-ID` resume, clarification, approval bound to the shown `previewId`, cancel, provider resume. Session-derived actor, origin check, body limits, 404 for other users' tasks.
- SQLite persistence (`node:sqlite`) for tasks, trace events and the spend ledger, with versioned migrations and compare-and-set saves.
- Project-wide spend ledger enforcing the US$80 cap with worst-case reservations; wired into the orchestrator for billable adapters.
- Orchestrator: synchronous per-task claims (no double resume), `begin*` methods for non-blocking API calls, new tasks visible immediately, `TaskNotFoundError` for unknown/foreign tasks.
- Dev server `npm run serve`.

**Experiments/results**
- `npm run verify`: 51 tests passing (16 new: SQLite restart/resume, stale-write rejection, concurrent approvals produce one refund, preview binding, ledger caps, API auth/origin/ownership, SSE ordering and resume).
- Manual HTTP smoke test: J2 over the dev server, approve → one €80 refund, SSE stream complete and ordered.

**Obstacles/fixes**
- Concurrency bug found while designing the API: two simultaneous approvals could both pass the status check and the second would run from stale state. Fixed with synchronous claims plus revision-checked saves; covered by tests.
- API test caught newly created tasks being invisible until their first step ran (`POST` answered 404 about its own task). Fixed.

**Next**
- Paid adapter once the provider is chosen.
- Agree session/authentication ownership with the team (needed to replace dev identities).

**Links**
- PR: [#1](https://github.com/karthikg107/ToolPilot-GenAI/pull/1)
- Commit: [21c77f0](https://github.com/karthikg107/ToolPilot-GenAI/commit/21c77f0) (task API, SQLite persistence, spend ledger)
- Note: commit history on this branch was rewritten on 2026-12-05 to remove tool co-author trailers; hashes above are the rewritten ones.
