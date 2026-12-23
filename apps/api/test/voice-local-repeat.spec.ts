/**
 * Callers repeating themselves into a slow answer (30 Nov 2026: answers took
 * about 5 s, some 10–16 s). A repeat or a "hello?" while the answer is being
 * prepared no longer drops it and starts again; and when nothing has been
 * heard a few seconds on, one approved "I'm still with you" line plays
 * (fillers.ts HOLD_LINES).
 */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import type { ChatMessage, LlmEvent } from '../src/voice-local/llm';
import { CachedSpeech } from '../src/voice-local/tts';
import { TtsCache } from '../src/voice-local/tts-cache';
import { holdAfterMs, repeatOrCheckIn, VoiceSession } from '../src/voice-local/voice-session';
import { ALL_FILLERS, ALL_HAUSA_FILLERS, ALL_PIDGIN_FILLERS, HAUSA_HOLD_LINES, HOLD_LINES, LOOKUP_LINES, PIDGIN_HOLD_LINES, holdPool, THANKS_LINES } from '../src/voice-local/fillers';

// These tests cover the thank-you filler's behaviour when it is on; it is off by default since 19 Dec 2026
// (thanksFillerOn). The default is tested in voice-local.spec.ts.
process.env.LOCAL_VOICE_THANKS_FILLER = 'on';

jest.setTimeout(30_000);

describe('a repeat is told from new words', () => {
  const asked = 'My road in Rantya is broken and the water pipe is leaking.';
  it.each([
    ['hello?', 'repeat'],
    ['Hello hello', 'repeat'],
    ['Are you there?', 'repeat'],
    ['Can you hear me?', 'repeat'],
    ['You dey hear me?', 'repeat'],
    ['Kana ji na?', 'repeat'],
    ['I said my road in Rantya is broken.', 'repeat'],
    ['The water pipe is leaking in Rantya.', 'repeat'],
    ['Wait, wait please', 'new'],
    ['Hold on, there is more', 'new'],
    ['Also the school roof fell down yesterday.', 'new'],
    ['Rantya', 'undecided'],
    ['The road', 'undecided'],
  ] as const)('%s → %s', (said, want) => {
    expect(repeatOrCheckIn(said, asked)).toBe(want);
  });

  it('the approved hold lines, in every language, recorded ahead with the other fillers', () => {
    expect(HOLD_LINES).toEqual(['I heard you. Just a moment.', "I'm still with you, one moment please.", "Thank you for waiting, I'm nearly there.", 'Still here with you, just a few seconds.']);
    expect(HAUSA_HOLD_LINES).toEqual(['Na ji. Dan jira kadan.', 'Ina nan, dan jira kadan.', 'Na gode da hakuri, kusan na gama.']);
    expect(PIDGIN_HOLD_LINES).toEqual(['I don hear you. Small time.', 'I still dey here with you, abeg wait small.', 'Thank you as you dey wait, I don almost finish.']);
    for (const l of HOLD_LINES) expect(ALL_FILLERS).toContain(l);
    for (const l of HAUSA_HOLD_LINES) expect(ALL_HAUSA_FILLERS).toContain(l);
    for (const l of PIDGIN_HOLD_LINES) expect(ALL_PIDGIN_FILLERS).toContain(l);
    expect(holdPool('ha')).toBe(HAUSA_HOLD_LINES);
    const saved = process.env.LOCAL_VOICE_HOLD_AFTER_MS;
    try {
      delete process.env.LOCAL_VOICE_HOLD_AFTER_MS;
      expect(holdAfterMs()).toBe(3_000); // judged by holdNeeded since 22 Dec 2026, and only logged unless LOCAL_VOICE_HOLD_LINES=on
      process.env.LOCAL_VOICE_HOLD_AFTER_MS = '0';
      expect(holdAfterMs()).toBe(3_000);
    } finally {
      if (saved === undefined) delete process.env.LOCAL_VOICE_HOLD_AFTER_MS;
      else process.env.LOCAL_VOICE_HOLD_AFTER_MS = saved;
    }
  });
});

