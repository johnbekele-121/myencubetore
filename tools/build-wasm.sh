#!/usr/bin/env bash
# Build engine-wasm and emit wasm-bindgen glue for Node and the browser.
# Idempotent. Uses the rustup toolchain (pinned by rust-toolchain.toml) because
# Homebrew rustc has no wasm32 std.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
export PATH="$HOME/.cargo/bin:$PATH"
OUT="$ROOT/packages/engine/wasm"
cd "$ROOT"

want="$(awk '/^name = "wasm-bindgen"$/{getline; gsub(/[^0-9.]/,"",$0); print; exit}' Cargo.lock)"
[ -n "$want" ] || { echo "build-wasm: cannot find wasm-bindgen version in Cargo.lock" >&2; exit 1; }

if ! command -v rustup >/dev/null; then
  echo "build-wasm: rustup not found. Install from https://rustup.rs" >&2; exit 1
fi
if ! rustup target list --installed | grep -qx wasm32-unknown-unknown; then
  echo "build-wasm: wasm32 target missing. Run: rustup target add wasm32-unknown-unknown" >&2; exit 1
fi
have="$(command -v wasm-bindgen >/dev/null && wasm-bindgen --version | awk '{print $2}' || true)"
if [ "$have" != "$want" ]; then
  echo "build-wasm: wasm-bindgen CLI $want required (found: ${have:-none}). Run:" >&2
  echo "  cargo install wasm-bindgen-cli --version $want --locked" >&2
  exit 1
fi

cargo build -p engine-wasm --target wasm32-unknown-unknown --release --locked
WASM="target/wasm32-unknown-unknown/release/engine_wasm.wasm"

rm -rf "$OUT"
wasm-bindgen --target nodejs --out-dir "$OUT/node" "$WASM"
wasm-bindgen --target web --out-dir "$OUT/web" "$WASM"
# wasm-bindgen's nodejs target emits CommonJS; mark the dir so it loads under "type": "module".
echo '{"type":"commonjs"}' > "$OUT/node/package.json"

if command -v wasm-opt >/dev/null; then
  for f in "$OUT"/node/*_bg.wasm "$OUT"/web/*_bg.wasm; do wasm-opt -Oz -o "$f.opt" "$f" && mv "$f.opt" "$f"; done
fi
ls -l "$OUT"/node/*_bg.wasm "$OUT"/web/*_bg.wasm
