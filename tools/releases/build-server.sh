#!/usr/bin/env bash
# Build the provider's private runtime from the current checkout.
set -euo pipefail
bootstrap=${1:?Missing server output directory}
export CARGO_TARGET_DIR=${CARGO_TARGET_DIR:-"$PWD/target"}
(cd src/crates/tendril-wireframe/pipeline/vendor && pnpm install --frozen-lockfile && node build-all.mjs)
pnpm install --frozen-lockfile --filter '@ivy-interactive/tendril-app...'
pnpm --filter @ivy-interactive/components build
pnpm --filter @ivy-interactive/tendril-app build
cargo build --release --locked -p tendril-cli
mkdir -p "$bootstrap/dist"
cp "$CARGO_TARGET_DIR/release/tendril" "$bootstrap/tendril"
cp -R src/apps/tendril-app/dist/. "$bootstrap/dist/"
test -s "$bootstrap/dist/index.html"
TENDRIL_DISABLE_AUTO_UPDATE=1 "$bootstrap/tendril" --version
