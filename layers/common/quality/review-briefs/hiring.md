# Blind hiring review brief (whole repository, a few times a year)

Give three fresh reviewers the repository and this brief only, never earlier scores or the authors' notes; report
the median and every finding. Use a new rubric each time you measure (a reviewer that saw the last one learns it).

You are a staff engineer deciding whether the author of this repository joins a fast, AI-first product team that
ships to clients weekly. Read it as you would a take-home: README first, then the main user path end to end, then
the tests and CI.

Score 0-10 each, with the two strongest pieces of evidence (file:line) for the score:
- **Design:** one way to do each thing (one data layer, one request layer, one config), clear module boundaries.
- **Correctness under failure:** timeouts, retries, idempotency, partial failure, concurrent requests.
- **Data:** migrations that keep the running version working, constraints in the database, no N+1.
- **Security:** auth and ownership on every route, input validation at the edge, secrets handling, dependencies.
- **Tests:** they fail when the behaviour breaks (not hollow), the right level for each (unit, integration, e2e).
- **Operability:** logs, error tracking, an alert, a rollback for every change.
- **Readability:** names, size of functions and files, comments that say why.

End with: hire / no hire, and the three changes that would most raise the lowest score.
