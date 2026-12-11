/**
 * Live call 1abfbbaa (10 Dec 2026): the caller said "Hello?" over the agent's
 * "All right, no problems." and then asked "Do you know the water projects in
 * Jos South?" in pieces. The "Hello?" was answered as a new turn, but the
 * question that followed was added to the caller's EARLIER message, so the
 * line's search read only "Hello?" and never ran: 6.8 s of silence.
 */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import type { ChatMessage, LlmEvent } from '../src/voice-local/llm';
import { CachedSpeech } from '../src/voice-local/tts';
import { TtsCache } from '../src/voice-local/tts-cache';
import { PREFETCHED_SEARCH_NOTE, VoiceSession, callerIsLeaving } from '../src/voice-local/voice-session';
import { ALL_FILLERS, ALL_HAUSA_FILLERS } from '../src/voice-local/fillers';

jest.setTimeout(40_000);

const RESULT = { ok: true, speak: 'Found 12 tracked government projects Water in Jos South LGA.', data: { found: true } };
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

type Model = (m: ChatMessage[], call: number, signal?: AbortSignal) => AsyncGenerator<LlmEvent>;

async function call(model: Model, opts: { lang?: 'ha'; opening?: string; nameOnFile?: boolean } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ace-live10dec-'));
  const cache = new TtsCache(dir);
  const said: string[] = [];
  const engine = (voice: string) => ({
    name: 'test',
    voice,
    synthesize: async (t: string) => {
      said.push(t);
      return Buffer.alloc(16 * 200, 1);
    },
  });
  const assistant = new CachedSpeech(engine('a') as any, cache);
  const hausa = new CachedSpeech(engine('h') as any, cache);
  for (const t of ALL_FILLERS) await assistant.speak(t, { alwaysCache: true });
  for (const t of ALL_HAUSA_FILLERS) await hausa.speak(t, { alwaysCache: true });
  said.length = 0;
  const requests: ChatMessage[][] = [];
  const tools: string[] = [];
  const logs: Array<{ event: string; data?: any }> = [];
  let stt: any = null;
  let n = 0;
  const s = new VoiceSession(
    {
      sendAudio: () => undefined,
      close: () => undefined,
      stt: async (ev: any) => {
        stt = ev;
        return { send: () => undefined, close: () => undefined };
      },
      assistantVoice: assistant,
      hausaVoice: hausa,
      governorVoice: null,
      llm: (m: ChatMessage[], _t: unknown, signal?: AbortSignal) => {
        requests.push(m.map((x) => ({ ...x })) as ChatMessage[]);
        return model(m, ++n, signal);
      },
      tools: [],
      runTool: async (name: string, args: any) => {
        tools.push(`${name}:${args?.query ?? ''}`);
        return name === 'search-knowledge' ? RESULT : { ok: true };
      },
      log: (event: string, data?: any) => logs.push({ event, data }),
    } as any,
    { systemPrompt: 'test', opening: opts.opening ?? 'Hello. How can I help you?', personal: [], ...(opts.nameOnFile ? { nameOnFile: true } : {}), ...(opts.lang ? { initialLanguage: opts.lang } : {}) },
  );
  await s.start();
  await wait(400);
  return {
    s,
    said,
    requests,
    tools,
    stt: () => stt,
    events: (e: string) => logs.filter((l) => l.event === e),
    cleanup: async () => {
      await s.finish('completed');
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}

/** The model is slow (`ms`), then says `text` (aborted replies say nothing). */
const slowly = (ms: number, text: string): Model =>
  async function* (_m, _n, signal) {
    await wait(ms);
    if (!signal?.aborted) yield { type: 'text', delta: text };
  };

describe('a caller who carries on after speaking over the agent', () => {
  // As on the live server (server.env): each reply plays as soon as its first sentence is ready.
  const savedPrebuffer = process.env.LOCAL_VOICE_PREBUFFER_WAIT_MS;
  beforeAll(() => {
    process.env.LOCAL_VOICE_PREBUFFER_WAIT_MS = '0';
  });
  afterAll(() => {
    if (savedPrebuffer === undefined) delete process.env.LOCAL_VOICE_PREBUFFER_WAIT_MS;
    else process.env.LOCAL_VOICE_PREBUFFER_WAIT_MS = savedPrebuffer;
  });

  it('replays 1abfbbaa: the question joins the "Hello?" turn, and the line searches it before the model answers', async () => {
    const model: Model = async function* (m, n, signal) {
      if (n === 1) {
        yield { type: 'text', delta: 'All right, there is no problem with that at all. ' };
        await wait(3_500); // still answering when the caller speaks over it
        return;
      }
      await wait(2_000); // slow enough for the caller to carry on
      if (!signal?.aborted) yield { type: 'text', delta: 'There are several water projects in Jos South.' };
    };
    const t = await call(model);
    t.stt().onFinal('You may not have to reach me for now. I have a question.', true);
    await wait(2_000); // the reply has begun playing
    t.stt().onInterim('hello');
    t.stt().onFinal('Hello?', true);
    await wait(2_500); // the "Hello?" turn is being answered (its reply not yet heard)
    t.stt().onInterim('do you know the water projects');
    t.stt().onFinal('Do you know the water projects in Jos South?', true);
    await wait(4_500);

    const last = t.requests[t.requests.length - 1];
    const users = last.filter((x: any) => x.role === 'user' && !String(x.content).startsWith('[') && !String(x.content).startsWith(PREFETCHED_SEARCH_NOTE));
    expect(String(users[users.length - 1].content)).toContain('water projects in Jos South');
    expect(users.some((x: any) => /I have a question\..*water/.test(String(x.content)))).toBe(false);
    expect(t.tools.some((x) => x.startsWith('search-knowledge:') && /water projects/.test(x))).toBe(true);
    expect(t.said).toContain('There are several water projects in Jos South.');
    await t.cleanup();
  });
});

describe('a caller who says goodbye', () => {
  const savedPrebuffer = process.env.LOCAL_VOICE_PREBUFFER_WAIT_MS;
  const savedAck = process.env.LOCAL_VOICE_ACK_AFTER_MS;
  beforeAll(() => {
    process.env.LOCAL_VOICE_PREBUFFER_WAIT_MS = '0';
    process.env.LOCAL_VOICE_ACK_AFTER_MS = '3000'; // as on the live server
  });
  afterAll(() => {
    if (savedPrebuffer === undefined) delete process.env.LOCAL_VOICE_PREBUFFER_WAIT_MS;
    else process.env.LOCAL_VOICE_PREBUFFER_WAIT_MS = savedPrebuffer;
    if (savedAck === undefined) delete process.env.LOCAL_VOICE_ACK_AFTER_MS;
    else process.env.LOCAL_VOICE_ACK_AFTER_MS = savedAck;
  });

  const ANSWER = 'There are several water projects in Jos South. Is there anything else I can assist you with today?';

  it('replays 1abfbbaa: "thank you, goodbye" gets the farewell at once, with no model call and no thank-you filler', async () => {
    const t = await call(slowly(2_500, ANSWER), { nameOnFile: true });
    t.stt().onFinal('Do you know the water projects in Jos South?', true);
    await wait(3_500);
    expect(t.said.join(' ')).toContain('anything else');
    const before = t.requests.length;
    t.said.length = 0;

    t.stt().onFinal('Okay. Thank you so much. Goodbye.', true);
    await wait(1_500);
    expect(t.requests.length).toBe(before); // the model was not asked
    expect(t.said.join(' ')).toMatch(/We wish you a pleasant day/);
    expect(t.events('voice_local_caller_goodbye')).toHaveLength(1);
    await wait(2_500); // past LOCAL_VOICE_ACK_AFTER_MS
    expect(t.events('voice_local_ack')).toHaveLength(0);
    expect((t.s as any).outcome).toBe('completed');
    await t.cleanup();
  });

  it('a "no, that is all" to "anything else?" also ends the call; a caller who adds something does not', async () => {
    const t = await call(slowly(300, ANSWER), { nameOnFile: true });
    t.stt().onFinal('Do you know the water projects in Jos South?', true);
    await wait(1_500);
    const before = t.requests.length;
    t.stt().onFinal('Okay bye, but before you go, one more thing.', true);
    await wait(1_200);
    expect(t.requests.length).toBe(before + 1); // answered by the model as usual
    expect(t.events('voice_local_caller_goodbye')).toHaveLength(0);
    await t.cleanup();

    const u = await call(slowly(300, ANSWER), { nameOnFile: true });
    u.stt().onFinal('Do you know the water projects in Jos South?', true);
    await wait(1_500);
    const asked = u.requests.length;
    u.stt().onFinal('No, that is all. Thank you.', true);
    await wait(1_200);
    expect(u.requests.length).toBe(asked);
    expect((u.s as any).outcome).toBe('completed');
    await u.cleanup();
  });
});

describe('callerIsLeaving', () => {
  const anythingElse = 'Is there anything else I can assist you with today?';
  it.each([
    ['Thank you. Bye.', 'The office is open from eight.'],
    ['Okay, goodbye.', anythingElse],
    ['Thanks, have a nice day.', anythingElse],
    ['No.', anythingElse],
    ['No, that is all, thank you.', anythingElse],
    ["Nothing else, I'm fine.", anythingElse],
    ['You can end the call.', 'Is there anything else I can assist you with today, or may I go ahead and end the call?'],
    ['Na gode, sai an jima.', 'Akwai wani abu kuma da zan iya taimaka maka da shi?'],
  ])('leaving: %s', (caller, agent) => {
    expect(callerIsLeaving(caller, agent)).toBe(true);
  });
  it.each([
    ['No.', 'Your report is about the broken borehole in Du ward. Is that correct?'],
    ['Okay.', anythingElse],
    ['Yes.', anythingElse],
    ['No, what about the hospital in Bokkos?', anythingElse],
    ['Bye the way, who is the Commissioner for Health?', anythingElse],
    ['Okay bye, but one more question.', anythingElse],
    ['No, my street light is still off.', anythingElse],
    ['Please help, there is a fire, bye.', anythingElse],
    ['No, thank you.', 'What is your full name?'],
  ])('not leaving: %s', (caller, agent) => {
    expect(callerIsLeaving(caller, agent)).toBe(false);
  });
});
