# Citizen Contact Centre: GPT-6.2 Sol migration audit

- **Date:** 14 December 2026.
- **Scope:** the phone line's conversational model, moved from gpt-4.1 to gpt-6.2-sol on the OpenAI Responses API. The merged changes are PRs 242, 243 and 244 (plus 245, which re-merged 243 with no change).
- **Code audited:** `main` at `0195e22`. The baseline is `590c821`, the last commit before the migration.
- **Method:** I did not rely on earlier reports, including my own from the same session. Each claim below was checked again against code, a test run or a real API request.
- **Status labels:** **VERIFIED**, **IMPLEMENTED BUT UNVERIFIED**, **PARTIALLY IMPLEMENTED**, **NOT IMPLEMENTED**, **FAILED**, **BLOCKED**.

> **Conflict of interest.** The auditor (Claude Code) wrote the migration code under audit, in the same session. The evidence below is reproducible: commands and scripts are named so someone else can re-run them.

## 1. Verdict

**CONDITIONAL PASS.**

The voice call path is correct on gpt-6.2-sol: requests, tool calls, multi-turn, warm-up, cancellation and logging all work. It is not yet cleared to switch the production line. The migration's cost objective is unproven, and one confirmed defect would raise a false critical alert the moment the line is switched.

**Conditions before switching `LOCAL_VOICE_LLM_MODEL=gpt-6.2-sol` in production:**

1. **Fix F1, the false critical alert.** The OpenAI health check sends `max_tokens` to the configured model, which gpt-6.2-sol refuses. The staff health page and the outside monitor would then report "OpenAI: not working" as **critical**.
2. **Confirm OpenAI's per-token prices** for gpt-4.1 and gpt-6.2-sol (input, cached input, cache write, output). Without them, no cost claim in either direction can be made (section 9).
3. **Authorise and run the A/B/C benchmark** (section 10). It was not run because it is paid and needs approval.
4. **Accept or reject the latency increase** (section 12). The median time to first words rose by about 140 ms. When the model calls a tool, the median time to a ready tool call rose by about 1.1 s.
5. **Decide on the 24-hour prompt cache (F6).** gpt-6.2-sol accepts no shorter retention, and the cached prefix includes the caller's details.

## 2. Direct answers

### 1. Is GPT-6.2 Sol genuinely being used?

- **In code, when configured: yes, VERIFIED.** A real-model probe recorded every request. All 5 asked for `gpt-6.2-sol` and every response reported `model: gpt-6.2-sol` and `service_tier: default`. The 5 requests were a tool turn, the continuation after a tool result, a language-switch turn, a cancelled turn and the warm-up.
- **On the production line: NOT CONFIRMED.** The code default is still `gpt-4.1`. gpt-6.2-sol is used only if production `server.env` sets `LOCAL_VOICE_LLM_MODEL=gpt-6.2-sol`.
  - The owner ran gpt-6.2-sol checks on the production server: refusals-only 3/3, full check 20/25.
  - There is no evidence that the live line has been switched. The served model is not logged per call (F8).

### 2. Is every existing feature still working?

- **Automated tests: yes, VERIFIED.** All 2,034 baseline tests pass on the current code, with 0 failures. The current code adds 19 tests (section 13).
- **Telephony end-to-end tests (Asterisk, SIP, bridge):** **BLOCKED** here, as they need a live PBX.
- **Monitoring:** one regression that appears only after the switch (F1).
- **Tooling:** `latency-probe.ts` cannot measure gpt-6.2-sol (F2). This is not a production path.

### 3. Are all cost optimisations active?

| Optimisation | Status |
|---|---|
| Reasoning effort `low` | Active, VERIFIED |
| Verbosity `low` | Active, VERIFIED |
| Default service tier (no priority) | Active, VERIFIED |
| `store: false` | Active, VERIFIED |
| Prompt-cache warm-up | Active, VERIFIED |
| Stable cache prefix (script first, tools second) | Active, VERIFIED |
| Per-call cache-write and reasoning token logging | Active, VERIFIED |
| Context trimming | **NOT IMPLEMENTED** (deliberately) |
| Moving the per-call block to the end of the prompt | **NOT IMPLEMENTED** (deliberately) |
| Prompt shortening | **NOT IMPLEMENTED** (deliberately) |

