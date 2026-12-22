/**
 * Whether a caller is a man or a woman, from their voice (owner, 30 Nov 2026:
 * the agent should know without asking). voice-gender.ts measures the pitch
 * of the caller's speech; the session tells the model and keeps it on the
 * caller's record. Phone audio here is made the way a phone line delivers a
 * voice: harmonics of the pitch from 300 Hz up, the fundamental itself gone.
 */
import type { ChatMessage, LlmEvent } from '../src/voice-local/llm';
import { CachedSpeech } from '../src/voice-local/tts';
import { VoiceSession } from '../src/voice-local/voice-session';
import { callSystemPrompt, CALLER_GENDER_RULE, LANGUAGE_RULE } from '../src/voice-local/call-setup';
import { localToolDefinitions } from '../src/voice-local/voice-tools';
import { callerGenderNote, checkedGender, genderFrom, VoiceGender, windowPitchHz } from '../src/voice-local/voice-gender';

jest.setTimeout(30_000);

/** `secs` of a voice at pitch `f0` Hz as 20 ms phone frames (8 kHz, 16-bit). */
function voice(f0: number, secs: number): Buffer[] {
  const n = Math.round(secs * 8000);
  const buf = Buffer.alloc(n * 2);
  const phase: number[] = [];
  for (let i = 0; i < n; i++) {
    const f = f0 * (1 + 0.03 * Math.sin(i / 2000));
    let v = 0;
    for (let h = 1; h * f < 3400; h++) {
      if (h * f < 300) continue;
      phase[h] = (phase[h] ?? 0) + (2 * Math.PI * h * f) / 8000;
      v += Math.sin(phase[h]) / Math.sqrt(h);
    }
    buf.writeInt16LE(Math.max(-32767, Math.min(32767, Math.round(v * 3000 + ((i * 7919) % 300) - 150))), i * 2);
  }
  const frames: Buffer[] = [];
  for (let i = 0; i < buf.length; i += 320) frames.push(buf.subarray(i, i + 320));
  return frames;
}

