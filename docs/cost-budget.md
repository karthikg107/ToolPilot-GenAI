# Cost budget and assumptions

Owner: Ashok. Figures are planning assumptions, not provider quotes, until the paid provider is chosen.

## Formula

`cost = input_tokens × input_rate / 1e6 + output_tokens × output_rate / 1e6` (`src/lib/server/agent/model/pricing.ts`). Each run stores the adapter, model and pricing configuration with its effective date.

## Per-task controls

- Pre-flight check before every model request: `spent + estimate(input) + full output cap` must stay ≤ US$0.05.
- Input estimate is conservative (≈ 3 characters per token, including tool schemas). A paid adapter may replace it with a provider token counter.
- Local tools cost US$0; their time is still traced.

## Mock-mode reference (rates US$0.50 / US$2.00 per million, 2026-12-05)

Measured with `npm run eval` on 10 development scenarios with the rule-based mock (token counts are estimates, not provider usage):

| System | Mean est. cost / task | Max |
| --- | --- | --- |
| B0 | ≈ US$0.0003 | ≈ US$0.0004 |
| B1 | ≈ US$0.0015 | ≈ US$0.0016 |
| P | ≈ US$0.0052 | ≈ US$0.0104 |

Replace this table with measured paid-mode usage once the provider is configured.

## Paid-mode configuration

Rates are never defaulted in paid mode. Set `TOOLPILOT_INPUT_RATE_PER_M`, `TOOLPILOT_OUTPUT_RATE_PER_M` and `TOOLPILOT_PRICING_DATE` from the provider's price list. Every run records them with the adapter, model and sampling settings. Cost comes from the token usage the provider reports for each request; a reply without usage is rejected, and its worst-case reservation stays in the ledger.

## Project budget (PRD §14)

US$80 maximum: ≤ US$49.50 for the 990-run comparison ceiling, US$20 development/smoke, US$10.50 contingency. The project-level ledger (`SqliteSpendLedger`, cap from `TOOLPILOT_PROJECT_BUDGET_USD`) reserves each paid request's worst case before sending it and refuses the request when the remaining allowance cannot cover it. Failed requests keep their worst-case reservation. Unsettled reservations from a crashed process keep counting until cleared manually after checking the provider's usage dashboard.
