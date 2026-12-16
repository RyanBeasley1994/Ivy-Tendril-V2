#!/usr/bin/env bash
# Compose command override for coding-env's tendril service.
set -euo pipefail
settings="$HOME/.config/coding-env/environment"
if [[ -r "$settings" ]]; then source "$settings"; fi
repo=${TENDRIL_REPO:-/workspace/Ivy-Tendril-V2}
config="$HOME/.config/tendril-release/provider.json"
bootstrap="$HOME/.local/share/tendril-bootstrap"
export CARGO_TARGET_DIR="$HOME/.cache/tendril-fleet-target"
if [[ ! -f "$bootstrap/ready" ]]; then
  cd "$repo"
  (cd src/crates/tendril-wireframe/pipeline/vendor && pnpm install --frozen-lockfile && node build-all.mjs)
  pnpm install --frozen-lockfile --filter '@ivy-interactive/tendril-app...'
  pnpm --filter @ivy-interactive/components build
  pnpm --filter @ivy-interactive/tendril-app build
  cargo build --release --locked -p tendril-cli
  mkdir -p "$bootstrap/dist"
  cp "$CARGO_TARGET_DIR/release/tendril" "$bootstrap/tendril"
  cp -R src/apps/tendril-app/dist/. "$bootstrap/dist/"
  touch "$bootstrap/ready"
fi
mkdir -p "$HOME/.local/bin"
if [[ ! -e "$HOME/.local/bin/tendril" ]]; then
  ln -sfn "$bootstrap/tendril" "$HOME/.local/bin/tendril"
fi
exec node "$repo/tools/releases/launcher.mjs" "$config"
