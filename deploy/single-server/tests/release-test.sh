#!/usr/bin/env bash
# release.sh against a real Docker engine, with throwaway image names: a deploy
# tags what was running (not a build that never went live) as :previous, a rollback puts it back, a rollback with
# nothing to go back to changes nothing, and every step is logged with its
# commit and image IDs. CI runs it on every change.
set -euo pipefail
cd "$(dirname "$0")/.."
T="$(mktemp -d)"
export RELEASE_IMAGES="drilltest-api drilltest-web" RELEASE_LOG="$T/releases.log" REPO_ROOT="$(cd ../.. && pwd)"
source ./release.sh
fail() { echo "FAIL: $*"; exit 1; }
id() { docker image inspect -f '{{.Id}}' "$1" 2>/dev/null || echo none; }
images_away() { for i in drilltest-api drilltest-web; do docker rmi -f "$i:latest" "$i:previous" > /dev/null 2>&1 || true; done; }
containers_away() { docker rm -f drilltest-api-1 > /dev/null 2>&1 || true; }
# The one part of compose release.sh asks: which container is a service's.
dc() { [ "$1" = ps ] && docker ps -aq --filter "name=^drilltest-${!#}-1$"; return 0; }
trap 'containers_away; images_away; rm -rf "$T"' EXIT
containers_away; images_away
docker pull -q busybox:1.36 > /dev/null; docker pull -q alpine:3.20 > /dev/null
OLD="$(id busybox:1.36)"; NEW="$(id alpine:3.20)"

# 1. Nothing deployed yet: a rollback refuses and changes nothing.
docker tag busybox:1.36 drilltest-api:latest
if restore_previous_images 2>/dev/null; then fail "rolled back with no :previous image"; fi
[ "$(id drilltest-api:latest)" = "$OLD" ] || fail "a refused rollback changed :latest"

# 2. A deploy: what runs is kept as :previous, the build replaces :latest.
docker tag busybox:1.36 drilltest-web:latest
[ "$(save_previous_images | tr '\n' ' ')" = "drilltest-api drilltest-web " ] || fail "did not tag both images"
docker tag alpine:3.20 drilltest-api:latest; docker tag alpine:3.20 drilltest-web:latest
record_release deployed > /dev/null
grep -q "deployed commit=[0-9a-f]\{12\}" "$RELEASE_LOG" || fail "release not logged with its commit: $(cat "$RELEASE_LOG")"
grep -q "drilltest-api=$(echo "$NEW" | cut -c8-19)" "$RELEASE_LOG" || fail "image ID not logged"

# 3. A rollback: the previous images are running again, and it is logged.
restore_previous_images || fail "rollback refused"
[ "$(id drilltest-api:latest)" = "$OLD" ] && [ "$(id drilltest-web:latest)" = "$OLD" ] || fail "rollback did not restore the previous images"
record_release rolled-back > /dev/null
[ "$(wc -l < "$RELEASE_LOG")" = 2 ] || fail "expected two log lines"

# 4. A deploy built, then stopped at a gate: the old container still runs, and :latest is the rejected build. The next
# deploy keeps the RUNNING image as :previous, so a rollback never puts the rejected build live.
docker run -d --name drilltest-api-1 drilltest-api:latest sleep 300 > /dev/null
docker tag alpine:3.20 drilltest-api:latest
save_previous_images > /dev/null
[ "$(id drilltest-api:previous)" = "$OLD" ] || fail "the rejected build was kept as :previous, not the running image"
echo "PASS: deploy keeps what was running as :previous, even after a build that never went live, rollback restores it, refuses with nothing to restore, every step logged"
