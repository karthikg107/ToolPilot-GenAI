# Tools, business database and execution gate

Owner: Karthik. Code: `src/lib/server/tools/`. Tests: `tests/tools/`.

## Modules

| File | Purpose |
| --- | --- |
| `db.ts` | SQLite schema with versioned migrations (`business_schema_version`), using `node:sqlite` |
| `seed.ts` | Deterministic fixtures (`seed-v1`), frozen clock `2026-12-01T10:00:00Z`, and snapshot export/load/hash |
| `domain.ts` | Shared reads plus the server-side rules: totals, refund eligibility, cumulative operator ceiling, entity scope, audit writer |
| `schemas.ts` | Strict JSON Schema builders. Objects reject unknown keys; every string, number and array is bounded |
| `catalog.ts` | The 15 code-defined tools (plus `refund.create@1.1.0`), with schemas, roles and fixtures |
| `gate.ts` | `SqliteExecutionGate`, which implements the shared `ExecutionGate`/`InspectableGate` |
| `registry.ts` | Administrator registry services and the fixture runner |

## Database

Business tables: `policies`, `customers`, `orders`, `order_items`, `invoices`, `payments`, `tickets`.

- Money is stored as integer cents with `currency = 'EUR'`.
- Every mutable entity has a `version`.
- `payments.kind` is `capture`, `refund` or `refund_reversal`. A reversal points at the refund it compensates; nothing is deleted.

Gate tables:

| Table | Holds |
| --- | --- |
| `gate_quotes` | Single-use refund quotes, bound to an order version, policy version and user |
| `gate_previews` | Pending, approved or declined previews with the bound arguments and versions |
| `gate_operations` | Committed writes. `idempotency_key` and `preview_id` are `UNIQUE`; `rollback_of`/`rolled_back_by` link compensations |
| `audit_log` | Append-only; triggers refuse `UPDATE`/`DELETE` |
| `registry_config`, `registry_previews` | Active tool version and enabled flag per tool; pending admin changes |
| `gate_meta` | Per-database HMAC secret for quote tokens |

Agent tables use the `agent_` prefix, so both schemas can share one file.

## Tool registry

| Tool | Effect | Roles | Notes |
| --- | --- | --- | --- |
| `customer.search` | read | both | name/email/account ref; restricted accounts hidden from operators |
| `customer.get` | read | both | |
| `order.search` | read | both | newest first, optional status |
| `order.get` | read | both | items, version, policy ID |
| `invoice.get` | read | both | lines with amounts |
| `payment.list` | read | both | `refunded_total_minor` is net of reversals |
| `policy.get_refund` | read | both | |
| `math.calculate` | pure | both | add/subtract/multiply/divide only, bounded, no code evaluation |
| `refund.quote` | read | both | server-side eligibility and amount; HMAC-signed token valid 10 minutes |
| `refund.create` | write | both | quote token required; operators limited to €100 cumulative per order. v1.1.0 adds optional `reason_code` |
| `ticket.create` | write | both | not reversible |
| `order.update_status` | write | administrator | `PLACED→CANCELLED/ON_HOLD`, `SHIPPED→ON_HOLD`, `ON_HOLD→CANCELLED`; `expected_version` required |
| `audit.list` | read | both | only visible entities; operations visible to their actor and to administrators |
| `operation.status` | read | both | `not_started`, `pending`, `committed` (with the original result) or `failed` |
| `operation.rollback` | write | both | refunds and status changes only; refused after dependent changes, for reversals, or twice |

Each version has at least one success fixture and one meaningful error fixture (37 in total). `runToolFixtures` / `gate.registry.runFixtures(admin, tool?)` runs them against fresh in-memory copies of the seed.

## Gate pipeline

`dispatch(invocation)` runs these checks in order:

1. **Registry lookup.** Unknown tool → `UNKNOWN_TOOL`.
2. **Enabled check.** Disabled tool → `TOOL_DISABLED`. The denial is audited.
3. **Role check.** Role not allowed → `PERMISSION_DENIED` with `requiredRole`. Audited.
4. **Input schema (Ajv strict).** Failure → `VALIDATION_ERROR` with field paths.
5. **Envelope deadline.** Already passed → `TIMEOUT` (transient).
6. **Injected failure.** Optional, deterministic test schedule.
7. **Handler.** Entity scope and business rules are checked here. Records an operator cannot see come back as `NOT_FOUND`, so their existence does not leak.
8. **Time limit.** A handler that ran longer than its tool's `timeoutMs` (reads 2 s, `math.calculate` 0.5 s, writes 3 s), or finished after the envelope deadline, has its result discarded → `TIMEOUT` (transient). A write that overran stores no preview.
9. **Output.** Schema validation and a 64 KiB limit. A violation → `MALFORMED_OUTPUT`.
10. **Writes.** A write stops at a persisted `ActionPreview`. Expiry is 10 minutes, capped at the quote's own expiry.

