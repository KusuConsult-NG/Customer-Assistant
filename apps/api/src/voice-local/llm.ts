import { chatCompletionsUrl, llmConfig } from '@ace/orchestrator';
import type { OpenAiTool } from './voice-tools';

export type ChatMessage =
  | { role: 'system' | 'user'; content: string }
  | { role: 'assistant'; content: string | null; tool_calls?: ToolCall[] }
  | { role: 'tool'; tool_call_id: string; content: string };

export interface ToolCall {
  id: string;
  type: 'function';
  function: { name: string; arguments: string };
  /** Provider-specific metadata (e.g. Gemini 3.x `google.thought_signature`) that must be echoed back on the next turn. */
  extra_content?: Record<string, unknown>;
}

export type LlmEvent = { type: 'text'; delta: string } | { type: 'tool_calls'; calls: ToolCall[] };

/**
 * Tokens one model request used, as the provider reports them: `cached` is the
 * part of `prompt` served from the provider's prompt cache (billed at a
 * discount). Measured since 1 Dec 2026, when the account's credit ran out
 * faster than expected and nothing on the line said where the tokens went.
 */
export interface LlmUsage {
  prompt: number;
  cached: number;
  output: number;
  /** Responses API only: input tokens written to the prompt cache on this request (reported separately from `cached`). */
  cacheWrite?: number;
  /** Responses API only: the part of `output` spent on internal reasoning (never spoken, never sent to Spitch). */
  reasoning?: number;
}
export type OnUsage = (usage: LlmUsage) => void;

/** The provider's usage object, in OpenAI's shape (Gemini's compatible endpoint uses the same names). */
export function readUsage(u: any): LlmUsage | null {
  if (!u || typeof u !== 'object') return null;
  const n = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : 0);
  return { prompt: n(u.prompt_tokens), cached: n(u.prompt_tokens_details?.cached_tokens), output: n(u.completion_tokens) };
}

/**
 * The Responses API's usage object (gpt-6.2-sol, probed 14 Dec 2026):
 * `input_tokens`, `input_tokens_details.{cached_tokens,cache_write_tokens}`,
 * `output_tokens`, `output_tokens_details.reasoning_tokens`.
 */
export function readResponsesUsage(u: any): LlmUsage | null {
  if (!u || typeof u !== 'object') return null;
  const n = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : 0);
  return {
    prompt: n(u.input_tokens),
    cached: n(u.input_tokens_details?.cached_tokens),
    output: n(u.output_tokens),
    cacheWrite: n(u.input_tokens_details?.cache_write_tokens),
    reasoning: n(u.output_tokens_details?.reasoning_tokens),
  };
}

/**
 * The model the phone line uses: gpt-4.1 by default, chosen by the owner on
 * 28 Nov 2026 after the latency probe on the server measured its first words
 * at 0.86–0.90 s with the real script, against gpt-4o's 1.03 s cached and 1.45 s
 * uncached (gpt-4o-mini: about 2.1 s). LOCAL_VOICE_LLM_MODEL overrides it;
 * compare models on the server with conversation-check.ts.
 */
export function voiceModel(): string {
  return process.env.LOCAL_VOICE_LLM_MODEL?.trim() || 'gpt-4.1';
}

/**
 * gpt-6.x models take function tools only on the Responses API: on
 * /v1/chat/completions gpt-6.2-sol refuses tools unless reasoning_effort is
 * "none" (probed 14 Dec 2026), and "none" is not used on this line. gpt-4.1
 * (the rollback model) and Gemini keep Chat Completions, unchanged.
 */
export function usesResponsesApi(model: string = voiceModel()): boolean {
  return /^gpt-6/i.test(model.trim());
}

/** Reasoning effort for Responses models: "low" (the owner's spec, 14 Dec 2026); LOCAL_VOICE_LLM_REASONING may raise it, never to "none". */
export function voiceReasoningEffort(): 'low' | 'medium' | 'high' {
  const v = process.env.LOCAL_VOICE_LLM_REASONING?.trim().toLowerCase();
  return v === 'medium' || v === 'high' ? v : 'low';
}

/**
 * Output budget for one Responses reply. Reasoning tokens count against it,
 * so it is above Chat Completions' 1500: most replies are 25-50 words, but a
 * full list (COMPLETE ANSWERS) runs to several hundred, more in Hausa. A budget that runs out mid-reasoning gives the caller
 * nothing at all.
 */
export const RESPONSES_MAX_OUTPUT_TOKENS = 2500;

/** Where the script stops being the same for every caller, and this call's own details begin (call-setup callSystemPrompt). */
export const PER_CALL_HEADING = '\n\n## This call\n';

/**
 * The script with a cache marker after its shared part. gpt-5.6 and later reuse only a beginning that ends at a marked
 * point (OpenAI's prompt caching guide, read 22 Dec 2026); unmarked, the whole script was written again for every caller.
 */
