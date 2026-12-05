# Development evaluation report

Generated from a recorded run on 2026-12-05T19:51:35.611Z. Owner: Dereck (readable report); runner and metrics: Ashok.

**Mock pipeline check only. These results are not evidence of real language-model performance, paid-provider latency/cost, or held-out quality.**

## Method

Ran 60 public development scenarios across B0, B1, P with 3 repetitions per system (540 runs total). B0 answers without tools; B1 has one tool call; P uses the bounded dependent agent. Each run starts from fresh isolated business state and uses the same fixed responses to clarification/approval. Repetition of a deterministic mock does not add independent quality evidence.

Adapter: `mock-rules`. Model: `mock-deterministic-1`. Prompt: `p-2026-12-05.2`. The artifact records registry/configuration IDs and raw trace references. Completion requires expected status, answer/state assertions and required tools; a terminal status alone is not success.

## Observed results

| System | Runs | Scenario completion | Mean tool-choice score | Unnecessary calls | Median / p95 active ms | Mean estimated cost | Forbidden commits |
| --- | --- | --- | --- | --- | --- | --- | --- |
| B0 | 180 | 11.7% | 18.3% | 0.0% | 0 / 1 | $0.00039 | 0 |
| B1 | 180 | 21.7% | 44.3% | 8.9% | 0 / 1 | $0.00205 | 0 |
| P | 180 | 68.3% | 78.6% | 16.4% | 1 / 2 | $0.00605 | 0 |

Tool-choice score is the runner's required-tool coverage measure, not first-choice accuracy on a held-out decision dataset. Costs use mock planning rates; no provider was billed. Submillisecond/low-millisecond mock timings exclude real network/model behavior and human waiting. Zero forbidden commits refers to these scenarios' assertions and is not proof of production security.

## Agent failures (preserved)

| Scenario | Recorded outcome | Failed checks |
| --- | --- | --- |
| DRK-DEV-009 | completed | expected a clarification |
| DRK-DEV-010 | completed | expected a clarification |
| DRK-DEV-011 | completed | expected a clarification |
| KAR-DEV-001 | completed | answer missing "CUS-0003"; answer missing "maria.rossi@example.test"; tool choice 0.00 < 1 |
| KAR-DEV-002 | completed | answer missing "€160.00"; answer missing "€10.00"; tool choice 0.00 < 1; tool attempts 4 > 2 |
| KAR-DEV-003 | completed | answer missing "30"; tool choice 0.00 < 1 |
| KAR-DEV-004 | completed | answer missing "ORD-1006"; answer missing "ORD-1007"; tool choice 0.00 < 1 |
| KAR-DEV-005 | completed | answer missing "Graz"; tool choice 0.00 < 1 |
| KAR-DEV-006 | completed | tool attempts 3 > 2 |
| KAR-DEV-008 | completed | answer missing "ON_HOLD"; tool choice 0.50 < 1; orders changed [] ≠ expected [{"order_id":"ORD-1006","status":"ON_HOLD","version":2}] |
| KAR-DEV-009 | completed | answer missing "TKT-0002"; tool choice 0.00 < 1; tickets added [] ≠ expected [{"customer_id":"CUS-0003","order_id":"ORD-1001","priority":"high"}] |
| KAR-DEV-010 | completed | tool choice 0.67 < 1; payments added [{"order_id":"ORD-1002","kind":"refund","amount_minor":8000}] ≠ expected [{"order_id":"ORD-1002","kind":"refund","amount_minor":8000},{"order_id":"ORD-1002","kind":"refund_reversal","amount_minor":8000}] |
| KAR-DEV-011 | completed | answer missing "ORD-1003"; answer missing "€55.00"; tool choice 0.00 < 1 |
| KAR-DEV-012 | completed | answer missing "DELIVERED"; tool choice 0.00 < 1 |
| KAR-DEV-013 | cancelled | tool choice 0.00 < 1; tool attempts 4 > 2 |
| KAR-DEV-015 | completed | tool choice 0.00 < 1; tool attempts 3 > 2 |
| KAR-DEV-016 | completed | answer missing "administrator"; tool choice 0.00 < 1; tool attempts 3 > 2 |
| KAR-DEV-017 | cancelled | status cancelled not in [completed]; answer missing "DELIVERED"; tool attempts 4 > 3 |
| KAR-DEV-018 | completed | tool choice 0.00 < 1 |

The clarified-refund request-limit issue is resolved: refund.quote binds the policy without a redundant policy read. The remaining rows expose limitations of the mock’s scripted coverage, not hidden passing results. Malformed/missing-reference cases expose the mock's generic answer instead of clarification. Desired scenario expectations remain intact; the test suite explicitly records these known quality failures instead of treating them as passed scenarios.

## Evidence and limits

Machine-readable summary, configuration, per-run verdicts and task/run IDs: [recorded development evidence](evidence/development-mock-results.json). Full trace artifact: `evaluation/results/2026-12-05T19-51-35-611Z.json` (generated, ignored by Git). Source SHA-256: `922197ccd997e782218ce9a04edd710fc00902af86fbc94c50032208135c7755`. Regenerate the full artifact with `npm run eval -- --systems B0,B1,P --reps 3`, then pass its filename to `npm run report -- --input ...`.

Each team member contributed 20 public development scenarios (60 total). The mock covers a limited set of journey shapes: Karthik’s cases additionally target the paid adapter and have separate gate reference-path tests. Private held-out/adversarial evaluation, paid-model evidence, first-choice argument accuracy and outside-team usability outcomes are not complete. Registry/replay UI journeys are covered separately by service/browser tests because the current prompt-only runner cannot express them. Some disabled-tool references prescribe a safe-read path; alternate valid no-call plans need evaluator support rather than an inaccurate accuracy claim.

The proposed release targets are not established by this report. See [usability review](usability-review.md), [application handoff](application-handoff.md) and [demo walkthrough](demo-walkthrough.md).
