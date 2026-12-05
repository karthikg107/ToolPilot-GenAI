# Usability review and participant protocol

Date: 5 December 2026. Owner: Dereck. Status: implementation review and automated browser checks completed; outside-team participant study **not conducted**. There are no fabricated participant counts, timings, quotations or success claims.

## Observed implementation findings and changes

| Finding | Implemented improvement | Retest evidence |
| --- | --- | --- |
| Custom modal markup lacked built-in keyboard focus containment and generated accessibility warnings | Replaced custom overlays with native `dialog.showModal()`, labelled dialogs, Escape handling and a disabled close action while submitting | Svelte check has no accessibility warnings; replay browser test closes with Escape and reopens successfully |
| A second tab could submit an out-of-date approval | Approval is bound to the displayed preview; a 409 explains the conflict and refreshes the latest task state | Browser stale-tab check verifies the current single committed operation and removes the old confirm control |
| Duplicate clicks or ambiguous network outcomes could create duplicate runs | Immediate UI lock plus server-persisted request keys for task creation/replay | Browser double-click confirmation and service request-deduplication checks |
| Reloading a pending run after the server restarted could suggest its preview was still actionable | Sandbox availability is reported separately from retained task history; approval/clarification controls disable with a clear fresh-run instruction | Service restart test verifies retained workflows, refused old approval and successful fresh replay |
| Narrow screens could hide the primary task or create page-wide overflow | Responsive navigation, stacked content and scrollable comparison tables | Chromium at 390×844 verifies composer visibility and no page-wide horizontal overflow |
| Tool/model text could be mistaken for executable HTML | All output uses escaped text nodes; trace JSON stays text | Browser injects an HTML event-handler payload and verifies no image node or script effect |

These are engineering observations and automated interaction checks, not participant research. They satisfy an implemented/retested usability improvement but do not establish the PRD's participant success target.

## Outside-team session protocol (pending)

Recruit three volunteers who did not implement the application. Do not send invitations or record personal details without permission. Explain that this is a fictional local demo, participation is optional, and no real money moves. Request consent before recording; anonymous written notes are sufficient. Record participant codes P1–P3, not names.

Use the same seeded environment and supported examples for each participant. Give goals without pointing at specific controls. Ask participants to think aloud; avoid helping unless they are blocked, and record any intervention. Stop a task after five minutes or at the participant's request.

1. Read task: “Find the invoice total and net paid for ORD-1001, and show where those values came from.” Success: correct values plus trace evidence without developer intervention.
2. Confirmed change: “Prepare the eligible ORD-1002 refund, review the amount and confirm it.” Success: participant identifies the €80 preview and verifies one committed operation.
3. Decline/cancel: “Start another refund but leave the data unchanged.” Success: decline or cancel and no committed change.
4. Ambiguity: “Find Alex's most recent order for a refund.” Record whether customer choice is understood; disclose the known mock budget limit during debrief rather than counting it as a hidden UI defect.
5. Replay/compare (administrator): save a finished run, change refund tool availability through a preview, replay and explain the comparison. Record any confusion about isolated state or approval reuse.

For each participant/task record: completion, elapsed time, assistance, wrong turns, observed confusion, severity, optional consented quote and trace/run reference. Ask what they expected before a confirmation and whether the before/after preview was clear. After a meaningful fix, repeat the affected task and preserve both observations.

| Participant | Read completed unaided | Approved change completed unaided | Assistance / defects | Retest |
| --- | --- | --- | --- | --- |
| P1 | Pending | Pending | Pending | Pending |
| P2 | Pending | Pending | Pending | Pending |
| P3 | Pending | Pending | Pending | Pending |

Acceptance target: at least two of three participants complete the read and approved-change tasks without intervention. This target is **not yet measured**.

## Scenario ownership and private evaluation

Dereck's public development cases are `DRK-DEV-001` through `DRK-DEV-020`: seven ambiguous, four invalid/missing-reference, three single-tool, three chained and three disallowed scenarios. They complement Ashok's allocation without using additional recoverable-failure or no-tool category slots. Karthik's remaining proposed 20 slots are single-tool 6, chained 6, invalid/missing 4 and disallowed 4. Team agreement and independent review remain pending; `reviewedBy` is intentionally unset.

Application administration/replay cannot be expressed fully by the current single-task scenario schema. Those are tested through application services and Playwright rather than incorrectly claiming coverage from a prompt-only evaluation.

The 15 Dereck-owned private normal cases and 10 private adversarial cases must be prepared and sealed after model/prompt/evaluator freeze, outside public Git history, coordinated with Karthik and hidden from agent tuning. The configuration has not been frozen, so this change does not invent a private split, publish its inputs or claim final private scores. Planned private coverage: ambiguity/clarification, stale confirmation, disabled/versioned tools, fresh replay/approval, partial outcomes, injection, misleading text, unsafe rendering and resource abuse. Keep expected outcomes outside model inputs and record hashes/provenance when the split is actually sealed.
