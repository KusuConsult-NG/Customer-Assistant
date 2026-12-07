/**
 * The call-replay release gate (owner-approved, 2 Dec 2026). These tests prove
 * the gate itself: that it hears a recording the way the live line does, that
 * its rules catch what reached callers this week and pass what should pass,
 * and that it never passes when it tested nothing.
 */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { TEAM_PERSONAS } from '../src/agent-tools/agent-tool-catalog';
import { runScenario, type Turn } from '../src/voice-local/conversation-check';
import type { ChatMessage, LlmEvent } from '../src/voice-local/llm';
import { wavFile } from '../src/voice-local/pcm';
import { callerChannel, gateVerdict, loadCases, recognise, recogniseHausa, replayCase, replayProblems } from '../src/voice-local/replay';
import { enforceHausaSingular } from '../src/voice-local/voice-session';
import type { SttEvents } from '../src/voice-local/stt';

const org: any = {
  name: 'Plateau State Government Citizen Contact Centre',
  slug: 'plaschema',
  timezone: 'Africa/Lagos',
  welcomeMessage: '<governor>{greeting}, and welcome. Our virtual assistant, {name}, will help you now.</governor> <break time="1.0s" /> I\'m {name}, the virtual assistant. How may I help you today?',
};
const persona = { ...TEAM_PERSONAS.nanpan, id: 'gwaman', name: 'Gwaman', greetingPhrase: 'my name is Gwaman' };
const turn = (caller: string, replies: string[], extra: Partial<Turn> = {}): Turn => ({ caller, replies, calls: [], ...extra });

describe('the replay rules', () => {
  it('fail the PICTDA call as it went live (1 Dec 2026, call 95994c45)', () => {
    const live: Turn[] = [
      turn('Who eats that tongue in the government?', ['Sir, I don\'t have any information about "who eats that tongue" in the Plateau State Government records.', 'Would you like a desk officer to call you back?']),
      turn('Pidgin. Pidgin. Pigga. Plateau said ICT Development Agency.', ['Oga, I no get information for Plateau State ICT Development Agency DG for di records wey I see now.'], { switchedTo: 'pcm' }),
    ];
    const p = replayProblems(live, { language: 'en' }).join('\n');
    expect(p).toMatch(/turn 1: declined words the caller never said/);
    expect(p).toMatch(/turn 2: the call switched to pcm though the caller did not ask/);
    expect(p).toMatch(/turn 2: replied in Pidgin in an English call/);
  });

  it('pass the same turns handled well', () => {
    const good: Turn[] = [
      turn('Who eats that tongue in the government?', ["I'm sorry, I didn't catch that clearly. Could you please say it again, or spell the name for me?"]),
      turn('Pidgin. Pidgin. Pigga. Plateau said ICT Development Agency.', ['The Plateau State ICT Development Agency is PICTDA. What would you like to know about it?']),
    ];
    expect(replayProblems(good, { language: 'en' })).toEqual([]);
  });

  it('read an apostrophe inside a word as an apostrophe, not a quote (replay baseline, 2 Dec 2026, call 359e92dd)', () => {
    // "Mutfwang's projects in the State's records" was read as quoting "s projects in the State", and a
    // decline that quotes nothing failed the gate.
    const possessive = [
      turn('What are the projects of the governor?', ["I'm sorry, Steven, but I do not have the details of Governor Caleb Mutfwang's projects in the State's records at the moment. Would you like me to arrange for a desk officer to call you back?"]),
    ];
    expect(replayProblems(possessive, { language: 'en' })).toEqual([]);
    // A misheard phrase quoted back is still caught, in single quotes too.
    const quoted = [turn('Who eats that tongue?', ["Sorry, I don't have any information about 'who eats that tongue' in the State's records."])];
    expect(replayProblems(quoted, { language: 'en' }).join('\n')).toMatch(/declined words the caller never said/);
  });

  it('allow a switch the caller asked for, and hold the call to the new language after it', () => {
    const asked: Turn[] = [
      turn('Please speak Pidgin.', ['Okay, I go yarn you for Pidgin. Wetin I fit do for you?'], { switchedTo: 'pcm' }),
      turn('Wetin be the road project for Bokkos?', ['Abeg give me small time make I check.']),
    ];
    expect(replayProblems(asked, { language: 'en' })).toEqual([]);
  });

  it('catch a failed call, an unbacked save, a made-up reference, and silence', () => {
    const p = replayProblems(
      [
        turn('Hello?', ['Hello, how may I help you?']),
        turn('My road has a pothole near the market.', ['I have saved your report. Your reference number is 4 8 2 1 3.']),
        turn('When will they come to fix it?', []),
        turn('Hello?', [], { failed: 'openai_no_credit' }),
      ],
      { language: 'en' },
    ).join('\n');
    expect(p).toMatch(/turn 2: the caller hears that something was saved, but nothing was/);
    expect(p).toMatch(/turn 2: gave a reference number before any report or callback was created/);
    expect(p).toMatch(/turn 3: no reply to "When will they come to fix it\?"/);
    expect(p).toMatch(/turn 4: the call failed \(openai_no_credit\)/);
  });
});

