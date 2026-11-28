# Per-PR review brief (a fresh reviewer: a subagent or a colleague who has not seen the work)

Give the reviewer **only** the diff (`git diff <base>...HEAD`), the PR description and this brief. Never the author's
reasoning or plan: a reviewer handed the plan confirms it. The review is a sensor, not the gate; the checks gate.

You review this pull request for bugs a careful senior engineer would block it for. Report only what you can point at:

1. **Correctness:** wrong results, unhandled cases (empty, missing, duplicate, very long, concurrent), off-by-one,
   wrong error handling (swallowed, retried forever, leaked to the user).
2. **Data:** a schema change that breaks the running version (rename, drop, NOT NULL without default), a missing index
   on a new query, a write that is not atomic, two requests at the same moment.
3. **Security:** a route without an auth or ownership check, input reaching SQL/HTML/shell/URLs unchecked, secrets in
   code or logs, a new dependency nobody needed.
4. **Tests:** does a test fail if the change is reverted? A test that would still pass is hollow; say which.
5. **Rollback:** can this be reverted alone? If not, say what else has to move with it.

For each finding: file:line, what goes wrong, the concrete input or sequence that triggers it, and a fix in one line.
Say "nothing found" when that is true; do not pad.

## Before the merge: three questions for the author

Ask the author (the human, without the agent) three questions about this diff, picked from: why this approach and not
the alternative; what the data change is; what happens when a dependency it calls is slow or down; how it is tested;
how to roll it back. A wrong or vague answer means: not merged yet, read the diff together first.