Steps 1–5 never run a handler; `handlerExecutions` counts this in tests.

`decide(...)` runs in one `BEGIN IMMEDIATE` transaction:

1. **Idempotency.** A known `idempotencyKey` returns the original result. The same key used for a different preview is refused.
2. **Preview binding.** The preview must belong to the same user, task and invocation, still be `pending`, and not be expired.
3. **Commit-time re-check.** The tool must still be enabled, at the pinned version, and allowed for the role.
4. **Re-derive the plan from current state.** Any difference from the bound versions or amounts → `VERSION_CONFLICT`.
5. **Commit.** Apply the change, insert the operation, mark the preview approved, and write the audit entries, all atomically.
6. **Deadline before COMMIT.** If the envelope deadline has passed by the time the transaction is ready, everything is rolled back → `TIMEOUT`, "nothing was changed". The preview stays `pending`, so the same approval can be retried.

Test-only options: `uncertainCommitAfterWrite` simulates a lost response after commit; `handlerLatencyMs` and `commitLatencyMs` add simulated time per tool to drive the timeout matrix.

### Timeout and conflict matrix

`tests/tools/timeout-conflict-matrix.test.ts`. Every row ends with an exact count of committed effects.

| ID | Situation | Result | Effects |
| --- | --- | --- | --- |
| TM-1 | Read overruns its tool timeout | `TIMEOUT` (transient), output discarded | none |
| TM-2 | Read finishes after the task deadline | `TIMEOUT` | none |
| TM-3 | Write preparation overruns | `TIMEOUT`, no preview stored | none |
| TM-4 | Deadline already passed at dispatch | `TIMEOUT`, handler never runs | none |
| TM-5 | Deadline passed before `decide` | `TIMEOUT`; same approval retried later commits | exactly 1 |
| TM-6 | Commit would land after the deadline | rolled back, `TIMEOUT`; `operation.status` says `pending`; retry commits | exactly 1 |
| TM-7 | Retry after a rolled-back commit with new keys, in parallel | one `ok`, one `APPROVAL_INVALID` | exactly 1 |
| TM-8 | Response lost after commit | `WRITE_UNCERTAIN`; `operation.status` says `committed`; retry returns the original | exactly 1 |
| TM-9 | Status change times out | order status and version unchanged | none |
| TM-10 | Two previews on one order | second approval `VERSION_CONFLICT` | 1 |
| TM-11 | Two previews from one quote | second approval refused | 1 |
| TM-12 | Approver lost the needed role | `PERMISSION_DENIED`; the original administrator can still approve | 0, then 1 |
| TM-13 | Tool disabled between preview and approval | `TOOL_DISABLED` | none |
| TM-14 | Tool version switched between preview and approval | `APPROVAL_INVALID` | none |
| TM-15 | Preview expired | `APPROVAL_EXPIRED` | none |
| TM-16 | Rollback after a newer change to the same order | `POLICY_DENIED` | none |

## Business-data consistency

The schema rejects non-EUR money, non-positive payment amounts and invoice totals that are not items + shipping. `Repo.integrityIssues(order, now)` covers what the schema cannot:

- invoice items that do not match the order lines;
- unparseable timestamps, timestamps in the future, delivery before placement, payments before the order;
- captures above the invoice total, refunds above captures, reversals above refunds.

Any issue makes the order ineligible for refunds: `refund.quote` explains the problem and issues no token, and `refund.create` re-checks at commit, so data corrupted after a preview still blocks the write (`POLICY_DENIED`). Reads keep working, so the agent can report the problem. Tests: `tests/tools/business-integrity.test.ts`.

## Scenario support for adversarial cases

- **Fixture patches.** A scenario may carry `fixturePatch: [{table, match, set}]`. `applyFixturePatch` overwrites existing columns of exactly one seed row per op. It rejects unknown tables or columns, non-scalar values and matches that select zero or several rows. The database CHECK constraints still apply, so a patch cannot create non-EUR money or broken invoice totals.
- **Malformed outputs.** The failure schedule accepts `MALFORMED` (extra field), `MALFORMED_MISSING_FIELD`, `MALFORMED_TYPE` and `MALFORMED_NOT_JSON`. Each replaces a read's output before validation, so the caller always receives `MALFORMED_OUTPUT` and never the corrupted data.
- **`gateOptionsFor(scenario)`** (`evaluation/scenario.ts`) builds a scenario's gate from its registry configuration, failure schedule, frozen clock and fixture patch. The eval CLI and tests use it, and any other runner should too.

## Private held-out and adversarial cases

