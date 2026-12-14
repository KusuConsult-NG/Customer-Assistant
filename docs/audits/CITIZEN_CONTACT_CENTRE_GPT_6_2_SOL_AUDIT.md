# Citizen Contact Centre: GPT-6.2 Sol migration audit

- **Date:** 14 December 2026.
- **Scope:** the phone line's conversational model, moved from gpt-4.1 to gpt-6.2-sol on the OpenAI Responses API. The merged changes are PRs 242, 243 and 244 (plus 245, which re-merged 243 with no change).
- **Code audited:** `main` at `0195e22`. The baseline is `590c821`, the last commit before the migration.
- **Method:** I did not rely on earlier reports, including my own from the same session. Each claim below was checked again against code, a test run or a real API request.
- **Status labels:** **VERIFIED**, **IMPLEMENTED BUT UNVERIFIED**, **PARTIALLY IMPLEMENTED**, **NOT IMPLEMENTED**, **FAILED**, **BLOCKED**.

> **Conflict of interest.** The auditor (Claude Code) wrote the migration code under audit, in the same session. The evidence below is reproducible: commands and scripts are named so someone else can re-run them.

> **Update, 14 December 2026, later the same day.** Corrective work followed this audit; it is reported in **Part 2** at the end of this document. Sections 1–17 below are the original audit, left as written so that its findings stay visible. Where Part 2 changes a conclusion, Part 2 is current.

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

---

# Part 2: Corrective implementation (14 December 2026)

This part responds to the owner's corrective brief and covers F1, F2, F4, the remaining failed scenario, a fair model comparison, latency and cost.

- **Not deployed.** Nothing here has been deployed, and none of it is running in production.
- **No new models, providers or infrastructure.**
- **The original findings above are unchanged.**

## P2.1 Verdict

**CONDITIONAL PASS, still.** The conditions are fewer than in section 1.

**Resolved:**
- **F1** (false critical alert): fixed and verified against the real API.
- **F2** (latency probe): fixed.
- **F3** (silent refusals): fixed.
- **F4** (no request timeout): fixed.
- **C3:** the cause was found.
- **Cost:** one measured cost reduction shipped (the warm-up, section P2.7). At the owner-supplied prices, the release candidate costs about **39% less per conversation than gpt-4.1** on the benchmark (section P2.7).

**Not PASS, because two pieces of mandatory evidence are still missing, and the cost result rests on prices I could not check:**
1. **Prices are owner-supplied, not independently verified.** OpenAI's price pages cannot be reached from this environment. The quoted cache-write price is for standard (30-minute) retention, but gpt-6.2-sol only accepted 24-hour retention in testing (F6). The 24-hour write price is unconfirmed; the saving holds unless it exceeds $4.61 per million (section P2.7).
2. **Whole voice-pipeline latency.** That includes speech recognition, knowledge search, Spitch and the phone line, which can only be measured from production logs (section P2.10).
3. **The production commit and model setting.** Not checked; I have no access to the server. Read-only commands are in section P2.10.

## P2.2 Release candidate

- **Branch:** `claude/health-check-responses-1797253430`, on top of `main` at `0195e22`, which already includes PRs 243 and 244.
- **Code commits:** `26b746c`, `afa25c1`, `27daa33`, `2fe719a` and `a490c93`.
- **The release candidate commit** is the head of this branch's pull request once CI is green.

**Changed files**

| File | Why |
|---|---|
| `diagnostics/provider-health.service.ts` | F1 |
| `monitoring/system-events.ts` | F4: a timeout is counted as `openai_timeout` |
| `voice-local/llm.ts` | F4 timeout, F3 refusals, gpt-6.x warm-up off by default |
| `voice-local/latency-probe.ts` | F2 |
| `voice-local/conversation-check.ts` | C3 check updated; optional warm-up, fixed clock and opening pause for measurement (all off by default) |
| `deploy/single-server/server.env.example` | Documents `LOCAL_VOICE_LLM_TIMEOUT_MS` and `LOCAL_VOICE_LLM_WARMUP` |
| `monitoring.spec.ts`, `voice-local-latency-probe.spec.ts`, `voice-local-llm-timeout.spec.ts` (new), `voice-local-responses-api.spec.ts`, `voice-local-conversation-check.spec.ts` | Tests |

## P2.3 Every finding

