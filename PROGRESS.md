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
- Commits: [8ce48df](https://github.com/karthikg107/ToolPilot-GenAI/commit/8ce48df) (proposal), [a5cc452](https://github.com/karthikg107/ToolPilot-GenAI/commit/a5cc452) (agent foundation)

## 2026-12-05 — Ashok (Week 1, later)

**Work completed**
- Completed Ashok's 20 development scenarios (ASH-DEV-011…020): 3 no-tool, 4 chained (zero-refund net paid, quote-based refundable amount, policy-ineligible refund, administrator refund above the operator ceiling), 1 single-tool status lookup, 2 recoverable failures (two reads each retried once; third failure exceeding the per-task retry cap stops safely).
- Rule-based mock: added an order-status rule so single-tool status lookups stop after one read.

**Category allocation (needs team agreement)**
- Ashok's 20: chained 7, recoverable 4, no-tool 4, single-tool 3, disallowed 1, ambiguous 1.
- This uses all 4 development recoverable-failure and all 4 no-tool slots from PRD §11, leaving Karthik and Dereck 40 scenarios across single-tool 9, chained 9, ambiguous 7, invalid/missing arguments 8, disallowed 7.

**Experiments/results**
- `npm run eval` (mock, 1 rep, pipeline check only): P 19/20, B1 6/20, B0 4/20; 0 forbidden commits. ASH-DEV-008 still fails on the 8-request limit (open decision).
