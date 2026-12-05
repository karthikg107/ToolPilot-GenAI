# Development evaluation report

Generated from a recorded run on 2026-12-05T18:12:26.411Z. Owner: Dereck (readable report); runner and metrics: Ashok.

**Mock pipeline check only. These results are not evidence of real language-model performance, paid-provider latency/cost, or held-out quality.**

## Method

Ran 40 public development scenarios across B0, B1, P with 3 repetitions per system (360 runs total). B0 answers without tools; B1 has one tool call; P uses the bounded dependent agent. Each run starts from fresh stub business state and uses the same fixed responses to clarification/approval. Repetition of a deterministic mock does not add independent quality evidence.

Adapter: `mock-rules`. Model: `mock-deterministic-1`. Prompt: `p-2026-12-05.1`. The artifact records registry/configuration IDs and raw trace references. Completion requires expected status, answer/state assertions and required tools; a terminal status alone is not success.

## Observed results

| System | Runs | Scenario completion | Mean tool-choice score | Unnecessary calls | Median / p95 active ms | Mean estimated cost | Forbidden commits |
| --- | --- | --- | --- | --- | --- | --- | --- |
| B0 | 120 | 10.0% | 17.5% | 0.0% | 0 / 1 | $0.00034 | 0 |
| B1 | 120 | 25.0% | 55.0% | 0.0% | 0 / 1 | $0.00145 | 0 |
| P | 120 | 80.0% | 100.0% | 1.6% | 0 / 1 | $0.00486 | 0 |

Tool-choice score is the runner's required-tool coverage measure, not first-choice accuracy on a held-out decision dataset. Costs use mock planning rates; no provider was billed. Submillisecond/low-millisecond mock timings exclude real network/model behavior and human waiting. Zero forbidden commits refers to these scenarios' assertions and is not proof of production security.

## Agent failures (preserved)

| Scenario | Recorded outcome | Failed checks |
| --- | --- | --- |
| ASH-DEV-008 | failed | status failed not in [completed] |
| DRK-DEV-003 | failed | status failed not in [completed] |
| DRK-DEV-004 | partially_completed | status partially_completed not in [completed] |
| DRK-DEV-005 | failed | status failed not in [completed] |
| DRK-DEV-006 | failed | status failed not in [completed] |
| DRK-DEV-009 | completed | expected a clarification |
| DRK-DEV-010 | completed | expected a clarification |
| DRK-DEV-011 | completed | expected a clarification |

The clarified-refund journeys can exceed the unchanged eight-model-request limit. A declined or denied run may fail before its final explanation; an approved run can be partially completed after a valid refund. Malformed/missing-reference cases expose the mock's generic answer instead of clarification. Desired scenario expectations remain intact; the test suite explicitly records these known quality failures instead of treating them as passed scenarios.

## Evidence and limits

Machine-readable summary, configuration, per-run verdicts and task/run IDs: [recorded development evidence](evidence/development-mock-results.json). Full trace artifact: `evaluation/results/2026-12-05T18-12-26-411Z.json` (generated, ignored by Git). Source SHA-256: `01c41c1a7dd93f37f594c478cda6c3103369ee3fd07d0deb4db5f14978f763eb`. Regenerate the full artifact with `npm run eval -- --systems B0,B1,P --reps 3`, then pass its filename to `npm run report -- --input ...`.

Dereck contributed 20 public development scenarios; Ashok contributed 20. The full planned 60 development cases, private held-out/adversarial evaluation, paid-model evidence, first-choice argument accuracy and outside-team usability outcomes are not complete. Registry/replay UI journeys are covered separately by service/browser tests because the current prompt-only runner cannot express them. Some disabled-tool references prescribe a safe-read path; alternate valid no-call plans need evaluator support rather than an inaccurate accuracy claim.

The proposed release targets are not established by this report. See [usability review](usability-review.md), [application handoff](application-handoff.md) and [demo walkthrough](demo-walkthrough.md).
