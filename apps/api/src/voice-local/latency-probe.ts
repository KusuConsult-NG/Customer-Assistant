/**
 * Where a reply's wait goes, measured against the live providers with the
 * server's own keys. Read-only: nothing is stored, no call is touched, no key
 * is printed. Run it with no calls in progress (it uses the same accounts):
 *
 *   node apps/api/dist/voice-local/latency-probe.js
 *
 * 1. Spitch: for one ~40-character sentence, the time to the FIRST byte of
 *    audio and to the LAST, per output format. A first byte well before the
 *    last means Spitch sends audio as it makes it, and a call could start
 *    playing it sooner; equal times mean it sends the whole clip at once.
 * 2. The language model: with the line's real script as the system prompt,
 *    N replies per model sent exactly as a call sends them (streamChat), with
 *    p50/p95/p99 of the time to the first text, to the first whole sentence
 *    (what goes to speech first) and to the end of the reply. Model only:
 *
 *   node apps/api/dist/voice-local/latency-probe.js gpt-6.2-sol,gpt-4.1 20
 */
import { llmConfig } from '@ace/orchestrator';
import { SYSTEM_PROMPT } from '../agent-tools/agent-tool-catalog';
import { sentenceEnd, streamChat, type ChatMessage } from './llm';
import { localToolDefinitions } from './voice-tools';

export const PROBE_SENTENCE = 'Which ward and community are you calling from?';
const FORMATS = ['wav', 'pcm_s16le', 'mulaw'] as const;
const RUNS = 3;

export interface Timing {
  firstByteMs: number;
  /** To the first 4 KB: past any file header, real audio. */
  first4kMs: number;
  lastByteMs: number;
  bytes: number;
}

/** Time a streamed HTTP body: to its first chunk and to its end. */
export async function timeBody(start: number, res: Response, now: () => number = Date.now): Promise<Timing> {
  const reader = (res.body as any).getReader();
  let firstByteMs = -1;
  let first4kMs = -1;
  let bytes = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (value?.length) {
      if (firstByteMs < 0) firstByteMs = now() - start;
      bytes += value.length;
      if (first4kMs < 0 && bytes >= 4096) first4kMs = now() - start;
    }
  }
  const lastByteMs = now() - start;
  return { firstByteMs, first4kMs: first4kMs < 0 ? lastByteMs : first4kMs, lastByteMs, bytes };
}

export const median = (xs: number[]) => {
  const s = [...xs].sort((a, b) => a - b);
  return s.length ? s[Math.floor((s.length - 1) / 2)] : NaN;
};

async function spitch(): Promise<void> {
  const key = process.env.SPITCH_API_KEY?.trim();
  if (!key) {
    console.log('Spitch: SPITCH_API_KEY is not set here; skipped.');
    return;
  }
  const url = `${(process.env.SPITCH_API_URL?.trim() || 'https://api.spitch.app').replace(/\/+$/, '')}/v1/speech`;
  const voice = process.env.SPITCH_VOICE?.trim() || 'jude';
  console.log(`Spitch, voice ${voice}, "${PROBE_SENTENCE}" (${PROBE_SENTENCE.length} chars), ${RUNS} runs per format:`);
  for (const format of FORMATS) {
    const runs: Timing[] = [];
    let note = '';
    for (let i = 0; i < RUNS; i++) {
      const start = Date.now();
      const res = await fetch(url, {
        method: 'POST',
        headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ text: PROBE_SENTENCE, language: process.env.SPITCH_LANGUAGE?.trim() || 'en', voice, format }),
        signal: AbortSignal.timeout(20_000),
      }).catch((e) => e as Error);
      if (res instanceof Error) {
        note = `failed: ${res.message}`;
        break;
      }
      if (!res.ok || !res.body) {
        note = `refused: HTTP ${res.status} ${(await res.text().catch(() => '')).slice(0, 120)}`;
        break;
      }
      if (i === 0) note = `content-type ${res.headers.get('content-type') || '?'}, transfer ${res.headers.get('transfer-encoding') || 'whole'}`;
      runs.push(await timeBody(start, res));
    }
    if (!runs.length) {
      console.log(`  ${format.padEnd(10)} ${note}`);
      continue;
    }
    const first = median(runs.map((r) => r.firstByteMs));
    const first4k = median(runs.map((r) => r.first4kMs));
    const last = median(runs.map((r) => r.lastByteMs));
    console.log(
      `  ${format.padEnd(10)} first byte ${first} ms, first 4 KB ${first4k} ms, last byte ${last} ms (median), ${runs[0].bytes} bytes; ${note}` +
        `\n             runs: ${runs.map((r) => `${r.firstByteMs}/${r.first4kMs}/${r.lastByteMs}`).join(', ')}`,
    );
  }
}

/** Nearest-rank percentile (p in 0..100); NaN for no samples. */
export function percentile(xs: number[], p: number): number {
  const s = xs.filter((x) => x >= 0).sort((a, b) => a - b);
  if (!s.length) return NaN;
  return s[Math.min(s.length - 1, Math.max(0, Math.ceil((p / 100) * s.length) - 1))];
}

