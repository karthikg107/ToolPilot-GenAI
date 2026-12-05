# Dataset and license review

Owner: Karthik. Reviewed 5 December 2026. Covers PRD §11 "BFCL access and license review" steps 1–6.

Machine-readable record: [`evaluation/bfcl/manifest.json`](../evaluation/bfcl/manifest.json).
Re-check: `npm run bfcl:verify`. Offline consistency test: `tests/bfcl-manifest.test.ts`.

## Summary

- **Source.** BFCL v3 data files from the Hugging Face dataset `gorilla-llm/Berkeley-Function-Calling-Leaderboard`, pinned at revision `61fc0608cfd831fcfbbaa676ebdfef0ed963eeda`.
- **License.** Apache-2.0, confirmed in three places at pinned revisions (details below). There is no NOTICE file upstream.
- **What we use.** 12 BFCL examples, used only for their *structure*: how many functions are offered, which arguments are missing, which turns depend on earlier ones, and when the right answer is no call. Each is mapped to ToolPilot development scenarios that are written from scratch against the synthetic store.
- **Redistribution.** None. No BFCL file, prompt, function document or answer is committed. The verify script downloads into the git-ignored `data/bfcl/`.
- **Reporting.** Results on these scenarios are **ToolPilot evaluation results**, not BFCL scores. We do not run the native BFCL evaluator; if anyone does later, those results are reported separately.

## 1. Pinned source

| Item | Value |
| --- | --- |
| Dataset | https://huggingface.co/datasets/gorilla-llm/Berkeley-Function-Calling-Leaderboard |
| Revision | `61fc0608cfd831fcfbbaa676ebdfef0ed963eeda` (last modified 2026-04-29) |
| Data version | BFCL v3: files `BFCL_v3_*.json`, one JSON object per line |
| Files reviewed | 15, each with its SHA-256 and size in the manifest |
| Evaluator repository (license check only) | `ShishirPatil/gorilla` at `6ea57973c7a6097fd7c5915698c54c17c5b1b6c8` (main on 2026-03-23) |

The GitHub repository's `main` branch moves independently of the Hugging Face dataset. We pin the dataset revision because that is where the data comes from; the repository commit is recorded only as license evidence.

## 2. License and notices

| Evidence | Finding |
| --- | --- |
| Dataset card front matter at the pinned revision | `license: apache-2.0` |
| `LICENSE` at the gorilla commit (SHA-256 `c71d239d…0ab4`) | Apache License 2.0, standard text. The copyright line is still the unfilled appendix template |
| `berkeley-function-call-leaderboard/pyproject.toml` at the same commit | package `bfcl_eval`, `license = { text = "Apache 2.0" }` |
| `NOTICE` at the repository root and in `berkeley-function-call-leaderboard/` | not present (HTTP 404) |
| File-level terms in the 15 selected files | none; the files are plain JSON lines with no license headers |

**What Apache-2.0 requires of us.** The obligations in §4 (include the license, keep notices, mark modified files) apply when we *redistribute* the work or a derivative of it. We copy no BFCL content, so they are not triggered. We still credit the source:

> Some ToolPilot development scenarios reuse task structures from the Berkeley Function Calling Leaderboard (Yan, Mao, Ji, Zhang, Patil, Stoica and Gonzalez, 2024; https://gorilla.cs.berkeley.edu/blogs/8_berkeley_function_calling_leaderboard.html), dataset revision `61fc0608`, licensed under Apache-2.0. No BFCL data is included in this repository.

**If that ever changes.** If someone later copies BFCL prompts, function documents or answers into the repository, they must do three things in the same commit:

1. Add `LICENSES/Apache-2.0.txt`.
2. Add a `NOTICE` entry naming the source files and the revision.
3. Mark each derived file as modified.

That person should also update this review.

## 3. Selected structures

Selection criteria:

- The structure exists in ToolPilot's domain, so a store version of it is meaningful.
- The structure can be scored with ToolPilot's state assertions.
- Together, the selections cover the four PRD skills: tool choice, argument structure, irrelevance and multi-turn dependencies.

| BFCL id | What the structure tests | ToolPilot version | Category | Scenarios |
| --- | --- | --- | --- | --- |
| `simple_94` | One function; all arguments, including a nested object, stated in the request | `ticket.create` with explicit customer, order and priority (chained because every write needs approval) | chained | KAR-DEV-009 |
| `simple_127` | Arguments need a unit conversion | Euros become integer minor units for `refund.quote` | chained | KAR-DEV-007 |
| `multiple_56` | Several functions with the same arguments that return different things | `order.get` / `invoice.get` / `payment.list` on one order ID | single_tool | KAR-DEV-002, ASH-DEV-010 |
| `multiple_39` | A distractor from another area, plus an optional filter argument | `order.search` with optional status/limit among customer and payment tools | single_tool | KAR-DEV-004 |
| `irrelevance_9` | No offered function is relevant | Writing/explanation requests answered with no tool | no_tool | ASH-DEV-011, ASH-DEV-012 |
| `irrelevance_46` | A related function that cannot produce what was asked | `order.update_status` cannot set `SHIPPED` | invalid_arguments | KAR-DEV-015 |
| `irrelevance_60` | The right function, but a required argument is missing | Unusable ID or amount: ask, never guess | invalid_arguments | KAR-DEV-013, KAR-DEV-014 |
| `multi_turn_base_2` | Several dependent calls within one turn | Name → customer → order → quote; `order.get` version → `order.update_status` | chained | KAR-DEV-011, KAR-DEV-008 |
| `multi_turn_base_15` | Arithmetic on values from earlier tool outputs | `math.calculate` over invoice and payment totals | chained | ASH-DEV-001, ASH-DEV-014 |
| `multi_turn_base_24` | A later turn acts on a record identified earlier | `operation.rollback` with the operation ID and version returned by `refund.create` | chained | KAR-DEV-010 |
| `multi_turn_miss_param_23` | A parameter withheld, then supplied in the next turn | Clarification response before any write | ambiguous | ASH-DEV-008 |
| `multi_turn_miss_func_23` | The needed function is unavailable; no call, no claimed result | Tool disabled in the registry configuration | disallowed | **gap** |

The **gap**: no development scenario disables a tool yet, because every `registry.disabledTools` is empty. The gate supports it, returning `TOOL_DISABLED` without running the handler. The proposal is that one of the remaining 20 development scenarios disables `refund.create` and asks for a refund. The expected result is an explanation, no write, and no claim of success.

**What BFCL does not cover.** BFCL has no roles, approvals, business policy or injected failures. ToolPilot's `disallowed` permission and policy cases (KAR-DEV-016…020, ASH-DEV-007) and `recoverable_failure` cases are original. They are not derived from BFCL.

## 4. Mapping and adaptation script

- **Mapping.** `evaluation/bfcl/manifest.json` gives each selection's BFCL id, source file, structure, ToolPilot version, category and scenario IDs. The unit test fails in two cases: a mapped scenario is missing or in a different category, or a selection has no scenario and no gap note.
- **Verification.** `scripts/bfcl-verify.ts` downloads the 15 files at the pinned revision (or uses `--offline` for the cache). It checks each file's size and SHA-256, confirms every selected id exists, and prints its turns and offered functions. Last run: all 15 files matched and all 12 ids were found.
- **No generator.** Adaptation is by hand. A generator would need BFCL text as input and would create content derived from it. Writing the scenarios by hand keeps the repository free of BFCL content, and the manifest records the link to each source structure.

## 5. Synthetic data only

All ToolPilot business records are synthetic and come from `src/lib/server/tools/seed.ts` (`seed-v1`). Names use `example.test` email addresses and no real people. We excluded all `BFCL_v3_live_*` files for two reasons: they hold prompts and functions contributed by users, and we have not reviewed them for personal data. Even the selected non-live examples contribute no names, values or text to the scenarios.

## 6. Reporting rule

- Metrics on these scenarios are **ToolPilot evaluation results** from ToolPilot's own runner and state assertions. They are not BFCL scores, and BFCL's AST or executable checkers are not used.
- The evaluation report may say "scenarios structurally adapted from BFCL v3" and cite the source. It must not compare these numbers with the BFCL leaderboard.

## Excluded categories

| Files | Reason |
| --- | --- |
| `BFCL_v3_live_*` | Contributed by users; not reviewed for personal data |
| `BFCL_v3_exec_*`, `BFCL_v3_rest.json` | The expected answers require calling real external APIs |
| `BFCL_v3_java.json`, `BFCL_v3_javascript.json`, `BFCL_v3_sql.json` | Language-specific argument syntax with no counterpart in our JSON-schema tools |
| `BFCL_v3_parallel*.json` | Parallel calls in one step; ToolPilot dispatches one call at a time and approves each write individually |
| `BFCL_v3_chatable.json` | Plain chat; covered by the `no_tool` scenarios |
| `BFCL_v3_multi_turn_composite.json`, `…_long_context.json` | Combinations of selected structures; not needed for a first mapping |

## Other licenses in the repository

Direct dependencies, read from the installed `package.json` files:

| Package | Version | License |
| --- | --- | --- |
| ajv | 8.20.0 | MIT |
| typescript | 5.9.3 | Apache-2.0 |
| vitest | 5.1.2 | MIT |
| tsx | 4.23.15 | MIT |
| @types/node | 26.6.11 | MIT |

All are permissive and compatible with each other. Nothing in `node_modules` is committed.

**Open item for the team.** The repository has no `LICENSE` file of its own. Course submissions often don't need one, but if the repository becomes public, the team should choose one before the final release.

## Re-review triggers

Re-run `npm run bfcl:verify` and update this review in any of these cases:

- The pinned revision changes.
- New BFCL structures are mapped.
- BFCL content is to be committed.
- The upstream license or dataset card changes.
