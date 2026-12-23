#!/usr/bin/env bash
# The checks deploy.sh makes before it changes anything (release.sh), against
# a stand-in GitHub: CI green / red / still running / unreadable; a backup
# folder only root can read; and the container logs saved before a deploy.
# CI runs it on every change.
set -euo pipefail
cd "$(dirname "$0")/.."
T="$(mktemp -d)"
PORT="${GATE_TEST_PORT:-18765}"
trap 'kill "$SRV" 2>/dev/null || true; chmod -R u+rwx "$T" 2>/dev/null || true; rm -rf "$T"' EXIT
fail() { echo "FAIL: $*"; exit 1; }
export REPO_ROOT="$(cd ../.. && pwd)" DEPLOY_GITHUB_REPO="owner/repo" GITHUB_API="http://127.0.0.1:$PORT" DEPLOY_GITHUB_TOKEN_FILE="$T/no-token"
SHA="$(git -C "$REPO_ROOT" rev-parse HEAD)"
source ./release.sh

# A stand-in GitHub: the answer for this commit is whatever $T/answer holds, narrowed to one check when asked for
# one (check_name), as GitHub does, and cut to its first page of per_page.
cat > "$T/github.py" <<'PY'
import http.server, sys, os, json
from urllib.parse import urlparse, parse_qs
root = sys.argv[1]
class H(http.server.BaseHTTPRequestHandler):
    def do_GET(self):
        body = open(os.path.join(root, "answer"), "rb").read()
        code = int(open(os.path.join(root, "status")).read() or 200)
        q = parse_qs(urlparse(self.path).query)
        try:
            runs = [r for r in json.loads(body)["check_runs"] if r["name"] in q.get("check_name", [r["name"]])]
            body = json.dumps({"total_count": len(runs), "check_runs": runs[:int(q.get("per_page", ["30"])[0])]}).encode()
        except (ValueError, KeyError): pass
        self.send_response(code); self.send_header("Content-Type", "application/json"); self.end_headers(); self.wfile.write(body)
    def log_message(self, *a): pass
http.server.HTTPServer(("127.0.0.1", int(sys.argv[2])), H).serve_forever()
PY
answer() { printf '%s' "$2" > "$T/answer"; printf '%s' "$1" > "$T/status"; }
answer 200 '{}'
python3 "$T/github.py" "$T" "$PORT" & SRV=$!
for _ in $(seq 50); do curl -fs "http://127.0.0.1:$PORT/" > /dev/null 2>&1 && break; sleep 0.1; done

run() { printf '{"check_runs":[%s]}' "$1"; }
ok='{"name":"build-and-test","status":"completed","conclusion":"success"},{"name":"disaster-recovery-drill","status":"completed","conclusion":"success"}'