### 4. What percentage has optimisation reduced GPT-6.2 Sol expenditure?

**Not measured.** That needs configuration B (gpt-6.2-sol without the optimisations), which was not run (section 10). It also needs prices (section 9). No percentage is given, because any figure would be invented.

### 5. Is the optimised implementation cheaper than the gpt-4.1 implementation?

**Not demonstrated.** In the same 15-conversation benchmark, gpt-6.2-sol used:
- 25% more input tokens per conversation (61,414 against 49,051);
- 29% more output tokens (256 against 198);
- 5,664 cache-write tokens, which gpt-4.1 does not incur.

It is cheaper only if its per-token prices are low enough to outweigh that. The break-even condition is in section 9.

### 6. Has response quality improved, stayed the same or degraded?

**Improved on the scripted suite, with caveats.**

| Run | Fully passing scenarios |
|---|---|
| gpt-4.1, before PR 244 (local) | 21/25, one call failed |
| gpt-6.2-sol, before PR 244 (local) | 20/25 |
| gpt-6.2-sol, before PR 244 (production server, run by the owner) | 20/25 |
| gpt-6.2-sol, after PR 244 (local) | 24/25 |

Caveats:
- PR 244 changed the shared script, and gpt-4.1 was not re-run cleanly afterwards. Its re-run hit the gpt-4.1 rate limit and those runs were not judged.
- These are single runs of 25 scenarios, not a statistically powered comparison.

### 7. Has response latency improved, stayed the same or degraded?

**Degraded.** The numbers are in section 12.

### 8. Is the implementation safe for production?

- **The call path: yes, with conditions.** Failures fall over to the ElevenLabs backup line as before, and rollback is one variable.
- **The switch should wait** until F1 is fixed and the owner accepts the cost, latency and caching conditions in section 1.

## 3. Baseline (section 1 of the brief)

| Item | Value |
|---|---|
| Pre-migration commit | `590c821` (PR 241) |
| Migration | `9e7c4f5` (PR 242): Responses API path for `gpt-6*` models |
| Follow-ups | `51ed63b` (PR 243): fact-guard fix<br>`9162beb` (PR 245): empty re-merge of 243<br>`0195e22` (PR 244): three script rules |
| Files changed, `590c821..0195e22` | 12 files, +636 / −18 (list below) |
| Dependencies | **None changed.** `package.json`, lock files, `packages/` and the Prisma schema are identical. |
| Configuration | New: `LOCAL_VOICE_LLM_REASONING` (low by default; medium or high allowed; never none).<br>`LOCAL_VOICE_LLM_MODEL` now also routes `gpt-6*` to `/v1/responses`. |
| Production deploys | The owner deployed `9e7c4f5` at 2026-12-14 11:25:39Z (from `releases.log`).<br>Commits `51ed63b` and `0195e22` are not known to be deployed. |

Files changed between `590c821` and `0195e22`:
- `llm.ts`
- `voice-session.ts`
- `voice-tools.ts`
- `call-setup.ts`
- `conversation-check.ts`
- `local-voice.service.ts`
- `agent-tool-catalog.ts`
- `server.env.example`
- 4 test files

## 4. Model usage on every request path

| Path | Model | Endpoint | Status |
|---|---|---|---|
| Call replies (`streamChat`) | `LOCAL_VOICE_LLM_MODEL` | `/v1/responses` for gpt-6*, chat completions otherwise | VERIFIED (real probe) |
| Cache warm-up (`warmPromptCache`) | the same | the same; 16 output tokens, not streamed | VERIFIED (real probe) |
| Post-call summary (`local-voice.service.ts` `summarise`; `voice-ai.service.ts`) | `LLM_CHAT_MODEL` (default gpt-4o-mini) | chat completions | Unchanged by the migration. Not gpt-6.2-sol. |
| OpenAI health check (`provider-health.service.ts:362-369`) | `LOCAL_VOICE_LLM_MODEL` | chat completions with `max_tokens: 1` | **FAILED for gpt-6.2-sol (F1)** |
| Latency probe tool (`latency-probe.ts:118`) | given models | chat completions with `temperature` and `max_tokens` | **FAILED for gpt-6.2-sol (F2)**. Tooling only. |
| Deploy model gate (`release.sh:128`, `conversation-check.js --refusals-only`) | `LOCAL_VOICE_LLM_MODEL` | the same as calls | VERIFIED (the owner ran it: 3/3, 0 refusals) |
| ElevenLabs backup line | configured inside ElevenLabs | n/a | Out of scope; unchanged |

