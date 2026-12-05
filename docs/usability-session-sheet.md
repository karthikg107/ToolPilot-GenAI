# Usability session sheet

Use one sheet per actual outside-team participant. Do not enter names, emails or invented observations. Obtain consent before collecting notes. See usability-review.md for the full protocol.

- Anonymous participant code (P1, P2, P3):
- Actual observation date/time:
- Outside the implementation team:
- Consent obtained:
- Read task run UUID / elapsed seconds / completed / assistance required:
- Approved-change task run UUID / elapsed seconds / completed / assistance required:
- Observed confusion, wrong turns or defects:
- Improvement implemented, if needed:
- Actual retest date, task and outcome:

Record observations privately in data/usability/observations.json using the StudyObservation shape in src/lib/server/evaluation/usability.ts. Begin with the empty docs/usability-observations.template.json; no participant result is prefilled. Generate a readable report with `npm run usability:report -- --input data/usability/observations.json`. Automated tests do not count as participant sessions.