# 1. CI's verdict for the commit.
answer 200 "$(run "$ok")"
[ "$(ci_state)" = green ] || fail "all checks passed, read as: $(ci_state)"
answer 200 "$(run "$ok,{\"name\":\"check\",\"status\":\"completed\",\"conclusion\":\"failure\"}")"
[ "$(ci_state)" = green ] || fail "a red production-monitor check run should not fail CI, read as: $(ci_state)"
answer 200 "$(run "$ok,{\"name\":\"ping\",\"status\":\"completed\",\"conclusion\":\"failure\"}")"
[ "$(ci_state)" = green ] || fail "a red 30-minute ping should not fail CI, read as: $(ci_state)"
answer 200 "$(run "$ok,{\"name\":\"ping\",\"status\":\"in_progress\",\"conclusion\":null}")"
[ "$(ci_state)" = green ] || fail "a ping still running should not hold a deploy, read as: $(ci_state)"
# Both CI jobs must be there and have passed: anything less is not green.
answer 200 "$(run '{"name":"build-and-test","status":"completed","conclusion":"success"}')"
[ "$(ci_state)" = "pending:disaster-recovery-drill" ] || fail "the drill has no result, read as: $(ci_state)"
answer 200 "$(run '{"name":"ping","status":"completed","conclusion":"success"},{"name":"check","status":"completed","conclusion":"success"}')"
[ "$(ci_state)" = "pending:no CI results yet" ] || fail "only the monitors ran, read as: $(ci_state)"
answer 200 "$(run '{"name":"build-and-test","status":"completed","conclusion":"success"},{"name":"disaster-recovery-drill","status":"completed","conclusion":"skipped"}')"
[ "$(ci_state)" = "red:disaster-recovery-drill" ] || fail "a skipped drill is not a passed one, read as: $(ci_state)"
# A commit days on main has more monitor runs than one page holds: CI's own results must still be found.
many="$(for _ in $(seq 150); do printf '{"name":"check","status":"completed","conclusion":"success"},'; done)"
answer 200 "$(run "$many$ok")"
[ "$(ci_state)" = green ] || fail "CI's results behind 150 monitor runs, read as: $(ci_state)"
answer 200 "$(run "$many{\"name\":\"build-and-test\",\"status\":\"completed\",\"conclusion\":\"failure\"},{\"name\":\"disaster-recovery-drill\",\"status\":\"completed\",\"conclusion\":\"success\"}")"
[ "$(ci_state)" = "red:build-and-test" ] || fail "a red CI behind 150 monitor runs, read as: $(ci_state)"
for j in $CI_JOBS; do grep -q "^  $j:$" "$REPO_ROOT/.github/workflows/ci.yml" || fail "ci.yml has no job '$j', so no deploy could ever pass the CI gate"; done
answer 200 "$(run '{"name":"build-and-test","status":"completed","conclusion":"failure"},{"name":"disaster-recovery-drill","status":"completed","conclusion":"success"}')"
[ "$(ci_state)" = "red:build-and-test" ] || fail "a failed check, read as: $(ci_state)"
answer 200 "$(run '{"name":"build-and-test","status":"in_progress","conclusion":null},{"name":"disaster-recovery-drill","status":"completed","conclusion":"success"}')"
[ "$(ci_state)" = "pending:build-and-test" ] || fail "a running check, read as: $(ci_state)"
answer 200 "$(run '')"
[ "$(ci_state)" = "pending:no CI results yet" ] || fail "no checks yet, read as: $(ci_state)"
answer 404 '{"message":"Not Found"}'
case "$(ci_state)" in unknown:*) ;; *) fail "GitHub refusing (a private repository without a token), read as: $(ci_state)" ;; esac
answer 200 'not json'
case "$(ci_state)" in unknown:*) ;; *) fail "an unreadable answer, read as: $(ci_state)" ;; esac
grep -q "/repos/owner/repo/commits/$SHA/check-runs" <(curl -s -o /dev/null -w '%{url_effective}' "$GITHUB_API/repos/owner/repo/commits/$SHA/check-runs") || fail "asked GitHub about the wrong commit"

# 2. The gate: only green passes, unless overridden, and it says why. The
# commit is stood in for, so this runs on a checkout with local edits too.
real_release_commit="$(declare -f release_commit)"
release_commit() { echo 0123456789ab; }
answer 200 "$(run "$ok")"
require_green_ci > /dev/null || fail "refused a green commit"
answer 200 "$(run '{"name":"build-and-test","status":"completed","conclusion":"failure"}')"
out="$(require_green_ci 2>&1)" && fail "deployed a red commit"
grep -q "CI FAILED for this commit (build-and-test)" <<< "$out" || fail "red, but said: $out"
answer 200 "$(run '{"name":"build-and-test","status":"in_progress","conclusion":null}')"
out="$(require_green_ci 2>&1)" && fail "deployed while CI was still running"
grep -q "has not finished" <<< "$out" || fail "running, but said: $out"
DEPLOY_ALLOW_RED_CI=1 require_green_ci > /dev/null || fail "the override did not override"
answer 404 '{}'
out="$(require_green_ci 2>&1)" && fail "deployed with no CI result"
grep -q "deploy-github-token" <<< "$out" || fail "no CI result, but did not say how to give a token: $out"
release_commit() { echo 0123456789ab+uncommitted; }
answer 200 "$(run "$ok")"
out="$(require_green_ci 2>&1)" && fail "deployed uncommitted changes"
grep -q "uncommitted changes" <<< "$out" || fail "uncommitted, but said: $out"
eval "$real_release_commit"

# 3. A backup folder only root can read stops the deploy before it starts.
mkdir -p "$T/backups/20261129T013408Z" && echo x > "$T/backups/20261129T013408Z/db.dump"
[ -z "$(BACKUP_ROOT="$T/backups" unreadable_backups)" ] || fail "a readable backup was reported"
chmod 000 "$T/backups/20261129T013408Z"
as_other() { if [ "$(id -u)" = 0 ]; then chmod o+rx "$T" "$T/backups"; su nobody -s /bin/bash -c "cd '$PWD' && source ./release.sh && BACKUP_ROOT='$T/backups' unreadable_backups"; else BACKUP_ROOT="$T/backups" unreadable_backups; fi; }
[ "$(as_other)" = "$T/backups/20261129T013408Z" ] || fail "a backup only root can read was not reported: '$(as_other)'"
chmod 700 "$T/backups/20261129T013408Z"

