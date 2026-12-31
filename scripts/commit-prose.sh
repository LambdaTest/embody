#!/bin/sh
# Commits a patch of drafted prose on top of a sync, or fails when it touches anything but hand-written text.
# Usage: scripts/commit-prose.sh <patch>   (in a clean checkout of the sync branch; it does not push)
set -eu
fail() { echo "${GITHUB_ACTIONS:+::error::}$1" >&2; exit 1; }
if grep -q 'sk-ant-' "$1"; then fail "the drafted text holds an API key"; fi
git apply --index "$1"
python3 scripts/skills.py --sync
git add -A .claude/skills
other=$(git diff --cached --name-only | grep -vxE '(\.(agents|claude)/skills/embody(-browser)?/)?SKILL\.md|README\.md' || true)
[ -z "$other" ] || fail "the drafted text may not change: $(echo "$other" | tr '\n' ' ')"
git commit -q -m "Docs: when to use the new and changed tools" -m "Drafted by Claude from the synced tool definitions; review the wording."
node scripts/check-generated.mjs --base HEAD^
