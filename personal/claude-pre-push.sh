#!/usr/bin/env bash
# Claude Code PreToolUse hook (personal layer): before an agent runs `git push`, run the checks-not-loosened
# guard on its change and the repo's own `check` script when it has one. Red blocks the push and tells the agent
# why (exit 2). Nothing is written to the repository, so it works in a team's repo from day one.
#
# ~/.claude/settings.json:
#   "hooks": { "PreToolUse": [ { "matcher": "Bash", "hooks": [ { "type": "command",
#       "command": "/path/to/quality-kit/personal/claude-pre-push.sh" } ] } ] }
set -uo pipefail
KIT="$(cd "$(dirname "$0")/.." && pwd)"
input="$(cat)"
command="$(printf '%s' "$input" | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{try{process.stdout.write(JSON.parse(s).tool_input?.command??"")}catch{}})')"
cwd="$(printf '%s' "$input" | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{try{process.stdout.write(JSON.parse(s).cwd??"")}catch{}})')"
# `git push`, `git -C dir push`, `/usr/bin/git push`; not `git stash push` or a commit message that says push.
[[ "$command" =~ (^|[[:space:]\;\&\|\(])([^[:space:]]*/)?git([[:space:]]+-(C|c)[[:space:]]+[^[:space:]]+|[[:space:]]+--?[a-z-]+(=[^[:space:]]+)?)*[[:space:]]+push([[:space:]]|$) ]] || exit 0
# A `cd dir && git push` pushes from dir, not from the session's folder.
if [[ "$command" =~ ^[[:space:]]*cd[[:space:]]+([^[:space:]\;\&]+)[[:space:]]*\&\& ]]; then cwd="${cwd:-.}/${BASH_REMATCH[1]}"; [[ "${BASH_REMATCH[1]}" = /* ]] && cwd="${BASH_REMATCH[1]}"; fi
cd "${cwd:-.}" 2>/dev/null || exit 0
git rev-parse --git-dir >/dev/null 2>&1 || exit 0

default="$(git symbolic-ref --quiet --short refs/remotes/origin/HEAD 2>/dev/null || echo origin/main)"
if ! out="$(node "$KIT/layers/common/quality/guard.mjs" --base "$default" 2>&1)"; then
  printf 'Push blocked by the quality guard (compared with %s):\n%s\n' "$default" "$out" >&2
  exit 2
fi
if [ -f package.json ] && node -e 'process.exit(require("./package.json").scripts?.check ? 0 : 1)' 2>/dev/null; then
  pm=npm; [ -f pnpm-lock.yaml ] && pm=pnpm; [ -f yarn.lock ] && pm=yarn
  if ! out="$($pm run -s check 2>&1)"; then
    printf 'Push blocked: `%s run check` is red. Fix the code, never loosen the check.\n%s\n' "$pm" "$(printf '%s' "$out" | tail -40)" >&2
    exit 2
  fi
fi
exit 0
