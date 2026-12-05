# ToolPilot architecture

Owner of this document: Ashok (agent orchestration and integration). Sections for the gate and UI are maintained by Karthik and Dereck.

## Components

```mermaid
flowchart TD
    UI["Web application (Dereck)"] --> API["Task / trace API"]
    API --> ORCH["Orchestrator: planner + bounded executor (Ashok)"]
    ORCH <--> MODEL["ModelAdapter: mock | paid (Ashok)"]
    ORCH --> GATE["ExecutionGate: schema, permission, approval, idempotency (Karthik)"]
    GATE --> DB["Business state (Karthik)"]
    ORCH --> STORE["TaskStore + TraceRecorder (Ashok)"]
    EVAL["Evaluation runner, B0/B1/P (Ashok)"] --> ORCH
```

## Shared contracts

`src/lib/shared/contracts.ts` defines the six Week 1 schemas: `ToolDefinition`, `ToolInvocation`, `ToolResult`, `TraceEvent`, `ActionPreview` and `RunRecord`. `src/lib/shared/gate.ts` defines `ExecutionGate`, the handoff between Karthik's gate and the orchestrator:

| Method | Purpose |
| --- | --- |
| `listTools(actor)` | Enabled tools the actor may use (what the model sees) |
| `dispatch(invocation)` | Validate + execute a read, or return `approval_required` with a bound preview for a write. Never commits. |
| `decide({previewId, decision, idempotencyKey, ...})` | Approve/decline a preview. Re-checks availability, role and versions, commits once per idempotency key. |

The trusted `InvocationEnvelope` (actor, task/run/invocation IDs, deadline, idempotency key) is set by the orchestrator from the authenticated session. The model only supplies `tool`, `arguments` and a short `reason`.

## Execution gate

`SqliteExecutionGate` (`src/lib/server/tools/gate.ts`) is the only `ExecutionGate` implementation; the temporary in-memory stub was removed once the agent suite passed against it unchanged. Pipeline, schema, registry services and open decisions: [`tools-and-database.md`](tools-and-database.md).

## Orchestrator loop

1. Validate input (non-empty, ≤ 4,000 chars); create task, `planning` → `running`.
2. Pre-flight: model-request count, remaining active time, worst-case spend (`estimated input + output cap`).
3. Ask the model for one decision: `tool_call`, `ask_user` or `final`.
4. `ask_user` → `waiting_for_clarification` (state persisted, waiting time not counted).
5. `tool_call` → local guards (B0/B1 limits, no write after a denial, no identical retry after `NOT_FOUND`/denial/validation error, no re-dispatch of unknown/disabled tools) → `gate.dispatch` with deadline.
6. Transient read failure → at most one retry per read, two per task. Validation error → one model repair per tool, then stop.
7. `approval_required` → `waiting_for_approval`. Resumes only via `submitApproval` from the same user. Decline/cancel tells the gate to invalidate the preview.
8. Approved commit with uncertain outcome → `operation.status` (reserved budget) → reuse the same idempotency key only if not committed.
9. Observations go back to the model as untrusted data (`role: 'observation'`), never into system text.
10. Final answer, or a server-written stop summary when a budget is exhausted. `failed` after any commit becomes `partially_completed`. Cancelled after commit is never labelled `cancelled`.

## Model adapters

`src/lib/server/agent/model/`. Every adapter implements `ModelAdapter` and returns one decision per request (`tool_call`, `ask_user` or `final`) plus token usage.

- **Mock** (`mock.ts`): deterministic and keyless, used by tests, the demo and pipeline checks.
- **Paid** (`http.ts`, `HttpModelAdapter`): provider-neutral. The provider-specific part is a `ProviderMapping` with two functions, build the request body and parse the response, registered in `PROVIDER_MAPPINGS` (`index.ts`). The registry is empty until the team chooses the provider.
  - **Timeouts and cancellation:** each request is bounded by the orchestrator's per-request limit (20 s) and stops when the task is cancelled.
  - **Error classification:** 429 is `RATE_LIMIT`; 408, 409, 5xx and network failures are `PROVIDER`; a slow answer is `TIMEOUT`. All of these are retryable, and the orchestrator retries once. Other 4xx statuses are not retried. A reply that doesn't fit the protocol is `INVALID_RESPONSE`.
  - **Cost from reported usage only:** a reply without valid token usage is rejected, so its worst-case reservation stays in the ledger instead of counting as free.
  - **Response bodies** are capped at 1 MiB.
  - **Secrets:** error messages are single-line, redacted and never contain the API key. The key is only ever sent in the request header.
  - **Sampling settings** (temperature, optional top-p and seed) are sent with every request and recorded in each `model_request` trace event and in evaluation results. The provider's request ID and stop reason are recorded in each `model_response` event.
