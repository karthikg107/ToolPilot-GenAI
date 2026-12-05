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
8. **Output.** Schema validation and a 64 KiB limit. A violation → `MALFORMED_OUTPUT`.
9. **Writes.** A write stops at a persisted `ActionPreview`. Expiry is 10 minutes, capped at the quote's own expiry.

Steps 1–5 never run a handler; `handlerExecutions` counts this in tests.

`decide(...)` runs in one `BEGIN IMMEDIATE` transaction:

1. **Idempotency.** A known `idempotencyKey` returns the original result. The same key used for a different preview is refused.
2. **Preview binding.** The preview must belong to the same user, task and invocation, still be `pending`, and not be expired.
3. **Commit-time re-check.** The tool must still be enabled, at the pinned version, and allowed for the role.
4. **Re-derive the plan from current state.** Any difference from the bound versions or amounts → `VERSION_CONFLICT`.
5. **Commit.** Apply the change, insert the operation, mark the preview approved, and write the audit entries, all atomically.

`uncertainCommitAfterWrite` simulates a lost response after commit, for testing reconciliation.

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
