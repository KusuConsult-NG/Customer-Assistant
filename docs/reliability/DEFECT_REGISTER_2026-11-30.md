# Defect register — local voice line, 30 November 2026

How this is kept: each defect has the **evidence** that showed it (production logs or a deploy check, never a guess), its **root cause**, the **fix**, and how the fix was **verified**. "Verified" says exactly what was run. Anything that has not been heard on a live call yet says so.

## Open

| # | Defect | Evidence | Root cause | Next step | Owner |
|---|---|---|---|---|---|
| D1 | **Answers are slow**: about 5 s from the caller finishing to the answer, 10–16 s on some turns. | 30 production turns (`voice_local_turn`, `first_audio_ms`, `model_ms`). | The model (`gemini-3.8-flash`) takes about 2.5 s per call with ~14k tokens of instructions and tool definitions, and any turn that searches made **two** model calls in a row. Search itself is 0.5 s (max 1.0 s). There were no provider retries. A "lite" model is not on this account (latency probe: HTTP 404). | The line's own search before the model answers (PR below) removes one model call per question. Then measure again, and decide on trimming the instructions using the full conversation check. | Engineering |
| D12 | **#193 made the flow worse** (reported from live calls after deploying 4dcee97): several fillers in one reply in English and Hausa, Hausa answers ignored so the agent repeated its question, and the agent speaking while the caller was still talking. | The owner's test calls, 30 Nov 2026. | #193 treated a caller's words during the wait as a repeat and dropped them (Hausa answers were often read as repeats), and its hold line could play after the first filler and over the caller. | This PR reverts #193's repeat handling: the caller's words always reach the model and continue their turn; hold lines are off by default (`LOCAL_VOICE_HOLD_AFTER_MS` unset = off), so at most one filler per reply. D2 (callers repeating) is reopened and depends on D1. | Engineering |
| D2 | Callers had to repeat themselves (reopened). | 18 restarts in ~20 turns. | Slow answers (D1): callers repeat during the wait. | #193's attempt was reverted (D12). The line's own search (#194) shortens the wait; measure live before anything else. | Engineering |
| D7 | **Backups only on this server.** | Every deploy warns: `BACKUP_REMOTE is empty`. | The off-server destination isn't set. | The owner names a destination; then set `BACKUP_REMOTE`. | Owner |
| D8 | **Knowledge index out of date.** | #186, #189 and #192 changed six documents. | Documents are re-indexed by uploading them in the dashboard; that hasn't been done for these changes. | Upload the six files and withdraw the old copies; re-run the FAQ seed. | Owner |
| D9 | **30 simultaneous calls not load-tested.** | None yet. | Spitch tier concurrency and per-minute speech limits are unproven in practice. | A load test against a staging line. | Engineering + owner |
| D10 | **Spitch voice time varies a lot** (1.1–5.8 s for one 46-character sentence). | Latency probe, 3 runs per format. | Provider-side variation. `mulaw` looked faster on 3 runs, which isn't enough to act on. | Measure more runs before changing the format. The sample rate has to be confirmed, because mulaw has no header. | Engineering |

## Fixed

| # | Defect | Evidence | Root cause | Fix | Verified |
|---|---|---|---|---|---|
| D3 | The agent cut in on callers who paused. | 15 times callers were still talking when the agent began, in 6 h. | A turn ended after 1 s without new words. | #192: up to 1.5 s more after an unfinished sentence; the word-gap limit is 1.5 s. | Tests and mutation checks; merged. **Not yet heard live.** |
| D4 | A returning caller wasn't heard in another language. | Call `78288f06`: 2 of the caller's answers transcribed in 85 s. | Recognition started in the saved language. | #188: every caller is asked the language. | Whole-call test; deployed. |
| D5 | Things were said before the answer. | Deploy check (English and Hausa). | Only the held sentence was held, not the rest of the response. | #188. | Session test; deployed (the next check showed the right order). |
| D6 | The leadership generator would erase confirmed details. | `npm run leadership:apply` on a copy. | The details were inside the generated section. | #192. | The generator now writes no changes. |
| D11 | A made-up name next to the right office could be spoken once the line searched first. | Found while building D1's fix. | The added-facts check passes a sentence that shares any name with the result. | `unbackedHolder`: the office-holder's own name must be in the result. | Tests in English, Hausa and Pidgin; mutation check. |

## Rules this register follows
- No change to the model or provider without the full conversation check against the real model (AGENTS.md).
- A defect is closed when the fix is deployed **and** the counters show it on live calls: `talked_over_agent`, `carried_on`, `voice_local_prefetched_search`.
