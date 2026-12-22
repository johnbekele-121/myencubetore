#!/usr/bin/env bash
# SessionStart: orient the agent. Prints branch, dirty files and which workspace units changed vs main.
set -uo pipefail
cd "${CLAUDE_PROJECT_DIR:-.}" 2>/dev/null || exit 0
git rev-parse --git-dir >/dev/null 2>&1 || { echo "Not a git repo yet."; exit 0; }
echo "branch: $(git branch --show-current 2>/dev/null)"
dirty="$(git status --porcelain | head -20)"
[ -n "$dirty" ] && { echo "uncommitted:"; echo "$dirty"; }
base="$(git merge-base HEAD origin/main 2>/dev/null || git rev-list --max-parents=0 HEAD 2>/dev/null | tail -1)"
if [ -n "$base" ]; then
  units="$( { git diff --name-only "$base"...HEAD; git diff --name-only; } 2>/dev/null \
    | awk -F/ '/^(apps|services|engines|packages)\//{print $1"/"$2; next} /^(infra|docs|tools|\.claude|\.github)\//{print $1}' | sort -u)"
  [ -n "$units" ] && { echo "changed units (run their CLAUDE.md check command):"; echo "$units" | sed 's/^/  /'; }
fi
exit 0
