#!/usr/bin/env bash
# Applies the weekly overseer's patch and refuses it if it touches anything outside the desk's code and
# docs, or the paper-only guard and its test (a patch must never be able to change both the guard and
# the check that proves it). Also moves the PR description out of the tree.
#
#   overseer-apply.sh <patch>
set -euo pipefail

patch="$1"
git apply --check "$patch"
git apply "$patch"
if [ -f .overseer-pr.md ]; then mv .overseer-pr.md "$RUNNER_TEMP/pr.md"; fi
git add -A
changed=$(git diff --cached --name-only)
bad=$(echo "$changed" | grep -Ev '^(desk/(src|test|recipes|docs)/|desk/changelog/[^/]+\.json$|desk/README\.md$)' || true)
guard=$(echo "$changed" | grep -E '^desk/(src/core/guard\.ts|test/guard\.test\.ts)$' || true)
if [ -n "$bad$guard" ]; then
  echo "::error::The overseer changed files it may not touch:"
  printf '%s\n' $bad $guard
  exit 1
fi
