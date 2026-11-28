# Design note: <title>

<!-- Half a page, before building anything that touches the schema, auth, money, or takes over a day.
     Copy to docs/design-notes/YYYY-MM-DD-<topic>.md and link it from the PR. -->

- **Date, author:**
- **Problem:** what is wrong or missing today, for whom, with a number if there is one.
- **Options:** two or three, one line each with its main cost.
- **Pick and why:** the fact that decided it.
- **Data change:** tables, columns, indexes; expand → migrate → contract, so the old and the new app version both run
  against the database at every step. Never rename or drop in place.
- **Failure modes:** timeouts, retries, idempotency, partial failure, two requests at the same moment.
- **Rollout:** behind a flag? in which order do the PRs land, and can each deploy alone?
- **Rollback:** the revert or the flag, and what happens to data written meanwhile.
- **Observability:** the log line, the error report and the one alert that tell you it works in production.