# 4. The containers' logs are kept before they are replaced, owner-only, 14 days.
dc() { case "$1" in ps) [ "$3" = api ] && echo c0ffee ;; logs) echo "voice_local_turn from $4" ;; esac; }
LOG_DIR="$T/logs" save_container_logs > "$T/saved"
[ "$(wc -l < "$T/saved")" = 1 ] || fail "expected one log (only api runs here): $(cat "$T/saved")"
f="$(cat "$T/saved")"
[ "$(gzip -dc "$f")" = "voice_local_turn from api" ] || fail "the saved log is not the container's: $(gzip -dc "$f")"
[ "$(stat -c %a "$f")" = 600 ] && [ "$(stat -c %a "$T/logs")" = 700 ] || fail "a saved log is readable by others"
touch -d '20 days ago' "$T/logs/old-api.log.gz"
LOG_DIR="$T/logs" save_container_logs > /dev/null
[ ! -e "$T/logs/old-api.log.gz" ] || fail "a log older than 14 days was kept"

# 5. The model check runs the quick conversation check in the NEW image, before anything is replaced.
dc() { echo "$*" > "$T/dc"; }
model_check
grep -q -- "run --rm --no-deps -T api sh -c node apps/api/dist/voice-local/conversation-check.js \"\$LOCAL_VOICE_ORGANIZATION_SLUG\" --refusals-only" "$T/dc" || fail "model check ran: $(cat "$T/dc")"

# 5a. The call replay runs in the NEW image, as a gate.
replay_check
grep -q -- "run --rm --no-deps -T api sh -c node apps/api/dist/voice-local/replay.js \"\$LOCAL_VOICE_ORGANIZATION_SLUG\" --gate" "$T/dc" || fail "replay ran: $(cat "$T/dc")"

# 5b. The fixed clips are rendered in the NEW image, only what is missing.
prerender_clips
grep -q -- "run --rm --no-deps -T api sh -c node apps/api/dist/voice-local/prerender.js \"\$LOCAL_VOICE_ORGANIZATION_SLUG\" --apply" "$T/dc" || fail "prerender ran: $(cat "$T/dc")"

# 5c. The test call runs in the NEW, running api (exec, not a fresh container).
post_deploy_call
grep -q -- "exec -T api node apps/api/dist/voice-local/post-deploy-call.js" "$T/dc" || fail "test call ran: $(cat "$T/dc")"

# 5c2. What :previous is: the image the RUNNING container was made from, not the last build. A deploy that stopped at
# a gate after building leaves its rejected build as :latest (a stand-in docker; release-test.sh uses a real one).
docker() {
  case "$1 $2" in
    "image inspect") case "${!#}" in ace-api:latest|ace-web:latest|sha256:running-api) return 0 ;; *) return 1 ;; esac ;;
    "inspect -f") [ "${!#}" = c-api ] && echo sha256:running-api ;;
    "tag "*) echo "$2 $3" >> "$T/tags" ;;
  esac
}
dc() { [ "$1" = ps ] && [ "${!#}" = api ] && echo c-api; return 0; }
( RELEASE_IMAGES="ace-api ace-web ace-bridge"; save_previous_images ) > "$T/kept"
grep -qx 'sha256:running-api ace-api:previous' "$T/tags" || fail "the running api was not kept as :previous: $(cat "$T/tags")"
! grep -q 'ace-api:latest ' "$T/tags" || fail "the last build, not the running image, was kept as :previous"
grep -qx 'ace-web:latest ace-web:previous' "$T/tags" || fail "with no container, the last build should be kept: $(cat "$T/tags")"
[ "$(tr '\n' ' ' < "$T/kept")" = "ace-api ace-web " ] || fail "said it kept: $(cat "$T/kept")"
unset -f docker dc