## 5. Responses API compatibility

Evidence comes from three sources:
- unit tests (`voice-local-responses-api.spec.ts`, 14 tests);
- real-model probes on 14 December 2026 (`probe.js` and `growth.js`, synthetic prompts and tool results);
- code reading.

| Requirement | Status | Evidence |
|---|---|---|
| Streaming text | VERIFIED | `response.output_text.delta` events produce text. A real probe spoke the answer after a tool result. |
| Function calls | VERIFIED | A real probe returned `search-knowledge` with a `call_…` id. |
| call_id preserved | VERIFIED | The real continuation was sent as `function_call` + `function_call_output` with the same id, and answered from the result. |
| Several calls in one turn | VERIFIED by unit test. A parallel-call real probe ran earlier in the session. | Not re-probed today. |
| Multi-turn | VERIFIED | A 30-turn real conversation, 60 requests, with no error. |
| Reasoning items carried between turns | IMPLEMENTED; unit-tested | At effort `low`, the real model emitted **no** reasoning items in today's probes (0 reasoning tokens in 60 requests). The pass-back path was not exercised live. |
| Cancellation (barge-in) | VERIFIED | Aborting after 400 ms stopped the stream cleanly ("This operation was aborted"), with no text leaked. |
| Timeout | **NOT IMPLEMENTED (F4)** | There is no per-request timeout on either path, only the abort on barge-in. Pre-existing. |
| Retry | VERIFIED (unit) | Once, after 300 ms, on 500, 502, 503 or 504. |
| Rate limit (429) | Not retried (F5) | The call falls over to the backup line. This is the same as before. |
| `response.incomplete` | IMPLEMENTED; unit-tested | Usage is kept and `voice_local_llm_incomplete` is logged. Not seen live. |
| Refusals (`response.refusal.delta`) | **NOT HANDLED (F3)** | A refusal would give an empty turn. The deploy gate found 0 refusals in the real script. Not probed live, to avoid sending policy-violating prompts on the production organisation's key. |
| Usage accounting | VERIFIED | Input, cached, cache-write, output and reasoning tokens are read and logged per call. |
| Usage on cancelled streams | Not recorded (F7) | Same as the chat path. Tokens are under-reported. |
| Error recovery | VERIFIED (unit) | `response.failed` and `error` events throw, and the session falls over as before. |
| Served model checked or logged | **NOT IMPLEMENTED (F8)** | |
| Parameters refused by gpt-6.2-sol not sent | VERIFIED | No `temperature`. No `prompt_cache_retention`: `in_memory` is refused and the only accepted value is the default, 24 hours. `max_output_tokens` is used, not `max_tokens`. |

## 6. Reasoning and raw tool output never reach Spitch

These are **VERIFIED by code and probe.**

- Only `response.output_text.delta` becomes spoken text.
- Reasoning items are kept as opaque `encrypted_content` with an empty summary, and are only sent back to the API.
- In the real probes no reasoning text events were requested or received. No `reasoning.summary` is asked for.
- Tool results go to the model as `function_call_output`, never to text-to-speech.
- Spitch punctuation stripping, the semaphore, the circuit breaker and `isCacheable()` were not touched. `tts.ts` and `tts-cache` are unchanged between `590c821` and `0195e22`.

## 7. The six contact-centre tools

The tools are: `lookup-customer`, `update-caller-profile`, `create-ticket`, `request-callback`, `search-knowledge` and `set-call-language` (plus `end_call`). Only synthetic data was used; no real citizen record was created or changed.