PRD §11/§17: the cases stay out of the repository and away from anyone tuning the agent.

- The files live in the git-ignored `scenarios/private/{heldout,adversarial}/`. Each author keeps their own generator and reference test there.
- `scenarios/private-split-manifest.json` is public. It holds the category allocation per author, and for each case its id, author, category or adversarial group, and the SHA-256 of the file bytes.
- `npm run private:manifest` adds or updates entries for the files on this machine and leaves other authors' entries alone. `npm run private:manifest -- --check` fails if a local file differs from its published hash.
- **Encrypted backup and hand-off.** `npm run private:seal -- --author <Name>` writes `scenarios/private-sealed/<name>.bundle.json`: AES-256-GCM, with the key derived via scrypt (N=2^17) from a passphrase and the author bound as authenticated data. Only this encrypted file is committed. `npm run private:open -- --author <Name>` restores the files into `scenarios/private/` and never overwrites a local file that differs.
- **Passphrase.** It is read from `TOOLPILOT_PRIVATE_PASSPHRASE`, or from the file named by `TOOLPILOT_PRIVATE_PASSPHRASE_FILE` (default `~/.toolpilot-private-passphrase`). It is never taken from the command line or written into the repository. Each author gives it to their co-author and the instructor privately, and not to anyone tuning the agent.
- **After a review.** Re-seal the bundle and re-run `npm run private:manifest`, so that the published hashes and the bundle match the reviewed versions.

## Snapshot, clone and replay

- `snapshotState()` returns the full business state in deterministic order. Audit and gate bookkeeping are excluded.
- `stateHash()` is the SHA-256 of that state.
- `clone()` builds an isolated in-memory gate. It copies the business state and registry configuration, but not quotes, previews or operations, so a replay needs fresh approvals.

## Registry administration (for Dereck's admin UI)

`gate.registry` (`RegistryService`) is administrator-only. Other roles get a `RegistryError('PERMISSION_DENIED')`.

| Method | Result |
| --- | --- |
| `list(admin)` | every tool: active version, enabled flag, available versions, full definition |
| `previewChange(admin, [{tool, enabled?, version?}])` | preview with before/after per tool and the resulting `registryVersion`; nothing changes |
| `apply(admin, previewId)` | same admin, not expired, registry unchanged since the preview (`VERSION_CONFLICT` otherwise); audited |
| `discard(admin, previewId)`, `history(admin)` | |
| `runFixtures(admin, tool?)` | fixture outcomes; never touches live state |

Only versions defined in `catalog.ts` can be selected. Configuration never accepts code, module paths or URLs.

`apply` is safe to repeat: the same administrator confirming an already-applied preview gets the original changes back with `replayed: true`, and nothing is changed or audited again. Another administrator still gets `APPROVAL_INVALID`.

## Application services (trusted server code, not tools)

| Method | Purpose |
| --- | --- |
| `gate.registryConfig()` | The active `{tool, version, enabled}` rows |
| `sandbox.adoptRegistry(config)` | Make a per-run sandbox gate follow the application's audited registry. Accepts catalog versions only; previews pinned to a version no longer active fail at `decide` |
| `gate.operations(actor, {taskId?, limit?})` | Committed operations (operators: their own; administrators: all), newest first, each with `rollback: {available, expectedEntityVersion, preview}` or `{available: false, code, reason, requiredRole?}` |

`operations()` uses the same checks as `operation.rollback`, so the UI shows "Reverse" only when it can succeed and can explain why it cannot. The reversal itself still goes through `dispatch('operation.rollback', {operation_id, expected_entity_version})` → preview → `decide`; there is no second write path. Tests: `tests/tools/application-services.test.ts`.

## Seed additions beyond the PRD journeys

The J1–J5 records match the earlier stub exactly. The additions are for scope and status tests:

| Record | Purpose |
| --- | --- |
| `CUS-0005` Priya Nair (`ORD-1005`) | restricted staff account, invisible to operators |
| `CUS-0006` Tomas Silva, `ORD-1006` (`PLACED`), `ORD-1007` (`SHIPPED`) | status-change and transition tests |
| `TKT-0001` | an existing closed ticket |

## Open decisions

1. **Splitting rule.** The operator ceiling is cumulative per order. An operator can still issue one partial refund up to €100 on an order whose full eligible amount is higher (for example, €100 of ORD-1004's €150); any further refund is denied. If the team wants that first partial refund blocked as well, it is a one-line rule in `Repo.refundPermission`.
2. **ASH-DEV-008 (9 vs 8 model requests).** From the gate side, `policy.get_refund` is optional before a refund: `refund.quote` already binds and re-checks the policy version at commit. Dropping it from the required path is safe.
3. **Quote binding.** Quotes are bound to the issuing user. Another user's token is reported as unknown.
