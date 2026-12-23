/**
 * What the audit of 23 Dec 2026 found on the voice line itself: hanging up on
 * people reporting a problem, a goodbye that could not be interrupted, replies
 * recorded as heard when they were cut off, words of the caller kept on disk or
 * in the log, and connections and calls left behind.
 */
import * as fs from 'fs';
import * as path from 'path';
import type { ChatMessage, LlmEvent } from '../src/voice-local/llm';
import { CachedSpeech, isCacheable } from '../src/voice-local/tts';
import { TtsCache } from '../src/voice-local/tts-cache';
import { callerIsLeaving, VoiceSession } from '../src/voice-local/voice-session';
import { LocalVoiceService } from '../src/voice-local/local-voice.service';

jest.setTimeout(30_000);
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
const until = async (f: () => boolean, ms = 6_000) => {
  const end = Date.now() + ms;
  while (!f() && Date.now() < end) await wait(10);
  return f();
};
const text = (delta: string): LlmEvent => ({ type: 'text', delta });
const tool = (name: string, args = '{}'): LlmEvent => ({ type: 'tool_calls', calls: [{ id: `c-${name}`, type: 'function', function: { name, arguments: args } }] }) as any;

describe('a goodbye is only a goodbye when nothing else is said', () => {
  const more = 'Is there anything else I can assist you with today?';
  it.each([
    ['I want the government to take care of our roads.', 'How may I help you today?'],
    ['The government should take care of the refuse in Terminus.', 'How may I help you today?'],
    ['The bridge at the bye pass has collapsed.', 'How may I help you today?'],
    ['No, the road to my village is bad.', more],
    ['No, my street light is off.', more],
    ['No, I need the phone number of the Ministry of Health.', more],
    ['Nothing has been done about it.', more],
    ['No, that is all the water we have.', more],
  ])('not leaving: %s', (words, agent) => expect(callerIsLeaving(words, agent)).toBe(false));
  it.each([
    ['Okay, take care.', 'The office opens at eight.'],
    ['Alright, thank you so much sir, bye bye.', 'The office opens at eight.'],
    ['Thank you for your help. God bless you. Goodbye.', 'The office opens at eight.'],
    ['No, that will be all for now, thank you very much.', more],
    ["No. I'm okay, thank you.", more],
    ["A'a, babu komai, na gode.", 'Akwai wani abu kuma da zan iya taimaka maka da shi?'],
  ])('leaving: %s', (words, agent) => expect(callerIsLeaving(words, agent)).toBe(true));
});

describe('what may be kept on disk', () => {
  it('any part of a stored name makes a sentence personal', () => {
    expect(isCacheable('Thank you, Danladi.', ['Danladi Testname'])).toBe(false);
    expect(isCacheable('Thank you, Testname.', ['Danladi Testname'])).toBe(false);
    // A whole word, not letters inside another.
    expect(isCacheable('The mandate is ours.', ['Dan Date'])).toBe(true);
  });
  it('a sentence marked not to be kept is spoken and never written', async () => {
    const put = jest.fn();
    const speech = new CachedSpeech({ name: 't', voice: 'v', synthesize: async () => Buffer.alloc(320) } as any, { get: () => null, put } as unknown as TtsCache);
    await speech.speak('The borehole in your street is broken.', { keep: false } as any);
    await speech.settle();
    expect(put).not.toHaveBeenCalled();
    await speech.speak('Is there anything else?');
    await speech.settle();
    expect(put).toHaveBeenCalledTimes(1);
  });
});