| Tool | Live model chose it correctly | Scenario evidence (conversation check, stand-in tools) |
|---|---|---|
| search-knowledge | VERIFIED (probe and 30-turn run) | Several scenarios pass |
| set-call-language | VERIFIED (probe: `{"language":"ha"}` for "speak Hausa") | Language scenarios pass |
| create-ticket | IMPLEMENTED BUT UNVERIFIED in this audit's own probes | Covered by the conversation check (24/25 pass) |
| request-callback | Same as above | G1 ("use the number I am calling from") failed before PR 244 and passes after it |
| update-caller-profile | Same as above | "new caller gives their details" passes on gpt-6.2-sol after PR 244 |
| lookup-customer | By design not called: the call is looked up before the first word (PR 244) | The "new caller says hello" re-lookup failed before PR 244 and passes after it |

The real backend handlers did not change in the migration. Only the model-facing descriptions did.

## 8. Prompt caching

- **Cold and warm behaviour (VERIFIED, real probe, synthetic 2.2k-token prefix):**
  - The first request read 0 cached tokens and **wrote 2,218 tokens to cache**.
  - The next request read 2,218 cached tokens and wrote 76 new tokens.
  - On gpt-6.2-sol, every request writes its uncached tail to cache. gpt-4.1 has no cache-write charge.