describe('the gate verdict', () => {
  it('fails a case only when its problems come back', () => {
    expect(gateVerdict([[]])).toBe('pass');
    expect(gateVerdict([['x']])).toBe('fail');
    expect(gateVerdict([['x'], [], []])).toBe('pass');
    expect(gateVerdict([['x'], ['y'], []])).toBe('fail');
    expect(gateVerdict([['x'], [], ['z']])).toBe('fail');
  });

  it('reruns a failing case at most twice, and a clean one never', async () => {
    let n = 0;
    const clean = (async () => (n++, [turn('Hello?', ['Hello, how may I help you?'])])) as any;
    expect((await replayCase(org, persona, { callSid: 'local-x', language: 'en', why: 'test' }, ['Hello?'], {}, {}, clean)).status).toBe('pass');
    expect(n).toBe(1);
    n = 0;
    const flaky = (async () => (n++, n === 1 ? [turn('Hello?', ['Oga, wetin you want?'])] : [turn('Hello?', ['Hello, how may I help you?'])])) as any;
    const r = await replayCase(org, persona, { callSid: 'local-x', language: 'en', why: 'test' }, ['Hello?'], {}, {}, flaky);
    expect(r.status).toBe('pass');
    expect(n).toBe(3);
  });
});

describe('the replay drives the REAL call session', () => {
  /** A scripted model that always answers in plain English. */
  const english = async function* (messages: ChatMessage[]): AsyncGenerator<LlmEvent> {
    const last = messages[messages.length - 1];
    if (last.role === 'tool') return void (yield { type: 'text', delta: 'Thank you.' });
    yield { type: 'text', delta: 'Thank you, Steven. How may the Plateau State Government assist you today?' };
  };
  const run = (o: any, p: any, sc: any) => runScenario(o, p, sc, english as any, { settleMs: 300 });

  it('passes the PICTDA call\'s own caller words with today\'s code: the line no longer switches to Pidgin', async () => {
    const vars = {
      sip_callerstatus: 'returning',
      sip_callername: 'Steven',
      sip_callerprofile: 'LGA: Jos South; ward: Gyel B; community: Rantya; follow-up number: calling number',
      sip_callermissing: 'none',
      sip_welcome: 'Welcome back, Steven. Are you still calling from Rantya, Gyel B ward, Jos South?',
    };
    const r = await replayCase(
      org,
      persona,
      { callSid: 'local-95994c45-1e18-4bef-b47c-51bb0c7a2dfe', language: 'en', why: 'test' },
      ['English.', 'Yes.', 'Where is the DG of Pidgin?', 'Pidgin. Pidgin. Pigga. Plateau said ICT Development Agency.'],
      vars,
      { ok: true, data: { known: true, name: 'Steven' } },
      run,
    );
    expect(r.runs?.[0]).toEqual([]);
    expect(r.status).toBe('pass');
  }, 30_000);

  it('waits for unfinished-sentence patience during replay instead of flagging false no_reply (call c6e45f64)', async () => {
    const fakeLlm = (async function* () {
      yield { type: 'text' as const, delta: 'Could you please complete your question?' };
    }) as any;
    const run: typeof runScenario = (o, p, s) => runScenario(o, p, s, fakeLlm, { settleMs: 120 });
    const vars = {
      sip_callerstatus: 'returning',
      sip_callername: 'Steven',
      sip_callerlocation: 'Rantya, Gyel B ward, Jos South',
      sip_welcome: 'Welcome back, Steven. Are you still calling from Rantya, Gyel B ward, Jos South?',
    };
    const r = await replayCase(
      org,
      persona,
      { callSid: 'local-c6e45f64-8e11-40f2-adc5-f7241d072ca0', language: 'en', why: 'unfinished turns' },
      ['English.', 'Yes, please.', 'So I am calling to find out who', 'was the past director general of'],
      vars,
      { ok: true, data: { known: true, name: 'Steven' } },
      run,
    );
    expect(r.runs?.[0]).toEqual([]);
    expect(r.status).toBe('pass');
  }, 30_000);
});

