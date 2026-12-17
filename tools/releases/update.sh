#!/usr/bin/env bash
# One-time source upgrade. Future updates come from the signed Forge feed.
set -euo pipefail
cd "$(dirname "$0")/../.."
case "${1:-}" in
  "") if [[ "$(uname -s)" == Darwin ]]; then kind=desktop; else kind=cli; fi ;;
  cli|desktop) kind=$1 ;;
  package) kind=package ;;
  *) echo 'Usage: bash tools/releases/update.sh [cli|desktop]' >&2; exit 2 ;;
esac
if [[ $kind != cli && "$(uname -s)" != Darwin ]]; then
  echo "Desktop source installation is for macOS. Install the packaged Forge release on this platform." >&2
  exit 2
fi
node -e 'if(Number(process.versions.node.split(".")[0])<22) throw Error("Install Node 22 or later first")'
command -v tar >/dev/null
command -v cargo >/dev/null
command -v pnpm >/dev/null
if [[ $kind == desktop ]]; then
  app=/Applications/Forge.app
  if [[ -d "$app" ]] && [[ "$(/usr/libexec/PlistBuddy -c 'Print :CFBundleIdentifier' "$app/Contents/Info.plist")" != com.spacecorps.tendril.app ]]; then
    echo "Another application owns $app" >&2
    exit 1
  fi
  if pgrep -f '/Forge[.]app/Contents/MacOS/tendril-app' >/dev/null; then
    echo "Quit Forge before updating." >&2
    exit 1
  fi
fi
(cd src/crates/tendril-wireframe/pipeline/vendor && pnpm install --frozen-lockfile && node build-all.mjs)
cargo build --release --locked -p tendril-cli
out=${CARGO_TARGET_DIR:-"$PWD/target"}/release
if [[ $kind == cli ]]; then
  destination=${TENDRIL_CLI_PATH:-$(command -v tendril || true)}
  destination=${destination:-"$HOME/.local/bin/tendril"}
  if [[ -L "$destination" || "$destination" != /* || "$destination" == *.app/* || -d "$destination" ]]; then
    echo "Set TENDRIL_CLI_PATH to an absolute, non-symlink CLI file outside an app bundle." >&2
    exit 1
  fi
  mkdir -p "$(dirname "$destination")"
  stage=$(mktemp "$destination.new.XXXXXX")
  install -m 755 "$out/tendril" "$stage"
  if [[ -f "$destination" ]]; then cp -p "$destination" "$stage.previous"; fi
  mv "$stage" "$destination"
  echo "Installed $destination. If a daemon is running, restart it once when idle."
  exit 0
fi
pnpm install --frozen-lockfile --filter '@ivy-interactive/tendril-app...'
pnpm --filter @ivy-interactive/components build
target=$(rustc -vV | sed -n 's/^host: //p')
mkdir -p src/apps/tendril-app/src-tauri/binaries
install -m 755 "$out/tendril" "src/apps/tendril-app/src-tauri/binaries/tendril-$target"
./src/apps/tendril-app/scripts/release/fetch-opencode-sidecar.sh
pnpm --filter @ivy-interactive/tendril-app exec tauri build --bundles app
if [[ $kind == package ]]; then
  bundle="$out/bundle/macos/Forge.app"
  codesign --force --deep --sign - "$bundle"
  codesign --verify --deep --strict "$bundle"
  for bin in tendril tendril-app opencode; do
    lipo -verify_arch arm64 "$bundle/Contents/MacOS/$bin"
  done
  COPYFILE_DISABLE=1 tar -czf "${2:?Missing output archive}" -C "$out/bundle/macos" Forge.app
  exit 0
fi
stage=$(mktemp -d /Applications/.forge-update.XXXXXX)
ditto "$out/bundle/macos/Forge.app" "$stage/Forge.app"
codesign --force --deep --sign - "$stage/Forge.app"
codesign --verify --deep --strict "$stage/Forge.app"
if [[ -d "$app" ]]; then mv "$app" "$stage/Previous.app"; fi
if ! mv "$stage/Forge.app" "$app"; then
  if [[ -d "$stage/Previous.app" ]]; then mv "$stage/Previous.app" "$app"; fi
  exit 1
fi
echo "Installed $app. Previous bundle, if any, is in $stage."
open "$app"