/** A call with fake providers. Each clip lasts `clipMs`. */
async function call(
  reply: (m: ChatMessage[], n: number, signal?: AbortSignal) => AsyncGenerator<LlmEvent> | LlmEvent[],
  opts: { clipMs?: number; systemPrompt?: string; stt?: any; cache?: any } = {},
) {
  const logs: Array<{ event: string; data?: any }> = [];
  const requests: ChatMessage[][] = [];
  let stt: any = null;
  const s = new VoiceSession(
    {
      sendAudio: () => undefined,
      close: () => undefined,
      stt: opts.stt ?? (async (ev: any) => ((stt = ev), { send: () => undefined, close: () => undefined })),
      assistantVoice: new CachedSpeech(
        { name: 'test', voice: 'v', synthesize: async (t: string) => Buffer.alloc(t === 'Hello.' ? 320 : 16 * (opts.clipMs ?? 20), 1) } as any,
        opts.cache ?? null,
      ),
      governorVoice: null,
      llm: async function* (m: ChatMessage[], _t: any, signal?: AbortSignal): AsyncGenerator<LlmEvent> {
        requests.push(m.map((x) => ({ ...x })) as ChatMessage[]);
        for await (const e of reply(m, requests.length, signal) as any) yield e;
      } as any,
      tools: [],
      runTool: async () => ({ ok: true }),
      log: (event, data) => logs.push({ event, data }),
    },
    { systemPrompt: opts.systemPrompt ?? 'test', opening: 'Hello.', personal: [] },
  );
  const started = s.start();
  if (!opts.stt) {
    await started;
    await wait(300);
  }
  const loud = Buffer.alloc(320);
  for (let i = 0; i < 160; i++) loud.writeInt16LE(i % 2 ? 9000 : -9000, i * 2);
  const say = (t: string) => stt.onFinal(t, true);
  /** Talk over the agent: loud, in words, then the finished turn. */
  const talkOver = async (t: string) => {
    for (let i = 0; i < 30; i++) {
      s.onCallerAudio(loud);
      await wait(10);
    }
    stt.onInterim(t);
    await wait(30);
    say(t);
  };
  const agentSaid = () => s.transcript.filter((x) => x.role === 'agent').map((x) => x.message);
  return { s, started, say, talkOver, requests, logs, agentSaid, playing: () => (s as any).playQueue.length > 0, saw: (e: string) => logs.some((l) => l.event === e) };
}

describe('the goodbye can be interrupted', () => {
  it('"Wait, one more thing" during the farewell is answered, and the call goes on', async () => {
    const t = await call((_m, n) => [text(n === 1 ? 'The office is open.' : 'Go on, please.')], { clipMs: 1500 });
    t.say('Thank you, goodbye.');
    expect(await until(() => t.playing())).toBe(true);
    await t.talkOver('Wait, my road is bad.');
    expect(await until(() => t.requests.length > 0)).toBe(true);
    await wait(300);
    expect(t.s.outcome).toBeFalsy();
    expect(t.requests[0].some((m) => String(m.content).includes('my road is bad'))).toBe(true);
    await t.s.finish('completed');
  });
  it('a "bye" said back over the farewell does not start it again', async () => {
    const t = await call(() => [text('Hm.')], { clipMs: 900 });
    t.say('Thank you, goodbye.');
    expect(await until(() => t.playing())).toBe(true);
    await t.talkOver('Okay, bye bye.');
    expect(await until(() => !!t.s.outcome, 12_000)).toBe(true);
    expect(t.s.outcome).toBe('completed');
    expect(t.requests).toHaveLength(0);
    expect(t.logs.filter((l) => l.event === 'voice_local_caller_goodbye')).toHaveLength(1);
  });
});

describe('the record holds what the caller heard', () => {
  it('a finished reply cut off while playing keeps only the part that played', async () => {
    const t = await call((_m, n) => [text(n === 1 ? 'The ministry is in Jos. It opens at eight every day. It closes at four every day.' : 'Yes.')], { clipMs: 1500 });
    t.say('Where is the ministry?');
    expect(await until(() => t.playing())).toBe(true);
    await wait(900);
    await t.talkOver('What about the hospital there?');
    expect(await until(() => t.requests.length > 1)).toBe(true);
    const cut = t.agentSaid()[1];
    expect(cut).toMatch(/^The ministry/);
    expect(cut).toMatch(/…$/);
    expect(cut).not.toMatch(/closes at four/);
    const seen = t.requests[1].map((m) => String(m.content)).join('\n');
    expect(seen).toContain('The ministry');
    expect(seen).not.toContain('closes at four');
    await t.s.finish('completed');
  });
  it('a reply cut off while the model is still writing is not lost', async () => {
    const t = await call(
      async function* (_m: ChatMessage[], n: number, signal?: AbortSignal) {
        if (n > 1) return void (yield text('Yes.'));
        yield text('The ministry is in Jos. It opens at eight every day. ');
        await new Promise((_r, rej) => signal!.addEventListener('abort', () => rej(new Error('aborted'))));
      } as any,
      { clipMs: 1500 },
    );
    t.say('Where is the ministry?');
    expect(await until(() => t.playing())).toBe(true);
    await wait(900);
    await t.talkOver('What about the hospital there?');
    expect(await until(() => t.requests.length > 1)).toBe(true);
    expect(t.agentSaid()[1]).toMatch(/^The ministry.*…$/);
    const roles = t.requests[1].filter((m) => m.role !== 'system').map((m) => m.role);
    expect(roles[roles.length - 1]).toBe('user');
    expect(t.requests[1].filter((m) => String(m.content).startsWith('The ministry'))).toHaveLength(1);
    await t.s.finish('completed');
  });
  it('a reply heard whole is recorded whole', async () => {
    const t = await call(() => [text('The ministry is in Jos. It opens at eight.')], { clipMs: 40 });
    t.say('Where is the ministry?');
    await until(() => t.playing());
    await until(() => !t.s.busy);
    t.s.callerHungUp();
    expect(t.agentSaid()[1]).toBe('The ministry is in Jos. It opens at eight.');
  });
});