# 5d. What a test call's result does (verify_with_test_call), with stand-ins for the call and rollback.sh.
die() { echo "ERROR: $*" >&2; exit 1; }   # as lib.sh's
say() { echo "==> $*"; }
env_get() { [ "$1" = LOCAL_VOICE_PIPELINE ] && echo 1; }
export RELEASE_LOG="$T/releases.log" RELEASE_IMAGES="" ROLLBACK_SCRIPT="$T/rollback"
printf '#!/bin/sh\necho "$@" > "%s/rolled"\nexit "$(cat %s/rollback-exit)"\n' "$T" "$T" > "$T/rollback"; chmod +x "$T/rollback"
post_deploy_call() { return 0; }
( verify_with_test_call ) > /dev/null 2>&1 || fail "a passing test call failed the deploy"
[ ! -e "$T/rolled" ] || fail "a passing test call rolled back"
post_deploy_call() { return 1; }
echo 0 > "$T/rollback-exit"
out="$( ( verify_with_test_call ) 2>&1 )" && fail "a failed test call let the deploy succeed"
[ "$(cat "$T/rolled" 2>/dev/null)" = "--yes" ] || fail "a failed test call did not roll back"
grep -q ' test-call-failed commit=' "$T/releases.log" || fail "a failed test call was not recorded"
grep -q 'previous release was put back' <<< "$out" || fail "the rollback was not reported: $out"
rm -f "$T/rolled"; echo 1 > "$T/rollback-exit"
out="$( ( verify_with_test_call ) 2>&1 )" && fail "a failed rollback let the deploy succeed"
grep -q 'AND the rollback failed' <<< "$out" || fail "a failed rollback was not reported: $out"
rm -f "$T/rolled"
# A release that never becomes healthy is not left live: the previous one is put back, and the deploy still fails.
wait_healthy() { [ "$1" = api ] || return 1; [ -z "${API_DOWN:-}" ] || die "api did not become healthy"; }
dc() { echo "$*" >> "$T/up"; [ -z "${UP_FAILS:-}" ]; }
( start_release "ace-api " ) > /dev/null 2>&1 || fail "a healthy release failed the deploy"
grep -qx 'up -d --remove-orphans' "$T/up" || fail "the release was not started: $(cat "$T/up")"
[ ! -e "$T/rolled" ] || fail "a healthy release was rolled back"
for how in API_DOWN UP_FAILS; do
  echo 0 > "$T/rollback-exit"; rm -f "$T/rolled" "$T/releases.log"
  out="$( ( export $how=1; start_release "ace-api " ) 2>&1 )" && fail "$how: the deploy succeeded"
  [ "$(cat "$T/rolled" 2>/dev/null)" = "--yes" ] || fail "$how: the previous release was not put back: $out"
  grep -q ' not-healthy commit=' "$T/releases.log" || fail "$how: not recorded"
  grep -q 'previous release was put back' <<< "$out" || fail "$how: the rollback was not reported: $out"
done
echo 1 > "$T/rollback-exit"
out="$( ( API_DOWN=1; start_release "ace-api " ) 2>&1 )" && fail "a failed rollback let the deploy succeed"
grep -q 'AND the rollback failed' <<< "$out" || fail "a failed rollback was not reported: $out"
# A first install has nothing to go back to: it stops, and says so.
rm -f "$T/rolled"
out="$( ( API_DOWN=1; start_release "" ) 2>&1 )" && fail "a first install that never started succeeded"
[ ! -e "$T/rolled" ] || fail "a first install was rolled back to nothing"
grep -q 'no earlier release' <<< "$out" || fail "a failed first install said: $out"
rm -f "$T/rolled"; unset -f wait_healthy dc
out="$( ( DEPLOY_SKIP_TEST_CALL=1 verify_with_test_call ) 2>&1 )" && fail "skipping the test call without a reason was allowed"
( DEPLOY_SKIP_TEST_CALL=1 DEPLOY_SKIP_REASON='bridge down for maintenance' verify_with_test_call ) > /dev/null 2>&1 || fail "a skip with a reason failed"
grep -q 'test call SKIPPED commit=.* reason=bridge down for maintenance' "$T/releases.log" || fail "a skipped test call was not recorded"
[ ! -e "$T/rolled" ] || fail "a skipped test call rolled back"
env_get() { :; }
post_deploy_call() { return 1; }
( verify_with_test_call ) > /dev/null 2>&1 || fail "the test call ran without the local voice pipeline"
unset -f env_get post_deploy_call die say; unset RELEASE_LOG RELEASE_IMAGES ROLLBACK_SCRIPT

# 5e. The check of what callers are told: it warns, and never fails the deploy.
say() { echo "$*"; }
dc() { return 0; }
out="$(check_live_facts)" || fail "a passing facts check failed the deploy"
! grep -q WARNING <<<"$out" || fail "a passing facts check warned"
dc() { echo 'the greeting is old'; return 1; }
out="$(set -e; check_live_facts)" || fail "facts that differ failed the deploy"
grep -q WARNING <<<"$out" && grep -q 'the greeting is old' <<<"$out" || fail "facts that differ were not shown"
unset -f dc say
[ "$(grep -c '^ *check_live_facts$' deploy.sh)" = 2 ] || fail "both success paths must check what callers are told"
source ./release.sh

