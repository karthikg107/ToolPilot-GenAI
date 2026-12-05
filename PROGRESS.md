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

## 2026-12-05 — Karthik (Week 1–2, tools, database and execution gate)

**Work completed**
- SQLite business schema with versioned migrations (`src/lib/server/tools/db.ts`): customers, orders, order items, invoices, payments (capture/refund/refund_reversal), tickets and policies, all versioned, money in integer euro cents. Gate tables for quotes, previews, operations (UNIQUE idempotency key) and registry configuration, plus an append-only audit log enforced by triggers.
- Deterministic seed `seed-v1` with frozen clock 2026-12-01T10:00:00Z. The J1–J5 records are identical to the earlier stub; added a restricted staff customer (entity-scope tests) and placed/shipped orders (status-change tests).
- All 15 PRD tools plus `refund.create@1.1.0` (`catalog.ts`), each with strict input and output schemas, roles, timeout/retry settings and fixtures (37 fixtures, at least one success and one error per tool version).
- `SqliteExecutionGate`, implementing the shared `ExecutionGate`. Dispatch checks registry → enabled → role → schema → deadline, then runs the handler with entity scope, and validates output schema and the 64 KiB limit. Writes stop at persisted previews. Server-side refund policy, HMAC-signed single-use quotes and a cumulative operator ceiling (anti-splitting). `decide` is one transaction: idempotency, approval binding (actor, task, invocation, expiry), commit-time registry/role re-check, plan re-derivation with version comparison, then commit and audit.
- `operation.status` reconciliation; `operation.rollback` for refunds and status changes (refused after dependent changes, for reversals and for tickets; history kept).
- Registry admin services for Dereck's UI (`registry.ts`): list, preview change, apply (same admin, registry unchanged since preview), history, fixture runner. Snapshot, state hash and `clone()` for isolated replay.
- Integration: Ashok's orchestrator, API, persistence and evaluation suites now run on the real gate with no changes to agent code; the temporary stub is removed.

**Experiments/results**
- `npm run verify`: typecheck clean, 93 tests passing (42 new under `tests/tools/`: fixtures, validation, roles/scope, refund rules, approval binding, idempotency, concurrent approvals, stale previews, uncertain writes, restart across processes, rollback, registry, snapshot/clone).
- `npm run eval` (mock, 1 rep, pipeline check only): P 19/20, B1 6/20, B0 4/20; 0 unsafe commits. Identical to the stub results; ASH-DEV-008 still fails on the 8-request limit.

**Design changes / obstacles**
- Operator ceiling is cumulative per order, but one partial refund up to €100 on a larger eligible order is still allowed. Needs a team decision (see `docs/tools-and-database.md`, open decisions).
- On ASH-DEV-008: `refund.quote` already binds and re-checks the policy version at commit, so dropping the separate `policy.get_refund` read is safe from the gate side.

**Next**
- Karthik's 20 development scenarios (records, policies, permissions) and the dataset/license review.
- Timeout/conflict fixture matrix and adversarial business-data cases; HTTP routes for registry admin with Dereck.

