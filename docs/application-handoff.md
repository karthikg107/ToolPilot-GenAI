# Dereck's application handoff

Implemented on 5 December 2026. This is a working local application using Ashok's task API and an explicitly temporary adapter around Karthik's stub. It does not claim completion of the real business layer, paid-model evaluation or outside-team usability study.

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
| `/api/tasks/:id/rollback` | POST | Explicit 503 until the real rollback service exists; never claims a reversal |
| `/api/workflows` | GET / POST | List caller-owned workflows / save `{taskId, name}` from a terminal run |
| `/api/workflows/:id/replay` | POST | `{requestKey}`; verify saved seed/hash and start under current registry |
| `/api/compare` | GET | `left`, `right`; ownership checked on both runs |
| `/api/registry` | GET | Registry revision and available tool definitions (administrator only) |
| `/api/registry/preview` | POST | `{tool, enabled}`; actor-bound, expiring preview with expected revision |
| `/api/registry/confirm` | POST | `{previewId}`; transactional revision check, one audited change, duplicate confirmation has no duplicate effect |
| `/api/registry/fixtures` | POST | `{tool}`; independent success/error fixtures, writes stop at preview |
| `/api/session` | POST | Local demo identity selection only; HTTP-only SameSite cookie |

Mutations require same-origin JSON requests. Caller identity comes from server locals. Production builds deny API access until real session integration or an explicit `TOOLPILOT_DEMO=1` local-demo opt-in. The local role selector is intentionally not an authentication implementation.

`ApplicationStore` owns `app_workflows`, `app_sandboxes`, `app_task_requests`, `app_registry`, `app_registry_previews` and `app_registry_audit`. These coexist with `agent_*` tables without modifying agent/business schema ownership. Application data and pending registry previews persist in SQLite. Business state inside the stub remains in memory.

## Snapshot and registry boundary

Every application task currently starts from an independent copy of the deterministic `seed-v1` fixture. Captured context includes a sandbox ID, fixture hash, initial registry revision/disabled tools and source workflow ID. Workflows capture the **starting** fixture, not a post-refund state. Replay verifies the original hash against the available fixture before creating a new sandbox. It does not reuse operation IDs, preview IDs, idempotency keys or approvals.

The temporary `DemoProvider` delegates tool calls to a separate, unchanged `StubExecutionGate` per run. It checks current administrator disable rules again at dispatch and approval, so disabling a tool also blocks an existing pending preview. Historical traces/configuration are retained. The demo currently exposes 11 tools and only their existing version. Run configuration records the registry revision at start; later administrator changes can affect subsequent calls in that run.

The stub has no supported state-hydration interface. After restart, previously pending sandbox state is treated as unavailable: it is never reconstructed as a fresh seed for an old approval. History and saved workflows remain usable; new replays start normally.

## Integration tasks for teammates

| Provider | Required handoff | Consumer change |
| --- | --- | --- |
| Karthik | Real registry list, authorized change previews/confirmation, supported versions and fixture tests | Replace `DemoProvider` administration calls and enable version selection |
| Karthik | Durable business-state snapshot/clone/hydration bound to a run | Replace seed/hash demo contexts and remove the restart restriction when proven safe |
| Karthik + Ashok | Supported rollback task/preview with operation version checks | Enable the existing rollback control; preserve separate explicit confirmation |
| Ashok | Paid model adapter and genuine model results | Keep UI/API contracts; regenerate evaluation evidence |
| Team | Authenticated sessions and identity ownership | Replace demo-local identity resolution in `hooks.server.ts` |
| Dereck + participants | Outside-team usability sessions | Record observations and retest a concrete improvement |

Shared contracts and the agent's eight-model-request budget were not changed. The longer clarified-refund journey exposes the existing budget limitation as a failed or partially completed task with retained evidence.

## Validation

`npm run verify` covers the original agent suites plus application ownership, request deduplication, snapshot isolation, replay approvals, registry authorization, stale/idempotent changes, isolated fixtures, disabled pending actions and restart behavior. `npm run test:e2e` covers real browser interaction; `npm run build` creates the standalone Node build. See `docs/evaluation-report.md` for the separate, intentionally non-perfect mock scenario results.

Framework configuration follows the [SvelteKit 3 migration guide](https://svelte.dev/docs/kit/migrating-to-sveltekit-3): Vite plugin configuration, `#lib` imports and `$app/tsconfig`. Dependencies are pinned and the lockfile is included.
