#!/usr/bin/env bash
# Places the calls the platform asks for (owner, 22 Dec 2026: outgoing calls on
# our own voice line). Every two seconds it asks the API on this server:
#   dial <uuid> <+number>   → a call file for Asterisk, rung by [outgoing]
#   anything else           → nothing to do
# The API decides who is rung and when (apps/api/src/telephony/outgoing-calls.ts);
# this only passes it on, and only for a well-formed id and number.
set -uo pipefail
API_PORT="${API_PORT:-4000}"
SPOOL="${ASTERISK_SPOOL:-/var/spool/asterisk}"
CTL="${ASTERISK_CTL:-/var/run/asterisk/asterisk.ctl}"
RING_SECONDS="${OUTGOING_RING_SECONDS:-45}"
[ -n "${LOCAL_VOICE_SECRET:-}" ] || { echo "outgoing calls: LOCAL_VOICE_SECRET is empty"; exit 1; }
mkdir -p "$SPOOL/outgoing" "$SPOOL/tmp"
if [ "$(id -u)" = "0" ]; then chown asterisk:asterisk "$SPOOL/outgoing" "$SPOOL/tmp"; fi

while :; do
  sleep 2
  # Not while Asterisk is starting: the call would be reported as never placed.
  [ -S "$CTL" ] || continue
  # The secret goes in on standard input, not on the command line.
  answer="$(printf 'secret=%s&max=%s' "$LOCAL_VOICE_SECRET" "${MAX_CONCURRENT_CALLS:-30}" \
    | curl -fsS --noproxy '*' --max-time 5 --data-binary @- "http://127.0.0.1:${API_PORT}/api/voice-local/outgoing/next" 2>/dev/null)" || continue
  [[ "$answer" =~ ^dial\ ([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\ (\+[0-9]{10,15})$ ]] || continue
  uuid="${BASH_REMATCH[1]}"; number="${BASH_REMATCH[2]}"
  file="$SPOOL/tmp/$uuid.call"
  # Archive: no — the file holds a citizen's number and is deleted by Asterisk.
  cat > "$file" <<CALL
Channel: Local/s@outgoing/n
CallerID: <${TOLLFREE_E164:-}>
MaxRetries: 0
WaitTime: $((RING_SECONDS + 15))
Application: NoOp
Setvar: __OUTUUID=${uuid}
Setvar: __OUTNUM=${number}
Setvar: OUTRING=${RING_SECONDS}
Archive: no
CALL
  if [ "$(id -u)" = "0" ]; then chown asterisk:asterisk "$file"; fi
  # Moved in whole: Asterisk reads a call file the moment it appears.
  mv "$file" "$SPOOL/outgoing/"
  echo "outgoing call $uuid handed to Asterisk"
done