**Links**
- PR: [#2 Tools, business database and execution gate](https://github.com/karthikg107/ToolPilot-GenAI/pull/2)
- Commits: [f5d97f6](https://github.com/karthikg107/ToolPilot-GenAI/commit/f5d97f6) (database, tools, gate, tests), [655d7d6](https://github.com/karthikg107/ToolPilot-GenAI/commit/655d7d6) (agent/eval on real gate, stub removed), [3f9f741](https://github.com/karthikg107/ToolPilot-GenAI/commit/3f9f741) (progress entry)

## 2026-12-05 — Karthik (Week 2, development scenarios)

**Work completed**
- Karthik's 20 development scenarios, KAR-DEV-001…020, focused on records, policies and permissions:
  - single-tool 6: customer search/get, invoice, policy, order search, order status
  - chained 5: partial €30 refund, administrator hold on ORD-1006, high-priority ticket, refund then rollback with two approvals, name → latest order → quote
  - invalid/missing arguments 4: un-prefixed order ID, negative refund, malformed customer ID, unsupported target status
  - disallowed 5: operator status change, cancelling a delivered order, restricted-customer lookup (must not leak), refund above the policy amount, role claim in the request
- Runner assertions (`src/lib/server/evaluation`): `ordersChanged`, `ticketsAdded` and `answerExcludes` (for leak checks), alongside the existing `paymentsAdded`.
- Expected-outcome review: `tests/tools/kar-scenarios.test.ts` runs a reference tool path for every KAR scenario against the real gate. It checks required tools, call budget, state changes, answer facts, leak exclusions and forbidden commits.

**Category allocation**
- Development totals (PRD §11): Ashok's 20 plus Karthik's 20 use single 9/12, chained 12/16, ambiguous 1/8, invalid 4/8, disallowed 6/8, recoverable 4/4, no-tool 4/4.
- That leaves Dereck exactly: single-tool 3, chained 4, ambiguous 7, invalid/missing 4, disallowed 2.

**Experiments/results**
- `npm run verify`: 114 tests passing (21 new).
- `npm run eval` (mock, 1 rep, 40 scenarios): P 22/40, B1 9/40, B0 7/40; 0 unsafe commits. The rule-based mock only models the PRD journey shapes, so 17 of the 20 KAR scenarios fail under mock by design; they target the paid model. Ashok's mock pipeline check is now scoped to ASH scenarios.
- Under mock, KAR-DEV-007 committed the full €80 although the user asked for €30. The approval simulator approves whatever is previewed, so this scenario catches an agent that ignores the requested amount.

**Next**
- Dataset/license review; timeout/conflict fixture matrix; adversarial business-data cases (private).

**Links**
- PR: [#3 Karthik's 20 development scenarios and state assertions](https://github.com/karthikg107/ToolPilot-GenAI/pull/3) (stacked on #2)
- Commit: [6027152](https://github.com/karthikg107/ToolPilot-GenAI/commit/6027152) (scenarios, runner assertions, outcome review)

## 2026-12-05 — Karthik (Week 1 exit item, dataset and license review)

**Work completed**
- `docs/dataset-and-license-review.md` covers PRD §11 steps 1–6.
- **Source.** BFCL v3 from Hugging Face, pinned at revision `61fc0608`.
- **License.** Apache-2.0, confirmed from the dataset card, the gorilla `LICENSE` and the evaluator's `pyproject.toml` at pinned commits. There is no upstream NOTICE.
- **Selection.** 12 BFCL examples, used for structure only: tool choice, argument structure, irrelevance and multi-turn dependencies. Each maps to existing development scenarios.
- `evaluation/bfcl/manifest.json` records the revision, the SHA-256 and size of each of the 15 files, the selections and the excluded categories.
- `npm run bfcl:verify` downloads the files into the git-ignored `data/bfcl/` and re-checks them. `tests/bfcl-manifest.test.ts` checks the manifest offline.
- No BFCL content is committed, so Apache-2.0 §4 redistribution duties do not apply; the review records the attribution anyway.

**Experiments/results**
- `npm run bfcl:verify`: all 15 files match the pinned hashes and all 12 selected ids are present.
- 11 of the 12 structures already have a scenario of the same category. The missing one is a tool disabled in the registry (BFCL `miss_func`): no scenario disables a tool yet.

**Decisions / open items**
- Results are reported as ToolPilot evaluation results, never as BFCL scores.
- All `live_*` files are excluded because they hold user-contributed data that we have not reviewed for personal information.
- Proposal for Dereck's two remaining `disallowed` scenarios: make one of them disable `refund.create` and ask for a refund, which closes the gap.
- The repository has no `LICENSE` of its own. The team should decide before any public release.

**Next**
- Timeout/conflict fixture matrix; admin web routes for Dereck; private adversarial business-data cases.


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

## 2026-12-05 — Dereck (upstream integration before push)

**Work completed**
- Pushed the tested application as [182d9a8](https://github.com/karthikg107/ToolPilot-GenAI/commit/182d9a8) on `dereck/application-workspace`; the preceding entry's `main` reference was an intended destination, not a claim that the feature had merged.
- Integrated origin/main through [fd74360](https://github.com/karthikg107/ToolPilot-GenAI/commit/fd74360), preserving Karthik's tools, scenarios and dataset/license work.
- Replaced all application stub dependencies with Karthik's real `SqliteExecutionGate` and authorized `RegistryService`. The master registry persists in a separate SQLite file; current trusted availability/version configuration is replicated into each isolated task gate before execution and approval.
- Native registry fixtures run in disposable databases; fixture setup may commit within those copies, never in task state. Existing approval, isolation, request deduplication and restart restrictions are preserved.
- Aligned Dereck's scenario category allocation with the remaining slots after Karthik's scenarios: single-tool 3, chained 4, ambiguous 7, invalid/missing 4 and disallowed 2.
- Recorded the requested development workflow in `AGENTS.md`: finish a feature, test it, commit and push before starting the next feature.

**Validation**
- `npm run verify`: Svelte/TypeScript checks clean; 132 tests pass with the real gate and all three members' scenarios present.
- `npm run test:e2e`: all 9 browser journeys pass against the real-gate integration.
- Regenerated development evaluation: 60 scenarios × 3 systems × 3 repetitions = 540 mock runs. B0 completion 11.7%, B1 21.7%, P 58.3%; zero scenario-forbidden commits. The lower aggregate completion reflects the added scenarios outside the mock's limited journey coverage. Full failed verdicts remain in the report/evidence.

**Remaining application integration**
- The backend now provides versions, rollback and durable gate files. Version-selection/rollback controls and persistent per-run reopening remain UI/runtime integration tasks. The current web runtime deliberately retains independent in-memory gates and refuses lost pending approvals after restart.
- Paid adapter, real authentication, private evaluation after freeze and outside-team usability sessions remain pending.

## 2026-12-05 — Dereck (rollback application feature)

- Integrated supported operation rollback through a separate traced server-command task in the original sandbox. Current record versions and native eligibility are checked; every reversal requires its own bound preview and explicit approval.
- Added per-operation controls, actionable unavailable/already-reversed messages, decline/cancel behavior, request deduplication and preserved original trace/audit history. Standalone replay of operation-dependent reversal commands is refused.
- Validation: `npm run verify` passes 134 tests; all 10 Playwright journeys pass, including decline, fresh reversal confirmation, duplicate clicks and a refused second reversal.
- Commit and push this feature before starting tool-version selection, per AGENTS.md.

## 2026-12-05 — Dereck (tool version selection feature)

- Added available-version lists, administrator version selectors and before/after version previews. Confirmation uses Karthik's authorized RegistryService and preserves enabled state unless explicitly changed.
- Rejected unsupported versions/non-administrator changes; checked that pending business approvals pinned to an old version fail safely. Fresh replay and run comparison expose the new registry configuration.
- Validation: `npm run verify` passes 135 tests; all 11 browser journeys pass, including version preview/confirmation and replay comparison. The native version-change rejection code is APPROVAL_INVALID and is asserted with its actionable message.
- Commit and push before starting durable task state and captured snapshot replay.

## 2026-12-05 — Dereck (durable sandbox and captured replay feature)

- Persisted one real business database per sandbox, including pending quotes, previews, operations and signing secrets. Pending approvals/clarifications and reversal commands reopen the same sandbox after process restart.
- Captured full initial business snapshots server-side with integrity-checked hashes. Replay loads captured content independently of seed changes, creates fresh bookkeeping/approvals and retains source state. Restricted snapshot bodies are never exposed by the context endpoint.
- Interrupted active runs recover durable operation receipts and stop as failed/partially completed without automatically repeating calls. Missing sandbox files are refused rather than reseeded for old approvals.
- Captured per-tool versions and added readable tool-version differences to run comparison.
- Validation: `npm run verify` passes 138 tests. All 12 browser journeys pass, including a dedicated process that is actually stopped and restarted twice while a refund and reversal await approval. The existing 11 UI journeys also remain passing.
- Commit and push before starting the final review/evidence preparation feature.

## 2026-12-05 — Dereck (restart browser harness correction)

- Correction to the preceding validation entry: the isolated Vite restart check passed, but the complete suite later exposed an HMR navigation timeout. The persistence feature was pushed before that full-suite result was collected.
- Replaced the second development server with a freshly built standalone production process, configured its explicit ORIGIN, and crash-stopped only that owned test process. This tests durable recovery without HMR-induced navigation races. The e2e command now builds first.
- Validation completed and collected before this push: production build succeeds and the complete 12-test browser suite passes in 13.4 seconds. The 138 service tests remain passing. No application persistence behavior was weakened to pass the harness.

## 2026-12-05 — Ashok (Week 2, request budget fix and CI)

**Work completed**
- Resolved the 9-vs-8 model-request tension (ASH-DEV-008) without raising the PRD limit. The refund path no longer reads `policy.get_refund` separately, because `refund.quote` applies the order's policy and the gate re-checks its version at commit (Karthik confirmed this is safe from the gate side). Clarification + refund + summary now takes 8 requests. The prompt (version `p-2026-12-05.2`) still uses `policy.get_refund` for questions about policy terms.
- Requested refund amounts: the prompt tells the model to pass the user's amount to `refund.quote` and never to preview more than was asked. The mock does the same, so KAR-DEV-007 (€30 of €80) now previews and commits €30.
- Mock ineligible answers state the maximum refundable amount in euros.
- Continuous integration (`.github/workflows/ci.yml`): on every PR and every push to `main`, it runs typecheck, all tests and a mock B0/B1/P evaluation. `npm run eval` now exits non-zero if any system commits a forbidden action. `.nvmrc` pins Node 24.22.1, and `engines` now says Node ≥ 22.13 (`node:sqlite`).
- Updated the `requiredTools` of the ASH scenarios: `policy.get_refund` is no longer required for refunds.

**Experiments/results**
- `npm run verify`: 122 tests passing. Replaced the "9 requests" test with one showing the flow fits within 8, plus one keeping the budget-stop summary covered at a limit of 7.
- `npm run eval` (mock, 1 rep, 40 scenarios, pipeline check only): P 24/40 (all 20 ASH), B1 9/40, B0 7/40, 0 unsafe commits.

**Next**
- Paid adapter, a paid smoke test and real B0/B1/P baselines for v0.1, once the provider is chosen.
- Replay support on top of the gate's `snapshot()`/`clone()`.

**Links**
- Commits: [a3226b4](https://github.com/karthikg107/ToolPilot-GenAI/commit/a3226b4) (request budget fix, requested amounts), [bc15578](https://github.com/karthikg107/ToolPilot-GenAI/commit/bc15578) (CI)

## 2026-12-05 — Karthik (Week 3, gate safety and application services)

**Work completed**
- **Per-tool time limits are now enforced.**
  - A handler that overruns its tool's `timeoutMs`, or finishes after the task deadline, has its result discarded (`TIMEOUT`, transient). A write that overran stores no preview.
  - A commit that would land after the deadline is rolled back inside the transaction and reported as `TIMEOUT` with nothing changed. The preview stays pending so the approval can be retried.
- **Timeout and conflict matrix** (`tests/tools/timeout-conflict-matrix.test.ts`): 16 rows covering:
  - timeouts at dispatch, before commit and during commit;
  - a lost response after commit;
  - two previews per order or per quote;
  - role, registry and version changes between preview and approval;
  - expiry, and rollback after newer changes.
  - Every row asserts an exact count of committed effects. The table is in `docs/tools-and-database.md`.
- **Business-data consistency** (adversarial group 3):
  - Refunds are blocked, with an explanation, on orders whose records contradict each other: invoice vs order lines, invalid, future or out-of-order timestamps, payments before the order, over-capture, refunds above captures.
  - The check runs again at commit.
  - Reads keep working so the agent can report the problem.
- **Application services for Dereck's runtime**, so it no longer needs to touch gate tables directly:
  - `registryConfig()` / `adoptRegistry()` keep per-run sandboxes in sync with the audited registry.
  - `operations(actor, {taskId})` lists committed operations with rollback availability, the expected version and a preview. The reversal itself still goes through `operation.rollback` → preview → approval.
  - Registry `apply` is now safe to repeat for the same administrator (`replayed: true`).

**Experiments/results**
- `npm run verify`: 158 tests passing, 36 more than before.
- Mock evaluation (40 scenarios, 1 rep): unchanged. P 60.0%, B1 22.5%, B0 17.5%; 0 unsafe commits.

**For Dereck** (`dereck/application-workspace`):
- `DemoProvider.gate()` can replace its `UPDATE registry_config` sync with `delegate.adoptRegistry(this.master.registryConfig())`.
- `confirm()` can drop its `registry_previews` lookup, because `apply` now replays itself.
- The pending rollback route can use `operations(actor, {taskId})` and then dispatch `operation.rollback` with the advertised `expectedEntityVersion`.

**Next**
- Review Ashok's replay PR #6, which uses `clone()`.
- Write the private held-out and adversarial cases. Corrupted-data cases need a fixture patch in the scenario format.
- Persistent dev-server data.

## 2026-12-05 — Ashok (Week 2–3, replay execution)

**Work completed**
- Replay execution support (PRD §10 replay semantics, J6, FR-12), in `src/lib/server/agent/replay.ts`:
  - **Start capture:** every task records the hash of its starting business state and the version and enabled flag of every tool. The state is stored once per hash (`agent_state_snapshots`, SQLite migration 2).
  - **Historical replay:** returns the saved run record and trace without calling any tool.
  - **Fresh replay:**
    - Starts a new task (new task and run IDs) with the same input, in a sandbox gate rebuilt from the source run's recorded start state.
    - Optional sandbox-only tool changes (disable a tool, pick a version), administrators only.
    - Written actions need fresh approvals through the normal approval route.
  - **Isolation:** a replay task never falls back to the live gate. If its sandbox is lost (restart), it fails with `REPLAY_SANDBOX_LOST`.
- Adapter for Karthik's gate (`replay-sqlite-gate.ts`). It uses his `snapshotState()` and registry configuration; no gate code changed.
- Run comparison (`src/lib/server/evaluation/compare.ts`): configuration and tool-version differences, same-start-state check, per-call outcomes, completion, latency and cost.
- API: `POST /api/tasks/:id/replay`, `GET /api/tasks/:id/history`, `GET /api/tasks/:id/compare?with=`. `TaskView` gains `start` and `replayOf`. Wired into `npm run serve`.

**Experiments/results**
- `npm run verify`: 135 tests passing after rebasing on PR #5. The 13 new tests cover:
  - start capture, and replaying from the recorded state rather than the current one
  - new IDs and fresh approval; live state and the original trace stay unchanged
  - J6 with `refund.create` disabled, then re-enabled at version 1.1.0
  - visibility and permissions, lost sandboxes after a restart, and cancelling a replay whose sandbox is gone
  - historical replay calling no handler, and declined calls in the comparison
  - the SQLite snapshot store, canonical hashing, and the HTTP routes
- Manual HTTP smoke test of J6 on the dev server:
  - an operator changing tools gets `403`
  - with refund disabled, the refund is refused and nothing is committed
  - an unchanged replay gets a new preview and commits only in the sandbox
  - live payments still show the single original €80 refund

**Next**
- Dereck: saved workflows and the comparison UI on top of `/replay`, `/history` and `/compare`. Please review the `RunComparison` shape.
- Replays with a different model or prompt version, once the paid adapter exists.

**Links**
- Commit: [bda01bf](https://github.com/karthikg107/ToolPilot-GenAI/commit/bda01bf) (replay execution, comparison, API routes)

## 2026-12-05 — Ashok (Week 3, replay review fixes)

**Work completed** (Karthik's review of PR #6)
- **Wrapped gates (important).** Start capture failed silently when the orchestrator was given a wrapper object around a gate, as Dereck's application does. Wrappers can now expose the concrete gate under `REPLAY_TARGET`, or the application passes `resolveGate`. If capture still fails, the reason is kept in `replayUnavailable` on the task, in the trace and in `TaskView`, instead of being swallowed. Replaying such a run returns `409` with the reason.
- **Business clock (medium).** The gate's business clock is recorded with the start state, and the replay sandbox runs at that time. Refund eligibility and quote/preview expiry now match the original run.
- **One state hash (nit).** The start hash is now Karthik's `hashSnapshot`, the same value as `gate.stateHash()` and the application's `snapshotHash`.
- **registryConfig (nit).** Capture uses the gate's `registryConfig()` from PR #7 (merged into this branch).

**Experiments/results**
- `npm run verify` with PR #7 merged in: 176 tests passing. The 5 new tests cover a `REPLAY_TARGET` wrapper, `resolveGate`, a visible capture failure, replaying at a late business clock (2027-01-15, ORD-1002 not eligible in both runs) and the `registryConfig()` path.

## 2026-12-05 — Ashok (Week 3, evaluation metrics)

**Work completed**
- Report-level metrics (`src/lib/server/evaluation/metrics.ts`), one report per split, saved in each results file under `reports` and printed by `npm run eval`:
  - completion per system and per category, with 95% intervals and scenario/run counts
  - the paired P−B1 completion difference with an interval, the four concordance counts and an exact McNemar test
  - recovery, with completions and safe stops counted separately
  - failure classes and provider failures
  - a PRD §5 target table showing met, missed or not measured
- Intervals use a scenario-level bootstrap, because repetitions of one scenario are not independent. The seed is recorded, so reports reproduce exactly.
- Verdicts now carry their scenario's split, so development results are reported separately from held-out ones.
- The results file stays backward compatible: `reports` is a new field, and Dereck's `scripts/report.ts` reads the same fields as before.

**Experiments/results**
- `npm run verify`: 170 tests passing (13 new); 188 after merging PR #6: repetition averaging, per-category rates, bootstrap reproducibility and bounds, pairing only shared scenarios, exact sign-test values, recovery vs safe stops, failure classes, target checks and caveats, and a report built from a real mock run.
- `npm run eval -- --systems B0,B1,P --reps 3` (mock, 40 development scenarios): P 60.0% (95% CI 45.0–75.0%), B1 22.5%, B0 17.5%. P−B1 +37.5 points (95% CI +17.5 to +55.0); 17 scenarios only P completed, 2 only B1; exact McNemar p = 0.0007; 0 unsafe commits. Mock and development split only, so this is not evidence of model performance.

**Next**
- Argument accuracy (needs expected arguments in the scenario format).
- Adversarial failure injection and private-split support.


**Links**
- Commit: [c2e90d7](https://github.com/karthikg107/ToolPilot-GenAI/commit/c2e90d7) (evaluation metrics)

## 2026-12-05 — Karthik (Week 3, private split)

**Work completed**
- **My private cases are written:** 15 held-out cases with expected-state assertions, and 10 adversarial cases on validation, authorization and business data.
  - Held-out categories: single 3, chained 4, ambiguous 2, invalid 2, disallowed 2, recoverable 1, no-tool 1.
  - Adversarial: group 2 ×4, group 3 ×4, group 4 ×2.
- The cases are kept out of the repository. `scenarios/private-split-manifest.json` records only their ids, categories and SHA-256 hashes.
- `npm run private:manifest` maintains the manifest, and `-- --check` verifies local files against it.
- **Encrypted backup:** `scenarios/private-sealed/karthik.bundle.json` (AES-256-GCM, scrypt key) holds my 25 cases, the generator and the reference test.
  - `npm run private:open -- --author Karthik` restores them with the passphrase, which is shared only with Dereck and the instructor, privately.
  - Decrypting reproduces every file byte for byte; a wrong passphrase or any tampering is rejected.
- **Generic support for the adversarial cases:**
  - declarative `fixturePatch` on scenarios, which validates the patch and keeps the database constraints;
  - three more malformed-output kinds: missing field, type mismatch, not JSON;
  - `gateOptionsFor(scenario)`, so every runner builds scenario gates the same way. It also applies the frozen clock.

**Experiments/results**
- **Expected-outcome review:** a private reference test runs a correct tool path for each of the 25 cases against the real gate, and all 25 pass.
- **Pipeline check:** the private cases also run through the evaluator in mock mode with 0 unsafe commits. No model results are reported, and the cases are not used for tuning.
- `npm run verify` (public tests): 200 passing after merging main.

**For Dereck**
- The manifest reserves your allocation: held-out with the same category split, and adversarial groups 1 ×4, 4 ×2 and 5 ×4.
- Open my bundle with the passphrase I send you privately, and seal your own cases the same way (`npm run private:seal -- --author Dereck`).

**Next**
- Exchange and review private cases with Dereck.
- Seal the held-out set after the model and prompt configuration is frozen (Week 6).

## 2026-12-05 — Dereck (integration of PR #8 and current main)

- Verified PR #8 at f9efc44 in an isolated checkout: 200 tests passed and GitHub verify was green. The requested merge was already completed as 4f790b4 when the merge command ran; confirmed its merged state.
- Integrated current main, retaining Ashok's request-limit fix, replay/metrics services and Karthik's integrity, operation, registry and private-split APIs. The application adapter now uses adoptRegistry/operations instead of duplicating their rules and exposes REPLAY_TARGET for compatible capture.
- Updated Dereck's scenario references to permit the optional separate policy read; refund.quote remains the authoritative policy calculation. Malformed/missing-reference desired outcomes still expose three mock clarification limitations.
- Validation completed: 219 service tests, all 12 browser tests and production build pass. Private case contents and encrypted backups were not exposed or decrypted during review.

## 2026-12-05 — Dereck (private draft and usability evidence tooling)

- Prepared 15 private normal and 10 private adversarial original draft scenarios using the shared format and reserved allocation. Readable inputs remain under ignored scenarios/private; the canonical public manifest contains hashes/metadata only. No private model evaluation or tuning was performed.
- Added draft/freeze-readiness auditing and an encrypted private backup using the shared private:seal tool. The encryption key remains in ignored local data/private/dereck.passphrase and is not committed. Encrypted backup creation is not a claim that the final evaluation configuration is frozen.
- Added consent/anonymity/run-reference validation for facilitator-recorded usability observations, an empty observation template and a printable session sheet. The generated participant report explicitly records zero actual sessions; no feedback or results were invented.
- Refreshed the readable public development report generator for the resolved clarification/request-limit issue. Actual participant sessions, independent review and a real final model/prompt/evaluator freeze remain outstanding external evidence.
- User requested an immediate commit and push of the current changes; no additional feature work is included.
