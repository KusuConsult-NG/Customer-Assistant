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
}
export type OnUsage = (usage: LlmUsage) => void;

/** The provider's usage object, in OpenAI's shape (Gemini's compatible endpoint uses the same names). */
export function readUsage(u: any): LlmUsage | null {
  if (!u || typeof u !== 'object') return null;
  const n = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : 0);
  return { prompt: n(u.prompt_tokens), cached: n(u.prompt_tokens_details?.cached_tokens), output: n(u.completion_tokens) };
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
  const isGemini = model.toLowerCase().startsWith('gemini-');
  const body = JSON.stringify({
    model,
    messages: isGemini ? prepareGeminiMessages(messages) : withoutEmptyReplies(messages),
    tools,
    tool_choice: 'auto',
    stream: true,
    temperature: 0.4,
    max_tokens: 600,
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
  let res = await doFetch();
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
 * Ask for one token with the call's script and tools, while the opening is
 * still playing, so the provider caches the long shared beginning (~12,000
 * tokens) before the caller's first question. Best effort: a failure only
 * means the first reply reads the prompt uncached, as it did before.
 */
export async function warmPromptCache(messages: ChatMessage[], tools: OpenAiTool[], fetchImpl: typeof fetch = fetch, onUsage?: OnUsage): Promise<void> {
  const { apiKey } = llmConfig();
  if (!apiKey) return;
  const model = voiceModel();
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
 * Where the first sentence in `buf` ends (the index just past its . ! or ?),
 * when whitespace follows it; -1 when none has ended yet. A full stop after a
 * title is not an end.
 */
export function sentenceEnd(buf: string): number {
  const re = /[.!?](?=\s)/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(buf))) {
    if (buf[m.index] === '.') {
      const word = /([\p{L}]+)$/u.exec(buf.slice(0, m.index))?.[1]?.toLowerCase();
      if (word && TITLE_ABBREVIATIONS.has(word)) continue;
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
