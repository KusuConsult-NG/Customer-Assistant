/**
 * A question the State's records may answer: the line searches with the
 * caller's words before the model answers and gives it the result, so the
 * answer takes ONE model call, not two (30 Nov 2026: such turns took 6–10 s).
 * The guards still hold: a name the result does not have is never heard.
 */
import type { ChatMessage, LlmEvent } from '../src/voice-local/llm';
import { CachedSpeech } from '../src/voice-local/tts';
import { asksForInformation, PREFETCHED_SEARCH_NOTE, unbackedHolder, VoiceSession } from '../src/voice-local/voice-session';
import { KNOWLEDGE_RULE } from '../src/voice-local/call-setup';

jest.setTimeout(30_000);

const RESULT = { ok: true, speak: "The Commissioner for Health is Dr. Nicholas Ba'amlong.", data: { found: true } };

async function call(reply: (m: ChatMessage[]) => LlmEvent[], search: (q: string) => any = () => RESULT) {
  let stt: any = null;
  const requests: ChatMessage[][] = [];
  const tools: Array<{ name: string; args: any }> = [];
  const logs: Array<{ event: string; data?: any }> = [];
  const s = new VoiceSession(
    {
      sendAudio: () => undefined,
      close: () => undefined,
      stt: async (ev) => {
        stt = ev;
        return { send: () => undefined, close: () => undefined };
      },
      assistantVoice: new CachedSpeech({ name: 't', synthesize: async () => Buffer.alloc(320) } as any, null),
      governorVoice: null,
      llm: async function* (m: ChatMessage[]): AsyncGenerator<LlmEvent> {
        requests.push(m.map((x) => ({ ...x })) as ChatMessage[]);
        for (const e of reply(m)) yield e;
      },
      tools: [],
      runTool: async (name, args) => {
        tools.push({ name, args });
        return name === 'search-knowledge' ? search(args.query) : { ok: true };
      },
      log: (event, data) => logs.push({ event, data }),
    },
    { systemPrompt: 'test', opening: 'Hello.', personal: [] },
  );
  await s.start();
  await new Promise((r) => setTimeout(r, 300));
  const say = async (line: string) => {
    stt.onFinal(line, true);
    await new Promise((r) => setTimeout(r, 60));
    const until = Date.now() + 5_000;
    while (Date.now() < until && s.busy) await new Promise((r) => setTimeout(r, 20));
  };
  const heard = () => s.transcript.filter((t: any) => t.role === 'agent').map((t: any) => t.message).join(' | ');
  return { s, say, requests, tools, logs, heard };
}

describe('the line searches before the model answers a question', () => {
  it('knows a question for the records, in English, Hausa and Pidgin, and not a check on the line', () => {
    for (const q of [
      'Who is the Commissioner for Health?',
      'When is the Jos Carnival',
      'Tell me about PLASCHEMA',
      "And I want to find out about the governor's projects in Jos North.",
      'Wane ne Kwamishinan Lafiya?',
      'Yaushe ne bikin?',
      'Wetin be the PLASCHEMA fee?',
    ])
      expect({ q, asks: asksForInformation(q) }).toEqual({ q, asks: true });
    for (const q of ['Hello?', 'Can you hear me?', 'Why did you say thank you? That helps.', 'No. But why do you want to end the call when we are not done?', 'My road is broken.', 'Jos North.', 'Yes.'])
      expect({ q, asks: asksForInformation(q) }).toEqual({ q, asks: false });
    expect(KNOWLEDGE_RULE).toContain('unless the line has just given you its result for this question in a note');
  });

  it('one model call: the result goes in with the question, and the answer comes from it', async () => {
    const t = await call((m) => {
      const note = m.find((x) => x.role === 'user' && String(x.content).startsWith(PREFETCHED_SEARCH_NOTE));
      return [{ type: 'text', delta: note ? "The Commissioner for Health is Dr. Nicholas Ba'amlong." : 'No note.' }];
    });
    await t.say('Who is the Commissioner for Health?');
    expect(t.requests).toHaveLength(1);
    expect(t.tools).toEqual([{ name: 'search-knowledge', args: { query: 'Who is the Commissioner for Health?' } }]);
    expect(t.heard()).toMatch(/Nicholas Ba'amlong/);
    expect(t.logs.find((l) => l.event === 'voice_local_prefetched_search')?.data).toMatchObject({ found: true });
    await t.s.finish('completed');
  });

  it('a name from memory next to the right office is never heard, even after the line searched', async () => {
    const t = await call((m) => {
      const last = m[m.length - 1];
      if (last.role === 'user' && /did not contain|not contain|search result does not/.test(String(last.content))) return [{ type: 'text', delta: "The Commissioner for Health is Dr. Nicholas Ba'amlong." }];
      return [{ type: 'text', delta: 'The Commissioner for Health is Dr. Someone Frommemory.' }];
    });
    await t.say('Who is the Commissioner for Health?');
    expect(t.heard()).not.toMatch(/Frommemory/);
    expect(t.heard()).toMatch(/Nicholas Ba'amlong/);
    await t.s.finish('completed');
  });

  it('nothing found: no note, and the model searches itself as before', async () => {
    const t = await call(
      (m) => [{ type: 'text', delta: m.some((x) => String(x.content).startsWith(PREFETCHED_SEARCH_NOTE)) ? 'Had a note.' : 'No note, I will search.' }],
      () => ({ ok: true, speak: '', data: { found: false } }),
    );
    await t.say('Who is the Commissioner for Mining?');
    expect(t.heard()).toMatch(/No note/);
    expect(t.logs.find((l) => l.event === 'voice_local_prefetched_search')?.data).toMatchObject({ found: false });
    await t.s.finish('completed');
  });

  it('not a question: no search before the model', async () => {
    const t = await call(() => [{ type: 'text', delta: 'Which ward is that in?' }]);
    await t.say('My road in Rantya is broken.');
    expect(t.tools).toEqual([]);
    await t.s.finish('completed');
  });

  it('the holder check reads the name in every form the agent says it', () => {
    const r = JSON.stringify(RESULT);
    expect(unbackedHolder('The Commissioner for Health is Hon. Guess Work.', r)).toEqual(['guess', 'work']);
    expect(unbackedHolder("Dr. Nicholas Ba'amlong is the Commissioner for Health.", r)).toBeNull();
    expect(unbackedHolder("Kwamishinan Lafiya shi ne Dr. Nicholas Ba'amlong.", r)).toBeNull();
    expect(unbackedHolder("The Commissioner for Health na Dr. Nicholas Ba'amlong.", r)).toBeNull();
  });
});
