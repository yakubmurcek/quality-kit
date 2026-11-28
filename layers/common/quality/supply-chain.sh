#!/usr/bin/env bash
# Supply chain, on every push: the CI workflows (zizmor: every action pinned to a commit SHA, no injectable
# expressions, least permissions), known vulnerabilities in the lockfiles (osv-scanner) and secrets anywhere in
# the git history (gitleaks). Each tool is fetched at a pinned version and checked against its sha256 before it
# runs; nothing is installed by name at run time. Part of the quality kit (`qk init`).
set -euo pipefail
cd "$(dirname "$0")/.."
TOOLS=.tools
mkdir -p "$TOOLS"

fetch() {  # name url sha256 [member of a .tar.gz]
  local name=$1 url=$2 sum=$3 member=${4:-}
  [ -x "$TOOLS/$name" ] && echo "$sum  $TOOLS/$name.download" | sha256sum -c --status 2>/dev/null && return
  curl -fsSL --retry 3 -o "$TOOLS/$name.download" "$url"
  echo "$sum  $TOOLS/$name.download" | sha256sum -c --quiet || { echo "checksum mismatch for $name: not running it"; exit 1; }
  if [ -n "$member" ]; then tar -xzf "$TOOLS/$name.download" -C "$TOOLS" "$member"; else cp "$TOOLS/$name.download" "$TOOLS/$name"; fi
  chmod +x "$TOOLS/$name"
}

fetch osv-scanner https://github.com/google/osv-scanner/releases/download/v2.7.1/osv-scanner_linux_amd64 \
  fb7dab19a8bd9bbe5c3189f09d4b7ee1820c9553a23bac202648a56efd2f6ee8
fetch gitleaks https://github.com/gitleaks/gitleaks/releases/download/v8.30.1/gitleaks_8.30.1_linux_x64.tar.gz \
  551f6fc83ea457d62a0d98237cbad105af8d557003051f41f3e7ca7b3f2470eb gitleaks
fetch zizmor https://github.com/zizmorcore/zizmor/releases/download/v1.33.1/zizmor-x86_64-unknown-linux-gnu.tar.gz \
  3e6a301c7a820a2501915f5a9de8c0486da82bdec7965f068477538a98743d43 zizmor

printf '\n› CI workflows (zizmor, .github/zizmor.yml): actions pinned to a commit SHA, no injectable expressions\n'
"$TOOLS/zizmor" --offline --quiet --min-severity low --config .github/zizmor.yml .github/workflows

printf '\n› known vulnerabilities in the lockfiles (osv-scanner): none new (quality/osv-known.txt)\n'
locks=()
for f in pnpm-lock.yaml package-lock.json yarn.lock bun.lock; do [ -f "$f" ] && locks+=(--lockfile "$f"); done
# Exit code 1 only means "found some"; the ratchet decides. Other codes are the scanner failing.
code=0; "$TOOLS/osv-scanner" scan source --format json "${locks[@]}" > "$TOOLS/osv.json" || code=$?
[ "$code" -le 1 ] || { echo "osv-scanner failed (exit $code)"; exit "$code"; }
if [ -n "${RECORD:-}" ]; then node quality/osv-ratchet.mjs --write < "$TOOLS/osv.json"  # on install, or to shrink the list
else node quality/osv-ratchet.mjs < "$TOOLS/osv.json"; fi

printf '\n› secrets in the git history (gitleaks)\n'
"$TOOLS/gitleaks" git --no-banner --redact --log-level warn .

printf '\n✓ supply chain clean\n'