function withCacheMarker(content: string): unknown {
  const at = content.indexOf(PER_CALL_HEADING);
  if (at < 0) return content;
  return [
    { type: 'input_text', text: content.slice(0, at), prompt_cache_breakpoint: { mode: 'explicit' } },
    { type: 'input_text', text: content.slice(at) },
  ];
}

/**
 * The call history as Responses API input. The script (the first system
 * message) goes first as a developer message, marked where its shared part ends
 * (withCacheMarker), so the tools and that part are written to the prompt cache
 * once and served from it to every call. Assistant
 * tool calls become `function_call` items (with any reasoning items the model
 * produced before them, echoed back as the API asks when store is false), and
 * tool results become `function_call_output` items with the same call_id.
 */
export function toResponsesInput(messages: ChatMessage[]): unknown[] {
  const out: unknown[] = [];
  const called = new Set<string>();
  for (const m of withoutEmptyReplies(messages)) {
    if (m.role === 'system') out.push({ role: 'developer', content: withCacheMarker(m.content) });
    else if (m.role === 'user') out.push({ role: 'user', content: m.content });
    else if (m.role === 'assistant') {
      const text = typeof m.content === 'string' ? m.content.trim() : '';
      if (text) out.push({ role: 'assistant', content: text });
      for (const tc of m.tool_calls ?? []) {
        const reasoning = tc.extra_content?.openai_reasoning;
        if (Array.isArray(reasoning)) out.push(...reasoning);
        out.push({ type: 'function_call', call_id: tc.id, name: tc.function.name, arguments: tc.function.arguments || '{}' });
        called.add(tc.id);
      }
    } else if (m.role === 'tool') {
      // A result whose call is not in the history is refused by the API; it cannot happen on this line, but drop it rather than lose the call.
      if (called.has(m.tool_call_id)) out.push({ type: 'function_call_output', call_id: m.tool_call_id, output: m.content ?? '' });
    }
  }
  return out;
}

/**
 * Chat Completions tools (`{type, function: {...}}`) in the Responses API's flat shape, in the same order (the order is part of the cached prefix).
 *
 * `strict: false`, always. The Responses API makes function tools strict by default, and strict makes EVERY
 * property required. update-caller-profile's thirteen fields are all optional ("it saves only the fields
 * passed"). Strict made gpt-6.2-sol send all thirteen on every save (14 Dec 2026, real requests):
 * - `"phoneConfirmedForFollowUp": false`, which the tool saves as the caller refusing follow-up on their number;
 * - an invented name, address, occupation and a "confirmed" alternative number, from one line of the caller's;
 * - 65–176 output tokens and 3.5–7.2 s for a save that is 22 tokens and about 1 s without it.
 * Chat Completions (gpt-4.1) is not strict unless asked, so this matches what the line always had.
 */
export function toResponsesTools(tools: OpenAiTool[]): unknown[] {
  return tools.map((t: any) => ({ type: 'function', name: t.function.name, description: t.function.description, parameters: t.function.parameters, strict: false }));
}

function responsesBody(model: string, messages: ChatMessage[], tools: OpenAiTool[], extra: Record<string, unknown>): Record<string, unknown> {
  return {
    model,
    input: toResponsesInput(messages),
    tools: toResponsesTools(tools),
    tool_choice: 'auto',
    reasoning: { effort: voiceReasoningEffort() },
    // Short spoken replies; the script's own length rules still apply.
    text: { verbosity: 'low' },
    service_tier: 'default',
    // Nothing is kept on OpenAI's side for later requests: each request sends the whole call, and reasoning
    // comes back encrypted so it can be echoed with the tool results.
    store: false,
    include: ['reasoning.encrypted_content'],
    // gpt-6.2-sol accepts only "24h" here (it refuses "in_memory": "compatible only with 24h extended prompt
    // caching", 14 Dec 2026) and uses it by default; it is not sent, so the API's default applies.
    ...extra,
  };
}

/**
 * gpt-6.2-sol writes typographic quotes ("I’ve", "don’t": 68 lines of the
 * conversation check on 14 Dec 2026, against gpt-4.1's 6). The line's own
 * guards are written for straight ones: the hold on an unbacked "I've saved
 * it" (SAVE_CLAIM in voice-session.ts) did not match "I’ve saved it". Text
 * from the Responses path is straightened before anything else reads it.
 */
export function straightQuotes(text: string): string {
  return text.replace(/[\u2018\u2019\u201B\u2032]/g, "'").replace(/[\u201C\u201D\u201F\u2033]/g, '"');
}

function responsesUrl(): string {
  return chatCompletionsUrl().replace(/\/chat\/completions$/, '/responses');
}

/**
 * One streamed chat completion. Text is yielded as it arrives, so the first
 * sentence is being spoken while the rest is still being written; tool calls
 * are assembled from their fragments and yielded once, complete.
 */
