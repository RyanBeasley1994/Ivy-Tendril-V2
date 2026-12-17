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
  bash tools/releases/build-server.sh "$bootstrap"
  touch "$bootstrap/ready"
fi
mkdir -p "$HOME/.local/bin"
if [[ ! -e "$HOME/.local/bin/tendril" ]]; then
  ln -sfn "$bootstrap/tendril" "$HOME/.local/bin/tendril"
fi
exec node "$repo/tools/releases/launcher.mjs" "$config"
