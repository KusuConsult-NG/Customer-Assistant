#!/usr/bin/env bash
# The knowledge base's part of a backup (qdrant-snapshots.sh, and what
# backup.sh does when it fails), without Docker: Qdrant down, a cut-off
# download and an empty answer each fail the backup loudly, and the database
# and recordings already taken are kept, checksummed and copied off the server.
set -euo pipefail
cd "$(dirname "$0")/.."
T="$(mktemp -d)"; trap 'rm -rf "$T"' EXIT
fail() { echo "FAIL: $*"; exit 1; }

# ── The snapshots themselves ──
source ./qdrant-snapshots.sh
MODE=ok
qcurl() {
  case "$MODE:$*" in
    down:*) return 7 ;;
    none:*/collections) echo '{"result":{"collections":[]},"status":"ok"}' ;;
    *:*/collections) echo '{"result":{"collections":[{"name":"org_a"},{"name":"org_b"}]},"status":"ok"}' ;;
    *:*"-X POST"*) echo '{"result":{"name":"snap-1.snapshot","size":9},"status":"ok"}' ;;
    *:*"-X DELETE"*) ;;
    cut:*org_b/snapshots/*) printf 'partial'; return 18 ;;
    empty:*org_b/snapshots/*) ;;
    *) printf 'a whole snapshot' ;;
  esac
}
[ "$(qdrant_backup "$T/ok")" = 2 ] || fail "two collections were not both saved"
[ "$(cat "$T/ok/qdrant/org_b.snapshot")" = 'a whole snapshot' ] || fail "the snapshot was not saved whole"
for MODE in down none cut empty; do
  # As backup.sh calls it: the || turns `set -e` off inside.
  bad=""; n="$(qdrant_backup "$T/$MODE" 2> "$T/err")" || bad=1
  [ -n "$bad" ] || fail "$MODE: accepted as a good backup (count '$n')"
  grep -q ERROR "$T/err" || fail "$MODE: did not say what went wrong"
  [ ! -e "$T/$MODE/qdrant/org_b.snapshot" ] || fail "$MODE: a broken snapshot was left where restore.sh would use it"
done

# ── backup.sh, with stand-ins for docker and rclone ──
mkdir -p "$T/site/deploy/single-server" "$T/bin" "$T/remote"
cp backup.sh lib.sh qdrant-snapshots.sh "$T/site/deploy/single-server/"
printf 'QDRANT_API_KEY=k\nBACKUP_KEEP_DAYS=14\nBACKUP_REMOTE=%s\nBACKUP_ENCRYPTION_KEY=drill\n' "$T/remote" > "$T/site/deploy/single-server/server.env"
cat > "$T/bin/docker" <<'D'
#!/usr/bin/env bash
case "$*" in
  *record-event.js*) echo "$*" >> "$REPORTS" ;;
  *pg_dump*) echo dump ;;
  *pg_restore*) cat > /dev/null ;;
  *"tar czf"*) tar czf - -C "$FILES" files ;;
  *curl*) [ -z "${QDRANT_DOWN:-}" ] || exit 7
    case "$*" in *-X\ POST*) echo '{"result":{"name":"s.snapshot"}}' ;; */collections) echo '{"result":{"collections":[{"name":"org_a"}]}}' ;; *) echo vectors ;; esac ;;
esac
D
cat > "$T/bin/rclone" <<'R'
#!/usr/bin/env bash
[ "$1" = check ] || { mkdir -p "$3" && cp -r "$2/." "$3/"; }
R
chmod +x "$T/bin/docker" "$T/bin/rclone"
mkdir -p "$T/data/files"; echo recording > "$T/data/files/a.wav"
export PATH="$T/bin:$PATH" REPORTS="$T/reports" FILES="$T/data"
site="$T/site/deploy/single-server"
old="$site/backups/20260101T000000Z"
mkdir -p "$old"; touch -d '60 days ago' "$old"

if QDRANT_DOWN=1 bash "$site/backup.sh" > "$T/out" 2>&1; then fail "a backup without the knowledge base succeeded: $(cat "$T/out")"; fi
grep -q 'ERROR.*knowledge base' "$T/out" || fail "did not say the knowledge base is missing: $(cat "$T/out")"
grep -q 'backup failed .*"offsite":true.*knowledge base' "$REPORTS" || fail "not reported as failed: $(cat "$REPORTS")"
new="$(ls -d "$site"/backups/2*/ | tail -n1)"
[ "$(cat "$new/database.dump")" = dump ] && tar tzf "$new/files.tar.gz" | grep -q a.wav || fail "the dump and recordings already taken were not kept"
(cd "$new" && sha256sum -c --quiet SHA256SUMS) || fail "what was kept has no good checksums"
[ -e "$new/NO-KNOWLEDGE-BASE" ] || fail "the folder does not say what is missing"
[ -n "$(find "$T/remote" -name backup.tar.gz.enc)" ] || fail "the dump and recordings were not copied off the server"
[ -d "$old" ] || fail "an older, whole backup was deleted to make room for a broken one"

sleep 1
bash "$site/backup.sh" > "$T/out" 2>&1 || fail "a good backup failed: $(cat "$T/out")"
new="$(ls -d "$site"/backups/2*/ | tail -n1)"
[ -s "$new/qdrant/org_a.snapshot" ] && [ ! -e "$new/NO-KNOWLEDGE-BASE" ] || fail "a good backup is missing its knowledge base"
[ ! -d "$old" ] || fail "a good backup did not clear the ones past BACKUP_KEEP_DAYS"
echo "PASS: a missing, cut-off or empty Qdrant snapshot fails the backup, and the database and recordings are still kept and copied off"