- **Real script (owner's production-server check, 180 requests):**
  - 2,877,277 input tokens, of which 2,578,251 cached (89.6%) and 298,486 cache-write (10.4%);
  - 7,473 output tokens.
- **Benchmark cache hit rate (15 conversations each):** gpt-6.2-sol 90.8%, gpt-4.1 86.3%.
- **Prefix stability: PARTIAL.** The per-call block (caller details) sits at about character 39,734 of a 46,675-character prompt, followed by about 6.5k characters of fixed rules. Those rules are re-written to cache on every call. Moving the per-call block last would let them be shared. Not done.
- **Privacy (F6, needs a decision):**
  - gpt-6.2-sol accepts only 24-hour cache retention.
  - The cached prefix contains the caller's looked-up details.
  - `store: false` is set, so responses are not stored.
  - OpenAI's isolation guarantees for cached prefixes could not be read (their documentation site refused automated access) and are **UNVERIFIED**.

## 9. Cost

**Prices are BLOCKED.** OpenAI's pricing pages could not be fetched from this environment. No price in this report is assumed.

Measured tokens per benchmark conversation (15 each, same scenarios, local container):

| Per conversation | gpt-4.1 (A) | gpt-6.2-sol (C) |
|---|---|---|
| Requests | 3.7 | 4.6 |
| Input, uncached | 6,700 | 5,677 (of which 5,664 cache-write) |
| Input, cached | 42,351 | 55,737 |
| Output | 198 | 256 |
| Reasoning (inside output) | n/a | about 0 |

**Break-even:** C costs less than A only when this holds, per conversation:

```
55,737·Pcached_sol + 5,677·Pwrite_sol + 256·Pout_sol  <  42,351·Pcached_41 + 6,700·Pin_41 + 198·Pout_41
```

**Monthly token volume.** These use benchmark conversations, which are shorter than real calls, so they are a lower bound. They become money once prices are supplied.

| Calls per month | A cached / uncached / output | C cached / cache-write / output |
|---|---|---|
| 10,000 | 424M / 67M / 2.0M | 557M / 57M / 2.6M |
| 50,000 | 2.12B / 335M / 9.9M | 2.79B / 284M / 12.8M |
| 100,000 | 4.24B / 670M / 19.8M | 5.57B / 568M / 25.6M |
| 200,000 | 8.47B / 1.34B / 39.6M | 11.15B / 1.14B / 51.2M |

**Real calls:** no `voice_local_call_ended` usage line from a real gpt-6.2-sol call exists yet. The line has not been switched.

**Spitch:** the migration does not change text-to-speech. Spoken characters per call were not measured in this audit (no Spitch key here). Spitch cost is **UNVERIFIED**, both before and after.

## 10. The A/B/C benchmark (mandatory in the brief)

**Status: NOT RUN. It is paid and awaits authorisation.**

- **A** is gpt-4.1 at commit `590c821`. **B** is gpt-6.2-sol without the optimisations. **C** is the current code.
- **B is not reachable by configuration alone.** Reasoning can be raised with `LOCAL_VOICE_LLM_REASONING`, but verbosity, warm-up and store are fixed in code. B needs a test-only switch, which is an application change and was not made.
- **Estimated volume for 100 conversations per configuration,** scaled from the 15-conversation run:
  - A: about 4.9M input tokens;
  - B: about 6.1M or more;
  - C: about 6.1M;
  - **about 17M input tokens in total, mostly cached, plus about 70k output.**
- **Rate-limit risk:** A runs on gpt-4.1, whose limit (450,000 tokens per minute) is **shared with the live line**. A parallel gpt-4.1 run earlier in this session hit HTTP 429 ten times. A must run serially, off-peak.

## 11. Context growth

- The full call history is sent on every request. Nothing is trimmed.
- **Measured (VERIFIED):** a 30-turn real conversation with gpt-6.2-sol and one knowledge lookup per turn.
  - The prompt grew by about **119 tokens per turn**: 2,212 tokens at turn 1, 2,704 at 5, 3,307 at 10, 4,493 at 20 and 5,679 at 30.
  - The cache kept up: on each follow-up request, all but the newest roughly 30 to 90 tokens were read from cache.
  - Totals: 240,272 input tokens, 234,333 cached (97.5%), 5,759 cache-write, 1,397 output, 0 reasoning.
- **Real script (estimate):** about 15k fixed tokens plus 119 per turn. That is about 15.6k at 5 turns, 16.2k at 10, 17.4k at 20 and 18.6k at 30. Growth is linear and small next to the fixed prompt.

## 12. Latency

These are the same 15-conversation benchmark runs, from this container, not the production server.

| | gpt-4.1 | gpt-6.2-sol | Change |
|---|---|---|---|
| First words, median | 463 ms | 603 ms | +140 ms (+30%) |
| First words, p90 | 727 ms | 855 ms | +128 ms |
| Tool call ready, median | 695 ms | 1,769 ms | +1,074 ms |

**Verdict: degraded.** Tool turns are about 1 s slower before the agent can act. Fillers are restricted by the owner's rule and cannot cover that gap.

## 13. Functional regression (automated tests)

Both versions ran the same Jest command as CI (`npx jest --forceExit`), each in its own git worktree. Each used its own fresh scratch PostgreSQL database and a local Redis. The current checkout was not touched.

| | Baseline `590c821` | Current `0195e22` |
|---|---|---|
| Suites passed / failed / skipped | 137 / 0 / 4 * | 139 / 0 / 4 |
| Tests passed / failed / skipped | 2,034 / 0 / 16 | 2,053 / 0 / 16 |

\* On the baseline's first run, 3 suites (`caller-profiling`, `voice-local-conversation-flow` and `state-script-wording`) did not start. They need `apps/api/dist`, which CI builds first and the fresh worktree had not built yet. After building, the 3 suites were re-run on their own: 135 of 135 tests passed. The baseline figures above include that re-run.

**Test-by-test comparison:**
- Every one of the 2,034 baseline tests exists in the current code with the same name and still passes. None was removed, renamed into a pass or skipped.
- The current code adds 19 tests: 14 for the Responses API, 4 for the script rules and 1 for the fact guard.
- One assertion was made stricter: the usage `toEqual` now also expects `cacheWrite` and `reasoning`.
- The 4 skipped suites, the same on both versions, are the Asterisk and SIP end-to-end suites. They are gated by `ASTERISK_E2E`, `SIP_E2E` and `SIP_BRIDGE_E2E` and are **BLOCKED** here.
- GitHub Actions CI was green on PRs 242, 243 and 244.

## 14. Findings

| ID | Severity | Finding | Status |
|---|---|---|---|
| F1 | **High** | Once switched to gpt-6.2-sol, the OpenAI health check (`provider-health.service.ts:362-369`) fails with HTTP 400 "Unsupported parameter: 'max_tokens'", reproduced today. `monitoring.service.ts:192` turns a failed `openai` provider into a **critical** alert "…: not working — every call fails over to the backup line". The outside monitor reads the same list. Calls themselves are not affected. | FAILED, not fixed (audit before fixes) |
| F2 | Low | `latency-probe.ts` sends `temperature` and `max_tokens`, which gpt-6.2-sol refuses. The tool cannot measure the new model. | FAILED, not fixed |
| F3 | Medium | `response.refusal.delta` is not handled. A refusal would leave the caller with silence for that turn. | NOT IMPLEMENTED |
| F4 | Medium | There is no per-request model timeout. A hung stream holds the turn until barge-in or hang-up. | Pre-existing |
| F5 | Info | 429 is not retried. The call fails over. | Pre-existing; preserved |
| F6 | Decision | 24-hour prompt cache retention (the only value gpt-6.2-sol takes) holds caller details in the cached prefix. | Needs the owner's decision |
| F7 | Low | No usage is recorded for cancelled streams. Cost is under-reported. | Pre-existing |
| F8 | Low | The served model (`response.model`) is not logged. Production cannot prove which model answered. | NOT IMPLEMENTED |
| F9 | Info | The code default is still gpt-4.1. gpt-6.2-sol depends on a `server.env` line. | By design (rollback) |
| F10 | Medium | Few true cost reductions: no context trimming and no prefix reordering. The token volume is higher than gpt-4.1. | PARTIALLY IMPLEMENTED |
| F11 | Unverified | 20 concurrent calls might approach the tokens-per-minute limits: gpt-4.1 450k, gpt-6.2-sol 1M, both read from response headers. This is an estimate, not a measurement; production `voice_failover` events with reason `openai_rate_limit` would show it. | BLOCKED (needs production data) |

## 15. Completeness matrix

| Brief item | Status |
|---|---|
| Baseline established | VERIFIED |
| Model actually used (code) | VERIFIED |
| Model actually used (live line) | BLOCKED: switch not confirmed, served model not logged |
| Responses API compatibility | VERIFIED, except refusals (NOT IMPLEMENTED) and timeout (NOT IMPLEMENTED) |
| Reasoning and raw tool output kept from Spitch | VERIFIED |
| Reasoning `low`, no premium tier | VERIFIED |
| Real-model integration test | VERIFIED (synthetic) |
| Six tools | PARTIALLY IMPLEMENTED: 2 verified by own probe, 4 through the conversation check |
| Prompt caching (cold, warm, write cost) | VERIFIED. Privacy: needs a decision |
| Context at 5, 10, 20 and 30 turns | VERIFIED (synthetic prompt) |
| Reasoning and output tokens | VERIFIED |
| Spitch cost | BLOCKED (no key; not measured) |
| A/B/C benchmark of 100 or more each | NOT RUN: awaiting authorisation and prices |
| Cost table and projections | PARTIALLY IMPLEMENTED: token volumes only, prices BLOCKED |
| Functional regression (Jest) | VERIFIED: 0 regressions; all 2,034 baseline tests still pass |
| Telephony end-to-end tests | BLOCKED (needs Asterisk/SIP) |
| Accuracy comparison | PARTIALLY IMPLEMENTED (single runs) |
| Latency comparison | VERIFIED (local container) |

## 16. What is needed from the owner

1. OpenAI's current per-token prices for both models: input, cached input, cache write and output.
2. Approval and a budget for the A/B/C benchmark, and whether a test-only switch for configuration B may be added.
3. A decision on 24-hour prompt caching of caller details (F6).
4. Approval to fix F1, and optionally F2, F3 and F8, in a separate PR **before** the line is switched.
5. From production: whether `LOCAL_VOICE_LLM_MODEL` is set, and a count of `voice_failover` events by reason over the last 7 days. These are read-only.

## 17. Evidence and reproduction

- **Real-model probes:** `probe.js` (request path, tools, language, abort, warm-up) and `growth.js` (30 turns). Both use the compiled `apps/api/dist/voice-local/llm.js`, synthetic prompts and synthetic tool results. They were run with `NODE_USE_ENV_PROXY=1` against the real OpenAI API. They are not committed; their outputs are quoted above.
- **F1 reproduction:**
  ```
  POST /v1/chat/completions {"model":"gpt-6.2-sol","messages":[{"role":"user","content":"ok"}],"max_tokens":1}
  ```
  Response: `HTTP 400 unsupported_parameter`.
- **Conversation checks:** `node apps/api/dist/voice-local/conversation-check.js plateau-state`.
- **No changes were made to** production, its data, its secrets or telephony routing. No defect was fixed as part of this audit.
