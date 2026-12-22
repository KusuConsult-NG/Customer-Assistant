# CLAUDE.md — Engineering & Operational Rules

This project is the live **Plateau State Government Citizen Contact Centre** (`https://contact.plateaustate.gov.ng`, toll-free `+2348000000456`).

Read and obey **`AGENTS.md`** in full before making any code, infrastructure, or documentation change. All rules in `AGENTS.md` apply equally to Claude Code, Google Antigravity, and human engineers.

## Quick Mandatory Checklist Before Every Change

- [ ] **Branch isolation:** Work on a dedicated branch (`stabilisation/*` or `fix/*`); never push untested edits directly to `main` or modify production while another agent is active.
- [ ] **No banned providers:** Never introduce Microsoft Azure, Africa's Talking, DigitalOcean, Render, or Supabase.
- [ ] **Preserve production data & assets:** Never delete citizen records, recordings (`/data/files`), transcripts, tickets, the 200 Plateau State personas, 82 indexed documents (369 chunks), or 545 tracked projects.
- [ ] **Protect voice invariants:**
  - Keep the production call ceiling. Owner's decision, 18 Dec 2026: **5 calls at once** (`MAX_CONCURRENT_CALLS=5` in `bridge.env`) until the Spitch account is upgraded beyond Tier 1 (3 requests at once, 180 s of speech a minute), then back to 20. Callers beyond it wait in the bridge's waiting room (`QUEUE_MAX_CALLS`, `QUEUE_MAX_WAIT`) and are let in as a line frees. `LOCAL_VOICE_MAX_CALLS` in `server.env` stays 20, a backstop above the bridge's limit, so an admitted caller is never refused by the API and sent to ElevenLabs. Code default `30` when unset.
  - Keep Spitch punctuation stripping (no spoken `"full stop"` / `"comma"`).
  - Keep `SpitchTts` semaphore + circuit breaker (`spitchCircuitState()` fast-fail in `LocalVoiceService.register()`).
  - Never cache citizen PII in `tts-cache` (`isCacheable()`).
  - Fillers (owner's rule, 15 Dec 2026, replacing 2 and 10 Dec; thank-you OFF since 19 Dec 2026 because it talked over callers pausing mid-sentence, `LOCAL_VOICE_THANKS_FILLER=on` brings it back): at most one filler per reply, played from disk by the line: a thank-you from `THANKS_LINES` (only when switched on) only after the caller has answered a question the agent asked, or a lookup line from `LOOKUP_LINES` (and the Hausa/Pidgin ones) after a caller's question or as a lookup tool (`LOOKUP_TOOLS`) starts, when the reply has not started. No warm lines; the hold line ("I'm still with you") only when `holdNeeded` says the caller needs it, never because of silence alone, and in silent trial until `LOCAL_VOICE_HOLD_LINES=on` (owner, 22 Dec 2026). None on distress, a lookup line never repeated in a call; never add lookup-bridge phrases to the model's instructions. `LOCAL_VOICE_LOOKUP_LINES=off` returns to thank-you only.
- [ ] **Caller details (owner's rule, 20 Dec 2026):** the agent saves a caller's name, where they are calling from and any other number exactly as heard and NEVER reads them back, never asks them to confirm or spell them, and never asks about or reads out a phone number. Staff correct mistakes on the Call Review page (`/call-review`): the original transcript is kept, every change is audited, and a corrected name is what the next call greets them with. A doubtful name (a place, or one word) is flagged `nameNeedsCheck` and left out of the welcome back until staff check it.
  - New caller: name, then word for word "Where are you calling from?". Returning caller: "Are you still calling from [place]?"; on a no, "Where are you calling from?" (the old place is kept as `previousLocation`). No ward/community/LGA follow-ups.
  - Callback: always the number they are calling from, booked at once, never read out ("on the number you are calling from"). Only a withheld number is asked for, once.
  - Callbacks are booked but NOT placed automatically until the owner changes this rule (22 Dec 2026): never set `CALLBACK_AUTO_DIAL=1`. The agent asks "What day and time would suit you?" once, saves the answer in the caller's words (`preferredTime`), and never promises when the call will come.
- [ ] **"Sir" and "ma" (owner, 22 Dec 2026):** a woman is "ma", never "madam"; neither word until the line knows. The voice decides afresh on every call; a gender saved from an earlier call's voice is never used, only what the caller said or staff set on Call Review (`checkedGender`).
- [ ] **Protect Docker builds & secrets:** Never commit `server.env`, `bridge.env`, or credentials. Keep `deploy/single-server/backups` and `deploy/single-server/server.env` in `.dockerignore`.
- [ ] **Model changes:** never change `LOCAL_VOICE_LLM_MODEL` / `LLM_BASE_URL` / the model key without running `conversation-check.js` against the real model; `deploy.sh` runs its quick `--refusals-only` check itself and stops on a refusal.
- [ ] **Verify before claiming done:** Run `npm --workspace=@ace/api run build`, Jest regression tests, and confirm **100% green GitHub Actions CI** before recommending deployment or live test calls.
- [ ] **Honest reporting:** Never fabricate test outputs, load numbers, or vendor SLA claims. Distinguish directly verified facts from items requiring user or vendor confirmation (see `docs/reliability/USER_ACTIONS_REQUIRED.md`).
