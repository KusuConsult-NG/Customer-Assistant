# Which release is running, and the one before it. Sourced by deploy.sh and
# rollback.sh, never run.
#
# Before a deploy builds, the images the containers run are tagged :previous, so
# rollback.sh can put them back in seconds without rebuilding old code. Every
# deploy and rollback is appended to releases.log with the git commit and the
# image IDs: the release being assessed is always identifiable.

RELEASE_IMAGES="${RELEASE_IMAGES:-ace-api ace-web ace-bridge}"
RELEASE_LOG="${RELEASE_LOG:-releases.log}"

release_commit() {
  local c
  c="$(git -C "${REPO_ROOT:-../..}" rev-parse --short=12 HEAD 2>/dev/null || echo unknown)"
  if [ -n "$(git -C "${REPO_ROOT:-../..}" status --porcelain --untracked-files=no 2>/dev/null)" ]; then c="$c+uncommitted"; fi
  echo "$c"
}

image_id() { docker image inspect -f '{{.Id}}' "$1" 2>/dev/null | cut -c8-19 || true; }

# Tag what is running now as :previous. Prints the images it tagged.
# The image the service's container was made from, not :latest: a deploy that
# built and then stopped at a gate leaves its rejected build as :latest while
# the old containers go on running. :latest only when there is no container.
save_previous_images() {
  local img c from
  for img in $RELEASE_IMAGES; do
    c="$(dc ps -aq "${img##*-}" 2>/dev/null | head -n1 || true)"
    from=""
    [ -z "$c" ] || from="$(docker inspect -f '{{.Image}}' "$c" 2>/dev/null || true)"
    [ -n "$from" ] || from="$img:latest"
    if docker image inspect "$from" > /dev/null 2>&1; then
      docker tag "$from" "$img:previous"
      echo "$img"
    fi
  done
}

# Put :previous back as :latest. Fails, changing nothing, if any image has no :previous.
restore_previous_images() {
  local img
  for img in $RELEASE_IMAGES; do
    docker image inspect "$img:latest" > /dev/null 2>&1 || continue
    docker image inspect "$img:previous" > /dev/null 2>&1 || { echo "ERROR: $img has no :previous image to roll back to" >&2; return 1; }
  done
  for img in $RELEASE_IMAGES; do
    docker image inspect "$img:previous" > /dev/null 2>&1 && docker tag "$img:previous" "$img:latest"
  done
  return 0
}

# Append one line: when, what happened, the commit, and each image's ID.
record_release() {
  local what="$1" line img
  line="$(date -u +%Y-%m-%dT%H:%M:%SZ) $what commit=$(release_commit)"
  for img in $RELEASE_IMAGES; do line="$line $img=$(image_id "$img:latest")"; done
  echo "$line" >> "$RELEASE_LOG"
  echo "$line"
}

# ── Gates before a deploy changes anything (29 Nov 2026) ─────────────────────

# The jobs of .github/workflows/ci.yml, which must BOTH have passed. By name:
# the monitors ("check" every 15 minutes, "ping" every 30) attach their results
# to the same commit, and a red or running one says nothing about the code.
CI_JOBS="${CI_JOBS:-build-and-test disaster-recovery-drill}"

# Whether CI passed for the commit about to be deployed. AGENTS.md: 100% green
# CI before deploying; on 29 Nov commit 001c4c5 was deployed with its
# build-and-test red. Prints one of:
#   green | red:<check names> | pending:<check names> | unknown:<why>
# Green only when every job in CI_JOBS has a result and every result is a
# success. Each job is asked for by name, so a commit with days of monitor
# results never pushes CI's own off the page.
# DEPLOY_GITHUB_TOKEN (or the file .deploy-github-token) is needed only if the
# repository is private: a read-only token with "Checks: read".
ci_state() {
  local root="${REPO_ROOT:-../..}" sha repo token url body job bodies=()
  sha="$(git -C "$root" rev-parse HEAD 2>/dev/null)" || { echo "unknown:not a git checkout"; return; }
  repo="${DEPLOY_GITHUB_REPO:-$(git -C "$root" remote get-url origin 2>/dev/null | sed -E 's#^(git@github\.com:|https://([^@/]+@)?github\.com/)##; s#\.git$##')}"
  token="${DEPLOY_GITHUB_TOKEN:-$(cat "${DEPLOY_GITHUB_TOKEN_FILE:-.deploy-github-token}" 2>/dev/null || true)}"
  for job in $CI_JOBS; do
    url="${GITHUB_API:-https://api.github.com}/repos/$repo/commits/$sha/check-runs?check_name=$job&per_page=100"
    if ! body="$(curl -fsS --max-time 20 -H 'Accept: application/vnd.github+json' ${token:+-H "Authorization: Bearer $token"} "$url" 2>&1)"; then
      echo "unknown:GitHub did not give the CI result for $repo@${sha:0:12} (${body:0:120})"
      return
    fi
    bodies+=("$job" "$body")
  done
  python3 -c '
import json, sys
jobs = dict(zip(sys.argv[1::2], sys.argv[2::2]))
bad, waiting, found = [], [], 0
for job, body in jobs.items():
    answer = json.loads(body)
    runs = [r for r in answer["check_runs"] if r.get("name") == job]
    if answer.get("total_count", 0) > len(answer["check_runs"]): raise ValueError("more results than one page")
    found += len(runs)
    if any(r.get("status") == "completed" and r.get("conclusion") != "success" for r in runs): bad.append(job)
    elif not runs or any(r.get("status") != "completed" for r in runs): waiting.append(job)
if not jobs: raise ValueError("no CI jobs named")
print("pending:no CI results yet" if not found else "red:" + ", ".join(bad) if bad else "pending:" + ", ".join(waiting) if waiting else "green")
' "${bodies[@]}" 2>/dev/null || echo "unknown:the CI answer could not be read"
}

# Stop unless CI is green for this commit. DEPLOY_ALLOW_RED_CI=1 deploys anyway.
require_green_ci() {
  [ "${DEPLOY_ALLOW_RED_CI:-}" = "1" ] && { echo "WARNING: deploying WITHOUT checking CI (DEPLOY_ALLOW_RED_CI=1)."; return 0; }
  case "$(release_commit)" in *+uncommitted) echo "ERROR: the checkout has uncommitted changes, which no CI run has tested. Commit them through a pull request, or re-run with DEPLOY_ALLOW_RED_CI=1." >&2; return 1 ;; esac
  local state; state="$(ci_state)"
  case "$state" in
    green) echo "CI passed for this commit." ;;
    red:*) echo "ERROR: CI FAILED for this commit (${state#red:}). Nothing was changed. Fix it first, or re-run with DEPLOY_ALLOW_RED_CI=1 to deploy anyway." >&2; return 1 ;;
    pending:*) echo "ERROR: CI has not finished for this commit (${state#pending:}). Nothing was changed. Wait for it, then re-run." >&2; return 1 ;;
    *) echo "ERROR: ${state#unknown:}. Nothing was changed. If the repository is private, put a read-only GitHub token in deploy/single-server/.deploy-github-token (chmod 600), or re-run with DEPLOY_ALLOW_RED_CI=1." >&2; return 1 ;;
  esac
}