it('words the caller adds after the gender note join their own sentence', async () => {
  const t = await call(() => [text('I understand.')]);
  const s = t.s as any;
  s.messages.push({ role: 'user', content: 'My road is bad' });
  s.turnUserMessage = s.messages.length - 1;
  s.pendingGenderNote = '[Note from the system: x]';
  s.applyGenderNote();
  expect(s.messages[s.turnUserMessage].content).toBe('My road is bad');
  await t.s.finish('completed');
});

describe('recognition is closed when the caller has already gone', () => {
  it('hung up while it was connecting', async () => {
    const close = jest.fn();
    const t = await call(() => [], { stt: async () => (await wait(100), { send: () => undefined, close }) });
    t.s.callerHungUp();
    await t.started;
    expect(close).toHaveBeenCalledTimes(1);
    expect((t.s as any).watchdog).toBeFalsy();
  });
  it('hung up while it was changing to Hausa', async () => {
    const closed: number[] = [];
    let n = 0;
    const t = await call(() => [], {
      stt: async () => {
        const id = n++;
        await wait(id ? 100 : 0);
        return { send: () => undefined, close: () => closed.push(id) };
      },
    });
    await t.started;
    const switching = (t.s as any).switchCallLanguage('ha');
    t.s.callerHungUp();
    await switching;
    expect(closed).toContain(0);
    expect(closed).toContain(1);
  });
});

describe("the caller's words stay out of the shared clips and the log", () => {
  it('a sentence the model wrote is not kept; one from the script is', async () => {
    const kept: string[] = [];
    const speechKeys = new Map<string, string>();
    const cache = { get: () => null, put: (k: string) => kept.push(k) };
    const t = await call(() => [text('The borehole in your street has been broken for two weeks. Has this been reported before?')], {
      systemPrompt: 'Ask: "Has this been reported before?"',
      cache,
    });
    t.say('My borehole is broken.');
    await until(() => t.agentSaid().length > 1);
    await until(() => !t.s.busy);
    const voice = (t.s as any).deps.assistantVoice as CachedSpeech;
    await voice.settle();
    for (const x of ['The borehole in your street has been broken for two weeks.', 'Has this been reported before?']) speechKeys.set(x, voice.key(x));
    expect(kept).not.toContain(speechKeys.get('The borehole in your street has been broken for two weeks.'));
    expect(kept).toContain(speechKeys.get('Has this been reported before?'));
    await t.s.finish('completed');
  });
  it('no log line carries the text of a held sentence or a rejected clip', async () => {
    const t = await call((_m, n) => [text(n === 1 ? "I've saved your name as Danladi." : 'What happened?')]);
    t.say('My borehole is broken.');
    await until(() => t.saw('voice_local_unbacked_claim'));
    expect(t.saw('voice_local_unbacked_claim')).toBe(true);
    expect(JSON.stringify(t.logs)).not.toContain('Danladi');
    await t.s.finish('completed');
    const service = fs.readFileSync(path.join(__dirname, '../src/voice-local/local-voice.service.ts'), 'utf8');
    expect(service).not.toMatch(/voice_local_clip_not_kept[^\n]*text=/);
  });
});

describe('calls and the process that carries them', () => {
  const service = () => {
    const s = Object.create(LocalVoiceService.prototype) as any;
    Object.assign(s, { live: new Set(), saving: new Set(), server: null, log: { log: () => undefined, warn: () => undefined, error: () => undefined } });
    return s;
  };
  it('stopping the API waits for the calls in progress to be saved', async () => {
    const s = service();
    let saved = false;
    s.live.add({
      finish: async () => {
        s.saving.add(wait(150).then(() => (saved = true)));
      },
    });
    await s.onModuleDestroy();
    expect(saved).toBe(true);
  });
  it('the API asks to be told when it is being stopped', () => {
    expect(fs.readFileSync(path.join(__dirname, '../src/main.ts'), 'utf8')).toMatch(/app\.enableShutdownHooks\(\)/);
  });
  it('the test call after a deploy passes only when the line says how it ended', () => {
    const { endedProperly } = require('../src/voice-local/post-deploy-call');
    expect(['completed', 'caller_hung_up'].map(endedProperly)).toEqual([true, true]);
    expect(['', 'pending', 'unknown', 'fallback'].map(endedProperly)).toEqual([false, false, false, false]);
  });
});
