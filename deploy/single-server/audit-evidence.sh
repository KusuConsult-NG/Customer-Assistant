#!/usr/bin/env bash
# READ-ONLY evidence for PRODUCTION_STABILITY_AUDIT.md. Changes nothing: no
# restart, no write, no migration. Prints counts and settings NAMES, never a
# secret's value and never a log line (log lines can hold citizens' numbers).
#   sudo ./audit-evidence.sh > ~/audit-evidence.txt 2>&1
set -u
cd "${AUDIT_DIR:-$(dirname "$0")}" || exit 1
[ -f server.env ] || { echo "Run from deploy/single-server, or set AUDIT_DIR to it."; exit 1; }
dc() { docker compose --env-file server.env -f docker-compose.yml "$@"; }
h() { printf '\n===== %s =====\n' "$*"; }

h "1. Host"
date -u; uptime; df -h / | tail -1; free -m | sed -n 1,2p
[ -f /var/run/reboot-required ] && echo "REBOOT REQUIRED" || echo "no reboot pending"
apt list --upgradable 2>/dev/null | grep -c upgradable | sed 's/^/upgradable packages: /'
echo "ssh PasswordAuthentication: $(sshd -T 2>/dev/null | awk '/^passwordauthentication/{print $2}')"
systemctl is-active fail2ban 2>/dev/null | sed 's/^/fail2ban: /'

h "2. Deployed code"
git log --oneline -1; tail -5 releases.log 2>/dev/null || echo "no releases.log"

h "3. Containers (state, health, restarts)"
for c in $(dc ps -q); do docker inspect -f '{{.Name}} status={{.State.Status}} health={{if .State.Health}}{{.State.Health.Status}}{{end}} restarts={{.RestartCount}} started={{.State.StartedAt}} oom={{.State.OOMKilled}}' "$c"; done
docker stats --no-stream --format '{{.Name}} cpu={{.CPUPerc}} mem={{.MemUsage}}'
docker system df
echo "rollback images:"; docker images --format '{{.Repository}}:{{.Tag}} {{.CreatedSince}}' | grep ':previous' || echo "NONE (rollback.sh has nothing to restore)"

h "4. Configuration: NAMES set in server.env (values never printed) vs the example"
comm -3 <(grep -oE '^[A-Z0-9_]+' server.env | sort -u) <(grep -oE '^#? ?[A-Z0-9_]+=' server.env.example | tr -d '# =' | sort -u) | sed 's/^\t/only in example: /;t;s/^/only in server.env: /'
for v in BACKUP_REMOTE LOCAL_VOICE_LLM_MODEL LOCAL_VOICE_STT_MODEL LOCAL_VOICE_MAX_CALLS LOCAL_VOICE_PIPELINE LOCAL_VOICE_ASK_LANGUAGE; do
  val="$(grep -E "^$v=" server.env | cut -d= -f2-)"
  case "$v" in LOCAL_VOICE_LLM_MODEL|LOCAL_VOICE_STT_MODEL|LOCAL_VOICE_MAX_CALLS|LOCAL_VOICE_PIPELINE|LOCAL_VOICE_ASK_LANGUAGE) echo "$v=${val:-<unset>}";; *) echo "$v: $([ -n "$val" ] && echo set || echo EMPTY)";; esac
done

h "5. API events, last 24 h (counts only)"
dc logs --since 24h api 2>/dev/null | grep -oE 'voice_local_[a-z_]+|outcome=[a-z_]+|[a-z_]+_(error|failed|failure|timeout|refused|alert)|ERROR \[[A-Za-z]+\]|WARN \[[A-Za-z]+\]' | sort | uniq -c | sort -rn | head -60

h "6. Calls, last 7 days (database, read-only)"
dc exec -T postgres sh -c 'psql -U "$POSTGRES_USER" -d ace -At -F " | "' <<'SQL'
select 'calls per day', to_char("startedAt",'YYYY-MM-DD'), count(*), round(avg("durationSeconds")) from call_logs where "startedAt" > now()-interval '7 days' group by 2 order by 2;
select 'call status', status, count(*) from call_logs where "startedAt" > now()-interval '7 days' group by 2;
select 'failovers (7d)', status, count(*) from system_events where kind='voice_failover' and "createdAt" > now()-interval '7 days' group by 2;
select 'last backup event', status, "createdAt" from system_events where kind='backup' order by "createdAt" desc limit 1;
select 'open callbacks', count(*) from callback_requests where status in ('PENDING','DUE','IN_PROGRESS');
select 'duplicate open callbacks per contact', count(*) from (select "contactId" from callback_requests where status in ('PENDING','DUE','IN_PROGRESS') group by 1 having count(*)>1) d;
select 'db size', pg_size_pretty(pg_database_size('ace'));
select 'connections', count(*) from pg_stat_activity;
select 'deadlocks/conflicts', deadlocks, conflicts from pg_stat_database where datname='ace';
SQL

h "7. Redis / BullMQ"
dc exec -T redis sh -c 'redis-cli INFO memory | grep -E "used_memory_human|maxmemory_human"; redis-cli INFO stats | grep -E "evicted_keys|rejected_connections"; for k in $(redis-cli --scan --pattern "bull:*:wait"); do echo "$k $(redis-cli LLEN $k)"; done; for k in $(redis-cli --scan --pattern "bull:*:failed"); do echo "$k $(redis-cli ZCARD $k)"; done' 2>&1 | head -30

h "8. Asterisk / SIP"
dc exec -T bridge asterisk -rx "core show channels count" 2>&1
dc exec -T bridge asterisk -rx "pjsip show registrations" 2>&1 | tail -6
dc exec -T bridge asterisk -rx "pjsip show contacts" 2>&1 | grep -E "Contact:|Avail|Unavail" | sed -E 's/sip:[^@]*@/sip:***@/' | head -10
dc logs --since 24h bridge 2>/dev/null | grep -oE 'WARNING\[[0-9]+\]\[[^]]*\] [a-z_]+\.c|ERROR\[[0-9]+\][^:]*: [a-z_]+\.c|Concurrent call ceiling reached' | sed -E 's/\[[0-9]+\]//; s/\[C-[0-9a-f]+\]//' | sort | uniq -c | sort -rn | head -15

h "9. Caddy (HTTP status counts, 24 h)"
dc logs --since 24h caddy 2>/dev/null | grep -oE '"status":[0-9]{3}' | sort | uniq -c | sort -rn | head

h "10. Backups"
ls -lt backups 2>/dev/null | head -5; du -sh backups 2>/dev/null
systemctl list-timers --all 2>/dev/null | grep -iE "backup|ace" || crontab -l 2>/dev/null | grep -i backup

h "11. TLS certificate"
echo | timeout 15 openssl s_client -connect "$(grep -E '^DOMAIN=' server.env | cut -d= -f2)":443 -servername "$(grep -E '^DOMAIN=' server.env | cut -d= -f2)" 2>/dev/null | openssl x509 -noout -enddate
echo "done"
