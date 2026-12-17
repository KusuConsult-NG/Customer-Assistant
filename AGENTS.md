# Repository Engineering Rules — Plateau State Citizen Contact Centre

This repository powers the live **Plateau State Government Citizen Contact Centre** (`https://contact.plateaustate.gov.ng`, toll-free `+2348000000456`), operated for the **Plateau State Ministry of Information** covering all **58 MDAs** and **17 LGAs**.

Treat this codebase as **critical government production infrastructure**, not an experimental prototype. Every change must preserve service continuity, citizen privacy, and previously verified behaviour.

---

## 1. Non-Negotiable Architecture & Provider Invariants

1. **Approved Production Stack (Retain Unless Explicitly Authorised):**
   - **Host:** MTN Cloud Nigeria VPS (Docker Compose: Caddy, Next.js `web`, NestJS `api`, Asterisk 20 `bridge`, PostgreSQL 17, Redis 7.4 + BullMQ, Qdrant).
   - **Telephony:** AlphaTech PBX & SIP trunk (`+2348000000456`) → Asterisk 20 → local AudioSocket (`127.0.0.1:9092`).
   - **Primary Voice AI Pipeline (`LOCAL_VOICE_PIPELINE=1`):** Deepgram Nova-3 (STT) → OpenAI `gpt-4.1` (the voice line's model; `LOCAL_VOICE_LLM_MODEL` on the server decides, and a change is compared on the server with `conversation-check.js` first) → Spitch (primary Nigerian TTS, `jude` / `lucy`). The Governor's greeting is only ever the 3 approved recordings; `SPITCH_GOVERNOR_VOICE` is no longer used for calls (29 Nov 2026).
   - **Warm Voice Backup:** ElevenLabs Conversational AI (automatic failover when local registration returns `fallback <reason>` or an AudioSocket leg fails).
   - **Messaging:** Meta WhatsApp Cloud API.
   - **Networking:** Galaxy Backbone DNS + Caddy TLS + WireGuard administrative VPN.
2. **Prohibited Providers (Do NOT Introduce Without Explicit Written Approval):**
   - **Do NOT** reintroduce retired hosting providers: **DigitalOcean**, **Render**, or **Supabase**.
   - **Do NOT** introduce **Microsoft Azure** or **Africa's Talking**.
3. **Hard Capacity Ceiling:**
   - Production enforces a 20-call ceiling (Asterisk `GROUP_COUNT(inbound) > ${MAX_CONCURRENT_CALLS}` with `MAX_CONCURRENT_CALLS=20` in `bridge.env`, and `LocalVoiceService` `LOCAL_VOICE_MAX_CALLS=20` in `server.env`; code default is `30` when unset). Do not raise or bypass this ceiling without verified load-test evidence and upgraded upstream concurrency limits.
4. **Asset Preservation:**
   - Do **not** silently delete, truncate, or replace citizen records, call recordings (`/data/files`), transcripts, tickets, the 200 configured Plateau State caller personas (100 male, 100 female), the 82 indexed official documents (369 Qdrant vector chunks), or the 545 tracked government projects.
   - Never run destructive database migrations (`DROP TABLE`, `TRUNCATE`, irreversible column drops) without a verified backup and rollback plan.

---

## 2. Voice & Knowledge Base Invariants

1. **Approved Governor Greeting Recordings (Strict Lock):**
   - ONLY the 3 approved studio recordings bundled in `data/voice-assets/governor/` (`good-morning.wav`, `good-afternoon.wav`, `good-evening.wav`) may be played for the `<governor>` greeting (`StaticGovernorAudio`). Never synthesize the Governor's voice via Spitch, ElevenLabs, or any other AI TTS.
2. **No Synthetic Fillers or Robotic Punctuation:**
   - `SpitchTts.synthesize()` strips commas and sentence-final periods/colons so Spitch never speaks `"comma"` or `"full stop"` aloud. `SPITCH_KEEP_COMMAS=1` keeps commas in sentences of at most 120 characters; switch it on only after listening to it on the line.
   - Keep the breathing room in replies (`voice-session.ts`): `SENTENCE_GAP_MS` of silence between sentences, and sentences over `LONG_SENTENCE_CHARS` sent to the voice in parts split at a comma. Without them sentences ran into each other 0.16 s apart.
   - A word the voice says wrongly is fixed in `voice-local/pronounce.ts` (replies only, never the opening), with who confirmed it by ear and when, or on the server with `LOCAL_VOICE_PRONOUNCE="Word=Spelling"` in `server.env`. Listen first: `pronunciation-takes.js <word> <spelling…>` prints links to the line's own voices saying each spelling. `pronunciations-export.js` prints the old ElevenLabs dictionary as a starting point.
   - `LOCAL_VOICE_PREBUFFER_WAIT_MS` (default 2500) is how long a reply's first sentence waits for the rest: lower means less silence after the caller, at the risk of a pause between sentences. Tune it from the `voice_local_turn` / `voice_local_playback_underrun` log lines, not by guess.
   - A report is registered only after a clear yes to the PHASE 6 read-back: `create-ticket` with `summaryConfirmed` is refused in `VoiceSession` when the caller's last words begin with "No" (an ongoing emergency excepted).
   - **Outgoing connections are kept open (17 Dec 2026).** `config/http-keep-alive.ts`, installed first in `main.ts`, keeps HTTPS connections to OpenAI, Spitch and Deepgram's REST calls open for 30 s and remembers name lookups for 60 s: from the production server a new connection cost 0.45–0.77 s, and Node's fetch closed idle ones after 4 s, between a caller's turns. A model request on a connection the provider closed is asked once more (`withReconnect` in `llm.ts`, log `voice_local_llm_reconnect`). `HTTP_KEEPALIVE=off` returns to Node's defaults. Each request to the model is logged as `voice_local_model_round`; `deploy/single-server/turn-latency.py` summarises where callers' waits go.
   - **A reply OpenAI fails because it is busy is asked once more (17 Dec 2026).** When a Responses stream fails with `server_is_overloaded` or `server_error` before any text or tool call has come back, `streamResponses` in `llm.ts` waits 300 ms and asks once more (log `voice_local_llm_busy_retry`); before, the caller went straight to the backup line. Never retried after any of the reply was yielded, never more than once, never on other failures or on the caller's cancel, so a real outage still fails over quickly.
   - **A caller known by name hears a short opening (owner, 17 Dec 2026).** `returningOpening` in `call-setup.ts`: "Welcome back to the Plateau State Government Citizen Contact Centre. It's good to hear from you again, <name>. I'm <assistant>. This call is recorded." then the language question (every caller is still asked). The Governor's greeting and the full NDPA notice are for new callers only. After the language answer the location check is asked without "Welcome back, <name>." again (`greetedByName`). The first sentence and the notice are prerendered; the sentence with the name is never cached. The short notice's wording is for legal to confirm. `LOCAL_VOICE_SHORT_RETURNING_OPENING=off` gives every caller the full opening.
   - **Fillers (owner's rule, 15 Dec 2026, updated 16 Dec 2026): at most one per reply, at most two in an entire call (`LOCAL_VOICE_MAX_FILLERS`, default 2), and at most one thank-you filler per call — played from disk by the line, never said by the model.** A thank-you from `THANKS_LINES` in `voice-local/fillers.ts`, only once in a call when the agent's last words ended with a question and the caller has answered it, played when the reply is not ready `LOCAL_VOICE_ACK_AFTER_MS` (default 1500) after the caller stops. Or a lookup line from `LOOKUP_LINES` (and `HAUSA_LOOKUP_LINES`, `PIDGIN_LOOKUP_LINES`): after a caller's question (`isCallerEnquiry`) at the same delay, or as a lookup tool (`LOOKUP_TOOLS`: search-knowledge, check-booking, check-availability, payment-details) starts, in both cases only when the reply has not started. Never both in one reply, never a second thank-you in the same call, none on words of distress, never the same lookup line twice in a call, no hold lines and no warm line. When a thank-you filler plays, `withoutEchoedAck(..., { stripNameThanks: true })` strips an echoed opening `"Thank you, Name."` if followed by another sentence. Still never add `"Let me check"` / `"One second, please"` instructions to `agent-tool-catalog.ts` (RC-02). `LOCAL_VOICE_LOOKUP_LINES=off` returns to thank-you only; `LOCAL_VOICE_ACK_AFTER_MS=0` or `LOCAL_VOICE_MAX_FILLERS=0` switches all fillers off.
   - **Never put a language model or provider into production untested against the real model.** On 29 Nov 2026 the move to Gemini was deployed after CI alone (whose tests use a fake model), and Gemini refused three call shapes in turn: each refusal sent a caller to the backup line mid-call. `deploy.sh` now runs `conversation-check.js --refusals-only` (Hausa, Pidgin and English calls, each with a lookup) in the new image before replacing anything, and stops on any refusal. A change of `LOCAL_VOICE_LLM_MODEL`, `LLM_BASE_URL` or the model key also needs the full conversation check (`conversation-check.js <slug>`) read by a person. `voice-local-gemini-contract.spec.ts` holds every rule Gemini has enforced; add each new one there.
   - One rule per topic in the voice instructions. Contradictory rules (thank the caller by name / read the name back first; never say "let me check" / a persona suggesting it) made the model take a different side on different calls. The caller is looked up as the call connects, so `lookup-customer` runs on the first turn only when the caller status is unknown. The contact centre's model is given only `CONTACT_CENTRE_TOOLS`.
2. **Anti-Hallucination & Grounded Knowledge:**
   - **Knowledge rule (owner's decision, 29 Nov 2026): the knowledge index ONLY.** The assistant always searches first (`search-knowledge`) and answers only from what it returns, never from the model's own knowledge. If the index has nothing, it says it does not have that information and, in the same reply, offers a desk-officer callback. It never invents a name, figure, date or office. Enforced in code too: a sentence naming an office-holder is held until the index has been searched (`isOfficeClaim`). (Briefly replaced the same day by "own knowledge when confident"; reverted after the model named office-holders from memory, one not in the records.) Wording: `call-setup.ts` `KNOWLEDGE_RULE`, `knowledgeGuidance()`; change only with the owner's approval.
   - Never leak internal URLs (such as `tinyurl.com/accountabilityhub`) into knowledge docs or prompts.
3. **Citizen Privacy & TTS Cache Isolation:**
   - `isCacheable()` in `apps/api/src/voice-local/tts.ts` MUST prevent caching any utterance containing citizen names, phone numbers, reference numbers, or personalised text in the shared `tts-cache` directory. Only static generic prompts (greetings, NDPA disclosure, busy/fallback clips) may be cached on disk.
4. **NDPA Disclosure & Data Sovereignty Honesty:**
   - Every inbound call must play the NDPA recording/privacy disclosure before conversational capture.
   - Never claim that all AI inference occurs inside Nigeria when live audio/text traverses Deepgram, OpenAI, Meta, or ElevenLabs backup. Document cross-border data flows honestly in `docs/reliability/SECURITY_AND_PRIVACY_AUDIT.md`.

---

## 3. Change Control, Testing & Deployment Discipline

1. **Branching & Parallel Agents:**
   - Never allow two coding agents to modify the same production server or branch simultaneously.
   - Perform all stabilisation and feature work on dedicated branches (e.g. `stabilisation/*`, `fix/*`) and merge via reviewed pull requests.
   - **The voice line has ONE merge queue (owner-approved, 2 Dec 2026).** A pull request that touches `apps/api/src/voice-local/`, `apps/api/src/agent-tools/agent-tool-catalog.ts`, `apps/api/src/agent-tools/plateau-vocabulary.ts`, `infra/sip-bridge/` or `data/voice-replay-cases.json` is merged only when no other such pull request is open: one session at a time. Before merging, bring it up to date with `main` and run the call replay on top of it (`replay.js <slug>`, see §2). In the week to 1 Dec 2026 there were 208 commits and 68 merges into `main`, `voice-session.ts` changed 64 times in 14 days, and the defects callers met came from changes that each passed their own tests and broke each other (1 Dec: a recognition boost and a language rule turned "PICTDA" into a switch to Pidgin).
   - **Every defect found on a live call adds that call to `data/voice-replay-cases.json`** (call id, language, and why) in the pull request that fixes it, so it is replayed on every release after.
2. **Mandatory Pre-Deploy Verification:**
   - Every change MUST pass `npm --workspace=@ace/api run build`, all relevant Jest unit/regression suites, and **100% green GitHub Actions CI** before any production deployment or live call recommendation.
   - Never disable or skip failing tests merely to achieve a green CI build.
   - Never replace real integration checks with mocks and claim live production verification.
   - **The call replay is a release gate.** `deploy.sh` replays the calls in `data/voice-replay-cases.json` through the new release's recognition and real model (`apps/api/src/voice-local/replay.ts`) before any container is replaced, and stops on a rule a caller would hear broken. CI cannot see these failures: it uses a fake model and clean text. `DEPLOY_SKIP_REPLAY=1` is for emergencies only, and the reason is recorded in the release log.
   - **Every deploy ends with a test call, and rolls back when it fails (owner-approved, 2 Dec 2026).** After the new containers start, `deploy.sh` places one real call into the running api (`apps/api/src/voice-local/post-deploy-call.ts`, through `post_deploy_call` in `release.sh`). The opening must play, "English." (synthesised, so it goes through live recognition) must be answered, a real question must get more than a filler, and the line must not hand the call to the backup line. When it fails, `./rollback.sh --yes` runs at once, `test-call-failed` and `rolled-back` are recorded in `releases.log`, and the deploy fails. The test call is answered like any other but kept nowhere: no call log, contact, fail-over or quality record. `DEPLOY_SKIP_TEST_CALL=1` needs `DEPLOY_SKIP_REASON`, which is recorded.
   - **Every finished call is checked** against the same rules (`voice-local/call-quality.ts`); flagged calls are listed on System Health by rule code and turn, never by what was said. A flagged call is a candidate replay case.
3. **Production Deployment Safety:**
   - Do **not** restart production containers (`ace-api-1`, `ace-bridge-1`, `ace-postgres-1`) indiscriminately during active citizen call hours.
   - Check active calls (`asterisk -rx "core show channels count"`) before restarting `bridge` or `api`.
   - Always follow `docs/reliability/DEPLOYMENT_AND_ROLLBACK_RUNBOOK.md`.
4. **Secrets & Logs:**
   - Never commit `server.env`, `bridge.env`, API keys, passwords, JWT secrets, or citizen PII to Git, documentation, or build contexts (`.dockerignore` must exclude `deploy/single-server/server.env` and `deploy/single-server/backups`).
   - Never fabricate test results, uptime metrics, or vendor capacity claims. State clearly what was directly verified vs. what requires external vendor/account confirmation.
