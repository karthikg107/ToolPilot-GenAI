# ToolPilot demo walkthrough

Use Node 22.17+, `npm install`, then `npm run dev`. Open the printed local URL. No API key is required. The role selector switches between two fictional local identities with separate histories. All money and customer records are simulated.

## Read and inspect (J1)

1. Choose **Understand an order**, then **Start task**.
2. Verify invoice €120, captured €120, refunded €20, net paid €100 for ORD-1001.
3. Expand **Tool selected** and **Tool result** in the execution trace. Inspect arguments, reason, returned amounts, duration and invocation ID.
4. Refresh the browser. The retained task and trace should return. Open it again from **Run history**.

## Preview and approve or decline (J2)

1. Start **Prepare a refund** (ORD-1002).
2. Inspect the €80 preview, target record, before/after state and permission. Committed changes must still be zero.
3. Choose **Confirm change**. Verify exactly one operation and one committed change. Choose Prepare rollback to open a separate reversal task. Review its before/after preview and confirm or decline; the original operation and trace remain saved.
4. Start a fresh refund task and choose **Decline change**. Verify no mutation.
5. To demonstrate conflict handling, open a pending task in two tabs, approve in one, then submit the stale preview in the other. The stale tab should explain the conflict and refresh to the retained outcome.

## Clarify or cancel (J3)

1. Choose **Clarify a customer**.
2. Verify both Alex records are distinguishable before any mutation.
3. Cancel to leave all business state unchanged, or select a customer and continue.
4. Explain the current agent limitation honestly: clarification plus a refund/final summary can exceed the eight-model-request cap. If a valid refund already committed, the result must say **Partially completed**, never pretend nothing happened.

## Save, change availability, replay and compare (J6)

1. Switch the local identity to **Administrator**. Create and confirm an ORD-1002 refund in that identity's own history.
2. Save the finished run as **Refund eligibility review**.
3. Open **Tool registry**, run `refund.create` fixtures, preview disabling it, then confirm. The fixture test is isolated and does not approve any write.
4. Replay the saved workflow. Review the replay dialog. The run uses the captured starting fixture and current registry; it must not commit the disabled action.
5. Open **Compare runs**, selecting the saved original and replay. Inspect the different registry revision, call count, outcome and traces.
6. Re-enable `refund.create` using a fresh registry preview. Replay again and verify a fresh €80 approval is required.
7. To compare versions, choose refund.create 1.1.0 in the registry, preview and confirm the version change, then replay with a fresh approval. Restore 1.0.0 through a new preview afterward. Do not present them as completed.

## Reproduce checks

```bash
npm run verify
npx playwright install chromium   # once, if the browser is not already installed
npm run test:e2e
npm run build
npm run eval -- --systems B0,B1,P --reps 3
npm run report -- --input evaluation/results/<generated-file>.json
```

Evaluation is a development pipeline check with a deterministic mock. The generated report discloses failed scenarios, simulated costs and missing private/paid-model evidence.