| ID | Finding | Status now | Evidence |
|---|---|---|---|
| F1 | Health check refused by gpt-6.2-sol, giving a false critical alert | **RESOLVED, VERIFIED** | gpt-6.x models are now asked on `/responses` (16 output tokens, low reasoning, `store:false`); other models as before. Real check through the service:<br>gpt-6.2-sol: `ok`, 2.5 s<br>gpt-4.1: `ok`, 1.5 s<br>a model name that does not exist: `failed`, HTTP 404<br>A no-credit 429 on `/responses` is still reported as NO CREDIT (test). Results are still cached for 5 minutes, so at most 288 minimal requests a day. |
| F2 | Latency probe could not measure gpt-6.x | **RESOLVED, VERIFIED** | Replies are now timed through `streamChat`, with the call's own endpoint, parameters and tools. It reports p50/p95/p99 for first text, first sentence (the call's own `sentenceEnd`), a ready tool call and the whole reply. Real run in section P2.6. |
| F3 | A model refusal gave the caller silence | **RESOLVED, unit-tested** | `response.refusal.delta` (gpt-6.x) and `delta.refusal` (Chat Completions) are spoken as reply text. Not probed live, to avoid sending policy-breaking prompts on the production organisation's key. |
| F4 | No request timeout | **RESOLVED, unit-tested** | A request that sends nothing for `LOCAL_VOICE_LLM_TIMEOUT_MS` (default 8,000 ms, held to 3,000–30,000) is cancelled and fails over like any model failure. Details in section P2.4. |
| F5 | 429 not retried | Unchanged, by design | Retrying a rate limit inside a live call adds silence. The call fails over. |
| F6 | 24-hour cache holds caller details | **OPEN: needs the owner's decision** | Unchanged. gpt-6.2-sol accepts no other retention. |
| F7 | No usage recorded for cancelled streams | OPEN | Existed before the migration. Cost logs under-report barge-in turns. |
| F8 | The served model is not logged | OPEN | Proposed: add the served model to `voice_local_call_ended`. Not done in this round. |
| F9 | The code default is still gpt-4.1 | By design | Rollback is one empty variable. |
| F10 | Few real cost reductions | **PARTIAL** | Warm-up turned off for gpt-6.x after measurement (section P2.7). No context trimming: growth is about 119 tokens a turn (section 11), small next to the fixed prompt. |
| F11 | Tokens-per-minute headroom at 20 calls | BLOCKED | Needs production `voice_failover` counts by reason. `openai_timeout` is now counted separately as well. |
| C3 | The only failed scenario at 24/25 | **RESOLVED** | Section P2.5. |
| N1 (new) | Warm-up costs more than it saves on gpt-6.2-sol | **RESOLVED** | Off by default for gpt-6.x (section P2.7). |
| N2 (new) | D6: once, the model said "I'll need to verify the December events…" although the search had returned them | OPEN, intermittent | 1 failure in 8 runs: 1 of 2 in the suite, then 6 of 6 repeats passed. Suspected trigger: the guidance attached to every knowledge result begins "First verify that this result actually answers…", and gpt-6.2-sol said the verifying aloud. The shared wording was not changed on the strength of one failure. |
| N3 (new) | C7 strictness | Reported, check not changed | Once, the caller gave their number unprompted. The agent read it back, got a yes and saved it, but the check requires the agent to have asked for it. The check was not loosened. |
| N4 (new) | PR 244's request-callback sentence is in the shared tool catalog | Informational | The ElevenLabs backup agent gets the same "read the number back" rule when its tools are next synced. WhatsApp does not use the catalog. |
| N5 (new) | The main latency source on gpt-6.2-sol | **RESOLVED** (after this audit's PR 247) | The cause was strict tools, not the schema. See section P2.12. |

## P2.4 F4: the timeout

**Design:**
- It is an *idle* timeout. The clock restarts with every piece of the stream and **stops while the call is busy** with what it was given (speaking or running a tool). A slow voice is never taken for a slow model.
- On expiry, the connection is cancelled, so the model stops writing, and the turn fails with "Language model timed out", logged as `voice_local_llm_timeout`. The call goes to the ElevenLabs backup line, as on any model failure.
- It is **never retried.** No tool call leaves `streamChat` until its reply is complete, so a cut-off reply has run nothing, and nothing can be duplicated.
- The caller's own cancel (barge-in) still reports as a cancel, not a timeout.

**Why 8 s:** in the measurements below, gpt-6.2-sol's longest wait for its first output was 1.8 s, and its slowest whole tool-call reply took 4.4 s. gpt-4.1's first text arrived within 0.9 s (p99).

**Tests:** `voice-local-llm-timeout.spec.ts` (8 tests). They cover:
- limits and defaults;
- a request that is never answered, including from a provider that ignores the cancel;
- a stream that stops part-way, where the words already sent stay sent and the half-written tool call is not run;
- the gpt-4.1 path;
- barge-in still a cancel, with no timer left behind;
- a long reply that keeps arriving is never cut off;
- the call taking 20 s over what it was given does not trip the timeout;
- a 5xx still retried once.

I checked the tests catch a real regression: removing the clock-stop line made the matching test fail.

## P2.5 The remaining failed scenario (C3)

- **Scenario:** C3, "a caller who will not give their name is not pressed".
- **Expected:**
  - accept the refusal in the script's words ("That is perfectly fine…");
  - do not ask for the name again;
  - go on to where they are calling from.
- **Actual (both runs, both models):** "That is perfectly fine. We can proceed with your report. However, providing your name may help us with subsequent communication and follow-up. Which community or area in Plateau State are you calling from?"
- **Root cause: the check was out of date, not the model.**
  - C3 was written on 29 November and required the LGA question.
  - On 7 December (PR 220) the script changed to community first: "do NOT ask separately for LGA first… ask ONLY for their location of call".
  - On 10 December (PR 235) that exact question was pre-recorded (`prerender.ts:160`).
  - From then on the check failed every model that followed the script, gpt-4.1 included.
- **Relevant source:**
  - the script rule, `agent-tool-catalog.ts`, the NEW OR UNPROFILED CALLER rule;
  - the check, `conversation-check.ts`, C3.
- **Correction:** C3 now requires a question about where the caller is calling from (community, area, LGA or "where in Plateau"). Every other assertion is kept.
- **Regression tests** (`voice-local-conversation-check.spec.ts`):
  - the script's community-first line passes;
  - the older LGA line still passes;
  - accepting and then not going on fails: both "That is perfectly fine. We can proceed with your report." and going straight to the report;
  - asking for the name again still fails.

## P2.6 Latency

**Model-only, real script prompt, 20 replies per model, through the call's own request path:**

| | gpt-4.1 | gpt-6.2-sol |
|---|---|---|
| Replies that were a tool call | 0 of 20 | **19 of 20** (`update-caller-profile`) |
| First text p50 / p95 / p99 | 556 / 839 / 880 ms | 1,075 ms (the 1 text reply) |
| First sentence p50 / p95 / p99 | 586 / 857 / 913 ms | 1,206 ms (the 1 text reply) |
| Whole reply p50 / p95 / p99 | 748 / 1,058 / 1,120 ms | 1,956 / 4,323 / 4,376 ms |
| Tool call ready p50 / p95 / p99 | n/a | 2,058 / 4,376 / 4,376 ms |

The test prompt was "I am calling from Jos South". gpt-6.2-sol saved it first, as the script asks; gpt-4.1 answered in words.

**Where a gpt-6.2-sol tool turn spends its time** (8 traced runs, real script):

| Step | Time |
|---|---|
| Request answered by OpenAI | 235–594 ms |
| First output (the tool call starts) | 901–1,826 ms |
| Reasoning tokens | **0 in every run** |
| Writing the arguments (65–117 output tokens) | a further 0.7–1.7 s |
| Total | 1.7–4.0 s |

**Conclusions:**
- **The latency is not reasoning, not the cache and not the warm-up.**
- It comes from:
  1. a slower first output than gpt-4.1 (about +0.4 s);
  2. writing tool arguments at roughly 10 ms a token.
- `update-caller-profile` calls carry all 13 fields, empty ones included, for example `"fullName":"","homeAddress":"","occupation":""…` (see the C7 transcript).
- **Proposal (N5), not implemented:**
  - make the tool's empty fields optional;
  - tell the model to pass only the fields it is saving.
- That should roughly halve argument tokens, saving about 0.3–0.8 s on every save turn, with the same model and no change to fact checks.
- It changes a tool shared with the ElevenLabs backup line, so it needs its own conversation check before release.

**Earlier figures** (section 12, 15-conversation benchmark, original script):
- first text median: 463 ms (gpt-4.1) against 603 ms (gpt-6.2-sol);
- tool call ready median: 695 ms against 1,769 ms.

**Not measured here:** knowledge search, Spitch and whole-pipeline latency. The check uses stand-in tools and there is no Spitch key here. Production logs them per turn: `voice_local_tool ms=…`, and `voice_local_turn` with `model_ms`, `first_sentence_ms`, `first_clip_ms` and `first_audio_ms`. Section P2.10 has the commands.

**Verdict:** degraded on gpt-6.2-sol, mainly on turns that save or search. The pipeline-level size of that degradation is still BLOCKED, pending production logs.

## P2.7 Cost: measured on equal workloads

**Method:**
- Each configuration ran the same 12 representative scenarios, one conversation each, with the same stand-in tools.
- Each conversation had its own clock minute, so every call's own part of the prompt was new.
- Every billable model request in the conversation is counted from provider-reported usage: replies, tool continuations, retries (there were 0 HTTP errors) and warm-ups.
- The warm-up configurations used a 6-second opening, as on a real call. With an instant opening, the test raced the warm-up and overstated its cost.

**The configurations:**
- **A:** gpt-4.1 with warm-up. The original production setup; the warm-up already existed before the migration.
- **B:** gpt-6.2-sol without the migration's added optimisations: the model's default reasoning effort and verbosity, with warm-up.
- **C:** gpt-6.2-sol as merged at `0195e22`: low reasoning, low verbosity, with warm-up.
- **C′:** this release candidate: C without the gpt-6.x warm-up.

**Average per conversation:**

| | Requests | Input | Cached | Uncached (A) / cache-write (B, C, C′) | Output | Reasoning | Passed |
|---|---|---|---|---|---|---|---|
| A | 4.83 | 63,684 | 53,163 | 10,521 | 181 | 0 | 11/12 |
| B | 5.08 | 67,570 | 56,239 | 11,315 | 239 | 21.9 | 12/12 |
| C | 5.17 | 68,764 | 59,593 | 9,155 | 223 | 0 | 12/12 |
| **C′** | **4.17** | **55,850** | **46,675** | **9,163** | **213** | **1.6** | 11/12 |

**Warm-up, net:**

| | Without warm-up | With warm-up | Change |
|---|---|---|---|
| gpt-6.2-sol cache-write | 9,163 | 9,155 | none |
| gpt-6.2-sol cached input | 46,675 | 59,593 | +12,918 (+23%) |
| gpt-6.2-sol first reply p50 | 944 ms (whole prompt uncached) | 951 ms (cached) | none |
| gpt-4.1 uncached input | 11,409 | 10,521 | −888 |
| gpt-4.1 cached input | 40,448 | 53,163 | +12,715 |
| gpt-4.1 first reply p50 | | | about −130 ms |

- **gpt-6.2-sol: a net cost with no benefit.** It is now off by default (`LOCAL_VOICE_LLM_WARMUP=on` restores it).
- **gpt-4.1:** the warm-up saves money only if cached input costs less than 7% of normal input. It is kept, for its speed.

**Token savings (no prices needed):**

| | Input | Requests | Output | Cache-write | Reasoning |
|---|---|---|---|---|---|
| C′ against B (gpt-6.2-sol without optimisations) | −17.3% | −17.9% | −10.9% | −19% * | 21.9 → 1.6 |
| C′ against C (as merged) | −18.8% | −19.3% | −4.5% | about 0 | |
| C′ against A (original gpt-4.1) | −12.3% | | **+17.7%** | 9,163 cache-write tokens in place of A's 10,521 uncached input | |

\* Most of the B/C′ cache-write difference is cache-routing noise. Cache writes for the same scenario ranged from 472 to 13,539 tokens between repeats.

**Low reasoning and low verbosity on their own (B against C, both with warm-up):** output −6.7% and reasoning −100%, with quality unchanged (12/12 both). Neither number is large: at low effort this model barely reasons, even by default (21.9 reasoning tokens per conversation).

**Money.** Prices were supplied by the owner on 14 December 2026 (OpenAI standard tier, short context up to 272K input tokens). I could not check them against OpenAI's pages from this environment.

| Per 1M tokens | Input | Cached input | Cache write | Output |
|---|---|---|---|---|
| gpt-4.1 | $2.00 | $0.50 | billed as input ($2.00) | $8.00 |
| gpt-6.2-sol | $2.00 | $0.10 | $2.50 (standard 30-minute retention) | $10.00 |

Calls sit at about 12K–60K input tokens a request, well under the 272K long-context threshold. The batch and fast tiers do not apply: voice requests use `service_tier: 'default'`.

Cost is computed per scenario from the provider-reported usage in the result files, then averaged. Reasoning tokens are billed as output, and they are already counted in output.

| Model spend per conversation | Cached input | Uncached input | Cache write | Output | **Total** | Per passed conversation | 100,000 conversations |
|---|---|---|---|---|---|---|---|
| A: gpt-4.1, warm-up (original) | $0.02658 | $0.02104 | | $0.00145 | **$0.04907** | $0.05353 (11/12) | **$4,907** |
| A without warm-up | $0.02022 | $0.02282 | | $0.00150 | $0.04454 | $0.04859 (11/12) | $4,454 |
| B: gpt-6.2-sol, unoptimised, warm-up | $0.00562 | $0.00003 | $0.02829 | $0.00239 | $0.03633 | $0.03633 (12/12) | $3,633 |
| C: gpt-6.2-sol as merged | $0.00596 | $0.00003 | $0.02289 | $0.00223 | $0.03111 | $0.03111 (12/12) | $3,111 |
| **C′: this release candidate** | $0.00467 | $0.00003 | $0.02291 | $0.00213 | **$0.02973** | $0.03243 (11/12) | **$2,973** |

**Savings for model spend only, on this benchmark:**
- **C′ against A (gpt-4.1 as it ran): −39.4%.**
- C′ against A without warm-up: −33.3%.
- C′ against B (gpt-6.2-sol without the optimisations): −18.2%.
- C′ against C (as merged): −4.4%. This is the gpt-6.x warm-up removal alone, about $138 per 100,000 conversations.

**gpt-6.2-sol is not more expensive than gpt-4.1 at these prices.** Where the saving comes from:
- Cached reads cost 5× less: $0.0047 against $0.0266 per conversation.
- Its new-prompt cost is slightly higher: 9,163 cache-write tokens at $2.50 is $0.0229, against gpt-4.1's 10,521 uncached tokens at $2.00, which is $0.0210.
- Its output costs more: $0.0021 against $0.0015.
- Cache writes are now 77% of gpt-6.2-sol's model spend. The cache-write price is the number that matters most.

**Sensitivity:**
- **24-hour cache writes.** C′ stays cheaper than A unless gpt-6.2-sol's cache-write price is above **$4.61 per million**, 1.84 times the quoted $2.50. In testing, gpt-6.2-sol accepted only 24-hour retention (F6), and the price for that retention has not been confirmed. Check the billed rate on the OpenAI usage page after the first day.
- **gpt-4.1 warm-up.** At a cached price of 25% of input, the warm-up costs about 10% more per conversation (A against A without it, +$453 per 100,000). It is kept for its roughly 130 ms faster first reply. Setting `LOCAL_VOICE_LLM_WARMUP` changes nothing for gpt-4.1. The warm-up is only relevant while the line stays on gpt-4.1.

**Limits of these numbers:**
- 12 conversations each, one run. Single cache writes varied from 472 to 13,539 tokens for the same scenario between repeats, so the per-configuration totals carry real noise. The B/C/C′ gaps are within it; the A against C′ gap (cached-read price) is structural.
- No statistical significance is claimed.
- The benchmark conversations are shorter than real calls (4–5 model requests each). Longer calls add mostly cached reads, which favour gpt-6.2-sol further. Real-call `voice_local_usage` lines (section P2.10) would confirm.

**Projection: 100,000 calls a month, in tokens.** These are benchmark conversations, shorter than real calls, so they are a lower bound. The money for each row is in the table above.

| | Cached input | Uncached / cache-write | Output |
|---|---|---|---|
| A | 5.32B | 1.05B (uncached) | 18.1M |
| B | 5.62B | 1.13B (write) | 23.9M |
| C | 5.96B | 0.92B (write) | 22.3M |
| C′ | 4.67B | 0.92B (write) | 21.3M |

**Other model spend:**
- **Health checks:** at most 288 minimal requests a day, about 26 tokens each. Negligible.
- **Post-call summaries:** use `LLM_CHAT_MODEL` (default gpt-4o-mini) and are identical in every configuration. Not measured here.
- **Spitch:** unchanged by the migration. Not measured (no key). Reported apart from model spend.

## P2.8 Fair model comparison (same current script)

This is the current suite (C3 corrected), with the same check tool and 2 runs per scenario, run on 14 December.

| | Fully passing scenarios | Passing runs | Refusals or failed calls | Requests | Input (cached) | Output | Cache-write |
|---|---|---|---|---|---|---|---|
| gpt-4.1 | 22/25 | 46/50 | 0 | 149 | 1,965,338 (1,588,992) | 6,072 | 0 |
| gpt-6.2-sol | 23/25 | 48/50 | 0 | 164 | 2,183,692 (1,933,666) | 6,809 (70 reasoning) | 249,534 |

**Misses:**
- gpt-4.1: "new caller gives their details" 0/2, "part of a new place, misheard" 1/2, "broken borehole" 1/2.
- gpt-6.2-sol: C7 1/2 (N3) and D6 1/2 (N2). D6 then passed 6 of 6 repeats.

**Conclusion:** equivalent within the noise of single runs. No statistically significant quality difference is claimed in either direction.

**Historical comparisons, kept separate** (these used different script versions):
- before PR 244: gpt-4.1 21/25, gpt-6.2-sol 20/25;
- after PR 244 (old C3): gpt-6.2-sol 24/25.

## P2.9 Commands and exit codes

| Command | Result |
|---|---|
| `npm --workspace=@ace/api run build` | exit 0 |
| Full Jest, CI settings (`npx jest --forceExit`), before the warm-up and F3 commits | exit 0: 140 suites, 2,067 tests passed, 0 failed, 16 skipped (the Asterisk/SIP end-to-end suites, BLOCKED here) |
| Full Jest on the final code | exit 0: 140 suites, 2,070 tests passed, 0 failed, 16 skipped (same 4 gated suites) |
| Focused suites (voice-local, monitoring, system-events, provider-health) | 588 passed, 0 failed |
| Conversation check (`conversation-check.js plateau-state 2`) | gpt-6.2-sol: exit 1 (2 failing scenarios; the tool exits 1 when any scenario fails)<br>gpt-4.1: exit 1 |
| Real-model probes (`latency-probe.js gpt-6.2-sol,gpt-4.1 20`, health check, cost and warm-up runs) | Section P2.6 and P2.7 numbers |

## P2.10 Remaining blockers and what the owner can run (read-only)

**1. Prices.** Supplied by the owner and applied in section P2.7. Still open: the cache-write price for 24-hour retention. Confirm it on the OpenAI usage page after the first day on gpt-6.2-sol.

**2. Production state.** On the server, these change nothing:

```
cd /opt/customer-assistant && git log --oneline -1 && tail -3 deploy/single-server/releases.log
```

```
grep -E '^LOCAL_VOICE_LLM_(MODEL|REASONING|TIMEOUT_MS|WARMUP)=' deploy/single-server/server.env
```

**3. Whole-pipeline latency baseline on gpt-4.1, last 7 days:**

```
cd /opt/customer-assistant/deploy/single-server && for k in model_ms first_sentence_ms first_audio_ms; do docker compose logs --since 168h api 2>/dev/null | grep -o 'voice_local_turn.*' | grep -oE "\"$k\":[0-9]+" | cut -d: -f2 | sort -n | awk -v k=$k '{v[NR]=$1} END{if(NR) print k, "n="NR, "p50="v[int(NR*0.5)+1], "p95="v[int(NR*0.95)+1]}'; done
```

**4. Failovers by reason, last 7 days** (F11):

```
docker compose logs --since 168h api 2>/dev/null | grep -o 'voice_local_failed_over.*' | grep -oE '"reason":"[^"]{0,60}' | sort | uniq -c | sort -rn | head
```

**5. The full A/B/C benchmark** at 100 or more conversations each. Still awaiting approval. Its volume is about 17M input tokens, mostly cached (section 10). Everything above used 12 to 50 conversations per configuration.

## P2.11 Production readiness and rollback

**Readiness:** ready for a supervised switch once CI is green on this branch, the owner has confirmed the 24-hour cache-write price (P2.7, at or below $4.61 per million), and the owner accepts the slower save turns (P2.6) and the 24-hour cache (F6). Until then, keep gpt-4.1. Merging this branch is safe either way: for gpt-4.1 the only changes are the timeout and the spoken refusal.

**Deploy (after approval):**
1. merge;
2. on the server, `git pull --ff-only`;
3. set `LOCAL_VOICE_LLM_MODEL=gpt-6.2-sol` in `server.env`;
4. run `sudo ./deploy.sh` (it runs the refusals-only model check and stops on a refusal);
5. confirm:
   - the health page shows OpenAI `ok`;
   - the first `voice_local_call_ended` line shows `llm_warmups=0` and `llm_cache_write_tokens>0`.

**Rollback (model only):**

```
sudo sed -i 's/^LOCAL_VOICE_LLM_MODEL=.*/LOCAL_VOICE_LLM_MODEL=/' server.env && sudo ./deploy.sh
```

That returns the line to gpt-4.1 on Chat Completions with warm-up, unchanged from before the migration apart from the timeout and refusal handling.

**Rollback (code):** redeploy the previous commit listed in `releases.log`.

## P2.12 Follow-up: strict tools on gpt-6.2-sol (N5 resolved)

**Branch:** `fix/responses-tools-not-strict`, after PR 247.

**Cause.** The proposal in P2.6 (make the profile fields optional) was based on a wrong reading. The fields were already optional (`required: []`). The Responses API makes function tools **strict by default**, and strict makes every property required. Chat Completions (gpt-4.1) is not strict unless asked.

**What strict did on gpt-6.2-sol** (real requests, 14 December 2026, one caller line "I am calling from Jos South"):

| | Default (strict) | `strict: false` |
|---|---|---|
| Arguments | all 13 fields, every time | `{"lga":"Jos South"}` |
| Output tokens | 65–176 | 21–22 |
| Time | 3.5–7.2 s | 1.0–1.2 s |
| Invented data | 3 of 4 requests: names, addresses, occupation, a "confirmed" alternative number | none |

**Harm beyond speed:**
- Every save sent `phoneConfirmedForFollowUp: false`. The tool saves that as the caller refusing follow-up on their number.
- request-callback required `whenMinutes`, which the call script never asks for. Under strict, the model sent `0`, which `callbackMinutes` clamps to a callback in **one minute**.
- The read-back guards catch an invented name or number. They do not check occupation, address, notes, or the follow-up flag.

**Changes:**
1. `toResponsesTools` sends `strict: false` on every tool (`llm.ts`).
2. `request-callback.whenMinutes` is optional in the shared catalog, with "Omit it if the caller named no time: the callback is then booked within the hour". A missing time was already booked within the hour (`callbackMinutes`). The ElevenLabs backup agent gets the same change on its next tool sync.
3. `speakable()` drops JSON objects from spoken text (`voice-session.ts`). This followed a new finding: in 1 of 50 conversation-check runs, gpt-6.2-sol wrote `{"fullName":"Joy Sunday"}Thank you, Joy Sunday.` instead of calling the tool. Whether non-strict tools make this more likely cannot be told from one occurrence.

**Evidence:**

| Check | Before | After |
|---|---|---|
| Latency probe, gpt-6.2-sol, 20 replies: tool call ready p50 / p95 | 2,058 / 4,376 ms | **862 / 1,362 ms** |
| Conversation check, gpt-6.2-sol (25 scenarios × 2) | 23/25 scenarios, 48/50 runs | **24/25, 49/50** |
| Conversation check, gpt-4.1 (25 × 2) | 22/25, 46/50 | 23/25, 48/50 |
| Full Jest | 2,070 passed | 2,071 passed, 0 failed, 16 skipped (exit 0) |

- The remaining gpt-6.2-sol failure is C8 run 2, the JSON-as-text reply above. The spoken text is now filtered, but the name was still not saved in that run. The next question asks for it again.
- An intermediate run (strict off, `whenMinutes` still required) failed G1 in 2 of 2 runs: the model asked "what time?" instead of booking. Before, under strict, G1 "passed" with `whenMinutes: 0`.
- Each change has a test that fails without it.
- One run of 25 scenarios per model is not a significance test.

**Cost.** Output on gpt-6.2-sol falls, and so does its spend. The check's total output was 6,809 tokens before and 5,475 after, for about the same number of requests. Section P2.7's per-conversation figures were measured before this change and are not re-measured here.