describe('on a call (after the 30 Nov 2026 revert of #193)', () => {
  async function call(modelMs: number, opts: { opening?: string; reply?: (m: ChatMessage[]) => LlmEvent[]; toolMs?: number } = {}) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ace-repeat-'));
    const cache = new TtsCache(dir);
    const engine = { name: 'test', voice: 'v', synthesize: async () => Buffer.alloc(16 * 200, 1) };
    const voice = new CachedSpeech(engine as any, cache);
    for (const t of ALL_FILLERS) await voice.speak(t, { alwaysCache: true });
    const requests: ChatMessage[][] = [];
    const logs: Array<{ event: string; data?: any }> = [];
    let stt: any = null;
    const s = new VoiceSession(
      {
        sendAudio: () => undefined,
        close: () => undefined,
        stt: async (ev) => {
          stt = ev;
          return { send: () => undefined, close: () => undefined };
        },
        assistantVoice: voice,
        governorVoice: null,
        llm: async function* (m: ChatMessage[], _t, signal): AsyncGenerator<LlmEvent> {
          requests.push(m.map((x) => ({ ...x })) as ChatMessage[]);
          await new Promise((r) => setTimeout(r, modelMs));
          if (signal?.aborted) return;
          if (opts.reply) for (const e of opts.reply(m)) yield e;
          else yield { type: 'text', delta: 'Which ward is that in?' };
        },
        tools: [],
        runTool: async () => {
          if (opts.toolMs) await new Promise((r) => setTimeout(r, opts.toolMs));
          return { ok: true, speak: 'The office is on Ahmadu Bello Way.' };
        },
        log: (event, data) => logs.push({ event, data }),
      },
      // The opening asks, so the caller's first words answer it: only an answer is thanked (owner, 2 Dec 2026).
      { systemPrompt: 'test', opening: opts.opening ?? 'Hello. How may I help you today?', personal: [] },
    );
    await s.start();
    await new Promise((r) => setTimeout(r, 400));
    const cleanup = async () => {
      await s.finish('completed');
      fs.rmSync(dir, { recursive: true, force: true });
    };
    return { s, requests, logs, stt: () => stt, cleanup, events: (e: string) => logs.filter((l) => l.event === e) };
  }
  const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
  const lastCaller = (m: ChatMessage[]) => String([...m].reverse().find((x) => x.role === 'user')?.content ?? '');

  it('what the caller says while the answer is prepared ALWAYS reaches the model, even when it restates earlier words', async () => {
    const t = await call(1_500);
    t.stt().onFinal('My road in Rantya is broken.', true);
    await wait(500);
    t.stt().onInterim('my road in rantya gyel b ward');
    t.stt().onFinal('My road in Rantya, Gyel B ward.', true);
    await wait(2_000);
    expect(lastCaller(t.requests[t.requests.length - 1])).toContain('Gyel B ward');
    expect(t.events('voice_local_continuation')).toHaveLength(1);
    await t.cleanup();
  });

  // The owner, 2 Dec 2026: "only use 1 filler per response and it should be relevant… Use the thank you fillers only
  // after the caller respond to the agent."
  it('no filler when the agent asked nothing: the caller was not answering', async () => {
    const t = await call(1_500, { opening: 'Hello, welcome to the contact centre.' });
    t.stt().onFinal('My road in Rantya is broken.', true);
    await wait(2_000);
    expect(t.events('voice_local_ack')).toHaveLength(0);
    await t.cleanup();
  });

  it('no filler on words of distress, even in answer to a question', async () => {
    const t = await call(1_500);
    t.stt().onFinal('There is a fire in my house, please help.', true);
    await wait(2_000);
    expect(t.events('voice_local_ack')).toHaveLength(0);
    await t.cleanup();
  });

  it('one filler per reply when caller answers a question: a slow tool adds no second line, and the one line is a thank-you', async () => {
    let round = 0;
    const t = await call(800, {
      toolMs: 3_000,
      reply: (m) => {
        round++;
        if (m[m.length - 1].role === 'tool') return [{ type: 'text', delta: 'You are in Zawan A ward, Jos South. Is that correct?' }];
        return [{ type: 'tool_calls', calls: [{ id: `k${round}`, type: 'function', function: { name: 'update-caller-profile', arguments: '{"community":"Zawan"}' } }] }];
      },
    });
    t.stt().onFinal('I am calling from Zawan in Jos South.', true);
    await wait(6_000);
    const fillers = [...t.events('voice_local_ack'), ...t.events('voice_local_lookup_line'), ...t.events('voice_local_hold_line')];
    expect(fillers.map((f) => f.event)).toEqual(['voice_local_ack']);
    expect(THANKS_LINES.en).toContain(fillers[0].data?.text);
    await t.cleanup();
  });

  const lookupSearch = (answer: string) => {
    let round = 0;
    return (m: ChatMessage[]): LlmEvent[] => {
      round++;
      if (m[m.length - 1].role === 'tool') return [{ type: 'text', delta: answer }];
      return [{ type: 'tool_calls', calls: [{ id: `k${round}`, type: 'function', function: { name: 'search-knowledge', arguments: '{"query":"water board office"}' } }] }];
    };
  };
  const fillersOf = (t: { events: (e: string) => any[] }) => [...t.events('voice_local_ack'), ...t.events('voice_local_lookup_line'), ...t.events('voice_local_hold_line')];

  it('a caller enquiry hears ONE lookup line from disk, not a second one when the lookup starts (owner, 15 Dec 2026)', async () => {
    const t = await call(800, { toolMs: 3_000, reply: lookupSearch('It is on Ahmadu Bello Way. Anything else?') });
    t.stt().onFinal('Where is the water board office?', true);
    await wait(6_000);
    const fillers = fillersOf(t);
    expect(fillers.map((f) => f.event)).toEqual(['voice_local_lookup_line']);
    expect(fillers[0].data?.trigger).toBe('enquiry');
    expect(LOOKUP_LINES).toContain(fillers[0].data?.text);
    const turn = t.events('voice_local_turn').pop()?.data;
    expect(turn?.filler).toBe('lookup');
    expect(turn?.filler_ms).toBeLessThan(turn?.first_audio_ms);
    await t.cleanup();
  });

  it('a lookup tool on words that asked nothing gets the lookup line as it starts', async () => {
    const t = await call(800, { opening: 'Hello.', toolMs: 3_000, reply: lookupSearch('The road repair is listed for Rantya.') });
    t.stt().onFinal('My road in Rantya is broken.', true);
    await wait(6_000);
    const fillers = fillersOf(t);
    expect(fillers.map((f) => f.event)).toEqual(['voice_local_lookup_line']);
    expect(fillers[0].data?.trigger).toBe('tool');
    await t.cleanup();
  });

  it('no lookup line on a distressed caller, and none with LOCAL_VOICE_LOOKUP_LINES=off', async () => {
    const distressed = await call(800, { toolMs: 3_000, reply: lookupSearch('Plateau Specialist Hospital is on Old Bukuru Road.') });
    distressed.stt().onFinal('Where is the hospital? My son is bleeding.', true);
    await wait(6_000);
    expect(fillersOf(distressed)).toEqual([]);
    await distressed.cleanup();

    const saved = process.env.LOCAL_VOICE_LOOKUP_LINES;
    try {
      process.env.LOCAL_VOICE_LOOKUP_LINES = 'off';
      const off = await call(800, { toolMs: 3_000, reply: lookupSearch('It is on Ahmadu Bello Way. Anything else?') });
      off.stt().onFinal('Where is the water board office?', true);
      await wait(6_000);
      expect(fillersOf(off)).toEqual([]);
      await off.cleanup();
    } finally {
      if (saved === undefined) delete process.env.LOCAL_VOICE_LOOKUP_LINES;
      else process.env.LOCAL_VOICE_LOOKUP_LINES = saved;
    }
  });

  it('fillers are capped at 4 per call and at most 1 thank-you, and never repeated (owner, 23 Dec 2026)', async () => {
    // The answer takes 2 s, past LOCAL_VOICE_ACK_AFTER_MS (1.5 s), so every question would get a line if uncapped.
    const t = await call(2_000, { reply: () => [{ type: 'text', delta: 'It is on Ahmadu Bello Way.' }] });
    const questions = ['Where is the water board?', 'Where is the ministry of health?', 'Where is the SUBEB office?', 'Where is PLASCHEMA?', 'Where is the ministry of works?'];
    for (const q of questions) {
      t.stt().onFinal(q, true);
      await wait(2_700);
    }
    const said = t.events('voice_local_lookup_line').map((e) => e.data?.text);
    expect(said).toHaveLength(4);
    expect(new Set(said).size).toBe(4);
    await t.cleanup();
  }, 45_000);

  it('barging in on a thank-you filler does not block a lookup line on the next turn', async () => {
    let round = 0;
    const t = await call(2_200, {
      toolMs: 3_000,
      reply: (m) => {
        round++;
        if (m[m.length - 1].role === 'tool') return [{ type: 'text', delta: 'There are 62 projects.' }];
        if (round >= 2) return [{ type: 'tool_calls', calls: [{ id: `k${round}`, type: 'function', function: { name: 'search-knowledge', arguments: '{"query":"Jos North projects"}' } }] }];
        return [{ type: 'text', delta: 'May I have your ward, please?' }];
      },
    });
    // Answer the opening question slowly so the thank-you filler plays at 1.5 s, then barge in before the reply starts.
    t.stt().onFinal('Gyel B ward.', true);
    await wait(1_700);
    expect(t.events('voice_local_ack')).toHaveLength(1);
    const loud = Buffer.alloc(320);
    for (let i = 0; i < 160; i++) loud.writeInt16LE(Math.round(6000 * Math.sin(i / 2)), i * 2);
    for (let i = 0; i < 10; i++) t.s.onCallerAudio(loud);
    t.stt().onInterim('Wait');
    t.stt().onInterim('Wait I want Jos North');
    expect(t.events('voice_local_barge_in')).toHaveLength(1);
    t.stt().onFinal('And I want to find out about Jos North projects.', true);
    await wait(4_000);
    expect(t.events('voice_local_lookup_line')).toHaveLength(1);
    expect(fillersOf(t)).toHaveLength(2);
    await t.cleanup();
  }, 30_000);

  it('one filler per reply: no hold line unless LOCAL_VOICE_HOLD_LINES=on, whatever LOCAL_VOICE_HOLD_AFTER_MS says, and the one filler is a thank-you', async () => {
    const saved = process.env.LOCAL_VOICE_HOLD_AFTER_MS;
    try {
      delete process.env.LOCAL_VOICE_HOLD_AFTER_MS;
      const off = await call(4_000);
      off.stt().onFinal('My road in Rantya is broken.', true);
      await wait(4_300);
      expect(off.events('voice_local_hold_line')).toHaveLength(0);
      expect(off.events('voice_local_ack').length).toBeLessThanOrEqual(1);
      await off.cleanup();

      process.env.LOCAL_VOICE_HOLD_AFTER_MS = '3000';
      const on = await call(4_000);
      on.stt().onFinal('My road in Rantya is broken.', true);
      await wait(4_300);
      // The thank-you played at 0.35 s; no hold line at 3 s (owner, 2 Dec 2026: thank-you fillers only).
      expect(on.events('voice_local_ack')).toHaveLength(1);
      expect(THANKS_LINES.en).toContain(on.events('voice_local_ack')[0]?.data?.text);
      expect(on.events('voice_local_hold_line')).toHaveLength(0);
      await on.cleanup();
    } finally {
      if (saved === undefined) delete process.env.LOCAL_VOICE_HOLD_AFTER_MS;
      else process.env.LOCAL_VOICE_HOLD_AFTER_MS = saved;
    }
  });
});