# The nightly backup runs as root and makes folders only root can read. A
# deploy run by another user then fails halfway through the image build
# ("open backups/…: permission denied", 29 Nov 2026). Checked first, so it
# stops before anything is done. Prints what is unreadable, if anything.
unreadable_backups() {
  [ -d "${BACKUP_ROOT:-backups}" ] || return 0
  find "${BACKUP_ROOT:-backups}" -mindepth 1 ! -readable -print -quit 2>/dev/null
}

# What the api and bridge containers logged, saved before they are replaced:
# a container's log goes with it, and on 29 Nov five deploys erased the log of
# every call that failed that morning. Kept LOG_KEEP_DAYS (14), readable by the
# owner only (the log names callers' turns). Prints the files written.
save_container_logs() {
  local dir="${LOG_DIR:-logs}" stamp svc f
  mkdir -p "$dir" && chmod 700 "$dir"
  stamp="$(date -u +%Y%m%dT%H%M%SZ)"
  for svc in ${LOG_SERVICES:-api bridge}; do
    [ -n "$(dc ps -q "$svc" 2>/dev/null)" ] || continue
    f="$dir/$stamp-$svc.log.gz"
    if dc logs --no-color --timestamps "$svc" 2>/dev/null | gzip > "$f"; then chmod 600 "$f"; echo "$f"; fi
  done
  find "$dir" -name '*.log.gz' -mtime +"${LOG_KEEP_DAYS:-14}" -delete 2>/dev/null || true
}

