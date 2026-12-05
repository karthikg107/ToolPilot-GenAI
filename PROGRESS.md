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
- `npm run verify` (public tests): 170 passing.

**For Dereck**
- The manifest reserves your allocation: held-out with the same category split, and adversarial groups 1 ×4, 4 ×2 and 5 ×4.
- Open my bundle with the passphrase I send you privately, and seal your own cases the same way (`npm run private:seal -- --author Dereck`).

**Next**
- Exchange and review private cases with Dereck.
- Seal the held-out set after the model and prompt configuration is frozen (Week 6).
