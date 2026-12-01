/**
 * C9 in the full conversation check (gpt-4.1), 1 Dec 2026, after 8cdab8e: the
 * caller's ward came through as "What's she?"; the line told the model it was
 * "a greeting or a question about you", and the agent said "Thank you for your
 * question." and nothing more. Now the model is told the truth, and if the reply
 * still says nothing of substance, the line asks again (owner-approved lines).
 */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import type { ChatMessage, LlmEvent } from '../src/voice-local/llm';
import { CachedSpeech } from '../src/voice-local/tts';
import { TtsCache } from '../src/voice-local/tts-cache';
import { REPEAT_LINES } from '../src/voice-local/fillers';
import { GARBLED_RESULT, VoiceSession, isGarbledFragment, saidNothingOfSubstance } from '../src/voice-local/voice-session';

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function call(opts: { reply: string; said?: string; lang?: 'ha' | 'pcm'; searchFirst?: boolean }) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ace-repeatline-'));
  const heard: string[] = [];
  const voice = new CachedSpeech({ name: 't', voice: 'v', synthesize: async (t: string) => (heard.push(t), Buffer.alloc(3200, 1)) } as any, new TtsCache(dir));
  const toolResults: string[] = [];
  let stt: any = null;
  const s = new VoiceSession(
    {
      sendAudio: () => undefined,
      close: () => undefined,
      stt: async (ev: any) => {
        stt = ev;
        return { send: () => undefined, close: () => undefined };
      },
      assistantVoice: voice,
      hausaVoice: voice,
      governorVoice: null,
      llm: async function* (m: ChatMessage[]): AsyncGenerator<LlmEvent> {
        const last = m[m.length - 1];
        if (last.role === 'tool') {
          toolResults.push(String(last.content));
          if (opts.reply) yield { type: 'text', delta: opts.reply };
          return;
        }
        if (opts.searchFirst) {
          yield { type: 'text', delta: 'Thank you for your question.' };
          return void (yield { type: 'tool_calls', calls: [{ id: 'q', type: 'function', function: { name: 'search-knowledge', arguments: JSON.stringify({ query: opts.said ?? "What's she?" }) } }] } as any);
        }
        if (opts.reply) yield { type: 'text', delta: opts.reply };
      },
      tools: [],
      runTool: async () => ({ ok: true }),
      log: () => undefined,
    } as any,
    { systemPrompt: 'test', opening: 'Could you also tell me your ward and community?', personal: [], nameOnFile: true, ...(opts.lang ? { initialLanguage: opts.lang } : {}) },
  );
  await s.start();
  await wait(400);
  heard.length = 0;
  stt.onFinal(opts.said ?? "What's she?", true);
  await wait(2_000);
  await s.finish('completed');
  fs.rmSync(dir, { recursive: true, force: true });
  return { heard: heard.join(' '), toolResults };
}

describe('a garbled fragment is asked again, never left in silence', () => {
  it('replays C9 run 3: "Thank you for your question." then nothing → the approved repeat line', async () => {
    const t = await call({ searchFirst: true, reply: '' });
    expect(t.heard).toMatch(/Thank you for your question\..*Sorry, I didn't catch that\. Could you please say it again\?/);
    // The model was told the truth: not a greeting, not a question.
    expect(JSON.parse(t.toolResults[0])).toEqual(GARBLED_RESULT);
  });

  it('a reply that already asks again gets nothing added', async () => {
    const t = await call({ reply: 'Sorry, I did not catch that. Which ward did you say?' });
    expect(t.heard).not.toContain(REPEAT_LINES.en);
  });

  it('"Where am I?" is a real question: its answer gets no repeat line', async () => {
    const t = await call({ said: 'Where am I?', reply: 'You are in Rantya ward.' });
    expect(t.heard).toMatch(/You are in Rantya ward\./);
    expect(t.heard).not.toContain(REPEAT_LINES.en);
  });

  it.each([
    ['ha', REPEAT_LINES.ha],
    ['pcm', REPEAT_LINES.pcm],
  ] as const)('in %s: the approved line in that language', async (lang, line) => {
    const t = await call({ reply: 'Na gode.', lang });
    expect(t.heard).toContain(line);
  });

  it('the approved lines', () => {
    expect(REPEAT_LINES).toEqual({
      en: "Sorry, I didn't catch that. Could you please say it again?",
      ha: 'Yi hakuri, ban ji sosai ba. Don Allah ku sake faɗa?',
      pcm: 'Sorry, I no hear am well. Abeg talk am again?',
    });
  });

  it.each(["What's she?", "I'm.", 'Er.'])('garbled: %s', (w) => expect(isGarbledFragment(w)).toBe(true));
  it.each(['Where am I?', 'Who is it?', 'Rantya.', 'Gyel B'])('not garbled: %s', (w) => expect(isGarbledFragment(w)).toBe(false));
  it.each(['', 'Thank you for your question.', 'Okay. Thank you.', 'Na gode.'])('nothing of substance: "%s"', (r) => expect(saidNothingOfSubstance(r)).toBe(true));
  it.each(['You are in Rantya ward.', 'Thank you. Which ward?'])('substance: "%s"', (r) => expect(saidNothingOfSubstance(r)).toBe(false));
});
