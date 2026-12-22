#!/usr/bin/env bash
# PostToolUse(Edit|Write|MultiEdit): format the touched file with the right tool. Never fails the edit.
set -uo pipefail
source "$(dirname "$0")/_input.sh"
file="$(hook_file_path)"
[ -z "$file" ] || [ ! -f "$file" ] && exit 0
root="${CLAUDE_PROJECT_DIR:-$(git rev-parse --show-toplevel 2>/dev/null || pwd)}"
cd "$root" || exit 0

case "$file" in
  *.ts|*.tsx|*.mts|*.js|*.mjs|*.json|*.md|*.css|*.yml|*.yaml)
    [ -x node_modules/.bin/prettier ] && node_modules/.bin/prettier --write --log-level warn "$file" ;;
  *.rs)
    command -v rustfmt >/dev/null && rustfmt --edition 2021 "$file" ;;
  *.py)
    if command -v uv >/dev/null; then uv run --quiet ruff format "$file" && uv run --quiet ruff check --fix --quiet "$file"
    elif command -v ruff >/dev/null; then ruff format "$file"; fi ;;
esac
exit 0