# The new image, with this server's settings: does the language model ACCEPT
# the calls that failed on 29 Nov (each refusal sent a caller to the backup
# line)? Runs before any container is replaced, so a failure changes nothing.
# Uses a few model requests. DEPLOY_SKIP_MODEL_CHECK=1 skips it.
model_check() {
  dc run --rm --no-deps -T api sh -c 'node apps/api/dist/voice-local/conversation-check.js "$LOCAL_VOICE_ORGANIZATION_SLUG" --refusals-only'
}

# After a deploy that SUCCEEDED: free what old builds left behind. On 2 Dec
# 2026 the disk was 86% full; nameless old images held 13.85 GB and the build
# cache 48 GB, and nothing ever removed them. The running images and the
# :previous ones rollback.sh uses are named, and `prune` never touches a named
# image; the last DEPLOY_CACHE_KEEP_HOURS (24) of build cache stay, so the next
# build is still fast. `-a` is needed: without it `builder prune` removes only
# cache no build refers to, and on 17 Dec 2026 a week of frequent deploys had
# left 56 GB of build cache that a one-week, no-`-a` prune removed none of.
# A failure here never fails the deploy.
prune_old_builds() {
  docker image prune -f > /dev/null 2>&1 || true
  docker builder prune -af --filter "until=${DEPLOY_CACHE_KEEP_HOURS:-24}h" 2>/dev/null | tail -1 || true
}

# The call-replay gate (owner-approved, 2 Dec 2026): recorded calls listed in
# data/voice-replay-cases.json, their caller side streamed through the NEW
# image's live recognition settings and the real model (stand-in tools, nothing
# written), checked against the rules no call may break. Every defect found on a
# live call that week had passed CI; this is the test that can see them. Runs
# before any container is replaced. Takes about as long as the longest listed
# call (a few minutes) and some model and recognition credit. Refuses to pass
# when nothing could be replayed. DEPLOY_SKIP_REPLAY=1 skips it.
replay_check() {
  dc run --rm --no-deps -T api sh -c 'node apps/api/dist/voice-local/replay.js "$LOCAL_VOICE_ORGANIZATION_SLUG" --gate'
}

# The fixed clips (welcomes, farewells, fillers) the NEW code will look up,
# rendered onto the shared voice cache before the containers are replaced. A
# change of their words gives them new keys: without this, every caller waits
# for each one to be synthesised live until someone runs prerender by hand
# (29 Nov 2026, the Hausa welcome and farewell). Only missing clips are made.
prerender_clips() {
  dc run --rm --no-deps -T api sh -c 'node apps/api/dist/voice-local/prerender.js "$LOCAL_VOICE_ORGANIZATION_SLUG" --apply'
}

# The test call after a deploy (owner-approved, 2 Dec 2026): a real call into
# the NEW running api, as the bridge places one: the opening must play,
# "English." (synthesised, so it goes through live recognition) must be
# answered, a real question must get a real answer, and the line must not hand
# the call to the backup line. Nothing about the call is kept. A minute or so,
# a few seconds of speech and one model answer.
post_deploy_call() {
  dc exec -T api node apps/api/dist/voice-local/post-deploy-call.js
}

