#!/usr/bin/env bash
# backup.sh's rule for tar's exit status (files_tar_ok in lib.sh), without Docker:
# exit 1 with only "file changed as we read it" (a recording written mid-call,
# 1 Dec 2026) keeps the backup; any other failure stops it.
set -euo pipefail
cd "$(dirname "$0")/.."
# Only the function: lib.sh itself needs server.env.
source <(sed -n '/^files_tar_ok() {/,/^}/p' lib.sh)
declare -F files_tar_ok >/dev/null || { echo "FAIL: files_tar_ok is not in lib.sh"; exit 1; }
err="$(mktemp)"; trap 'rm -f "$err"' EXIT
ok() { if files_tar_ok "$1" "$err"; then echo "  ok   (exit $1) $2"; else echo "FAIL: should be ok: $2"; exit 1; fi; }
bad() { if files_tar_ok "$1" "$err"; then echo "FAIL: should fail: $2"; exit 1; else echo "  fail (exit $1) $2"; fi; }

: > "$err"; ok 0 'a clean archive'
printf 'tar: files/recordings/abc.wav: file changed as we read it\n' > "$err"; ok 1 'a recording written mid-call'
printf 'tar: files: file changed as we read it\ntar: files/x.wav: file changed as we read it\n' > "$err"; ok 1 'two files changed'
printf 'tar: files/x.wav: file changed as we read it\ntar: files/y.wav: Cannot open: Permission denied\n' > "$err"; bad 1 'a changed file AND an unreadable one'
printf 'tar: files/y.wav: Cannot open: Permission denied\n' > "$err"; bad 2 'a fatal error'
: > "$err"; bad 1 'exit 1 with no message'
printf 'tar: files/x.wav: file changed as we read it\n' > "$err"; bad 2 'exit 2 even with only the changed-file message'
echo "PASS: tar's exit status judged right: only a file written mid-backup is let through"
