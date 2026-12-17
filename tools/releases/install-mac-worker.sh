#!/bin/bash
set -euo pipefail
[[ $(uname -sm) == "Darwin arm64" ]]
dir="$HOME/.local/share/forge-builder"
label=dev.beasley.forge-builder
plist="$HOME/Library/LaunchAgents/$label.plist"
mkdir -p "$dir" "$HOME/Library/LaunchAgents"
install -m 700 "$(dirname "$0")/mac-worker.sh" "$dir/worker.sh"
cat >"$plist" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0"><dict>
<key>Label</key><string>$label</string>
<key>ProgramArguments</key><array><string>/bin/bash</string><string>$dir/worker.sh</string></array>
<key>StartInterval</key><integer>15</integer>
<key>RunAtLoad</key><true/>
<key>StandardOutPath</key><string>$dir/build.log</string>
<key>StandardErrorPath</key><string>$dir/build.log</string>
</dict></plist>
PLIST
plutil -lint "$plist"
launchctl bootout "gui/$UID/$label" 2>/dev/null || true
launchctl bootstrap "gui/$UID" "$plist"