# 5f. Caddy reads its Caddyfile only when it starts: one newer than the running container is checked, then applied.
touch "$T/Caddyfile"; export CADDYFILE="$T/Caddyfile"
docker() { [ "$1" = inspect ] && echo "$STARTED"; }
dc() { case "$1" in ps) [ -z "${NO_CADDY:-}" ] && echo c-caddy ;; *) echo "$*" >> "$T/caddy" ;; esac; return 0; }
STARTED="$(date -u -d '1 hour ago' +%Y-%m-%dT%H:%M:%S.123456789Z)"; caddyfile_changed || fail "a Caddyfile newer than the container was not noticed"
STARTED="$(date -u -d '1 hour' +%Y-%m-%dT%H:%M:%S.123456789Z)"; ! caddyfile_changed || fail "an unchanged Caddyfile was taken for a new one"
STARTED=""; NO_CADDY=1 caddyfile_changed && fail "with no caddy running, 'up' starts it with the new file already"
check_caddyfile; grep -q 'run --rm --no-deps -T caddy caddy validate --config /etc/caddy/Caddyfile' "$T/caddy" || fail "the Caddyfile was not checked: $(cat "$T/caddy")"
unset -f docker dc; unset CADDYFILE STARTED

# 6. deploy.sh makes these checks before the backup, and the model check before the restart.
d="$(cat deploy.sh)"
before() { local a b; a="$(grep -n -m1 -F -- "$1" deploy.sh | cut -d: -f1 || true)"; b="$(grep -n -m1 -F -- "$2" deploy.sh | cut -d: -f1 || true)"; [ -n "$a" ] && [ -n "$b" ] && [ "$a" -lt "$b" ] || fail "deploy.sh: '$1' must come before '$2' (found at lines '${a:-none}' and '${b:-none}')"; }
before 'unreadable_backups' './backup.sh'
before 'require_green_ci' './backup.sh'
before 'model_check ||' 'start_release'
before 'save_container_logs' 'start_release'
before 'model_check ||' 'prerender_clips ||'
before 'model_check ||' 'replay_check ||'
before 'replay_check ||' 'start_release'
# Old builds are pruned only after a deploy succeeded, and never the named images rollback.sh needs.
[ "$(grep -c '^ *prune_old_builds$' deploy.sh)" = 2 ] || fail "both success paths must prune old builds"
before 'record_release deployed' 'prune_old_builds'
grep -q 'docker image prune -f >' release.sh && ! grep -qE 'image prune (-a|--all)' release.sh || fail "only nameless images may be pruned (rollback needs :previous)"
grep -q 'builder prune -af --filter "until=' release.sh || fail "the build cache prune must use -a and keep recent layers"
grep -q 'DEPLOY_SKIP_REPLAY=1 needs DEPLOY_SKIP_REASON' deploy.sh || fail "skipping the call replay must need a reason"
grep -q 'replay gate SKIPPED commit=' deploy.sh || fail "a skipped call replay must be recorded in the release log"
before 'prerender_clips ||' 'start_release'
# The test call after the restart, before the release is recorded as deployed, on both paths; a failure rolls back.
[ "$(grep -c '^ *verify_with_test_call$' deploy.sh)" = 2 ] || fail "both success paths must place the test call"
before 'start_release' '  verify_with_test_call'
before 'save_previous_images' 'dc build'
before 'check_caddyfile ||' 'start_release'
before 'start_release' 'dc up -d --no-deps --force-recreate caddy'
[ "$(grep -B1 -c '^ *record_release deployed$' deploy.sh)" -ge 2 ] && ! grep -B1 '^ *record_release deployed$' deploy.sh | grep -v -e verify_with_test_call -e '^--$' -e 'record_release deployed' | grep -q . || fail "every 'record_release deployed' must follow the test call"
grep -q 'save_container_logs' rollback.sh || fail "rollback.sh does not keep the logs"
grep -q 'require_green_ci' rollback.sh && fail "a rollback (the emergency path) must not wait for CI"
echo "PASS: CI gate (green/red/running/unknown, override), root-only backups stop the deploy first, logs kept before a restart, model check, the call replay and the fixed clips before the restart, a release that never starts or fails its test call rolled back, :previous is what was running, a changed Caddyfile applied"