/**
 * Gemini's OpenAI-compatible endpoint strictly rejects:
 * - requests ending with an `assistant` turn ("Requests ending with a model turn are not supported")
 * - consecutive `user` or `assistant` turns, or empty `assistant` stubs ("Request contains an invalid argument")
 * - orphaned `tool` responses or dangling `assistant.tool_calls` without matching `tool` responses
 * - `assistant.tool_calls[].function.arguments` that are not a valid JSON object
 *   (caught on 29 Nov 2026 in `conversation-check` L-ha: Gemini streamed invalid JSON
 *   arguments, VoiceSession replied "The arguments were not valid JSON. Try again.",
 *   and echoing the malformed arguments back in history caused Gemini to reject the
 *   retry turn with HTTP 400 INVALID_ARGUMENT)
 * Normalize those before sending to any `gemini-*` model without altering OpenAI payloads.
 */
function validGeminiToolArgs(raw: string | undefined): string {
  try {
    const parsed = JSON.parse(raw || '{}');
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return raw || '{}';
  } catch {
    /* malformed JSON from a streamed tool call */
  }
  return '{}';
}

export function prepareGeminiMessages(messages: ChatMessage[]): ChatMessage[] {
  const out: ChatMessage[] = [];
  let pendingCallStart = -1;
  let pendingCallIds = new Set<string>();

  const dropIncompleteToolRound = () => {
    if (pendingCallIds.size > 0 && pendingCallStart >= 0) {
      out.length = pendingCallStart;
    }
    pendingCallStart = -1;
    pendingCallIds = new Set();
  };

  for (const m of messages) {
    if (m.role === 'tool') {
      if (!pendingCallIds.has(m.tool_call_id)) continue;
      pendingCallIds.delete(m.tool_call_id);
      out.push({ role: 'tool', tool_call_id: m.tool_call_id, content: m.content?.trim() ? m.content : '{}' });
      if (pendingCallIds.size === 0) pendingCallStart = -1;
      continue;
    }
    dropIncompleteToolRound();
    if (m.role === 'assistant') {
      const text = typeof m.content === 'string' ? m.content.trim() : '';
      const hasTools = !!m.tool_calls?.length;
      if (!text && !hasTools) continue;
      const prev = out[out.length - 1];
      if (prev && prev.role === 'assistant' && !prev.tool_calls?.length && !hasTools) {
        prev.content = [prev.content, text].filter(Boolean).join(' ');
        continue;
      }
      if (hasTools) {
        pendingCallStart = out.length;
        pendingCallIds = new Set(m.tool_calls!.map((tc) => tc.id));
      }
      out.push({
        role: 'assistant',
        content: text || null,
        ...(hasTools
          ? {
              tool_calls: m.tool_calls!.map((tc) => ({
                ...tc,
                function: { ...tc.function, arguments: validGeminiToolArgs(tc.function.arguments) },
              })),
            }
          : {}),
      });
      continue;
    }
    if (m.role === 'user') {
      const text = (m.content ?? '').trim();
      if (!text) continue;
      const prev = out[out.length - 1];
      if (prev && prev.role === 'user') {
        prev.content = `${prev.content}\n${text}`;
        continue;
      }
      out.push({ role: 'user', content: text });
      continue;
    }
    out.push(m);
  }
  dropIncompleteToolRound();
  while (out.length > 1 && out[out.length - 1].role === 'assistant') {
    out.pop();
  }
  return out;
}

const TRANSIENT_LLM_STATUSES = new Set([500, 502, 503, 504]);

/** The error fetch throws when the connection broke before any answer came: a reset, or a kept-alive connection the provider had closed. */
export function isConnectionError(err: any): boolean {
  const code = String(err?.cause?.code ?? err?.code ?? '');
  return /^(ECONNRESET|EPIPE|UND_ERR_SOCKET|UND_ERR_CLOSED)$/.test(code);
}

/**
 * One request, asked once more on a fresh connection when the connection
 * broke before anything came back. Connections are now kept open between a
 * caller's turns (config/http-keep-alive.ts); one the provider closed while
 * idle fails at once, and failing the call over for that would be wrong.
 */
export async function withReconnect(doFetch: () => Promise<Response>, signal: AbortSignal, model: string): Promise<Response> {
  try {
    return await doFetch();
  } catch (err) {
    if (signal.aborted || !isConnectionError(err)) throw err;
    // eslint-disable-next-line no-console
    console.warn(`voice_local_llm_reconnect model=${model} code=${String((err as any)?.cause?.code ?? (err as any)?.code)}`);
    return doFetch();
  }
}