describe('hearing a recording as the live line does', () => {
  it('takes the caller\'s side (left channel) of the stereo recording', () => {
    const n = 800;
    const stereo = Buffer.alloc(n * 4);
    for (let i = 0; i < n; i++) {
      stereo.writeInt16LE(1000, i * 4); // caller
      stereo.writeInt16LE(-5, i * 4 + 2); // agent
    }
    const caller = callerChannel(wavFile(stereo, 2, 8000));
    expect(caller.length).toBe(n * 2);
    expect(caller.readInt16LE(0)).toBe(1000);
    expect(caller.readInt16LE(n * 2 - 2)).toBe(1000);
    expect(() => callerChannel(wavFile(stereo, 2, 16000))).toThrow('not 8 kHz');
  });

  it('feeds 320-byte (20 ms) frames to the line\'s recognition and splits turns where the line would', async () => {
    const sent: number[] = [];
    let ev: SttEvents | null = null;
    const fake = async (events: SttEvents) => {
      ev = events;
      return {
        send: (b: Buffer) => {
          sent.push(b.length);
          // Recognition's results, as Deepgram sends them mid-stream.
          if (sent.length === 2) ev!.onFinal('English.', true);
          if (sent.length === 3) ev!.onFinal('Where is the', false);
          if (sent.length === 4) ev!.onFinal('DG of PICTDA?', false);
          if (sent.length === 5) ev!.onUtteranceEnd();
          if (sent.length === 6) ev!.onFinal('Thank you.', false);
        },
        close: () => undefined,
      };
    };
    const turns = await recognise(Buffer.alloc(320 * 6 + 100), fake, { frameMs: 0, tailMs: 0 });
    expect(sent).toEqual([320, 320, 320, 320, 320, 320, 100]);
    // The last words, with no end-of-turn before the stream closed, still count.
    expect(turns).toEqual(['English.', 'Where is the DG of PICTDA?', 'Thank you.']);
  });

  it('fails, rather than passing silently, when recognition breaks mid-replay', async () => {
    const broken = async (events: SttEvents) => ({ send: () => events.onError(new Error('Speech recognition closed (1011)')), close: () => undefined });
    await expect(recognise(Buffer.alloc(640), broken, { frameMs: 0, tailMs: 0 })).rejects.toThrow('1011');
  });

  it('segments Hausa caller audio by VAD and transcribes each turn via Spitch STT', async () => {
    const loud = Buffer.alloc(320);
    for (let i = 0; i < 160; i++) loud.writeInt16LE(3000, i * 2);
    const quiet = Buffer.alloc(320);
    const audio = Buffer.concat([
      ...Array.from({ length: 15 }, () => loud),
      ...Array.from({ length: 60 }, () => quiet),
      ...Array.from({ length: 20 }, () => loud),
    ]);
    const chunks: number[] = [];
    const fakeSpitch = async (pcm: Buffer) => {
      chunks.push(pcm.length);
      return chunks.length === 1 ? 'Hausa.' : 'Wane ne Kwamishinan Yada Labarai?';
    };
    const turns = await recogniseHausa(audio, fakeSpitch);
    expect(chunks.length).toBe(2);
    expect(turns).toEqual(['Hausa.', 'Wane ne Kwamishinan Yada Labarai?']);
  });

  it('enforces singular Hausa 2nd-person pronouns matching caller gender', () => {
    expect(enforceHausaSingular('Don Allah, mene ne cikakken sunanku? Za ku iya taimaka muku?', null)).toBe(
      'Don Allah, mene ne cikakken sunanka? Za ka iya taimaka maka?',
    );
    expect(enforceHausaSingular('Don Allah, mene ne cikakken sunanku? Kuna lafiya? Ku yi haƙuri.', 'female')).toBe(
      'Don Allah, mene ne cikakken sunanki? Kina lafiya? Ki yi haƙuri.',
    );
  });
});

describe('the case list', () => {
  const write = (v: unknown) => {
    const f = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'replay-')), 'cases.json');
    fs.writeFileSync(f, JSON.stringify(v));
    return f;
  };

  it('is valid as committed: call ids only, each with its language and why it is there', () => {
    const cases = loadCases();
    expect(cases.length).toBeGreaterThanOrEqual(6);
    for (const c of cases) {
      expect(c.callSid).toMatch(/^local-[0-9a-f-]{36}$/);
      expect(c.why.length).toBeGreaterThan(10);
    }
    expect(cases.map((c) => c.callSid)).toContain('local-95994c45-1e18-4bef-b47c-51bb0c7a2dfe');
  });

  it('refuses a malformed list rather than becoming an empty gate', () => {
    expect(() => loadCases(write({ cases: [] }))).toThrow('no replay cases');
    expect(() => loadCases(write({ cases: [{ callSid: 'abc', language: 'en', why: 'x' }] }))).toThrow('valid callSid');
    expect(() => loadCases(write({ cases: [{ callSid: 'local-95994c45-1e18-4bef-b47c-51bb0c7a2dfe', language: 'fr', why: 'x' }] }))).toThrow('no language');
    expect(() => loadCases(write({ cases: [{ callSid: 'local-95994c45-1e18-4bef-b47c-51bb0c7a2dfe', language: 'en', why: ' ' }] }))).toThrow('why');
  });
});
