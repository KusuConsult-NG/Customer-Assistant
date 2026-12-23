# Qdrant (the knowledge base's vectors) in a backup, one snapshot per
# collection. Sourced by backup.sh and restore.sh, never run. The caller
# defines qcurl: curl to Qdrant with its key (backup.sh: inside the api
# container, which reaches http://qdrant:6333).
#
# Per collection, because Qdrant 1.12.6 restores only a COLLECTION snapshot
# through its API. The whole-storage snapshot (POST /snapshots) that backups
# held until 28 Nov 2026 is refused by the upload API ("missing field
# `params`"), so a server rebuilt from one had no knowledge base.

QDRANT_URL_IN="${QDRANT_URL_IN:-http://qdrant:6333}"

qdrant_collections() {
  qcurl "$QDRANT_URL_IN/collections" | grep -o '"name":"[^"]*"' | sed 's/^"name":"\(.*\)"$/\1/'
}

# Write one <collection>.snapshot per collection into $1/qdrant. Prints the count.
# Every step says `|| return 1` itself: the callers use `qdrant_backup … ||`,
# which switches `set -e` off in here, and a backup with Qdrant down or a
# download cut short was reported as good.
qdrant_backup() {
  local out="$1/qdrant" list c snap n=0
  mkdir -p "$out" || return 1
  list="$(qdrant_collections)" || { echo "ERROR: Qdrant did not list its collections (down, a refused key, or none there)" >&2; return 1; }
  [ -n "$list" ] || { echo "ERROR: Qdrant holds no collection, so there is no knowledge base to back up" >&2; return 1; }
  for c in $list; do
    snap="$(qcurl -X POST "$QDRANT_URL_IN/collections/$c/snapshots?wait=true" | sed -n 's/.*"name":"\([^"]*\)".*/\1/p')" || snap=""
    [ -n "$snap" ] || { echo "ERROR: Qdrant made no snapshot of $c" >&2; return 1; }
    # Under its real name only once it is whole, so restore.sh can never be given half of one.
    if ! qcurl "$QDRANT_URL_IN/collections/$c/snapshots/$snap" > "$out/$c.part" || [ ! -s "$out/$c.part" ]; then
      rm -f "$out/$c.part"
      echo "ERROR: the snapshot of $c could not be downloaded whole" >&2
      return 1
    fi
    mv "$out/$c.part" "$out/$c.snapshot" || return 1
    # The copy is in the backup now; leaving it in Qdrant's own storage fills its disk night after night.
    qcurl -X DELETE "$QDRANT_URL_IN/collections/$c/snapshots/$snap" > /dev/null || true
    n=$((n + 1))
  done
  echo "$n"
}

# Restore every $1/qdrant/<collection>.snapshot, replacing the collection. Prints the count.
qdrant_restore() {
  local f c n=0
  for f in "$1"/qdrant/*.snapshot; do
    [ -f "$f" ] || continue
    c="$(basename "$f" .snapshot)"
    qcurl -X POST -F "snapshot=@-;filename=$c.snapshot" "$QDRANT_URL_IN/collections/$c/snapshots/upload?priority=snapshot" < "$f" \
      | grep -q '"result":true' || { echo "ERROR: Qdrant refused the snapshot of $c" >&2; return 1; }
    n=$((n + 1))
  done
  echo "$n"
}