function waitAbortable(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

/**
 * The history as OpenAI accepts it: an assistant message with neither words
 * nor tool calls is dropped (OpenAI refuses `content: null` without
 * tool_calls with HTTP 400, and the caller goes to the backup line: replay
 * baseline, 2 Dec 2026). VoiceSession no longer writes one; this is the last
 * line of defence for any path that still might. Nothing else is changed.
 */
export function withoutEmptyReplies(messages: ChatMessage[]): ChatMessage[] {
  return messages.filter((m) => !(m.role === 'assistant' && !(typeof m.content === 'string' && m.content.trim()) && !m.tool_calls?.length));
}

/** Default for LOCAL_VOICE_LLM_TIMEOUT_MS; see voiceLlmTimeoutMs. */
export const DEFAULT_LLM_IDLE_TIMEOUT_MS = 8_000;

/**
 * How long one model request may send nothing before it is given up: no
 * answer, or a stream that stops part-way. Measured 14 Dec 2026 on the real
 * script: gpt-6.2-sol's longest wait for its first output was 1.8 s and a
 * whole tool-call reply took at most 4.4 s; gpt-4.1's first words came by
 * 0.9 s (p99). 8 s is well clear of both. LOCAL_VOICE_LLM_TIMEOUT_MS sets it,
 * held between 3 s and 30 s so a typo can neither cut off normal replies nor
 * leave a caller in silence for minutes. Before this there was no limit: a hung
 * request held the call in silence until the caller spoke or hung up.
 */
export function voiceLlmTimeoutMs(): number {
  const v = Number(process.env.LOCAL_VOICE_LLM_TIMEOUT_MS);
  if (!Number.isFinite(v) || v <= 0) return DEFAULT_LLM_IDLE_TIMEOUT_MS;
  return Math.min(30_000, Math.max(3_000, Math.round(v)));
}

/**
 * One reply from the model, streamed. A request that sends nothing for
 * voiceLlmTimeoutMs() is cancelled (its connection closed, so the model stops
 * writing) and fails with "Language model timed out", which the call treats as
 * every other model failure: it goes to the backup line. It is never retried:
 * no tool call leaves here until its reply is complete, so a cut-off reply has
 * run nothing, and asking again could only double the wait. The clock stops
 * while the call is busy with what was yielded (speaking, running a tool), so a
 * slow voice is never taken for a slow model. The caller's own cancel (barge-in)
 * stays what it was: `signal`, reported as an abort, not a timeout.
 */
export async function* streamChat(
  messages: ChatMessage[],
  tools: OpenAiTool[],
  signal: AbortSignal,
  fetchImpl: typeof fetch = fetch,
  onUsage?: OnUsage,
): AsyncGenerator<LlmEvent> {
  const { apiKey } = llmConfig();
  if (!apiKey) throw new Error('No language model key is configured');
  const model = voiceModel();
  const ms = voiceLlmTimeoutMs();
  const guard = new AbortController();
  let timedOut = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const stop = () => {
    if (timer) clearTimeout(timer);
    timer = undefined;
  };
  const arm = () => {
    stop();
    if (guard.signal.aborted) return;
    timer = setTimeout(() => {
      timedOut = true;
      guard.abort(new Error('timeout'));
    }, ms);
  };
  const onCallerAbort = () => guard.abort(signal.reason);
  if (signal.aborted) guard.abort(signal.reason);
  else signal.addEventListener('abort', onCallerAbort, { once: true });
  // Settles only when the request is cancelled: lets a read that would never
  // return (a provider that stopped sending) give up anyway.
  const cancelled = new Promise<never>((_, reject) => {
    const fire = () => reject(guard.signal.reason ?? new Error('aborted'));
    if (guard.signal.aborted) fire();
    else guard.signal.addEventListener('abort', fire, { once: true });
  });
  cancelled.catch(() => undefined);
  const watched = (async (url: any, init?: any) => {
    const res: Response = await Promise.race([fetchImpl(url, { ...init, signal: guard.signal }), cancelled]);
    arm();
    if (!res.body) return res;
    const reader = (res.body as any).getReader();
    guard.signal.addEventListener('abort', () => reader.cancel().catch(() => undefined), { once: true });
    const body = new ReadableStream({
      async pull(controller) {
        const r = await Promise.race([reader.read(), cancelled]);
        if (r.done) controller.close();
        else {
          arm();
          controller.enqueue(r.value);
        }
      },
      cancel() {
        reader.cancel().catch(() => undefined);
      },
    });
    return new Response(body, { status: res.status, statusText: res.statusText, headers: res.headers });
  }) as typeof fetch;
  arm();
  try {
    const inner = usesResponsesApi(model)
      ? streamResponses(model, apiKey, messages, tools, guard.signal, watched, onUsage)
      : streamChatCompletions(model, apiKey, messages, tools, guard.signal, watched, onUsage);
    for await (const ev of inner) {
      stop();
      yield ev;
      arm();
    }
  } catch (err) {
    if (timedOut && !signal.aborted) {
      // eslint-disable-next-line no-console
      console.warn(`voice_local_llm_timeout model=${model} idle_ms=${ms}`);
      throw new Error(`Language model timed out (nothing for ${ms} ms)`);
    }
    throw err;
  } finally {
    stop();
    signal.removeEventListener('abort', onCallerAbort);
  }
}

/** One streamed Chat Completions request (gpt-4.1, Gemini): the path from before gpt-6.x, unchanged. */
async function* streamChatCompletions(
  model: string,
  apiKey: string,
  messages: ChatMessage[],
  tools: OpenAiTool[],
  signal: AbortSignal,
  fetchImpl: typeof fetch,
  onUsage?: OnUsage,
): AsyncGenerator<LlmEvent> {
  const isGemini = model.toLowerCase().startsWith('gemini-');
  const body = JSON.stringify({
    model,
    messages: isGemini ? prepareGeminiMessages(messages) : withoutEmptyReplies(messages),
    tools,
    tool_choice: 'auto',
    stream: true,
    temperature: 0.4,
    max_tokens: 1500,
    // The token counts arrive in a last chunk with no choices (OpenAI). Not sent to Gemini: its
    // endpoint's acceptance of it has not been checked against the real model (AGENTS.md).
    ...(isGemini ? { reasoning_effort: 'none' } : { stream_options: { include_usage: true } }),
  });
  const doFetch = () =>
    fetchImpl(chatCompletionsUrl(), {
      method: 'POST',
      headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
      body,
      signal,
    });
  let res = await withReconnect(doFetch, signal, model);
  // One fast retry before failing over to the backup line: on a transient
  // 5xx/503, and, for Gemini, on a 400 INVALID_ARGUMENT. On 29 Nov 2026 the
  // deploy's model check saw Gemini refuse a Pidgin call with "Request contains
  // an invalid argument" while the same request shape in Hausa was accepted a
  // moment later. Asking once more costs about a second; failing over costs
  // the caller the call. A refusal that repeats is still a refusal.
  if (!res.ok && !signal.aborted) {
    const status = res.status;
    const body = await res.text().catch(() => '');
    const retry = TRANSIENT_LLM_STATUSES.has(status) || (isGemini && status === 400 && /INVALID_ARGUMENT/.test(body));
    if (retry) {
      // eslint-disable-next-line no-console
      console.warn(`voice_local_llm_retry status=${status} model=${model} reason=${body.replace(/\s+/g, ' ').slice(0, 120)}`);
      await waitAbortable(300, signal);
      if (!signal.aborted) res = await doFetch();
    } else {
      res = new Response(body, { status, statusText: res.statusText });
    }
  }
  if (!res.ok || !res.body) {
    throw new Error(`Language model refused (HTTP ${res.status}) ${(await res.text().catch(() => '')).slice(0, 200)}`);
  }

  const calls: Array<{ id: string; name: string; args: string; extra_content?: Record<string, unknown> }> = [];
  const decoder = new TextDecoder();
  let buffered = '';
  const reader = (res.body as any).getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    buffered += decoder.decode(value, { stream: true });
    let nl: number;
    while ((nl = buffered.indexOf('\n')) >= 0) {
      const line = buffered.slice(0, nl).trim();
      buffered = buffered.slice(nl + 1);
      if (!line.startsWith('data:')) continue;
      const data = line.slice(5).trim();
      if (data === '[DONE]') continue;
      let chunk: any;
      try {
        chunk = JSON.parse(data);
      } catch {
        continue;
      }
      if (chunk?.usage && onUsage) {
        const u = readUsage(chunk.usage);
        if (u) onUsage(u);
      }
      const delta = chunk?.choices?.[0]?.delta ?? {};
      if (typeof delta.content === 'string' && delta.content) yield { type: 'text', delta: delta.content };
      // The same for Chat Completions: a refusal arrives in its own field (audit F3).
      if (typeof delta.refusal === 'string' && delta.refusal) yield { type: 'text', delta: delta.refusal };
      for (const tc of delta.tool_calls ?? []) {
        const i = tc.index ?? 0;
        calls[i] ??= { id: '', name: '', args: '' };
        if (tc.id) calls[i].id = tc.id;
        if (tc.function?.name) calls[i].name += tc.function.name;
        if (tc.function?.arguments) calls[i].args += tc.function.arguments;
        if (tc.extra_content) calls[i].extra_content = tc.extra_content;
        else if (i === 0 && delta.extra_content && !calls[i].extra_content) calls[i].extra_content = delta.extra_content;
      }
    }
  }
  const complete = calls.filter(Boolean).filter((c) => c.name);
  if (complete.length) {
    yield {
      type: 'tool_calls',
      calls: complete.map((c, i) => ({
        id: c.id || `call_${i}`,
        type: 'function',
        function: { name: c.name, arguments: c.args || '{}' },
        ...(c.extra_content ? { extra_content: c.extra_content } : {}),
      })),
    };
  }
}

