# Dereck's application handoff

Implemented on 5 December 2026. The local application now uses Ashok's task API and Karthik's real SQLite execution gate and authorized registry services, integrated from origin/main. Paid-model evaluation and outside-team usability sessions are pending.

## Routes and behavior

| Screen | Route | Behavior |
| --- | --- | --- |
| Workspace | `/` | Task composer, supported examples, retained recent runs and execution limits |
| Task | `/tasks/:id` | Current plan/status, named SSE events with polling fallback, safe text results, clarification, bound approval, decline, cancel, provider retry, partial completion and expandable trace |
| History | `/history` | Server-retained recent 100 runs; text/status filtering; reopen a task |
| Workflows | `/workflows` | Capture finished run input, initial fixture hash and configuration; isolated replay with a new run and fresh approval |
| Comparison | `/compare?left=:id&right=:id` | Configuration/usage/outcome differences and both complete traces |
| Registry | `/registry` | Administrator-only schemas/configuration; isolated fixtures; preview/confirm enable/disable changes |
| Guide | `/guide` | Supported examples, administration walkthrough and current limitations |

The UI renders model/tool text through normal Svelte text interpolation. It never uses `{@html}`. Preview submission sends exactly the displayed `previewId`. Buttons lock before the first asynchronous operation. Task/replay creation also uses server-persisted request keys: a retry of the same request returns the existing task; key reuse for another input fails. A stale approval returns a clear conflict and refreshes the latest task state.

Browser refresh recovers tasks from the URL and retained SQLite state. Named SSE events append by sequence number, with polling as a fallback and trace deduplication. All task subscriptions/timers are released on navigation. Waiting time and active time are separate; costs are explicitly simulated in mock mode.

Dialogs use native `dialog.showModal()` for keyboard focus containment and Escape behavior. There are labelled controls, visible keyboard focus, a skip link, reduced-motion support and responsive navigation/content. Real participant testing and a full accessibility audit are still pending.

## Application services

The application reuses `createTaskApi` for task retrieval, traces/SSE and resume decisions. Its own endpoints are implemented in `src/routes/api/[...path]/+server.ts`:

| Endpoint | Method | Contract |
| --- | --- | --- |
| `/api/tasks` | POST | `{input, requestKey}`; start a fresh sandbox, return TaskView |
| `/api/tasks/:id/context` | GET | Starting fixture context, sandbox availability and rollback capability |
| `/api/tasks/:id/rollback` | POST | `{operationId, requestKey}` creates a separate reversal task in the same business sandbox; requires fresh approval |
| `/api/workflows` | GET / POST | List caller-owned workflows / save `{taskId, name}` from a terminal run |
| `/api/workflows/:id/replay` | POST | `{requestKey}`; verify saved seed/hash and start under current registry |
| `/api/compare` | GET | `left`, `right`; ownership checked on both runs |
| `/api/registry` | GET | Registry revision and available tool definitions (administrator only) |
| `/api/registry/preview` | POST | `{tool, enabled?, version?}`; actor-bound, expiring preview with expected revision |
| `/api/registry/confirm` | POST | `{previewId}`; transactional revision check, one audited change, duplicate confirmation has no duplicate effect |
| `/api/registry/fixtures` | POST | `{tool}`; native deterministic fixtures in independent copies; task state is unchanged |
| `/api/session` | POST | Local demo identity selection only; HTTP-only SameSite cookie |

Mutations require same-origin JSON requests. Caller identity comes from server locals. Production builds deny API access until real session integration or an explicit `TOOLPILOT_DEMO=1` local-demo opt-in. The local role selector is intentionally not an authentication implementation.

`ApplicationStore` owns `app_workflows`, `app_sandboxes`, `app_task_requests`, `app_registry`, `app_registry_previews` and `app_registry_audit`. These coexist with `agent_*` tables without modifying agent/business schema ownership. The app_registry* tables are retained for compatibility with the first application commit but are no longer the active registry. Karthik’s native registry_config, registry_previews and append-only audit_log are authoritative in a separate `<application-db>.registry.sqlite` file. Application metadata and full starting snapshots persist in SQLite. Per-run business databases live under `<application-db>.sandboxes/` and reopen by opaque sandbox ID.