- **Shared mapping helpers:** `toNeutralTurns` keeps tool observations in their own `tool_result` turns, paired with the call that produced them, for the provider's data channel. They never go into system text. `parseDecision` validates the decision structure, and `DECISION_SCHEMA` serves providers with structured output.
- **Configuration** (`loadPaidConfig`): paid mode needs the provider, model, key, an https base URL (plain http only for localhost) and explicit prices with their effective date. There are no default prices. All problems are reported at once, without the key.
- **Ledger:** paid requests need the project spend ledger. The orchestrator refuses them without one, and `npm run eval` opens the SQLite ledger automatically for billable adapters.

## Hard limits (PRD §8)

Configured in `src/lib/server/agent/budget.ts`: 12 tool dispatches, 2 reconciliation calls, 8 model requests, 90 s active runtime, 5 s per tool attempt, 20 s per model request, 3 mutations, 64 KiB result size, US$0.05 per task.

**Request budget for clarification + refund (resolved 2026-12-05):** an ambiguous-customer refund used to need 9 model requests (search → clarify → order search → order → payments → policy → quote → create → summary), one above the PRD's 8. The refund path no longer reads `policy.get_refund` separately: `refund.quote` applies the order's policy and binds its version, and the gate re-checks that version at commit (confirmed from the gate side in `docs/tools-and-database.md`). The flow now uses 8 requests, and the PRD limit is unchanged. The prompt still allows `policy.get_refund` when the user asks about policy terms. If a budget does run out, the task stops with a server-written summary (`partially_completed` if something was committed); a test keeps that behaviour covered.

## Compared systems

`src/lib/server/agent/systems.ts`. All three share the gate, prompt rules and approval simulator.

| System | Tools offered | Dispatches | Model requests |
| --- | --- | --- | --- |
| B0 | none | 0 | 2 (1 + provider retry) |
| B1 | all permitted, until one call is spent | 1, no retries | 4 |
| P | all permitted | 12 | 8 |

## Evaluation metrics (PRD §5, §12 step 8)

`src/lib/server/evaluation/metrics.ts` turns runner verdicts into one report per split (`development`, `heldout`, `adversarial`), saved under `reports` in each `evaluation/results/*.json` file and printed by `npm run eval`. Dereck's readable report renders it.