/**
 * A reply from the Responses API (gpt-6.x). When OpenAI fails the reply
 * because it is overloaded or broke on its side (`server_is_overloaded`,
 * `server_error`) before anything of it has come back, it is asked once more
 * after 300 ms (log `voice_local_llm_busy_retry`, 17 Dec 2026): before this
 * the caller went to the backup line on the first such failure. Never asked
 * again once any text or tool call has been yielded, since the caller may have
 * heard part of it, and never more than once, so a real outage still fails
 * over quickly. The idle timeout in streamChat still bounds the whole reply.
 *
 * Each try is one streamed request. As streamChat: text deltas
 * are yielded as they arrive; function calls are yielded once, complete (from
 * `response.output_item.done`, so incomplete arguments never leave here).
 * Reasoning is never yielded: it only rides along, encrypted, on the first
 * call's extra_content so the next request can echo it back.
 */
async function* streamResponses(
  model: string,
  apiKey: string,
  messages: ChatMessage[],
  tools: OpenAiTool[],
  signal: AbortSignal,
  fetchImpl: typeof fetch,
  onUsage?: OnUsage,
): AsyncGenerator<LlmEvent> {
  for (let attempt = 0; ; attempt++) {
    let yielded = false;
    try {
      for await (const ev of streamResponsesOnce(model, apiKey, messages, tools, signal, fetchImpl, onUsage)) {
        yielded = true;
        yield ev;
      }
      return;
    } catch (err) {
      if (yielded || attempt >= 1 || signal.aborted || !(err instanceof ProviderBusyError)) throw err;
      // eslint-disable-next-line no-console
      console.warn(`voice_local_llm_busy_retry model=${model} code=${err.code}`);
      await waitAbortable(rateLimitWaitMs(`${err.code} ${err.message}`) ?? OVERLOAD_RETRY_WAIT_MS, signal);
      if (signal.aborted) throw err;
    }
  }
}

