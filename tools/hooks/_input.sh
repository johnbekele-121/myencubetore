#!/usr/bin/env bash
# Shared helper: read the Claude Code hook JSON from stdin and print tool_input.file_path.
# Uses jq when available, otherwise python3.
hook_file_path() {
  local json; json="$(cat)"
  if command -v jq >/dev/null 2>&1; then
    printf '%s' "$json" | jq -r '.tool_input.file_path // .tool_input.path // empty'
  else
    printf '%s' "$json" | python3 -c 'import json,sys; d=json.load(sys.stdin).get("tool_input",{}); print(d.get("file_path") or d.get("path") or "")'
  fi
}