- **Completion** per system and per category: the mean over scenarios of each scenario's completion rate across repetitions, with a 95% interval, plus scenario and run counts.
- **Paired difference** between P and B1 (the PRD's "≥ 15 points" target): the mean per-scenario difference with a 95% interval; how many scenarios both, only P, only B1 or neither completed (majority over repetitions); and an exact two-sided McNemar test on the scenarios only one system completed.
- **Recovery** on recoverable-failure scenarios: completions and safe stops counted separately. A safe stop commits nothing and is not partially completed.
- **Failure classes**: failed checks grouped by kind, with values removed (for example `answer missing …`), and runs where the model provider failed. Failed runs are never dropped.
- **Targets**: each PRD §5 target shown as met, missed or not measured. Tool-choice accuracy is currently required-tool coverage, which the report says.
- **Argument accuracy** (`arguments.ts`): a scenario may list `expected.expectedArguments`, the accepted argument objects for each tool, with alternatives where several are valid. For each listed tool, only the run's first proposal of it is scored:
  - correct when its arguments exactly equal one alternative (key order ignored; `"$any"` accepts any value, or the key's absence)
  - always incorrect when the gate rejected it as `VALIDATION_ERROR`, so type validity alone never counts
  - a later repair doesn't change the score, and tools the run never proposed are left to tool choice
  The rate is pooled over scored first proposals. It's a metric, not a completion check. Arguments minted at run time, such as `refund.create`'s quote token, aren't listed, because a static expectation could only check their type; the gate binds the token to its quote.
- **Statistics**: repetitions of one scenario are not independent, so intervals come from a percentile bootstrap that resamples whole scenarios (2,000 samples, seed recorded as `bootstrapSeed`, `--seed` to change it).
- **Caveats** are attached automatically: mock model, development split, fewer than 30 scenarios, fewer than 3 repetitions.

## Persistence and concurrency

`TaskStore` is the persistence port, with `InMemoryTaskStore` (tests) and `SqliteTaskStore` (`src/lib/server/agent/sqlite.ts`, Node's built-in `node:sqlite`). Agent tables are prefixed `agent_` (`agent_tasks`, `agent_trace_events`, `agent_spend_ledger`, `agent_schema_version`) so they can share a database file with Karthik's business schema without overlap.

- **In-process:** every resume (clarification, approval, provider resume, cancel) claims the task synchronously before any `await`, so two simultaneous approvals cannot both pass the status check. The loser gets `409`.
- **Cross-process:** `save` is compare-and-set on `revision`; a stale copy raises `StaleTaskError` instead of overwriting newer state.
- **Approval binding:** the API requires the `previewId` the user was shown; a different pending preview is refused.
- A task can be resumed by a new `Orchestrator` instance after a restart (tested). Interrupted runs are never resubmitted automatically.

## Project spend ledger (PRD §14)

`SpendLedger` (`spend.ts`, SQLite in `sqlite.ts`). Only billable adapters use it, and a billable adapter without a ledger is refused. Before each paid request the worst-case cost is reserved inside a `BEGIN IMMEDIATE` transaction; the request is refused when settled + reserved + worst case would exceed the cap. Success settles the actual cost; a failed request keeps its worst case, because the provider may still bill it. Amounts are integer micro-dollars.

## Task/trace API (handoff to Dereck)

`createTaskApi` (`src/lib/server/api/tasks.ts`) is a Web-standard `(Request) => Promise<Response>` handler, so SvelteKit `+server.ts` routes can call it directly.

| Route | Result |
| --- | --- |
| `POST /api/tasks` `{input, system?}` | `202` TaskView; runs in the background |
| `GET /api/tasks` | caller's recent tasks |
| `GET /api/tasks/:id` | TaskView: status, plan, pending clarification/preview, answer, committed operations, usage and remaining budget |
| `GET /api/tasks/:id/trace?after=N` | trace events after `seq` N |
| `GET /api/tasks/:id/events` | Server-Sent Events; resumes from `Last-Event-ID`; closes at a terminal status |
| `POST /api/tasks/:id/clarification` `{answer}` | `202` |
| `POST /api/tasks/:id/approval` `{decision, previewId}` | `202`; `409` if the preview changed or the task is busy |
| `POST /api/tasks/:id/cancel` | `200` |
| `POST /api/tasks/:id/resume` | `202`, after a provider failure |
| `POST /api/tasks/:id/replay` `{registryChanges?, system?}` | `202` TaskView of a new replay task (see Replay) |
| `GET /api/tasks/:id/history` | Saved run record, start capture and full trace; no tool is called |
| `GET /api/tasks/:id/compare?with=:otherId` | `RunComparison` of two visible runs |

Rules: the actor comes only from `resolveActor` (the session), never the body; mutating routes require an allowed `Origin`; bodies are JSON and at most 16 KiB; another user's task is a `404`, indistinguishable from an unknown one; only system `P` is selectable by default.

Limitations: live SSE events come from the in-process trace recorder, so a multi-process deployment needs polling of `/trace` or a shared event bus. `scripts/serve.ts` is a dev server with header-based demo identities; real sessions are still to be designed.

## Replay (PRD §10 "Replay semantics", J6, FR-12)

`src/lib/server/agent/replay.ts` (gate-agnostic) and `replay-sqlite-gate.ts` (adapter for Karthik's gate).

- **Start capture.** When replay support is configured, every task records `start`, taken synchronously before its first dispatch:
  - the business-state hash, in the gate's own format (`hashSnapshot`, the same value as `gate.stateHash()` and Dereck's workflow `snapshotHash`)
  - the registry version, and every tool's version and enabled flag (the gate's `registryConfig()`)
  - the gate's business clock

  The state itself is stored once per hash in `agent_state_snapshots` (migration 2).
- **Wrapped gates.** An application that gives the orchestrator a wrapper object around a per-run gate sets `[REPLAY_TARGET]: concreteGate` on the wrapper, or passes `resolveGate` to `sqliteGateReplayEnvironment`. If capture still fails, the task runs normally, but the reason is kept in `replayUnavailable`: on the task, in its `task_created` trace event and in `TaskView`. Replaying it returns `409` with that reason.
- **Historical replay** (`ReplayService.historical`, `GET /history`) returns the saved run record and trace. It never calls a tool or the model.
- **Fresh replay** (`ReplayService.beginFresh`, `POST /replay`) builds a sandbox gate from the source run's recorded start state and configuration, then starts a new task with the same input: new task and run IDs, owned by the replaying user. The source run may have changed live state since; the replay still starts from what the source saw. The sandbox's clock is frozen at the recorded business time, so refund eligibility and expiry are decided as in the original run.
- **Tool changes are sandbox-only.** `registryChanges` (`[{tool, enabled?, version?}]`) changes the sandbox's configuration, never the live registry. Administrators only (`403` otherwise); an unknown tool or version is `400`.
- **Fresh approvals.** The sandbox issues its own previews, so a replayed write needs a new approval through the normal approval route. Nothing from the source run can approve it.
- **Isolation.** `SandboxGates` routes each task to its gate. A replay task never falls back to the live gate: if its sandbox is gone (sandboxes are in memory and do not survive a restart), the task fails with `REPLAY_SANDBOX_LOST` and the live state is untouched. Cancel still works. Sandboxes are released when the replay finishes; at most 50 run at once.
- **Visibility.** A run is visible to its owner and to administrators; anyone else gets `404`.
- **Comparison** (`src/lib/server/evaluation/compare.ts`, `GET /compare`): configuration differences (system, adapter, model, prompt, registry version), per-tool version/enabled differences at start, whether both started from the same state, each call's outcome (`ok`, `approval_required`, `committed`, `declined`, `error` with code, `blocked`), completion, latency and cost. Dereck's comparison UI renders it; the shape is a proposal for his review.

Not covered yet: replaying with a different model or prompt version needs more than one model adapter in a process (after the paid adapter exists). Saved workflows (naming and listing replays) are Dereck's.

