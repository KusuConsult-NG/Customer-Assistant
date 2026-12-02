# Production Stability Audit — Plateau State Citizen Contact Centre

**Date:** 2 Dec 2026 · **Code audited:** `main` at `f6f62a6` (#211), deployed 04:34 UTC · **Server evidence:** `audit-evidence.sh`, run by the owner at 05:02 UTC (§3) · **Mode:** read-only. Nothing was changed, restarted, migrated or deployed for this audit.

## How to read this

- **Verified** means the evidence was seen directly: in the repository, in CI, or in output the owner pasted from the server during this work (26 Nov – 2 Dec).
- **Pending server evidence** means the claim needs the read-only script `deploy/single-server/audit-evidence.sh`, run on the server. This audit's environment cannot reach the server. Those items are not stated as facts here.
- This audit **builds on** the existing register in `docs/reliability/`. Those files are not repeated here: `PRODUCTION_AUDIT.md`, `DEFECT_REGISTER_2026-11-30.md`, `USER_ACTIONS_REQUIRED.md` and `PRODUCTION_READINESS_SCORECARD.md`. Where an item already exists there, it is referenced by its ID.

Severity:
- **P0**: citizens get wrong service now, or data is at risk.
- **P1**: likely to cause the next incident.
- **P2**: weakens recovery or diagnosis.
- **P3**: hygiene.

---

## 1. The main finding: why fixing one defect reveals another

Every defect found on a live call between 26 Nov and 1 Dec **had passed CI**. The list includes spoken "full stop", place names inserted into speech, a call switching to Pidgin, a garbled question declined as a topic, saves the model claimed but never made, and a location saved unconfirmed. The pattern is structural, not bad luck:

| Evidence (verified) | Meaning |
|---|---|
| 208 commits and 68 merged PRs into `main` in 7 days, from several parallel agent sessions (39 `claude/*`, 14 `kusu/*`, 9 `fix/*` branches). | No change is tested against the others that land the same day. |
| `voice-local/voice-session.ts` changed **64 times in 14 days**. It is 2,841 lines long. `local-voice.service.ts` changed 34 times; `call-setup.ts` 30 times. | The live call path is the most-edited code in the repository. |
| 51 commits in 14 days are fixes ("fix/repair/restore/again/regress"); 2 are reverts. | Much of the work is correcting earlier work. |
| CI runs a fake model on clean text. The 5 suites that use a **real Asterisk/SIP** stack skip in CI (`ASTERISK_E2E`, `SIP_E2E`… are never set in `ci.yml`). | The parts that fail in production (recognition, the real model, the phone audio) are not in the gate. |
| The real-model check runs at deploy only as `--refusals-only`. The full `conversation-check.js` is run by hand. | Behaviour against the real model is not a release gate. |
| Example, 1 Dec, call `95994c45`: a language feature (bare-word switching) and a recognition boost (`Pidgin` keyterm) were each merged and tested on their own. Together they turned "PICTDA" into a switch to Pidgin. | **Most of these defects come from changes interacting**, which no single PR's tests can see. |

**Root cause:** releases are gated only on tests that cannot reproduce the conditions under which the line fails: real voices, real recognition, the real model, and several changes together. With 30+ merges a day into the call path, interaction defects reach callers faster than test calls find them.

**What fixes this** is not more care on each fix. It needs:
- a release gate that **replays real calls** through the real pipeline (§5, R1);
- **automatic checks on every finished call** (R2);
- **fewer, serialised changes** to the call path (R3).

---

## 2. Findings

### 2.1 Process and release (verified unless marked)

| ID | Sev | Finding | Evidence | Root cause | Proposed correction | Regression prevention |
|---|---|---|---|---|---|---|
| A1 | P0 | Releases are gated on tests that miss the real failure modes. | §1 table; every defect 26 Nov – 1 Dec passed CI. | A fake model and clean text in CI; real-stack suites skipped. | **R1**: a call-replay gate. Caller audio from recorded calls is streamed through real recognition and the real model, with stand-in tools, and checked against invariants before release. | Every production defect adds its call to the replay set (R1 is the regression register for voice). |
| A2 | P0 | Uncoordinated, high-volume change to the call path. | 64 edits to `voice-session.ts` in 14 days; parallel sessions merging. | No merge queue, no owner for the voice path, no freeze. | **R3**: one merge path for `voice-local/`. Changes are serialised through a queue, and each must pass R1 on top of the current `main`. | `AGENTS.md` rule (owner approval). |
| A3 | P1 | Post-deploy verification checks liveness only. | `deploy.sh` waits for `/api/health` and the site through Caddy (lines 121–154). There is no voice journey check and no automatic rollback. | The deploy cannot place or simulate a call. | Post-deploy smoke test: a synthetic call over the local AudioSocket hears the opening, answers "English", and gets a reply. On failure, run `rollback.sh` automatically, with operator confirmation. | The smoke test is part of `release.sh`, and its result goes into `releases.log`. |
| A4 | P0 | No staging environment. All verification happens on the production line. | `USER_ACTIONS_REQUIRED.md` Action 3; Scorecard §5 (2/10). | There is only one VPS. | Provision staging VPS #2 (owner action). Until then, R1 is the closest substitute. | The deploy refuses without a staging pass once staging exists. |
| A5 | P2 | The owner has one fragile route into the server during an incident. | 27 Nov: SSH works only through the WireGuard tunnel "Katie", whose log shows constant `IPv4 packet with disallowed source address` and handshake time-outs, and sessions reset after login. The MTN Cloud console is not accessible to the owner. | The tunnel's `AllowedIPs` and the VPN's MTU or routing (owner side); there is no second access path. | Fix the tunnel's AllowedIPs/MTU. Add a second path: key-only SSH through the existing Cloudflare Tunnel (Cloudflare Access), plus restored MTN console access. | Document both paths in `OPERATIONS_MANUAL.md`, and test them monthly. |
| A6 | P2 | The deploy can't run without `sudo`, because nightly backups are root-only. | 2 Dec: `backups/20261201T092651Z can only be read by root`. | `backup.sh` (run by root) creates directories the deploy user can't read. | Create backups with a group the deploy user belongs to, or run the deploy only as root (pick one, and document it). | `release-test.sh` covers a deploy after a root-run backup. |

### 2.2 Voice line correctness

| ID | Sev | Finding | Evidence | Root cause | Status / correction |
|---|---|---|---|---|---|
| V1 | P0 | A misheard word switched the call's language. | Call `95994c45`: "Pidgin. Pidgin. Pigga…" switched an English call to Pidgin. | `midCallLanguageSwitch` took a bare language name as a request. | **Fixed in #211, deployed 2 Dec.** Unit-tested (the live utterance is in the table). **Live verification pending** (test call). |
| V2 | P1 | A garbled question was declined as a real topic, with a callback offered. | Same call, four times ("who eats that tongue"). | `KNOWLEDGE_RULE` outranked the NOISY LINE rule. | **Fixed in #211.** Scenario C10. **Pending:** the full real-model check on the server, and a test call. |
| V3 | P1 | The recognition boost list contains `Hausa` and `Pidgin`. Boosted words were measured inserting themselves into speech. | 27 Nov streaming test: boosting place names produced "Kabong", "Rock" and "East" in ordinary speech. "PICTDA" was heard as "Pidgin" on 1 Dec. | The language feature added the words to `localLineRecognitionTerms()` without the streaming measurement. | Measure with the streaming replay on call `95994c45` and earlier calls before changing anything. |
| V4 | P1 | "Projects in Kwan Pan (Qua'an Pan)" was declined, though the index holds 545 projects by LGA. | Call `95994c45`. | **Not established.** Possibly an LGA spelling or alias that search does not normalise. | Reproduce with `search-knowledge` on "Kwan Pan", "Quan Pan" and "Qua'an Pan", then fix at the root. |
| V5 | P2 | Saved locations can be inconsistent with the State's geography. | The owner's record read "PRTV, Riyom ward, Jos South". Riyom is an LGA, not a Jos South ward. | There is no ward register (Plateau has 325 wards; the INEC list is not loaded). The read-back (#144) catches some cases. | Load the official ward list (owner to supply), and check the ward against its LGA. |
| V6 | — | Already registered: slow answers (D1), Pidgin through English recognition (D25), Spitch latency variance (D10), no 30-call load test (D9), OpenAI credit exhaustion (D21). | `DEFECT_REGISTER_2026-11-30.md` | — | Unchanged. See that register. |

### 2.3 Concurrency and data integrity

| ID | Sev | Finding | Evidence | Assessment |
|---|---|---|---|---|
| C1 | P2 | "One open callback per citizen" is enforced by a read and then a create, not atomically. | `telephony/handoff-callback.ts:94` (`findFirst`, then create). | Two calls from the same number at the same moment can create two callbacks, so two officers ring one citizen. Rare. The script's query `duplicate open callbacks per contact` measures it. Fix: a transaction with an advisory lock on the contact, or a partial unique index (a schema change, so it needs the migration discipline in §4). |
| C2 | P3 | Callback and booking references are unique by check, not by a constraint. | Schema: `@@index([organizationId, reference])`, with no `@unique`. | A documented decision (a constraint on an existing table needs `--accept-data-loss`). Lookups are scoped to the caller's own records. Accept, and record in `KNOWN_LIMITATIONS.md`. |
| C3 | ok | WhatsApp inbound de-duplication. | `Message.externalId @unique`, with P2002 handled as `whatsapp_duplicate_delivery_ignored` (`whatsapp.service.ts:452–472`). | Sound. |
| C4 | ok | Call ceiling. | Asterisk `GROUP_COUNT(inbound) > 30`; the AudioSocket server's `maxConnections = LOCAL_VOICE_MAX_CALLS (30)`. | Sound in code. The **effective** ceiling is lower while Spitch is on its 3-concurrent tier (Action 1). |
| C5 | ok | The booking overlap guard is a database `EXCLUDE` constraint, checked at boot. | `db-readiness.ts`, and `deploy.sh` applies it. | Sound. |
| C6 | ok | Call logs and ticket numbers are unique at the database. | `CallLog.callSid @unique`, `Ticket.ticketNumber @unique`. | Sound. |

### 2.4 External providers and resilience

| ID | Sev | Finding | Evidence | Assessment |
|---|---|---|---|---|
| E1 | ok | Provider calls on the voice path carry time-outs or abort signals. | Every `fetch` in `voice-local/*.ts` passes a `signal` (verified by inspection). | Sound. |
| E2 | ok | Spitch has a semaphore and a circuit breaker, with fast fail-over to the backup line. | `spitchCircuitState()`; `AGENTS.md` invariants. | Sound. The fail-over target (ElevenLabs Creator) caps at 10 calls (Action 5). |
| E3 | P1 | Running out of model credit is found by callers. | D21: the OpenAI account ran out of credit on 1 Dec, and live calls failed over. | No quota or balance alert. The provider-health checks prove the key works, not that credit remains. Add a balance or usage alert (Action 8). |
| E4 | P1 | A process-level rejection guard exists only for Redis errors. | `main.ts:35`: `unhandledRejection` → `redisRejectionGuard`, which rethrows everything else. | That rethrow is deliberate (it crashes on unknown errors). **Pending:** the container restart counts in the script show whether it happens in production. |

### 2.5 Infrastructure, monitoring and recovery

| ID | Sev | Finding | Evidence | Assessment / correction |
|---|---|---|---|---|
| I1 | P0 | Backups may exist on the server only. | D7: every deploy warns `BACKUP_REMOTE is empty`. | **Pending server evidence** (the script prints whether it is set). If it is empty, the server is a single copy of every citizen record (Action 2, owner). |
| I2 | P0 | One server holds everything (SPOF). | Scorecard §5. | Owner action (VPS #2). Documented limitation until then. |
| I3 | P1 | The disk filled to 86% unnoticed. Old images were never cleaned up. | 2 Dec: 81 GB used of 99 GB. `docker image prune -f` reclaimed **13.85 GB** from about 90 old builds. | The deploy keeps `:previous` (named) for rollback, but never removes older nameless images. **Correction:** prune nameless images after a successful deploy, keeping `:previous` (`rollback.sh` is unaffected: `prune` never removes named images). Add a disk alert at 80% (I4). |
| I4 | P1 | The outside monitor covers only the site, the database, voice status and TLS. | `scripts/monitor/check-production.sh`, run from GitHub Actions every 5 minutes. This independence from the server is good. | **Missing:** disk, memory, backup age, call-failure rate, provider quota, container restarts. Add a server-side health endpoint that reports these (read-only), and alert from the outside monitor. |
| I5 | P1 | The server needs a restart and is behind on security updates. | 27 Nov login banner: "System restart required", 132 updates (20 security). | **Pending server evidence** (the script reports both). A restart drops calls, so schedule it in a quiet window with owner approval. |
| I6 | P2 | SSH uses password login. | 27 Nov: a password prompt, then resets consistent with a guard. | **Pending server evidence** (`sshd -T`, fail2ban). Correction: key-only login (owner approval). |
| I7 | ok | A disaster-recovery drill, a backup-integrity test and a release/rollback test run in CI. | `ci.yml` job: `backup-tar-test.sh`, `dr-drill.sh`, `release-test.sh`. | Good. These run against a simulated server, not production. |
| I8 | ok | The deploy waits for calls, checks CI on the exact commit, takes a backup, runs the refusal check, keeps `:previous` and records the release. | `deploy.sh` / `release.sh` / `releases.log` (observed 2 Dec). | Good: most of Part 10 already exists. Gaps: A3 (no journey smoke test) and I1 (backup verified off-server). |

---

## 3. Server evidence (collected 2 Dec 2026, 05:02 UTC, read-only)

`audit-evidence.sh` was run by the owner. It prints counts and setting names and states, never values.

**Confirmed problems:**

| Finding | Evidence | Effect on this audit |
|---|---|---|
| I1 | `BACKUP_REMOTE: EMPTY`; 4 backups (7.7 GB), all on this server. | **Confirmed P0.** |
| I1b (new) | `BACKUP_ENCRYPTION_KEY` is not set in `server.env`. | **New P0.** Backups are unencrypted, which matters as soon as they leave the server. |
| C1 | `duplicate open callbacks per contact: 2`. | **Raised to P1. It has happened in production.** |
| E3 | Fail-overs in 7 days: `openai_no_credit` 2, `openai_error` 3. | **Confirmed P1.** |
| I5 | `REBOOT REQUIRED`; 114 upgradable packages. | **Confirmed P1.** |
| I6 | `PasswordAuthentication yes`; fail2ban inactive. | **Confirmed P1.** Only the firewall allowlist protects SSH. The 27 Nov resets were therefore not a fail2ban ban, which supports A5 (the VPN tunnel). |
| I3 | Disk 67% (32 GB free) after the 13.85 GB image clean-up; **build cache 48.1 GB, 43.5 GB reclaimable**. | **Revised:** the build cache is the main consumer and grows on every build. Correction: prune the build cache after a successful deploy (`docker builder prune --filter until=72h`). Rollback is unaffected. |
| D1 (new) | `LOCAL_VOICE_MAX_CALLS=20` and `LOCAL_VOICE_LLM_MODEL=gpt-4.1` in production, while `AGENTS.md` states 30 and `gpt-4o`. `MAX_CONCURRENT_CALLS` is also set (value not printed). | **New P1: configuration drift.** Production and the documented invariants disagree. The owner decides which is intended; then the documents and a startup check are made to agree. |
| L1 (new) | API events in the last 24 h: 1. Every deploy recreates the container (5 deploys in 17 h), and the old log only survives as a `.gz` file. | **New P2.** There is no searchable log across deploys, so incidents are hard to trace. |
| H1 (new) | Caddy returned `502` 11 times in 24 h. | **New P2.** These most likely fell during the 5 restarts (each deploy is a short dashboard outage). Not proven: the times weren't collected. |
| — | `server.env` names not in `server.env.example` (21): ELEVENLABS_*, SPITCH_*, LLM_*, META_*, WHATSAPP_*, YARNGPT_*, MAX_CONCURRENT_CALLS and others. | **P3.** The example no longer documents production. Update it (names only). |

**Confirmed healthy:**

| Item | Evidence |
|---|---|
| Containers | All 7 healthy, **0 restarts, no OOM kills**. Memory low (api 117 MB of 2 GB; host 28.8 GB available of 32 GB). E4 not observed. |
| Rollback | `ace-api:previous`, `ace-web:previous` and `ace-bridge:previous` are present. |
| Telephony | AlphaTech registration `Registered`; contact `Avail`, RTT 22.5 ms. The ElevenLabs trunk is unqualified (no OPTIONS), which is expected. |
| Data stores | Redis 1.8 MB of 512 MB, no evictions or rejected connections, no queued or failed BullMQ jobs. PostgreSQL 16 MB, 11 connections, 0 deadlocks. |
| Backups | The nightly `ace-backup.timer` runs; the last backup event is `ok` (04:28 UTC, the pre-deploy backup). |
| TLS | Valid until 23 Feb 2027. |
| Volume | 151 calls in 7 days (16–39 a day), all `COMPLETED`. Average length is rising, 54 s → 153 s. |

## 4. Proposed remediation order

| # | Work | Fixes | Needs |
|---|---|---|---|
| 1 | Run the evidence script, and complete §2 with what it shows. | I1, I5, I6, E4, C1 (facts) | The owner runs it (read-only). |
| 2 | **R1: the call-replay release gate.** Recorded calls (caller channel only) are streamed through real recognition and the real model, with stand-in tools, and checked against invariants: language changes only on request; no "no information about <nonsense>"; no unbacked save or registration claim; no repeated answered question; no spoken punctuation. It is wired into `release.sh` beside `--refusals-only`. | A1, V3 (the measurement tool), regression prevention | Engineering. It uses recordings already on the server, which never leave it. Cost: provider minutes per release. |
| 3 | **R2: an automatic check on every finished call.** The same invariants, plus caller distress signals ("you didn't hear me", "can you hear me", repeated questions), as a daily list on the System Health page. A flagged call becomes an R1 case. | Finding new defects before the owner does | Engineering |
| 4 | **R3: change control for `voice-local/`.** A merge queue, one session at a time, and R1 must pass on top of the current `main`. | A2 | **Owner approval** (an `AGENTS.md` rule). |
| 5 | Post-deploy journey smoke test, with rollback on failure. | A3 | Engineering; **owner approval** for automatic rollback. |
| 6 | Measure the recognition boost (`Hausa`/`Pidgin` keyterms), then fix "Kwan Pan" search. | V3, V4 | Engineering (evidence first). |
| 7 | Disk and backup-age alerts, and pruning old images and the build cache after deploy. | I3, I4 | Engineering |
| 7b | Configuration-drift check: the api reports its effective call limit and model on the System Health page; documents and production made to agree. | D1 | **Owner decides** 20 or 30 calls, and gpt-4.1 or gpt-4o. |
| 8 | Atomic callback de-duplication, and a report of the 2 citizens with duplicate open callbacks for officers to merge by hand (no automatic deletion). | C1 | Engineering; a schema change only if needed (see C1). |
| 9 | Off-server backups, staging VPS, Spitch tier, AlphaTech channels, ElevenLabs capacity, OpenAI budget alert, OS restart window, key-only SSH, second access path. | I1, I2, A4, A5, E3, I5, I6, C4 | **Owner and vendor actions** (`USER_ACTIONS_REQUIRED.md`). |

The 10 documents named in the directive, and how they map to what exists:

| Document | Status |
|---|---|
| `PRODUCTION_STABILITY_AUDIT.md` | This file. |
| `ROOT_CAUSE_REGISTER.md` | Exists. |
| `REGRESSION_TEST_REGISTER.md` | Exists. |
| `BACKUP_AND_RECOVERY_PROCEDURES.md` | Exists as `BACKUP_AND_DISASTER_RECOVERY.md`. |
| `PRODUCTION_READINESS_STATUS.md` | Exists as `PRODUCTION_READINESS_SCORECARD.md`. |
| `PRODUCTION_INCIDENT_REGISTER.md` | Missing: will be created from the defect register and this week's calls. |
| `PRODUCTION_DEPLOYMENT_LOG.md` | Missing: will be generated from `releases.log`. |
| `INFRASTRUCTURE_HEALTH_REPORT.md` | Missing: from the evidence script. |
| `EXTERNAL_PROVIDER_HEALTH_REPORT.md` | Missing: from `/api/diagnostics/providers`. |
| `KNOWN_LIMITATIONS.md` | Missing: will collect I2, C2, A4, D25 and others. |

## 5. Approvals required before implementation

1. **Approval to begin items 2, 3, 6 and 7.** These are engineering-only changes. Each goes through PR → CI → owner merge → deploy.
2. **The R3 merge rule** in `AGENTS.md` (owner).
3. **Automatic rollback** after a failed smoke test (owner).
4. **The owner and vendor actions in item 9.** Above all, `BACKUP_REMOTE` and `BACKUP_ENCRYPTION_KEY`, **both confirmed unset**.
5. **The intended values** for `LOCAL_VOICE_MAX_CALLS` (20 now, 30 documented) and the model (`gpt-4.1` now, `gpt-4o` documented).

Nothing above has been implemented. Nothing on the server has been changed for this audit.
