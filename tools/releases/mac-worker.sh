#!/bin/bash
# One launchd invocation per poll. No host socket or credentials inside the container.
set -euo pipefail
umask 077
cd "$HOME/.local/share/forge-builder"
export PATH="$PWD/node_modules/.bin:/opt/homebrew/opt/node@24/bin:/opt/homebrew/opt/rustup/bin:$HOME/.cargo/bin:/opt/homebrew/bin:/usr/local/bin:$HOME/.docker/bin:/usr/bin:/bin:/usr/sbin:/sbin"
export CARGO_TARGET_DIR="$PWD/target" GIT_TERMINAL_PROMPT=0
queue=/home/dev/.local/share/tendril-fleet/mac-build
request=$(docker exec tendril cat "$queue/request.json" 2>/dev/null) || exit 0
read -r id revision <<<"$(node -e '
  const {id,revision}=JSON.parse(process.argv[1]);
  if (!Number.isSafeInteger(id) || id<1 || !/^[0-9a-f]{40}$/.test(revision)) process.exit(1);
  console.log(id,revision)' "$request")"
job="$queue/$id"
docker exec tendril sh -c 'cd "$1" && ! test -e Forge.tgz && ! test -e status.json' sh "$job" || exit 0
status() {
  printf '%s' "$1" | docker exec -i tendril sh -ec 'cd "$1"; cat >status.tmp; mv status.tmp status.json' sh "$job"
}
work=$(mktemp -d "$PWD/job.XXXXXXXX")
trap 'rc=$?; if ((rc)); then status "{\"failed\":true}" || true; fi; rm -rf "$work"' EXIT
echo "$(date) Building $id $revision"
status '{"stage":"Check out development on Mac Studio"}'
# Never use a repository URL, branch, build command or source supplied by the container.
git clone --depth 1 --single-branch -b development https://github.com/RyanBeasley1994/Ivy-Tendril-V2.git "$work/source"
[[ $(git -C "$work/source" rev-parse HEAD) == "$revision" ]] || { echo "Branch moved"; exit 1; }
status '{"stage":"Build Forge and CLI on Mac Studio"}'
bash "$work/source/tools/releases/update.sh" package "$work/Forge.tgz"
status '{"stage":"Transfer Mac archive to provider"}'
docker exec -i tendril sh -ec 'cd "$1"; cat >archive.tmp; mv archive.tmp Forge.tgz' sh "$job" <"$work/Forge.tgz"
echo "$(date) Delivered $id"