export interface ModelRun {
  firstTextMs: number;
  firstSentenceMs: number;
  totalMs: number;
  /** When the reply was a tool call instead of words: the time it was complete, and which tools. */
  toolCallMs: number;
  tools: string[];
  prompt: number;
  cached: number;
  output: number;
  error?: string;
}

/**
 * One reply, sent exactly as a call sends it: through streamChat, so the same
 * endpoint (Responses for gpt-6.x, Chat Completions otherwise), the same
 * parameters and the same tools. This is MODEL latency only: speech
 * recognition, the voice and the phone network are not in it.
 */
export async function timeModelReply(name: string, messages: ChatMessage[], fetchImpl: typeof fetch = fetch, now: () => number = Date.now): Promise<ModelRun> {
  const before = process.env.LOCAL_VOICE_LLM_MODEL;
  process.env.LOCAL_VOICE_LLM_MODEL = name;
  const start = now();
  const run: ModelRun = { firstTextMs: -1, firstSentenceMs: -1, totalMs: -1, toolCallMs: -1, tools: [], prompt: 0, cached: 0, output: 0 };
  let text = '';
  try {
    const signal = AbortSignal.timeout(20_000);
    for await (const ev of streamChat(messages, localToolDefinitions({ contactCentre: true }), signal, fetchImpl, (u) => {
      run.prompt = u.prompt;
      run.cached = u.cached;
      run.output = u.output;
    })) {
      if (ev.type === 'tool_calls') {
        run.toolCallMs = now() - start;
        run.tools = ev.calls.map((c) => c.function.name);
        continue;
      }
      if (ev.type !== 'text') continue;
      if (run.firstTextMs < 0) run.firstTextMs = now() - start;
      text += ev.delta;
      if (run.firstSentenceMs < 0 && sentenceEnd(text) >= 0) run.firstSentenceMs = now() - start;
    }
  } catch (e: any) {
    run.error = String(e?.message ?? e).slice(0, 160);
  } finally {
    if (before === undefined) delete process.env.LOCAL_VOICE_LLM_MODEL;
    else process.env.LOCAL_VOICE_LLM_MODEL = before;
  }
  run.totalMs = now() - start;
  if (run.firstSentenceMs < 0 && text) run.firstSentenceMs = run.totalMs;
  return run;
}

async function model(name: string, runs: number): Promise<void> {
  const { apiKey } = llmConfig();
  if (!apiKey) {
    console.log('Language model: no key is configured here; skipped.');
    return;
  }
  const messages: ChatMessage[] = [
    { role: 'system', content: SYSTEM_PROMPT },
    { role: 'assistant', content: 'Please, which Local Government Area of Plateau State are you calling from?' },
    { role: 'user', content: 'I am calling from Jos South.' },
  ];
  const all: ModelRun[] = [];
  for (let i = 0; i < runs; i++) all.push(await timeModelReply(name, messages));
  const ok = all.filter((r) => !r.error);
  const errors = all.length - ok.length;
  const line = (label: string, xs: number[]) =>
    `${label} p50 ${percentile(xs, 50)} / p95 ${percentile(xs, 95)} / p99 ${percentile(xs, 99)} ms`;
  console.log(
    `  ${name.padEnd(12)} ${ok.length}/${all.length} replies` +
      (errors ? ` (${errors} failed: ${all.find((r) => r.error)?.error})` : '') +
      `\n               ${line('first text', ok.map((r) => r.firstTextMs))}` +
      `\n               ${line('first sentence', ok.map((r) => r.firstSentenceMs))}` +
      `\n               ${line('whole reply', ok.map((r) => r.totalMs))}` +
      `\n               ${ok.filter((r) => r.tools.length).length} of ${ok.length} replies were a tool call (${[...new Set(ok.flatMap((r) => r.tools))].join(', ') || 'none'})` +
      (ok.some((r) => r.tools.length) ? `; ${line('tool call ready', ok.map((r) => r.toolCallMs))}` : '') +
      `\n               first run ${ok[0]?.prompt ?? 0} prompt tokens (${ok[0]?.cached ?? 0} cached); later runs ${ok[1]?.cached ?? 0} cached`,
  );
}

async function main() {
  await spitch();
  const runs = Math.max(1, Math.min(100, Number(process.argv[3]) || 10));
  console.log(`\nLanguage model only (not speech recognition, the voice or the phone network), the real script as the prompt, ${runs} replies per model:`);
  const models = (process.argv[2] || `${process.env.LOCAL_VOICE_LLM_MODEL?.trim() || 'gpt-4.1'},gpt-4.1`)
    .split(',')
    .map((m) => m.trim())
    .filter(Boolean);
  for (const m of [...new Set(models)]) await model(m, runs);
}

if (require.main === module) {
  main().catch((e) => {
    console.error(e?.message ?? e);
    process.exit(1);
  });
}