# What callers are told, compared with the official records in this release
# (scripts/check-live-facts.js): the greeting, the instructions, the documents,
# the FAQs and the search index. A deploy brings new records but does not write
# them into the database, so old facts could go on being told. It only warns:
# old words are no reason to take the line down. It changes nothing.
check_live_facts() {
  say "Checking that callers are told what the official records say"
  dc exec -T api node scripts/check-live-facts.js \
    || say "WARNING: not everything callers are told matches the official records (see above). The deploy itself is fine."
  return 0
}

# Put the previous release back after a new one failed, and fail the deploy.
# $1: what is recorded in the release log; $2: what the new release did.
put_previous_back() {
  record_release "$1"
  say "The new release $2: putting the previous release back"
  if "${ROLLBACK_SCRIPT:-./rollback.sh}" --yes; then
    die "the new release $2 (see above), so the previous release was put back and is running. Nothing else was changed; the database keeps the additive schema update."
  fi
  die "the new release $2 AND the rollback failed. The line may be down: run ./rollback.sh --yes, and see docker compose --env-file server.env logs api"
}

# Replace the containers with the new release. One that does not start, or
# whose api never becomes healthy, is not left live (every new call would go to
# the backup line until someone rolled back by hand): the previous release is
# put back. $1: the images kept as :previous; empty on a first install, which
# has nothing to go back to.
start_release() {
  if dc up -d --remove-orphans && ( wait_healthy api 80 ); then return 0; fi
  [ -n "${1// /}" ] || die "the new release did not start, and there is no earlier release to put back. See: docker compose --env-file server.env logs api"
  put_previous_back not-healthy "did not start properly"
}

# Whether the Caddyfile is newer than the running caddy container. It is
# mounted as one file, so `up` does not see its words change and a deploy left
# the old rules in force until somebody restarted Caddy.
caddyfile_changed() {
  local c started
  c="$(dc ps -q caddy 2>/dev/null || true)"
  [ -n "$c" ] || return 1
  started="$(docker inspect -f '{{.State.StartedAt}}' "$c" 2>/dev/null || true)"
  [ -n "$started" ] || return 1
  [ "$(stat -c %Y "${CADDYFILE:-Caddyfile}")" -gt "$(date -u -d "$started" +%s)" ]
}

# Would Caddy accept the new Caddyfile? Asked before anything is replaced.
check_caddyfile() {
  dc run --rm --no-deps -T caddy caddy validate --config /etc/caddy/Caddyfile
}

# After the new release is up: one test call into it (post_deploy_call). When
# it fails, the previous release is put back at once (./rollback.sh --yes), the
# failure is recorded, and the deploy fails: a release that answers /api/health
# but not a caller is not deployed. DEPLOY_SKIP_TEST_CALL=1 skips it, and needs
# DEPLOY_SKIP_REASON, recorded in the release log.
verify_with_test_call() {
  [ "$(env_get LOCAL_VOICE_PIPELINE)" = "1" ] || return 0
  if [ "${DEPLOY_SKIP_TEST_CALL:-}" = "1" ]; then
    [ -n "${DEPLOY_SKIP_REASON:-}" ] || die "DEPLOY_SKIP_TEST_CALL=1 needs DEPLOY_SKIP_REASON='why' (recorded in ${RELEASE_LOG:-releases.log}). The new release is running and was NOT tested."
    echo "$(date -u +%Y-%m-%dT%H:%M:%SZ) test call SKIPPED commit=$(git rev-parse --short=12 HEAD 2>/dev/null || echo unknown) reason=$(printf '%s' "$DEPLOY_SKIP_REASON" | tr -d '\n' | cut -c1-200)" >> "${RELEASE_LOG:-releases.log}"
    say "Test call SKIPPED (recorded in ${RELEASE_LOG:-releases.log}): $DEPLOY_SKIP_REASON"
    return 0
  fi
  say "Placing a test call into the new release"
  if post_deploy_call; then return 0; fi
  put_previous_back test-call-failed "failed its test call"
}