## Snapshot and registry boundary

Every application task currently starts from an independent copy of the deterministic `seed-v1` fixture. Captured context includes a sandbox ID, fixture hash, initial registry revision/disabled tools and source workflow ID. Workflows capture the **starting** fixture, not a post-refund state. Replay verifies the original hash against the available fixture before creating a new sandbox. It does not reuse operation IDs, preview IDs, idempotency keys or approvals.

The application-facing `DemoProvider` name is retained for compatibility, but it no longer implements tool business behavior or custom registry mutation rules. It delegates to `SqliteExecutionGate` and its `RegistryService`. The available registry includes all 15 tools and backend tool versions. Administration previews and commits are authorized, validated and audited by Karthik's services. The HTTP adapter makes repeated confirmation of an already-applied preview idempotent for its original administrator.

Each application run has its own real gate. Before list/dispatch/decision, the adapter replicates the trusted current registry configuration into that gate, so disabling or changing a tool also affects an existing pending approval. This does not modify historical traces. The registry-service fixture runner uses isolated seed databases; fixture setup may commit inside those disposable databases, never in task state.

Each task persists its original business database, including quotes, approvals, operation receipts and signing secret. Pending clarification/approval and reversal tasks reopen that exact database after restart. Running tasks interrupted by a restart recover durable commit receipts and stop as failed or partially completed; no tool/model call is automatically resubmitted. If a database is missing, old approvals are refused rather than reseeded.

Full starting snapshots are stored by integrity-checked hash in app_snapshots. Replay loads the captured content even if the current seed changes, creates an independent business database and never copies quote/approval/operation bookkeeping. Legacy seed-only workflows migrate only when their original hash still matches. Snapshot bodies remain server-side so restricted records cannot leak through the context endpoint. Captured registry metadata includes tool versions for readable per-tool comparison.

## Integration tasks for teammates

| Provider | Required handoff | Consumer change |
| --- | --- | --- |
| Dereck | Version selection, rollback, durable per-run state and captured snapshot replay | Implemented and tested; independent team review remains |
| Ashok | Paid model adapter and genuine model results | Keep UI/API contracts; regenerate evaluation evidence |
| Team | Authenticated sessions and identity ownership | Replace demo-local identity resolution in `hooks.server.ts` |
| Dereck + participants | Outside-team usability sessions | Record observations and retest a concrete improvement |

Shared contracts and the agent's eight-model-request budget were not changed. The clarified-refund path now fits the unchanged eight-request limit after Ashok removed a redundant policy read; refund.quote binds that policy version. Other budget exhaustion still retains failed/partially completed evidence.

## Validation

`npm run verify` covers the original agent suites plus application ownership, request deduplication, snapshot isolation, replay approvals, registry authorization, stale/idempotent changes, isolated fixtures, disabled pending actions and restart behavior. `npm run test:e2e` covers real browser interaction; `npm run build` creates the standalone Node build. See `docs/evaluation-report.md` for the separate, intentionally non-perfect mock scenario results.

Framework configuration follows the [SvelteKit 3 migration guide](https://svelte.dev/docs/kit/migrating-to-sveltekit-3): Vite plugin configuration, `#lib` imports and `$app/tsconfig`. Dependencies are pinned and the lockfile is included.

## Rollback UI completed

Committed operations expose reversal eligibility. Prepare rollback starts a separate server-command run using the normal orchestrator and operation.rollback gate. It captures the current record version, shows the compensating before/after state and requires a fresh explicit confirmation. Decline/cancel performs no reversal. Original task traces remain immutable, while the native gate retains original and compensating operation/audit records. Duplicate requests return the same reversal task; duplicate confirmations cannot create duplicate effects. Unsupported, disabled, stale and already reversed operations explain why they cannot proceed. Reversal commands cannot be saved as standalone replay workflows because operation bookkeeping is deliberately absent from cloned business snapshots.

## Tool version selection completed

The registry lists available code-defined versions per tool. Administrators select a version, inspect the enabled/version before/after preview and confirm through RegistryService. No configuration is applied while selecting or previewing. Unknown versions and non-administrator mutations are rejected. Existing business previews pinned to a different tool version are refused without committing; fresh replays use the current registry and comparison shows its changed hash.