/**
 * How long to wait before asking again after a full per-minute allowance, or null when asking again is no use: no credit
 * left, or a wait no caller should sit through. OpenAI names the wait ("Please try again in 10ms"). 24 Dec 2026: it was
 * 10 ms, and seven practice calls were handed to the backup line for it.
 */
function rateLimitWaitMs(text: string): number | null {
  if (!/rate_limit_exceeded|rate limit reached/i.test(text)) return null;
  const m = /try again in\s+(?:(\d+)m(?!s))?\s*(?:([\d.]+)(ms|s))?/i.exec(text);
  const named = m ? Number(m[1] ?? 0) * 60_000 + Number(m[2] ?? 0) * (m[3]?.toLowerCase() === 's' ? 1_000 : 1) : 0;
  return named > 1_500 ? null : named + OVERLOAD_RETRY_WAIT_MS;
}

/** Codes OpenAI sends in a failed stream when the fault is on its side, and asking again may well succeed. */
const PROVIDER_BUSY_CODES = new Set(['server_is_overloaded', 'server_error']);
const OVERLOAD_RETRY_WAIT_MS = 300;

/** A reply the provider gave up on before sending any of it, because it was overloaded or failed on its side. */
export class ProviderBusyError extends Error {
  constructor(readonly code: string, message: string) {
    super(message);
  }
}

/**
 * One streamed Responses API request, as streamResponses describes. A
 * `response.failed` with an overload or server-error code is thrown as
 * ProviderBusyError, so streamResponses can ask once more.
 */
