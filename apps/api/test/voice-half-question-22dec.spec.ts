/**
 * The caller pauses in the middle of a question and carries on: the records are searched for the WHOLE question.
 * 22 Dec 2026, call 64165a39: "Do you have any project at all?" (pause) "That is ongoing in Mangu?" was answered from the
 * search for the first half, a page that only counts projects: "55 ongoing projects … doesn't name the individual projects".
 */
import { SentenceSplitter, type ChatMessage, type LlmEvent } from '../src/voice-local/llm';
import { CachedSpeech } from '../src/voice-local/tts';
import { PREFETCHED_SEARCH_NOTE, VoiceSession } from '../src/voice-local/voice-session';

jest.setTimeout(20_000);
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
const HALF = 'Do you have any project at all?';
const REST = 'That is ongoing in Mangu local government?';

async function carriesOn(half: string, rest: string, opts: { modelSearches?: boolean } = {}) {
  const requests: ChatMessage[][] = [];
  const searches: string[] = [];
  const said: string[] = [];
  let stt: any = null;
  let n = 0;
  const s = new VoiceSession(
    {
      sendAudio: () => undefined, close: () => undefined,
      stt: async (ev: any) => ((stt = ev), { send: () => undefined, close: () => undefined }),
      assistantVoice: new CachedSpeech({ name: 't', voice: 'v', synthesize: async (t: string) => (said.push(t), Buffer.alloc(320, 9)) } as any, null),
      governorVoice: null,
      llm: async function* (m: ChatMessage[], _t: unknown, signal?: AbortSignal): AsyncGenerator<LlmEvent> {
        requests.push(m.map((x) => ({ ...x })) as ChatMessage[]);
        n++;
        if (opts.modelSearches && n === 1) {
          yield { type: 'tool_calls', calls: [{ id: 'a', type: 'function', function: { name: 'search-knowledge', arguments: '{"query":"all projects"}' } }] } as any;
          return;
        }
        if (requests.length < (opts.modelSearches ? 3 : 2)) await wait(1_500);
        if (!signal?.aborted) yield { type: 'text', delta: 'Would you like to hear them?' };
      },
      tools: [],
      runTool: async (name: string, args: any) => {
        if (name === 'search-knowledge') searches.push(args.query);
        return { ok: true, speak: `RESULT(${args?.query})`, data: { found: true } };
      },
      log: () => undefined,
    } as any,
    { systemPrompt: 'test', opening: 'Hello. How can I help you?', personal: [] },
  );
  await s.start();
  await wait(400);
  stt.onFinal(half, true);
  await wait(700);
  stt.onInterim(rest);
  stt.onFinal(rest, true);
  await wait(2_500);
  await s.finish('completed');
  const last = requests[requests.length - 1];
  return { searches, last, notes: last.filter((m) => String(m.content).startsWith(PREFETCHED_SEARCH_NOTE)).map((m) => String(m.content)) };
}

it('the whole question is searched, and the model is not left with the result for half of it', async () => {
  const r = await carriesOn(HALF, REST);
  expect(r.searches).toEqual([HALF, `${HALF} ${REST}`]);
  expect(r.notes).toHaveLength(1);
  expect(r.notes[0]).toContain(`RESULT(${HALF} ${REST})`);
});

it('also when the model had searched for the half itself', async () => {
  const r = await carriesOn(HALF, REST, { modelSearches: true });
  expect(r.searches).toContain(`${HALF} ${REST}`);
  expect(String(r.last[r.last.length - 1].content)).toContain(`RESULT(${HALF} ${REST})`);
});

it('nothing new asked ("please"): the result in hand is kept, no second search', async () => {
  const r = await carriesOn('What are the ongoing projects in Mangu?', 'The projects in Mangu?');
  expect(r.searches).toHaveLength(1);
  expect(r.notes).toHaveLength(1);
});

describe('an initial inside a name does not end the sentence (the Commissioner for Lands was "Honourable Peter I.", his surname never said)', () => {
  const spoken = (text: string) => {
    const s = new SentenceSplitter();
    const out = text.match(/.{1,3}/gs)!.flatMap((d) => s.push(d));
    const rest = s.flush();
    return rest ? [...out, rest] : out;
  };
  it.each([
    [['The Commissioner for Lands is Honourable Peter I. Gwom.', 'Is there anything else?']],
    [['The General Manager is Mr. J. B. Dakup today.', 'Shall I continue?']],
    [['You are right and so am I.', 'Shall I continue?']],
    [['You are in Gyel B.', 'Is that correct?']],
    [['The project is ongoing in Mangu.', 'Shall I continue?']],
  ])('%j', (sentences) => expect(spoken(sentences.join(' '))).toEqual(sentences));
});
