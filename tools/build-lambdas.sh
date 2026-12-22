#!/usr/bin/env bash
# Build every Lambda artifact that infra/lib/config.ts ASSETS points at (arm64).
set -euo pipefail
cd "$(dirname "$0")/.."

echo "› rust engine (cargo-lambda, arm64)"
if command -v cargo-lambda >/dev/null; then
  cargo lambda build -p engine-lambda --release --arm64 --lambda-dir target/lambda
else
  echo "  cargo-lambda missing: pip install cargo-lambda  (or brew install cargo-lambda/tap/cargo-lambda)"; exit 1
fi

echo "› ts services (api, chat)"
pnpm --filter @mye/api --filter @mye/chat build

echo "› python services (profile, agents) → .build/ with manylinux arm64 wheels"
for svc in profile agents; do
  dir="services/$svc"; out="$dir/.build"
  [ -f "$dir/pyproject.toml" ] || { echo "  skip $svc (not scaffolded)"; continue; }
  rm -rf "$out" && mkdir -p "$out"
  uv export --package "mye-$svc" --no-dev --no-hashes --frozen -o "$out/requirements.txt"
  uv pip install --target "$out" --python-platform aarch64-manylinux2014 --python-version 3.13 -r "$out/requirements.txt"
  cp -R "$dir/src/"* "$out/"
  [ -d "$dir/personas" ] && cp -R "$dir/personas" "$out/personas"
  [ -f "$dir/routing.yaml" ] && cp "$dir/routing.yaml" "$out/"
done
echo "✓ lambda artifacts built"
