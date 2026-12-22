# Which release is running, and the one before it. Sourced by deploy.sh and
# rollback.sh, never run.
#
# Before a deploy builds, the images now running are tagged :previous, so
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
save_previous_images() {
  local img
  for img in $RELEASE_IMAGES; do
    if docker image inspect "$img:latest" > /dev/null 2>&1; then
      docker tag "$img:latest" "$img:previous"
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

# Whether CI passed for the commit about to be deployed. AGENTS.md: 100% green
# CI before deploying; on 29 Nov commit 001c4c5 was deployed with its
# build-and-test red. Prints one of:
#   green | red:<check names> | pending:<check names> | unknown:<why>
# DEPLOY_GITHUB_TOKEN (or the file .deploy-github-token) is needed only if the
# repository is private: a read-only token with "Checks: read".
ci_state() {
  local root="${REPO_ROOT:-../..}" sha repo token url body
  sha="$(git -C "$root" rev-parse HEAD 2>/dev/null)" || { echo "unknown:not a git checkout"; return; }
  repo="${DEPLOY_GITHUB_REPO:-$(git -C "$root" remote get-url origin 2>/dev/null | sed -E 's#^(git@github\.com:|https://([^@/]+@)?github\.com/)##; s#\.git$##')}"
  token="${DEPLOY_GITHUB_TOKEN:-$(cat "${DEPLOY_GITHUB_TOKEN_FILE:-.deploy-github-token}" 2>/dev/null || true)}"
  url="${GITHUB_API:-https://api.github.com}/repos/$repo/commits/$sha/check-runs?per_page=100"
  if ! body="$(curl -fsS --max-time 20 -H 'Accept: application/vnd.github+json' ${token:+-H "Authorization: Bearer $token"} "$url" 2>&1)"; then
    echo "unknown:GitHub did not give the CI result for $repo@${sha:0:12} (${body:0:120})"
    return
  fi
  python3 -c '
import json, sys
# Ignore the 15-minute external Production monitor cron job ("check"): a transient
# ping during a container restart/rollback attaches a red "check" run to HEAD even
# when CI (build-and-test, disaster-recovery-drill) is green.
runs = [r for r in json.loads(sys.argv[1]).get("check_runs", []) if r.get("name") != "check"]
if not runs: print("pending:no CI results yet"); sys.exit()
waiting = [r["name"] for r in runs if r.get("status") != "completed"]
bad = [r["name"] for r in runs if r.get("status") == "completed" and r.get("conclusion") not in ("success", "skipped", "neutral")]
print("red:" + ", ".join(sorted(set(bad))) if bad else "pending:" + ", ".join(sorted(set(waiting))) if waiting else "green")
' "$body" 2>/dev/null || echo "unknown:the CI answer could not be read"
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
  record_release test-call-failed
  say "The test call FAILED: putting the previous release back"
  if "${ROLLBACK_SCRIPT:-./rollback.sh}" --yes; then
    die "the new release failed its test call (see above), so the previous release was put back and is running. Nothing else was changed; the database keeps the additive schema update."
  fi
  die "the new release failed its test call AND the rollback failed. The line may be down: run ./rollback.sh --yes, and see docker compose --env-file server.env logs api"
}