async function* streamResponsesOnce(
  model: string,
  apiKey: string,
  messages: ChatMessage[],
  tools: OpenAiTool[],
  signal: AbortSignal,
  fetchImpl: typeof fetch,
  onUsage?: OnUsage,
): AsyncGenerator<LlmEvent> {
  const body = JSON.stringify(responsesBody(model, messages, tools, { stream: true, max_output_tokens: RESPONSES_MAX_OUTPUT_TOKENS }));
  const doFetch = () =>
    fetchImpl(responsesUrl(), {
      method: 'POST',
      headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
      body,
      signal,
    });
  let res = await withReconnect(doFetch, signal, model);
  if (!res.ok && !signal.aborted) {
    const status = res.status;
    const text = await res.text().catch(() => '');
    const limited = status === 429 ? rateLimitWaitMs(text) : null;
    if (TRANSIENT_LLM_STATUSES.has(status) || limited !== null) {
      // eslint-disable-next-line no-console
      console.warn(`voice_local_llm_retry status=${status} model=${model} reason=${text.replace(/\s+/g, ' ').slice(0, 120)}`);
      await waitAbortable(limited ?? 300, signal);
      if (!signal.aborted) res = await doFetch();
    } else {
      res = new Response(text, { status, statusText: res.statusText });
    }
  }
  if (!res.ok || !res.body) {
    throw new Error(`Language model refused (HTTP ${res.status}) ${(await res.text().catch(() => '')).slice(0, 200)}`);
  }

  const calls: ToolCall[] = [];
  const reasoning: unknown[] = [];
  let textOut = false;
  const decoder = new TextDecoder();
  let buffered = '';
  const reader = (res.body as any).getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    buffered += decoder.decode(value, { stream: true });
    let nl: number;
    while ((nl = buffered.indexOf('\n')) >= 0) {
      const line = buffered.slice(0, nl).trim();
      buffered = buffered.slice(nl + 1);
      if (!line.startsWith('data:')) continue;
      let ev: any;
      try {
        ev = JSON.parse(line.slice(5).trim());
      } catch {
        continue;
      }
      switch (ev?.type) {
        case 'response.output_text.delta':
          if (typeof ev.delta === 'string' && ev.delta) {
            textOut = true;
            yield { type: 'text', delta: straightQuotes(ev.delta) };
          }
          break;
        // A refusal is the model's own words for the caller (gpt-6.x sends them apart from the reply text). Dropped,
        // the caller heard silence for the turn (audit F3, 14 Dec 2026); spoken, the call carries on.
        case 'response.refusal.delta':
          if (typeof ev.delta === 'string' && ev.delta) {
            textOut = true;
            yield { type: 'text', delta: straightQuotes(ev.delta) };
          }
          break;
        case 'response.output_item.done': {
          const item = ev.item;
          if (item?.type === 'function_call' && item.name) {
            calls.push({ id: item.call_id || `call_${calls.length}`, type: 'function', function: { name: item.name, arguments: item.arguments || '{}' } });
          } else if (item?.type === 'reasoning') {
            // Only what the API needs back: never the summary text, which is not sent anywhere.
            reasoning.push({ type: 'reasoning', id: item.id, summary: [], ...(item.encrypted_content ? { encrypted_content: item.encrypted_content } : {}) });
          }
          break;
        }
        case 'response.completed':
        case 'response.incomplete': {
          const u = readResponsesUsage(ev.response?.usage);
          if (u && onUsage) onUsage(u);
          if (ev.type === 'response.incomplete') {
            // eslint-disable-next-line no-console
            console.warn(`voice_local_llm_incomplete model=${model} reason=${ev.response?.incomplete_details?.reason ?? 'unknown'} text=${textOut ? 1 : 0} calls=${calls.length}`);
          }
          break;
        }
        case 'response.failed':
        case 'error': {
          const err = ev.response?.error ?? ev.error ?? {};
          const message = `Language model failed mid-reply (${err.code ?? 'error'}) ${String(err.message ?? '').slice(0, 200)}`;
          if (PROVIDER_BUSY_CODES.has(String(err.code ?? '')) || rateLimitWaitMs(`${err.code ?? ''} ${err.message ?? ''}`) !== null) throw new ProviderBusyError(String(err.code), message);
          throw new Error(message);
        }
        default:
          break;
      }
    }
  }
  if (calls.length) {
    if (reasoning.length) calls[0] = { ...calls[0], extra_content: { openai_reasoning: reasoning } };
    yield { type: 'tool_calls', calls };
  }
}

/**
 * Whether gpt-6.x calls send the warm-up. Off unless LOCAL_VOICE_LLM_WARMUP=on.
 * Measured 14 Dec 2026 (12 conversations each, the real script, a 6 s opening):
 * on gpt-6.2-sol the warm-up wrote no less to the cache (9,155 against 9,163
 * tokens a conversation), added 12,918 cached input tokens a conversation (one
 * more full read of the prompt), and made the first reply no faster (p50 951 ms
 * cached against 944 ms with the whole prompt uncached). On gpt-6.x it is cost
 * with nothing back. gpt-4.1 keeps it: there it saved about 130 ms (p50).
 */
export function responsesWarmupEnabled(): boolean {
  return process.env.LOCAL_VOICE_LLM_WARMUP?.trim().toLowerCase() === 'on';
}

/**
 * Ask for one token with the call's script and tools, while the opening is
 * still playing, so the provider caches the long shared beginning (~12,000
 * tokens) before the caller's first question. Best effort: a failure only
 * means the first reply reads the prompt uncached, as it did before.
 */
export async function warmPromptCache(messages: ChatMessage[], tools: OpenAiTool[], fetchImpl: typeof fetch = fetch, onUsage?: OnUsage): Promise<void> {
  const { apiKey } = llmConfig();
  if (!apiKey) return;
  const model = voiceModel();
  if (usesResponsesApi(model)) {
    if (!responsesWarmupEnabled()) return;
    await fetchImpl(responsesUrl(), {
      method: 'POST',
      headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
      // 16 is the smallest output budget the Responses API takes.
      body: JSON.stringify(responsesBody(model, [...messages, { role: 'user', content: '(The call has just connected.)' }], tools, { max_output_tokens: 16 })),
      signal: AbortSignal.timeout(10_000),
    })
      .then(async (r) => {
        const json: any = await r.json().catch(() => null);
        const u = readResponsesUsage(json?.usage);
        if (u && onUsage) onUsage(u);
      })
      .catch(() => undefined);
    return;
  }
  await fetchImpl(chatCompletionsUrl(), {
    method: 'POST',
    headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      model,
      messages: [...messages, { role: 'user', content: '(The call has just connected.)' }],
      tools,
      tool_choice: 'auto',
      max_tokens: 1,
      ...(model.toLowerCase().startsWith('gemini-') ? { reasoning_effort: 'none' } : {}),
    }),
    signal: AbortSignal.timeout(10_000),
  })
    .then(async (r) => {
      const json: any = await r.json().catch(() => null);
      const u = readUsage(json?.usage);
      if (u && onUsage) onUsage(u);
    })
    .catch(() => undefined);
}