describe('the caller\'s voice says man or woman', () => {
  it.each([
    [95, 'male'],
    [120, 'male'],
    [145, 'male'],
    [215, 'female'],
    [230, 'female'],
    [250, 'female'],
  ] as const)('a voice at %i Hz is %s', (f0, gender) => {
    const g = new VoiceGender();
    for (const f of voice(f0, 3)) g.add(f);
    const v = g.verdict();
    expect(v.gender).toBe(gender);
    expect(Math.abs((v.hz ?? 0) - f0)).toBeLessThan(10);
  });

  it('leaves it undecided between the two ranges, on too little speech, and on noise', () => {
    for (const f0 of [165, 175, 185, 195, 200]) {
      const g = new VoiceGender();
      for (const f of voice(f0, 3)) g.add(f);
      expect({ f0, gender: g.verdict().gender }).toEqual({ f0, gender: null });
    }
    const short = new VoiceGender();
    for (const f of voice(120, 0.5)) short.add(f);
    expect(short.verdict().gender).toBeNull();
    // Line hiss: a seeded pseudo-random sequence (xorshift), so the test is the same every run.
    let seed = 0x9e3779b9;
    const next = () => {
      seed ^= seed << 13;
      seed ^= seed >>> 17;
      seed ^= seed << 5;
      return (seed >>> 0) / 0xffffffff;
    };
    const noise = new VoiceGender();
    for (let i = 0; i < 150; i++) {
      const b = Buffer.alloc(320);
      for (let j = 0; j < 160; j++) b.writeInt16LE(Math.round((next() - 0.5) * 8000), j * 2);
      noise.add(b);
    }
    expect(noise.verdict().gender).toBeNull();
    expect(windowPitchHz(new Int16Array(320))).toBeNull();
  });

  it('reads what a caller or the record says', () => {
    for (const w of ['male', 'Sir', 'Malam', 'oga']) expect(genderFrom(w)).toBe('male');
    for (const w of ['female', 'Madam', 'Hajiya', "ma'am"]) expect(genderFrom(w)).toBe('female');
    for (const w of ['', 'unsure', 'declined', null]) expect(genderFrom(w)).toBeNull();
  });

  it('trusts a saved man or woman only from a person: an old reading of a voice may be someone else on that phone', () => {
    // 22 Dec 2026: a woman was called "sir". Her voice was not clear either way, so a "man" saved from an earlier call stood.
    expect(checkedGender({ gender: 'male', genderSource: 'voice' })).toBeNull();
    expect(checkedGender({ gender: 'male' })).toBeNull();
    expect(checkedGender({ gender: 'female', genderSource: 'caller' })).toBe('female');
    expect(checkedGender({ gender: 'male', genderSource: 'staff' })).toBe('male');
    expect(checkedGender(null)).toBeNull();
  });

  it('a woman is addressed as "ma" (owner, 22 Dec 2026)', () => {
    expect(callerGenderNote('female')).toContain('"ma"');
    expect(CALLER_GENDER_RULE).toContain('"sir" or "ma"');
    // "madam" is named only to rule it out.
    expect((callerGenderNote('female') + CALLER_GENDER_RULE).replace('never "madam"', '')).not.toMatch(/madam/i);
  });

  it('tells the model never to ask, never to guess from a name, and never to say how it knows', () => {
    const prompt = callSystemPrompt(
      { name: 'Plateau State Government Citizen Contact Centre', slug: 'plateau-state', timezone: 'Africa/Lagos', welcomeMessage: null, aiPersonaPrompt: null } as any,
      { name: 'Nanpan', gender: 'female' } as any,
      {} as any,
      new Date(),
    );
    expect(prompt).toContain(CALLER_GENDER_RULE);
    expect(CALLER_GENDER_RULE).toMatch(/NEVER ask a caller whether they are a man or a woman/);
    expect(LANGUAGE_RULE).not.toMatch(/their name or words show the caller is female/);
    expect(LANGUAGE_RULE).toMatch(/when the line's note says the caller is a woman/);
    // 30 Nov 2026 deploy check: "Kwamishinan … ita ce Rt. Hon. Joyce …" mixed a masculine title with the feminine "ita ce".
    expect(LANGUAGE_RULE).toMatch(/"Kwamishiniyar …" with "ita ce"/);
    expect(LANGUAGE_RULE).toMatch(/"Kwamishinan …" with "shi ne"\. Never mix them/);
    for (const g of ['male', 'female'] as const) expect(callerGenderNote(g)).toMatch(/never ask the caller whether they are a man or a woman/);
    const tool = localToolDefinitions({ contactCentre: true }).find((t) => t.function.name === 'update-caller-profile')!;
    expect(JSON.stringify(tool.function.parameters)).toMatch(/NEVER ask a caller whether they are a man or a woman/);
  });
});

describe('on a call', () => {
  function call(setup: { callerGender?: 'male' | 'female' } = {}) {
    const requests: ChatMessage[][] = [];
    const tools: Array<{ name: string; args: Record<string, any> }> = [];
    const logs: Array<{ event: string; data?: any }> = [];
    let stt: any = null;
    const tone = Buffer.alloc(16 * 40);
    const s = new VoiceSession(
      {
        sendAudio: () => undefined,
        close: () => undefined,
        stt: async (ev) => {
          stt = ev;
          return { send: () => undefined, close: () => undefined };
        },
        assistantVoice: new CachedSpeech({ name: 'test', voice: 'v', synthesize: async () => tone } as any, null),
        governorVoice: null,
        llm: async function* (m: ChatMessage[]): AsyncGenerator<LlmEvent> {
          requests.push(m.map((x) => ({ ...x })) as ChatMessage[]);
          yield { type: 'text', delta: 'Okay.' };
        },
        tools: [],
        runTool: async (name, args) => {
          tools.push({ name, args });
          return { ok: true };
        },
        log: (event, data) => logs.push({ event, data }),
      },
      { systemPrompt: 'test', opening: 'Hello.', personal: [], ...setup },
    );
    return { s, requests, tools, logs, stt: () => stt };
  }
  const quiet = () => new Promise((r) => setTimeout(r, 400));
  const notes = (m: ChatMessage[]) => m.filter((x) => x.role === 'user' && /the caller is a (man|woman)/.test(String(x.content)));

  it('a man\'s voice: the model is told before the caller\'s words, and the record keeps it', async () => {
    const t = call();
    await t.s.start();
    await quiet();
    for (const f of voice(120, 3)) t.s.onCallerAudio(f);
    t.stt().onFinal('I want to report a broken borehole.', true);
    for (let i = 0; i < 100 && !t.requests.length; i++) await new Promise((r) => setTimeout(r, 20));
    await t.s.finish('completed');
    const sent = t.requests[0];
    const at = sent.findIndex((m) => notes([m]).length);
    expect(sent[at]?.content).toBe(callerGenderNote('male'));
    expect(sent[at + 1]).toMatchObject({ role: 'user', content: 'I want to report a broken borehole.' });
    expect(t.tools).toContainEqual({ name: 'update-caller-profile', args: { gender: 'male', genderSource: 'voice' } });
    expect(t.logs.find((l) => l.event === 'voice_local_caller_gender')?.data).toMatchObject({ gender: 'male' });
  });

  it('the agent\'s own voice coming back down the line never counts', async () => {
    const t = call();
    await t.s.start();
    // Still playing the opening: what arrives meanwhile is not analysed.
    for (const f of voice(220, 3)) t.s.onCallerAudio(f);
    await t.s.finish('completed');
    expect(t.logs.some((l) => l.event === 'voice_local_caller_gender')).toBe(false);
    expect(t.tools).toEqual([]);
  });

  it('a returning caller: what the record says is told from the first reply; the same voice saves nothing again', async () => {
    const t = call({ callerGender: 'female' });
    await t.s.start();
    await quiet();
    for (const f of voice(220, 3)) t.s.onCallerAudio(f);
    t.stt().onFinal('Good morning.', true);
    for (let i = 0; i < 100 && !t.requests.length; i++) await new Promise((r) => setTimeout(r, 20));
    await t.s.finish('completed');
    expect(notes(t.requests[0]).map((m) => m.content)).toEqual([callerGenderNote('female')]);
    expect(t.tools.filter((x) => x.name === 'update-caller-profile')).toEqual([]);
  });

  it('what the caller or staff said stands, whatever this call\'s voice sounds like', async () => {
    const t = call({ callerGender: 'female' });
    await t.s.start();
    await quiet();
    for (const f of voice(120, 3)) t.s.onCallerAudio(f);
    t.stt().onFinal('I want to report a broken borehole.', true);
    for (let i = 0; i < 100 && !t.requests.length; i++) await new Promise((r) => setTimeout(r, 20));
    await t.s.finish('completed');
    expect(notes(t.requests[0]).map((m) => m.content)).toEqual([callerGenderNote('female')]);
    expect(t.tools.filter((x) => x.name === 'update-caller-profile')).toEqual([]);
  });
});
