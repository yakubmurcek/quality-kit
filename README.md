# quality-kit

Checks that stop agent-written code from shipping when it is not good enough, and proof that each check works.

An AI agent writes code fast. When a check goes red, it is tempted to make the check quieter instead of fixing
the code: skip the test, add `// @ts-ignore`, raise a limit. This kit does three things:

1. **`qk init`** installs the checks a senior team runs (types, hollow tests, layout, accessibility, supply chain,
   checks not loosened) into a repository, one layer per pull request.
2. **`qk canaries`** plants a known-bad change for each check (a type error, a test that asserts nothing, a page
   that overflows on a phone, an Action not pinned to a commit) and records whether CI turned red. A check that
   stayed green is broken, and the report says so.
3. **`qk report`** draws one table: every concern, one column per repository, and for each cell which tool covers
   it and whether a canary proved it. It is built from files, so no model's opinion is in it.

Words used below: a **canary** is a planted bad change that a check must catch; a **ratchet** is a number (lint
findings, known vulnerabilities) that may go down but never up. A real report, two repos side by side:
[docs/proof-2026-11-28.md](docs/proof-2026-11-28.md).

The checks run in CI and in git, so they hold for any agent (Claude Code, Codex, Cursor) and for people. Only the
pre-push hook below is Claude Code's.

Needs Node 22+ and git. The `--remote` canaries also need the GitHub CLI (`gh`).

```sh
git clone https://github.com/yakubmurcek/quality-kit && cd quality-kit && npm ci
alias qk="node $PWD/bin/qk.mjs"
```

## Two layers

| Layer | Where it lives | Use it when |
|---|---|---|
| **Personal** | your machine only; nothing is written to the repository | day one in a team's repo, or a repo you cannot change |
| **Repo** | files in the repository and its CI | the team agrees, or the repo is yours |

### Personal layer (works in any repo without touching it)

- **Before every push**, `qk guard` (run it from the repo) compares your branch with `origin/main` and fails if the change deletes a
  test, skips or focuses one, adds a lint or type suppression, edits a check's config, or raises a ratchet,
  unless a commit message says `Quality-exception: <why>`.
- **Agent hook**: `personal/claude-pre-push.sh` runs that guard and the repo's `check` script whenever a Claude Code
  agent runs `git push`, and blocks the push with the reason. Add it to `~/.claude/settings.json` (the timeout,
  in seconds, must cover the repo's `check`; a hook that times out does not block):

  ```json
  { "hooks": { "PreToolUse": [ { "matcher": "Bash", "hooks": [
    { "type": "command", "command": "/path/to/quality-kit/personal/claude-pre-push.sh", "timeout": 900 } ] } ] } }
  ```
- **Review**: before you open a pull request, hand a fresh reviewer (a new agent session, or a colleague) only
  the diff and `layers/common/quality/review-briefs/per-pr.md`. Before you merge, answer the brief's three
  questions about the diff yourself, without the agent. If you cannot, read the diff again first.
- **Report**: `qk report team=../their-repo` shows what their repo already covers, read from its `package.json`
  and workflows, with no changes to it.

### Repo layer

```sh
qk init ../app --dry-run                 # what it would add; detects the stack (TypeScript, JavaScript, Python)
qk init ../app --layers guard            # one layer per branch and pull request
```

| Layer | Adds |
|---|---|
| `contract` | one `check` script in package.json (format check, lint, types, tests), built from the scripts the repo already has; the pre-push hook runs it |
| `guard` | `quality/guard.mjs` and a CI job: checks not loosened, ratchets only go down |
| `supply` | a CI job with zizmor (workflow audit, actions pinned to a commit), osv-scanner (a new known vulnerability fails; old ones are listed and may only shrink), gitleaks (secrets in the history); a 7-day install cooldown |
| `tests` | a Vitest setup file: a test that asserts nothing fails |
| `ui` | a Playwright spec on every public page, phone and desktop: nothing scrolls sideways, no text is cut off, no serious axe accessibility issue; pages are listed in `quality/pages.json` (an entry with `"signedIn": true` is visited after its `login` form, with a fake local user) |
| `docs` | a pull request template (why, risk, rollback, checks loosened), a design-note template, the review briefs |

Each layer also writes `quality/checks/<layer>.json` (which tool covers which concern) and
`quality/canaries/<layer>.json` (the bad change that must turn it red). Existing files are never overwritten
without `--force`.

## Prove it, then report it

```sh
qk canaries ../app                                   # local: each canary in a throwaway worktree
qk canaries ../app --remote --base main --json ../app/quality/canaries.result.json
qk report app=../app other=../other-repo > report.md
```

`--remote` pushes each canary as a draft pull request, waits for CI, records which jobs went red (a canary counts as caught only when the expected job failed and its log says
what the canary expects), and closes the pull request. Set `QK_PUSH_REMOTE` to push somewhere other than `origin` (for example an SSH URL, when your HTTPS
token may not change workflow files). Run it from the branch that carries the check: a canary against a check
that is not merged yet proves nothing.

## Limits today

- The supply-chain scanners are fetched for Linux x64 (CI runners); on a Mac, run that layer in CI only.
- The guard's own canaries are proven locally (`qk canaries <repo>`) until the guard is merged: its install PR
  carries a `Quality-exception:` line, so a remote canary stacked on it is accepted by design.

## What it does not judge

No tool can grade a design. The checks catch what a machine can count; the fresh reviewer and the three questions
are there for the rest.

## Develop

`npm run check` runs the types (`tsc` over JSDoc), the tests and a shell syntax check.

MIT licence.