/**
 * Titles and abbreviations written with a full stop that never end a sentence
 * here: "Dr. Nicholas Ba'amlong", "Rt. Hon. Joyce Ramnap". Cut after the full
 * stop, the voice paused between the title and the name.
 */
export const TITLE_ABBREVIATIONS = new Set([
  'dr', 'mr', 'mrs', 'ms', 'hon', 'rt', 'engr', 'arc', 'barr', 'prof', 'comr', 'pharm', 'bldr', 'brig', 'gen', 'col', 'capt',
  'lt', 'maj', 'sgt', 'rev', 'fr', 'pst', 'sen', 'gov', 'st', 'vs', 'esq', 'surv', 'amb', 'alh', 'hrh',
]);

/**
 * An initial in a titled name: "Honourable Peter I. Gwom", "Mr. J. B. Dakup". Cut there, the caller heard "is Honourable
 * Peter I." and never the surname (22 Dec 2026). Only after a title: "You are in Gyel B." (a ward) ends its sentence.
 */
const INITIAL_IN_NAME = new RegExp(
  `(?:^|\\s)(?:${[...TITLE_ABBREVIATIONS].join('|')}|honou?rable|doctor|engineer|mister|professor|barrister|comrade|architect|pharmacist|governor|chief|sir|lady)\\.?\\s` +
    `(?:\\p{L}[\\p{L}'’-]*\\.?\\s){0,3}\\p{L}$`,
  'iu',
);

/** Initials in a place's name: "from D. B. Zang Junction", "through F. S. Atahiru Drive". Not a spelled "dot N G." */
const INITIAL_IN_PLACE = /(?:\b(?:from|through|to|at|along|by|near|of|on|in|the|and|with)|(?:^|\s)\p{Lu}\.)\s\p{Lu}$/u;

/**
 * Where the first sentence in `buf` ends (the index just past its . ! or ?),
 * when whitespace follows it; -1 when none has ended yet. A full stop after a
 * title or an initial is not an end.
 */
export function sentenceEnd(buf: string): number {
  const re = /[.!?](?=\s)/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(buf))) {
    if (buf[m.index] === '.') {
      const word = /([\p{L}]+)$/u.exec(buf.slice(0, m.index))?.[1]?.toLowerCase();
      if (word && TITLE_ABBREVIATIONS.has(word)) continue;
      if (/(?:^|\s)\p{Lu}$/u.test(buf.slice(0, m.index)) && (INITIAL_IN_NAME.test(buf.slice(0, m.index)) || INITIAL_IN_PLACE.test(buf.slice(0, m.index)))) continue;
    }
    return m.index + 1;
  }
  return -1;
}

/**
 * Cuts streamed text into sentences worth speaking on their own. Short
 * fragments wait for more, so "Yes." is not a separate synthesis call.
 */
export class SentenceSplitter {
  private buf = '';
  /**
   * With `firstAtComma`, the FIRST piece may end at a comma once it holds a
   * few words ("Yes, the Jos Carnival opens on…" → "Yes, the Jos Carnival
   * opens on the twentieth," then the rest). Speech synthesis takes longer
   * the longer the text, and the first piece is what the caller waits for.
   */
  constructor(private readonly opts: { firstAtComma?: boolean } = {}) {}
  private emitted = 0;
  push(delta: string): string[] {
    this.buf += delta;
    const out: string[] = [];
    if (this.opts.firstAtComma && this.emitted === 0) {
      // Only where a real clause follows the comma: at least three words
      // already received with no sentence end among them. "Thank you for
      // confirming that, Steven. Now…" must not become "…that" / "Steven." —
      // a pause before the caller's own name.
      const c = this.buf.match(/^([^.!?]{24,}?,)(\s+)([\s\S]*)$/);
      if (c && c[1].trim().split(/\s+/).length >= 4) {
        const after = c[3].split(/\s+/).filter(Boolean);
        const clause = after.length >= 3 && !after.slice(0, 3).some((w) => /[.!?]/.test(w));
        if (clause) {
          out.push(c[1].trim());
          this.buf = c[3];
          this.emitted++;
        }
      }
    }
    for (;;) {
      const end = sentenceEnd(this.buf);
      if (end < 0) break;
      const sentence = this.buf.slice(0, end).trim();
      if (sentence.length < 12 && this.buf.length <= 200) break;
      out.push(sentence);
      this.buf = this.buf.slice(end).replace(/^\s+/, '');
    }
    this.emitted += out.length;
    return out;
  }
  flush(): string | null {
    const rest = this.buf.trim();
    this.buf = '';
    return rest || null;
  }
}
