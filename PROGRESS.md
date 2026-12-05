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

## 2026-12-05 — Dereck (application implementation)

**Work completed**
- Added the Svelte 5 / SvelteKit 3 web application: task composer, current plan/status, named SSE trace with polling fallback, escaped results, clarification, bound approval/decline, cancellation, provider retry, partial completion and retained history.
- Added administrator tool inspection, isolated success/error fixtures and preview/confirm enable-disable changes through a temporary demo adapter. Changes have actor/revision binding, expiry, transactional idempotency and audit records; disabled tools cannot commit an already-pending approval.
- Added SQLite application services for saved workflows, starting seed/hash contexts, request deduplication and side-by-side run/trace comparisons. Replays get a fresh independent seed sandbox, task/run IDs and approvals. Lost in-memory sandboxes cannot be resumed after a server restart.
- Added native keyboard-accessible dialogs, responsive layout, safe output rendering, clear network/conflict messages and labelled controls.
- Added 20 public development scenarios (DRK-DEV-001…020), report generation from actual runner artifacts, integration handoff, demo walkthrough and usability-session protocol. Participant research and private held-out inputs are not claimed as completed.
- Pinned the patched SvelteKit 3 stack after the initial dependency audit identified advisories in SvelteKit 2. Updated the minimum Node version to 22.17 for the framework and built-in SQLite.

**Experiments/results**
- `npm run verify`: Svelte/TypeScript checks clean; 64 tests pass (51 original + 13 application service tests).
- `npm run test:e2e`: 9 Chromium browser journeys pass, including read/approval/decline, stale-tab approval, ambiguity/cancel, replay/comparison, admin changes, refresh, request failure, escaped HTML payload and mobile overflow. Native replay dialogs also close/reopen with Escape.
- `npm run build`: standalone Node application built successfully.
- Dependency installation audit after the patched upgrade: 0 known vulnerabilities.
- Development evaluation: 40 public scenarios × B0/B1/P × 3 repetitions = 360 mock runs. Completion: B0 10%, B1 25%, P 80%; zero scenario-forbidden commits. These are deterministic pipeline results, not evidence of real-model quality. Full failures and source hashes are in `docs/evaluation-report.md` and `docs/evidence/development-mock-results.json`.

**Design changes / obstacles**
- Preserved the existing eight-model-request budget; clarified refunds can stop before the final explanation or become partially completed after a valid commit. New desired-outcome scenarios expose this limitation rather than concealing it.
- New malformed/missing-reference cases expose the mock's generic answer instead of clarification. Desired expectations remain unchanged and quality failures are explicitly recorded.
- Karthik's real registry, selectable versions, durable snapshot/clone/hydration and rollback services do not exist yet. Demo behavior is labelled; unsupported rollback is disabled/503 and version switching is not claimed.
- Outside-team usability sessions and private cases require actual participants and a frozen configuration. Protocol/preparation is documented; no fabricated evidence or premature private split was added.

**Handoff / next**
- Karthik: replace the temporary demo-provider boundary with real services; integrate rollback/version selection and durable business state.
- Ashok: integrate the paid adapter and resolve the documented request-budget/clarification limitations through team review.
- Dereck/team: review scenario allocation, run the prepared outside-team sessions, freeze configuration, then prepare/seal private cases and regenerate final evidence.

**Links**
- Implementation, tests and evidence are included with this progress entry in the application commit on `main`. No issue, pull request or release has been created for this entry.
