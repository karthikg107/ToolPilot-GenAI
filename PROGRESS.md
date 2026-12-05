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
