#!/usr/bin/env bash
# PreToolUse(Edit|Write|MultiEdit): block edits to generated code, env files and local-only data.
# Exit 2 = block; stderr is shown to the agent.
set -uo pipefail
source "$(dirname "$0")/_input.sh"
file="$(hook_file_path)"
[ -z "$file" ] && exit 0
root="${CLAUDE_PROJECT_DIR:-$(git rev-parse --show-toplevel 2>/dev/null || pwd)}"
rel="${file#"$root"/}"

case "$rel" in
  */gen/*|gen/*|engines/contracts-types/src/gen.rs)
    echo "Blocked: $rel is generated. Edit packages/contracts/schemas/*.json and run \`pnpm gen\` (see .claude/skills/contract-change)." >&2; exit 2 ;;
  .env|.env.*|*/.env|*/.env.*)
    [ "$(basename "$rel")" = ".env.example" ] && exit 0
    echo "Blocked: $rel holds secrets. Edit .env.example instead; never write real keys." >&2; exit 2 ;;
  prototype/local/*)
    echo "Blocked: prototype/local is a read-only UI reference with personal data. Read it, don't edit or copy its seed data." >&2; exit 2 ;;
esac
exit 0
