/**
 * The local line's conversation flow, as fixed on 27 Nov 2026 after the move
 * off ElevenLabs left the agent sounding slow and unintelligent:
 *
 *   - its instructions contradicted each other (read the name back / thank
 *     and move on; never say "let me check" / the persona's "Let me check
 *     that for you right now"; 35–55 words / complete answers), and the model
 *     picked a different side on different calls;
 *   - it was told to look every caller up on the first turn although the line
 *     had already looked them up — silence after the caller's first "hello";
 *   - the contact centre's model was given booking, payment and enrolment tools
 *     and instructions it has no use for;
 *   - sentences ran into each other 0.16 s apart, and long sentences went to
 *     the voice whole;
 *   - words the ElevenLabs dictionary said right had no way to be fixed.
 */
import { LANGUAGE_QUESTION } from '../src/voice-local/call-setup';
import { agentPromptFor, CONTACT_CENTRE_TOOLS, SYSTEM_PROMPT } from '../src/agent-tools/agent-tool-catalog';
import { callSystemPrompt } from '../src/voice-local/call-setup';
import { scriptLines } from '../src/voice-local/prerender';
import { callSummaryRequest, NO_CALLER_SPEECH_SUMMARY } from '../src/voice-local/local-voice.service';
import { parseSampleArgs, renderVoiceSamples, SAMPLE_SENTENCE, SPITCH_VOICES } from '../src/voice-local/voice-samples';
import { prepareGeminiMessages, streamChat, voiceModel } from '../src/voice-local/llm';
import { parsePls } from '../src/voice-local/pronunciations-export';
import { pronounced, PRONUNCIATIONS, pronunciationsFromEnv } from '../src/voice-local/pronounce';
import { DEFAULT_HAUSA_SENTENCE, DEFAULT_SENTENCE, parseTakeArgs, renderTakes, takeTexts, takeVoices } from '../src/voice-local/pronunciation-takes';
import { rms } from '../src/voice-local/pcm';
import { THANKS_LINES } from '../src/voice-local/fillers';
import { CachedSpeech, hausaTtsFromEnv, KEEP_COMMAS_MAX_CHARS, RESAMPLER_VERSION, SpitchTts } from '../src/voice-local/tts';
import { deepgramUrl } from '../src/voice-local/stt';
import { localToolDefinitions } from '../src/voice-local/voice-tools';
import {
  ALL_FILLERS,
  ALL_HAUSA_FILLERS,
  ALL_PIDGIN_FILLERS,
  isBargeIn,
  lastCallerWords,
  LONG_SENTENCE_CHARS,
  MAX_PREBUFFER_WAIT_MS,
  prebufferWaitMs,
  REPLY_DEADLINE_MS,
  replyDeadlineMs,
  SENTENCE_GAP_MS,
  HAUSA_SENTENCE_GAP_MS,
  hausaSentenceGapMs,
  splitLongSentence,
  STOP_WORD,
  unconfirmedReport,
  VoiceSession,
} from '../src/voice-local/voice-session';

// These tests cover the thank-you filler's behaviour when it is on; it is off by default since 19 Dec 2026
// (thanksFillerOn). The default is tested in voice-local.spec.ts.
process.env.LOCAL_VOICE_THANKS_FILLER = 'on';
// eslint-disable-next-line @typescript-eslint/no-var-requires
const state = require('../../../scripts/update-state-info-center.js');

const plateau = {
  name: 'Plateau State Government Citizen Contact Centre',
  slug: 'plateau-state',
  timezone: 'Africa/Lagos',
  welcomeMessage: state.STATE_WELCOME_MESSAGE,
  aiPersonaPrompt: state.STATE_PERSONA_PROMPT,
};
const otherAgency = { name: 'Jos Clinic', slug: 'jos-clinic', timezone: 'Africa/Lagos' };

describe('the instructions agree with themselves', () => {
  const prompt = agentPromptFor(plateau as any);
  const local = callSystemPrompt(plateau as any, { id: 'x', name: 'Gwaman' } as any, { sip_callerstatus: 'new' }, new Date('2026-11-27T19:00:00Z'));

  it('looks the caller up on the first turn ONLY when the line could not', () => {
    expect(prompt).not.toMatch(/MANDATORY FIRST-TURN LOOKUP|MANDATORY TURN-1 RULE|Never skip lookup-customer on Turn 1/);
    expect(prompt).toMatch(/Only when it is unknown \(or empty\) do you call your customer lookup tool/);
    expect(prompt).toMatch(/that IS the lookup — answer the caller at once and do not call lookup-customer/);
  });

  // Owner's rule, 20 Dec 2026: the name is saved as said and never said back; staff correct it in the call review.
  it('thanks a caller for their name without saying it back', () => {
    const line = prompt.split('\n').find((l) => l.includes('It is a pleasure speaking with you.'))!;
    expect(line).toMatch(/never say their name back to them/);
    expect(prompt).toMatch(/NEVER repeat the name back, never ask "is it …\?", and never ask them to confirm or spell it/);
    expect(prompt).not.toMatch(/repeat it back and ask them to confirm it/);
  });

  it('says "let me check" nowhere it is asked for, and the line overrides the stored persona', () => {
    expect(state.STATE_PERSONA_PROMPT).not.toMatch(/let me check/i);
    expect(local).toMatch(/this overrides any such expression suggested by the agency's text above/);
  });

  it('has one rule for reply length that leaves room for the script', () => {
    expect(local).not.toMatch(/35 to 55 words/);
    expect(local).toMatch(/one or two sentences and ONE question/);
    expect(local).toMatch(/PHASE 6 summary/);
  });

  it('asks a withheld caller for a number, and nobody else', () => {
    expect(prompt).toMatch(/When the caller's number is shown, never ask them for a phone number, never ask whether we may use it, and never read it out/);
    expect(prompt).not.toMatch(/Never ask the caller to tell you their phone number — the system already has it\./);
  });

  it('recognises "Galby" as Gyel B and never says the misheard form back', () => {
    expect(SYSTEM_PROMPT).toMatch(/\*\*"Galby"\*\*.*Gyel B/);
    expect(prompt).toMatch(/never repeat the misheard form/);
  });

  it('carries no health-insurance example', () => {
    expect(prompt).not.toMatch(/Informal Sector plan|active enrollee/);
  });
});

describe('the contact centre is given only the tools it uses', () => {
  it('its prompt has no enrolment section and no appointment rule; another agency keeps both', () => {
    const cc = agentPromptFor(plateau as any);
    expect(cc).not.toContain('## Registering a Caller for a Service');
    expect(cc).not.toMatch(/Before proposing ANY appointment time/);
    // The section after it is still there: only the one section went.
    expect(cc).toContain('## Interruption & Flow Control');
    const other = agentPromptFor(otherAgency as any);
    expect(other).toContain('## Registering a Caller for a Service');
    expect(other).toMatch(/Before proposing ANY appointment time/);
  });

  it('its model is offered exactly the contact-centre tools', () => {
    const names = localToolDefinitions({ contactCentre: true }).map((d) => d.function.name).sort();
    expect(names).toEqual([...CONTACT_CENTRE_TOOLS].sort());
    for (const gone of ['book-appointment', 'check-availability', 'payment-details', 'register-enrollee', 'cancel-booking']) {
      expect(names).not.toContain(gone);
    }
    // Every other agency is unchanged.
    expect(localToolDefinitions().map((d) => d.function.name)).toEqual(expect.arrayContaining(['book-appointment', 'register-enrollee']));
  });
});

describe('the model', () => {
  const saved = process.env.LOCAL_VOICE_LLM_MODEL;
  afterEach(() => {
    if (saved === undefined) delete process.env.LOCAL_VOICE_LLM_MODEL;
    else process.env.LOCAL_VOICE_LLM_MODEL = saved;
  });
  it('defaults to gpt-4.1 (fastest first words measured on the server), and the server setting still decides', () => {
    delete process.env.LOCAL_VOICE_LLM_MODEL;
    expect(voiceModel()).toBe('gpt-4.1');
    process.env.LOCAL_VOICE_LLM_MODEL = 'gpt-4o-mini';
    expect(voiceModel()).toBe('gpt-4o-mini');
  });
});

describe('long sentences are spoken in parts', () => {
  it('leaves a normal sentence whole', () => {
    expect(splitLongSentence('Thank you for confirming that, Steven.')).toEqual(['Thank you for confirming that, Steven.']);
  });

  it('splits a long sentence at the comma nearest its middle, never at a thousands comma', () => {
    const long =
      'To help us resolve your issue and follow up with you, this call is being recorded and your personal details will be logged into our citizen support system.';
    expect(long.length).toBeGreaterThan(LONG_SENTENCE_CHARS);
    const parts = splitLongSentence(long);
    expect(parts).toEqual([
      'To help us resolve your issue and follow up with you,',
      'this call is being recorded and your personal details will be logged into our citizen support system.',
    ]);
    const money = 'The State approved a budget of 1,000 naira for every one of the seventeen local government areas in the year two thousand and twenty six for this.';
    expect(splitLongSentence(money)).toEqual([money]);
  });
});

describe('pronunciations', () => {
  const table = [{ written: 'Gyel', say: 'Jel', confirmed: 'test' }];
  it('replaces whole words only, whatever their case', () => {
    expect(pronounced('You are in Gyel B ward, gyel.', table)).toBe('You are in Jel B ward, Jel.');
    expect(pronounced('Gyelbo and Gyel-B', table)).toBe('Gyelbo and Jel-B');
  });
  it('ships no entry nobody has listened to', () => {
    for (const p of PRONUNCIATIONS) expect(p.confirmed.trim()).not.toBe('');
  });
  it('reads the old ElevenLabs dictionary file', () => {
    const pls = `<?xml version="1.0" encoding="UTF-8"?>
<lexicon version="1.0" xmlns="http://www.w3.org/2005/01/pronunciation-lexicon" alphabet="ipa" xml:lang="en-US">
  <lexeme><grapheme>Nanpan</grapheme><alias>Nahn-pahn</alias></lexeme>
  <lexeme><grapheme>Mutfwang</grapheme><phoneme>mʊtˈfwɑŋ</phoneme></lexeme>
</lexicon>`;
    expect(parsePls(pls)).toEqual([
      { words: ['Nanpan'], alias: 'Nahn-pahn' },
      { words: ['Mutfwang'], phoneme: 'mʊtˈfwɑŋ', alphabet: 'ipa' },
    ]);
  });
});

describe('what Spitch is given', () => {
  // The cleaning before this change, exactly, so the default is proven unchanged.
  const before = (text: string) =>
    text
      .replace(/<\/?[a-z][^>]*>/gi, ' ')
      .replace(/:\s*$/g, '')
      .replace(/(?<!\d)\.(?=\s|$)/g, '')
      .replace(/,(?=\s|$)/g, '')
      .replace(/\s+/g, ' ')
      .trim();
  const samples = ['Thank you for confirming that, Steven.', 'It costs 39.7 million, I think.', 'Note: ', 'Hello <b>there</b>, friend. Okay.', 'Is that correct?'];

  it('by default, exactly as before: no commas, no full stops, same cache key', () => {
    const spitch = new SpitchTts({ key: 'k' });
    for (const s of samples) expect(spitch.spitchText(s)).toBe(before(s));
    expect(spitch.dsp).toBe(RESAMPLER_VERSION);
  });

  it('with SPITCH_KEEP_COMMAS, keeps commas in a short sentence only, under its own cache key', () => {
    const spitch = new SpitchTts({ key: 'k', keepCommas: true });
    expect(spitch.spitchText('Thank you for confirming that, Steven.')).toBe('Thank you for confirming that, Steven');
    const long = `${'word '.repeat(KEEP_COMMAS_MAX_CHARS / 5)}and then, more.`;
    expect(spitch.spitchText(long)).not.toContain(',');
    expect(spitch.dsp).not.toBe(RESAMPLER_VERSION);
    const a = new CachedSpeech(new SpitchTts({ key: 'k' }) as any, null).key('Hello there.');
    const b = new CachedSpeech(spitch as any, null).key('Hello there.');
    expect(a).not.toBe(b);
  });
});

describe('the call loop speaks with pauses, in parts, and in the right words', () => {
  const tone = (ms: number) => {
    const buf = Buffer.alloc(ms * 16);
    for (let i = 0; i < buf.length / 2; i++) buf.writeInt16LE(Math.round(5000 * Math.sin(i / 3)), i * 2);
    return buf;
  };

  async function run(opening: string, reply: string, opts: { hausa?: boolean } = {}) {
    const asked: string[] = [];
    const frames: Buffer[] = [];
    let stt: any = null;
    const logs: string[] = [];
    const engine = {
      name: 'test',
      voice: 'v',
      async synthesize(text: string) {
        asked.push(text);
        return tone(200);
      },
    };
    const session = new VoiceSession(
      {
        sendAudio: (f) => frames.push(f),
        close: () => undefined,
        stt: async (ev) => {
          stt = ev;
          return { send: () => undefined, close: () => undefined };
        },
        assistantVoice: new CachedSpeech(engine as any, null),
        ...(opts.hausa ? { hausaVoice: new CachedSpeech(engine as any, null) } : {}),
        governorVoice: null,
        llm: async function* () {
          yield { type: 'text' as const, delta: reply };
        },
        tools: [],
        runTool: async () => ({ ok: true }),
        log: (e) => logs.push(e),
      },
      { systemPrompt: 'test', opening, personal: [], ...(opts.hausa ? { askLanguage: true } : {}) },
    );
    await session.start();
    await new Promise((r) => setTimeout(r, 600));
    const openingFrames = frames.splice(0);
    let welcomeFrames: Buffer[] = [];
    if (opts.hausa) {
      stt.onFinal('Hausa', true);
      await new Promise((r) => setTimeout(r, 600));
      welcomeFrames = frames.splice(0);
    }
    stt.onFinal('Where am I?', true);
    const until = Date.now() + 4_000;
    while (Date.now() < until && (session.busy || !logs.includes('voice_local_turn'))) await new Promise((r) => setTimeout(r, 20));
    await new Promise((r) => setTimeout(r, 100));
    const replyFrames = frames.splice(0);
    await session.finish('completed');
    return { asked, openingFrames, welcomeFrames, replyFrames, transcript: session.transcript };
  }

  /** Silent runs (in frames) strictly between the first and last audible frame. */
  const gaps = (fs: Buffer[]) => {
    const loud = fs.map((f, i) => (rms(f) > 200 ? i : -1)).filter((i) => i >= 0);
    const out: number[] = [];
    let run = 0;
    for (let i = loud[0]; i <= loud[loud.length - 1]; i++) {
      if (rms(fs[i]) <= 200) run++;
      else if (run) {
        out.push(run);
        run = 0;
      }
    }
    return out;
  };

  it('puts a speaker\'s pause between the sentences of a reply, and leaves the opening as it was', async () => {
    const { openingFrames, replyFrames } = await run('Welcome to the centre. How may I help you today?', 'You are in Jos North. Is that correct?');
    const replyGaps = gaps(replyFrames);
    expect(replyGaps.length).toBe(1);
    expect(replyGaps[0]).toBeGreaterThanOrEqual(SENTENCE_GAP_MS / 20);
    expect(replyGaps[0]).toBeLessThanOrEqual(SENTENCE_GAP_MS / 20 + 2);
    // The opening's two sentences play back to back, as before.
    expect(gaps(openingFrames).every((g) => g <= 1)).toBe(true);
  }, 15_000);

  it('on a Hausa call the pause between sentences is the shorter Hausa one (owner, 29 Nov 2026), and English keeps its own', async () => {
    const saved = process.env.LOCAL_VOICE_HAUSA_SENTENCE_GAP_MS;
    try {
      delete process.env.LOCAL_VOICE_HAUSA_SENTENCE_GAP_MS;
      const ha = await run(`Hello. ${LANGUAGE_QUESTION}`, 'Kana Jos ta Arewa. Haka ne?', { hausa: true });
      const replyGaps = gaps(ha.replyFrames);
      expect(replyGaps.length).toBe(1);
      expect(replyGaps[0]).toBeGreaterThanOrEqual(HAUSA_SENTENCE_GAP_MS / 20);
      expect(replyGaps[0]).toBeLessThanOrEqual(HAUSA_SENTENCE_GAP_MS / 20 + 2);
      expect(replyGaps[0]).toBeLessThan(SENTENCE_GAP_MS / 20);
      // The synthesised Hausa welcome's two sentences get the same pause.
      expect(gaps(ha.welcomeFrames)).toEqual([replyGaps[0]]);
      // A server setting changes it without a code change.
      process.env.LOCAL_VOICE_HAUSA_SENTENCE_GAP_MS = '60';
      expect(gaps((await run(`Hello. ${LANGUAGE_QUESTION}`, 'Kana Jos ta Arewa. Haka ne?', { hausa: true })).replyFrames)[0]).toBeLessThanOrEqual(60 / 20 + 2);
      // English is unchanged.
      const en = gaps((await run('Welcome to the centre.', 'You are in Jos North. Is that correct?')).replyFrames);
      expect(en[0]).toBeGreaterThanOrEqual(SENTENCE_GAP_MS / 20);
    } finally {
      if (saved === undefined) delete process.env.LOCAL_VOICE_HAUSA_SENTENCE_GAP_MS;
      else process.env.LOCAL_VOICE_HAUSA_SENTENCE_GAP_MS = saved;
    }
  }, 30_000);

  it('reads the Hausa gap setting safely', () => {
    const saved = process.env.LOCAL_VOICE_HAUSA_SENTENCE_GAP_MS;
    try {
      for (const [raw, ms] of [[undefined, HAUSA_SENTENCE_GAP_MS], ['', HAUSA_SENTENCE_GAP_MS], ['0', 0], ['90', 90], ['-5', HAUSA_SENTENCE_GAP_MS], ['5000', HAUSA_SENTENCE_GAP_MS], ['abc', HAUSA_SENTENCE_GAP_MS]] as const) {
        if (raw === undefined) delete process.env.LOCAL_VOICE_HAUSA_SENTENCE_GAP_MS;
        else process.env.LOCAL_VOICE_HAUSA_SENTENCE_GAP_MS = raw;
        expect({ raw, ms: hausaSentenceGapMs() }).toEqual({ raw, ms });
      }
    } finally {
      if (saved === undefined) delete process.env.LOCAL_VOICE_HAUSA_SENTENCE_GAP_MS;
      else process.env.LOCAL_VOICE_HAUSA_SENTENCE_GAP_MS = saved;
    }
  });

  it('sends a long sentence to the voice in two parts', async () => {
    const long =
      'To help us resolve your issue and follow up with you, this call is being recorded and your personal details will be logged into our citizen support system.';
    const { asked, transcript } = await run('Hello there, welcome.', long);
    expect(asked.some((s) => /^To help us resolve your issue and follow up with you,?$/.test(s))).toBe(true);
    expect(asked).toContain('this call is being recorded and your personal details will be logged into our citizen support system.');
    // The record keeps the whole sentence.
    expect(transcript.some((t) => t.role === 'agent' && t.message.includes(long.slice(0, -1)))).toBe(true);
  }, 15_000);

  it('gives the voice the listed spelling in a reply, but never in the opening or the record', async () => {
    // A test-only word that no real entry uses (Gyel now has one of its own).
    PRONUNCIATIONS.push({ written: 'Rantya', say: 'Ran-tya', confirmed: 'test only' });
    try {
      const { asked, transcript } = await run('Welcome to Rantya ward.', 'You are in Rantya ward.');
      expect(asked).toContain('Welcome to Rantya ward.');
      expect(asked).toContain('You are in Ran-tya ward.');
      expect(transcript.some((t) => t.role === 'agent' && t.message === 'You are in Rantya ward.')).toBe(true);
    } finally {
      PRONUNCIATIONS.pop();
    }
  }, 15_000);
});

// ── 27 Nov, second round: from the server's conversation check on the new code ──

describe('a report is registered only after a clear yes', () => {
  const prompt = agentPromptFor(plateau as any);
  const local = callSystemPrompt(plateau as any, { id: 'x', name: 'Gwaman' } as any, { sip_callerstatus: 'new' }, new Date('2026-11-27T19:00:00Z'));

  it('says what is and is not a yes, asks the closing question first, and saves the LGA when named', () => {
    expect(prompt).toMatch(/"No", "Nothing else", a correction or anything unclear is NOT a yes/);
    expect(prompt).toMatch(/always ask the PHASE 3 closing question \("Is there any additional information, evidence or detail/);
    expect(local).toMatch(/If a caller clearly names their Local Government Area, pass it as lga too/);
  });

  it('may open with the script\'s own short acknowledgements (ready on disk), varied, and not when the caller asked something', () => {
    expect(local).toMatch(/"Okay, thank you\.", "Thank you for that information\." or "Thank you for confirming that\."/);
    expect(local).toMatch(/WITHOUT the caller's name/);
    expect(local).toMatch(/Vary them and never use the same one twice in a row/);
    expect(local).toMatch(/When the caller has asked you something, is upset, or is reporting an emergency, answer them directly instead/);
    // Each is a pre-rendered script line, so it plays from disk.
    for (const ack of ['Okay, thank you.', 'Thank you for that information.', 'Thank you for confirming that.']) expect(scriptLines()).toContain(ack);
  });

  it('asks "Where are you calling from?" word for word and never reads the place back (owner, 20 Dec 2026)', () => {
    expect(local).toMatch(/Ask where the caller is calling from with exactly these words: "Where are you calling from\?"/);
    expect(local).toMatch(/Never read the place back\./);
    expect(local).not.toMatch(/read a caller's location back to them/);
  });

  it('refuses create-ticket after the caller says "No…", and only then', () => {
    const confirmed = { summaryConfirmed: true };
    expect(unconfirmedReport('create-ticket', confirmed, 'No, nothing else.')).toMatchObject({ ok: false });
    expect(unconfirmedReport('create-ticket', confirmed, '  no that is wrong')).toMatchObject({ ok: false });
    expect(unconfirmedReport('create-ticket', confirmed, 'Yes, that is correct.')).toBeNull();
    expect(unconfirmedReport('create-ticket', confirmed, 'Nothing more, that is right.')).toBeNull();
    // An emergency still happening is never held for a summary.
    expect(unconfirmedReport('create-ticket', { ...confirmed, isOngoing: true }, 'No, they are still shooting')).toBeNull();
    // Not a confirmed registration, or not a report: not this guard's business.
    expect(unconfirmedReport('create-ticket', {}, 'No.')).toBeNull();
    expect(unconfirmedReport('update-caller-profile', confirmed, 'No.')).toBeNull();
  });

  it("reads the caller's own last words, never a note from the system", () => {
    expect(
      lastCallerWords([
        { role: 'system', content: 's' },
        { role: 'user', content: 'No, nothing else.' },
        { role: 'assistant', content: 'Is this accurate?' },
        { role: 'user', content: '[No reply from the caller for 12 seconds (check 1). They have not spoken.]' },
      ]),
    ).toBe('No, nothing else.');
    expect(lastCallerWords([{ role: 'user', content: '(Said while the greeting was still playing, before you asked your question:) No thanks' }])).toBe('No thanks');
    expect(lastCallerWords([{ role: 'system', content: 's' }])).toBe('');
  });

  it('on a call: nothing is written after "No, nothing else.", and the report is filed after "Yes"', async () => {
    const written: string[] = [];
    const toolReplies: string[] = [];
    let stt: any = null;
    const ticket = { id: 't1', type: 'function' as const, function: { name: 'create-ticket', arguments: '{"subject":"Borehole","summaryConfirmed":true}' } };
    const session = new VoiceSession(
      {
        sendAudio: () => undefined,
        close: () => undefined,
        stt: async (ev) => {
          stt = ev;
          return { send: () => undefined, close: () => undefined };
        },
        assistantVoice: new CachedSpeech({ name: 't', synthesize: async () => Buffer.alloc(320) } as any, null),
        governorVoice: null,
        llm: async function* (messages) {
          const last = messages[messages.length - 1];
          if (last.role === 'tool') {
            toolReplies.push(String(last.content));
            yield { type: 'text' as const, delta: 'Is this summary accurate?' };
            return;
          }
          yield { type: 'tool_calls' as const, calls: [ticket] };
        },
        tools: [],
        runTool: async (name) => {
          written.push(name);
          return { ok: true };
        },
        log: () => undefined,
      },
      { systemPrompt: 'test', opening: 'Hello.', personal: [] },
    );
    await session.start();
    await new Promise((r) => setTimeout(r, 200));
    const answer = async (said: string) => {
      stt.onFinal(said, true);
      const until = Date.now() + 3_000;
      do await new Promise((r) => setTimeout(r, 30));
      while (Date.now() < until && session.busy);
    };
    await answer('No, nothing else.');
    expect(written).toEqual([]);
    expect(toolReplies[0]).toMatch(/Nothing was registered/);
    await answer('Yes, that is correct.');
    expect(written).toEqual(['create-ticket']);
    await session.finish('completed');
  }, 15_000);
});

describe('the pause before a reply is a server setting', () => {
  const saved = process.env.LOCAL_VOICE_PREBUFFER_WAIT_MS;
  afterEach(() => {
    if (saved === undefined) delete process.env.LOCAL_VOICE_PREBUFFER_WAIT_MS;
    else process.env.LOCAL_VOICE_PREBUFFER_WAIT_MS = saved;
  });

  it('defaults to what it was, takes 0–5000 ms, and ignores anything else', () => {
    delete process.env.LOCAL_VOICE_PREBUFFER_WAIT_MS;
    expect(prebufferWaitMs()).toBe(MAX_PREBUFFER_WAIT_MS);
    process.env.LOCAL_VOICE_PREBUFFER_WAIT_MS = '800';
    expect(prebufferWaitMs()).toBe(800);
    process.env.LOCAL_VOICE_PREBUFFER_WAIT_MS = '0';
    expect(prebufferWaitMs()).toBe(0);
    for (const bad of ['-1', '9000', 'fast']) {
      process.env.LOCAL_VOICE_PREBUFFER_WAIT_MS = bad;
      expect(prebufferWaitMs()).toBe(MAX_PREBUFFER_WAIT_MS);
    }
  });

  /** How long after the caller finished the reply's first sound left, with a slow second sentence. */
  async function firstSoundAfter(wait: string | undefined): Promise<number> {
    if (wait === undefined) delete process.env.LOCAL_VOICE_PREBUFFER_WAIT_MS;
    else process.env.LOCAL_VOICE_PREBUFFER_WAIT_MS = wait;
    let stt: any = null;
    let askedAt = 0;
    let firstLoud = 0;
    const tone = Buffer.alloc(16 * 300);
    for (let i = 0; i < tone.length / 2; i++) tone.writeInt16LE(Math.round(5000 * Math.sin(i / 3)), i * 2);
    const session = new VoiceSession(
      {
        sendAudio: (f) => {
          if (askedAt && !firstLoud && rms(f) > 200) firstLoud = Date.now();
        },
        close: () => undefined,
        stt: async (ev) => {
          stt = ev;
          return { send: () => undefined, close: () => undefined };
        },
        assistantVoice: new CachedSpeech(
          {
            name: 't',
            synthesize: async (text: string) => {
              await new Promise((r) => setTimeout(r, /slow/.test(text) ? 1_500 : 20));
              return tone;
            },
          } as any,
          null,
        ),
        governorVoice: null,
        llm: async function* () {
          yield { type: 'text' as const, delta: 'Thank you for that, Steven. This second sentence is slow to make.' };
        },
        tools: [],
        runTool: async () => ({ ok: true }),
        log: () => undefined,
      },
      { systemPrompt: 'test', opening: 'Hello there.', personal: [] },
    );
    await session.start();
    await new Promise((r) => setTimeout(r, 500));
    askedAt = Date.now();
    stt.onFinal('Hello', true);
    const until = Date.now() + 5_000;
    while (Date.now() < until && !firstLoud) await new Promise((r) => setTimeout(r, 20));
    await session.finish('completed');
    return firstLoud - askedAt;
  }

  it('starts a first sentence of a second or more at once, without waiting for a slow second sentence (28 Nov: held to the deadline)', async () => {
    let stt: any = null;
    let askedAt = 0;
    let firstLoud = 0;
    const speech = (ms: number) => {
      const b = Buffer.alloc(16 * ms);
      for (let i = 0; i < b.length / 2; i++) b.writeInt16LE(Math.round(5000 * Math.sin(i / 3)), i * 2);
      return b;
    };
    delete process.env.LOCAL_VOICE_PREBUFFER_WAIT_MS;
    const session = new VoiceSession(
      {
        sendAudio: (f) => {
          if (askedAt && !firstLoud && rms(f) > 200) firstLoud = Date.now();
        },
        close: () => undefined,
        stt: async (ev) => {
          stt = ev;
          return { send: () => undefined, close: () => undefined };
        },
        assistantVoice: new CachedSpeech(
          {
            name: 't',
            synthesize: async (text: string) => {
              await new Promise((r) => setTimeout(r, /slow/.test(text) ? 1_800 : 20));
              return speech(/slow/.test(text) ? 300 : 2_500);
            },
          } as any,
          null,
        ),
        governorVoice: null,
        llm: async function* () {
          yield { type: 'text' as const, delta: 'Thank you, which ward and community are you calling from? This second sentence is slow to make.' };
        },
        tools: [],
        runTool: async () => ({ ok: true }),
        log: () => undefined,
      },
      { systemPrompt: 'test', opening: 'Hello there.', personal: [] },
    );
    await session.start();
    await new Promise((r) => setTimeout(r, 3_200)); // the 2.5 s opening has finished
    askedAt = Date.now();
    stt.onFinal('Hello', true);
    const until = Date.now() + 5_000;
    while (Date.now() < until && !firstLoud) await new Promise((r) => setTimeout(r, 20));
    await session.finish('completed');
    expect(firstLoud - askedAt).toBeLessThan(600);
  }, 20_000);

  it('at 0 the reply starts without waiting for its slow second sentence; by default it waits', async () => {
    expect(await firstSoundAfter('0')).toBeLessThan(600);
    expect(await firstSoundAfter(undefined)).toBeGreaterThan(1_200);
  }, 20_000);

  it('never leaves the caller waiting past the reply deadline, however long the pre-buffer would wait', async () => {
    const saved = process.env.LOCAL_VOICE_REPLY_DEADLINE_MS;
    try {
      delete process.env.LOCAL_VOICE_REPLY_DEADLINE_MS;
      expect(replyDeadlineMs()).toBe(REPLY_DEADLINE_MS);
      for (const bad of ['-1', '9000', 'soon']) {
        process.env.LOCAL_VOICE_REPLY_DEADLINE_MS = bad;
        expect(replyDeadlineMs()).toBe(REPLY_DEADLINE_MS);
      }
      // Pre-buffer allowed 5 s, deadline 300 ms: the first sentence plays at
      // the deadline, without waiting 1.5 s for the slow second sentence.
      process.env.LOCAL_VOICE_REPLY_DEADLINE_MS = '300';
      expect(replyDeadlineMs()).toBe(300);
      const first = await firstSoundAfter('5000');
      expect(first).toBeLessThan(900);
    } finally {
      if (saved === undefined) delete process.env.LOCAL_VOICE_REPLY_DEADLINE_MS;
      else process.env.LOCAL_VOICE_REPLY_DEADLINE_MS = saved;
    }
  }, 20_000);
});

describe('pronunciations set on the server, and hearing them first', () => {
  it('reads "Word=Spelling; Other=Spelling", quotes and all, and skips what is malformed', () => {
    expect(pronunciationsFromEnv('"Plateau=Plah-toe; Gyel = Jel; =x; nothing; Bad=;"').map((p) => [p.written, p.say])).toEqual([
      ['Plateau', 'Plah-toe'],
      ['Gyel', 'Jel'],
    ]);
    expect(pronunciationsFromEnv('')).toEqual([]);
  });

  it('a server setting reaches what the voice is given', () => {
    const saved = process.env.LOCAL_VOICE_PRONOUNCE;
    process.env.LOCAL_VOICE_PRONOUNCE = 'Plateau=Plah-toe';
    try {
      expect(pronounced('Welcome to the Plateau State Government.')).toBe('Welcome to the Plah-toe State Government.');
    } finally {
      if (saved === undefined) delete process.env.LOCAL_VOICE_PRONOUNCE;
      else process.env.LOCAL_VOICE_PRONOUNCE = saved;
    }
    // Without a server override, the permanent confirmed spelling ("Platoe") applies.
    expect(pronounced('Welcome to the Plateau State Government.')).toBe('Welcome to the Platoe State Government.');
  });

  it('says PLASCHEMA as PLAS-CHE-MA, and a server setting for the same word wins', () => {
    const saved = process.env.LOCAL_VOICE_PRONOUNCE;
    try {
      delete process.env.LOCAL_VOICE_PRONOUNCE;
      expect(pronounced('Speak to someone from PLASCHEMA today.')).toBe('Speak to someone from Plas-cheh-ma today.');
      expect(pronounced('free Plaschema health insurance')).toBe('free Plas-cheh-ma health insurance');
      process.env.LOCAL_VOICE_PRONOUNCE = 'PLASCHEMA=Plas-che-mah';
      expect(pronounced('Speak to someone from PLASCHEMA today.')).toBe('Speak to someone from Plas-che-mah today.');
    } finally {
      if (saved === undefined) delete process.env.LOCAL_VOICE_PRONOUNCE;
      else process.env.LOCAL_VOICE_PRONOUNCE = saved;
    }
  });

  it('renders the word as written and each spelling, in every voice, and returns a link for each', async () => {
    const req = parseTakeArgs(['Plateau', 'Plah-toe', 'Plah toe']);
    expect(req.sentence).toBe(DEFAULT_SENTENCE);
    expect(takeTexts(req).map((t) => t.text)).toEqual([
      'Thank you for calling the Plateau State Government Citizen Contact Centre.',
      'Thank you for calling the Plah-toe State Government Citizen Contact Centre.',
      'Thank you for calling the Plah toe State Government Citizen Contact Centre.',
    ]);
    const said: string[] = [];
    const stored: string[] = [];
    const engine = (name: string) => ({ name, synthesize: async (t: string) => (said.push(`${name}:${t}`), Buffer.alloc(1600)) });
    const takes = await renderTakes(req, [{ name: 'jude', engine: engine('jude') }, { name: 'lucy', engine: engine('lucy') }], {
      upload: async (name, wav) => {
        expect(wav.subarray(0, 4).toString()).toBe('RIFF');
        stored.push(name);
        return `pronunciation-takes/${name}`;
      },
      link: async (path) => `https://example.test/api/files/call-recordings/${path}`,
    });
    expect(takes).toHaveLength(6);
    expect(said.filter((s) => s.startsWith('lucy:'))).toHaveLength(3);
    expect(takes[1]).toMatchObject({ voice: 'jude', label: 'spelled: Plah-toe' });
    expect(new Set(stored).size).toBe(6);
  });

  it('--hausa renders in the Hausa voice only, with a Hausa sentence, and the words exactly as given', async () => {
    const req = parseTakeArgs(['taimaka maka', 'tai-ma-ka ma-ka', '--hausa']);
    expect(req).toMatchObject({ word: 'taimaka maka', spellings: ['tai-ma-ka ma-ka'], hausa: true, sentence: DEFAULT_HAUSA_SENTENCE });
    expect(takeTexts(req).map((t) => t.text)).toEqual(['Ta yaya zan iya taimaka maka yau?', 'Ta yaya zan iya tai-ma-ka ma-ka yau?']);
    const engine = (voice: string) => ({ name: 'spitch', voice, synthesize: async () => Buffer.alloc(1600) }) as any;
    const env = { assistant: (g: 'male' | 'female') => engine(g === 'male' ? 'jude' : 'lucy'), hausa: () => engine('amina') };
    expect(takeVoices(req, env).map((v) => v.name)).toEqual(['spitch-amina']);
    expect(takeVoices(parseTakeArgs(['Plateau', 'Plah-toe']), env).map((v) => v.name)).toEqual(['spitch-jude', 'spitch-lucy']);
    expect(() => takeVoices(req, { ...env, hausa: () => null })).toThrow(/Hausa voice is not configured/);
    const own = parseTakeArgs(['Jihar Filato', 'Jihar-Filato', '--hausa', '--sentence', 'Gwamnatin {word} tana maraba da kai.']);
    expect(takeTexts(own).map((t) => t.text)).toEqual(['Gwamnatin Jihar Filato tana maraba da kai.', 'Gwamnatin Jihar-Filato tana maraba da kai.']);
    expect(parseTakeArgs(['Plateau', 'Plah-toe']).hausa).toBe(false);
  });

  it('refuses a request it cannot render', () => {
    expect(() => parseTakeArgs(['Plateau'])).toThrow(/Usage/);
    expect(() => parseTakeArgs(['Gyel', 'Jel', '--sentence', 'no placeholder'])).toThrow(/\{word\}/);
    expect(parseTakeArgs(['Gyel', 'Jel', '--sentence', 'You are in {word} B ward.']).sentence).toBe('You are in {word} B ward.');
  });
});

// ── Go-live checklist A4 and H2: the call loop itself ──────────────────────

describe('checklist A4: the agent stops when the caller talks over it', () => {
  it('stops its speech within a frame or two of the caller speaking, then answers what they said', async () => {
    let stt: any = null;
    const sent: Buffer[] = [];
    const logs: string[] = [];
    const answered: string[] = [];
    const tone = Buffer.alloc(16 * 4_000); // four seconds of speech
    for (let i = 0; i < tone.length / 2; i++) tone.writeInt16LE(Math.round(5000 * Math.sin(i / 3)), i * 2);
    const session = new VoiceSession(
      {
        sendAudio: (f) => sent.push(f),
        close: () => undefined,
        stt: async (ev) => {
          stt = ev;
          return { send: () => undefined, close: () => undefined };
        },
        assistantVoice: new CachedSpeech({ name: 't', synthesize: async () => tone } as any, null),
        governorVoice: null,
        llm: async function* (messages) {
          const last = String(messages[messages.length - 1].content ?? '');
          answered.push(last);
          yield { type: 'text' as const, delta: /wait/i.test(last) ? 'Of course, go ahead.' : 'Here is a long answer that takes a while to say.' };
        },
        tools: [],
        runTool: async () => ({ ok: true }),
        log: (e) => logs.push(e),
      },
      { systemPrompt: 'test', opening: 'Hello.', personal: [] },
    );
    await session.start();
    await new Promise((r) => setTimeout(r, 4_300)); // the opening (four seconds) has played
    stt.onFinal('Tell me about the projects.', true);
    const until = Date.now() + 3_000;
    while (Date.now() < until && !sent.slice(-5).some((f) => rms(f) > 200)) await new Promise((r) => setTimeout(r, 20));
    // The caller talks over it: loud audio and words.
    const loud = Buffer.alloc(320);
    for (let i = 0; i < 160; i++) loud.writeInt16LE(Math.round(6000 * Math.sin(i / 2)), i * 2);
    for (let i = 0; i < 10; i++) session.onCallerAudio(loud);
    const before = sent.length;
    stt.onInterim('wait wait please');
    await new Promise((r) => setTimeout(r, 200));
    expect(logs).toContain('voice_local_barge_in');
    // Within 200 ms the stream is silence: the long answer stopped.
    expect(sent.slice(before + 2).every((f) => rms(f) <= 200)).toBe(true);
    stt.onFinal('Wait, wait please.', true);
    const end = Date.now() + 3_000;
    while (Date.now() < end && !answered.some((a) => /wait/i.test(a))) await new Promise((r) => setTimeout(r, 20));
    expect(answered.some((a) => /wait/i.test(a))).toBe(true);
    await session.finish('completed');
  }, 20_000);
});

describe('the caller can stop the agent with one word', () => {
  async function talkOver(word: string): Promise<{ stopped: boolean; logs: Array<{ e: string; d: any }> }> {
    let stt: any = null;
    const sent: Buffer[] = [];
    const logs: Array<{ e: string; d: any }> = [];
    const tone = Buffer.alloc(16 * 4_000);
    for (let i = 0; i < tone.length / 2; i++) tone.writeInt16LE(Math.round(5000 * Math.sin(i / 3)), i * 2);
    const session = new VoiceSession(
      {
        sendAudio: (f) => sent.push(f),
        close: () => undefined,
        stt: async (ev) => {
          stt = ev;
          return { send: () => undefined, close: () => undefined };
        },
        assistantVoice: new CachedSpeech({ name: 't', synthesize: async () => tone } as any, null),
        governorVoice: null,
        llm: async function* () {
          yield { type: 'text' as const, delta: 'Here is a long answer that takes a while to say.' };
        },
        tools: [],
        runTool: async () => ({ ok: true }),
        log: (e, d) => logs.push({ e, d }),
      },
      { systemPrompt: 'test', opening: 'Hello.', personal: [] },
    );
    await session.start();
    await new Promise((r) => setTimeout(r, 4_300));
    stt.onFinal('Tell me about the projects.', true);
    const until = Date.now() + 3_000;
    while (Date.now() < until && !sent.slice(-5).some((f) => rms(f) > 200)) await new Promise((r) => setTimeout(r, 20));
    const loud = Buffer.alloc(320);
    for (let i = 0; i < 160; i++) loud.writeInt16LE(Math.round(6000 * Math.sin(i / 2)), i * 2);
    for (let i = 0; i < 10; i++) session.onCallerAudio(loud);
    // Recognition's words come after the sound: a short quiet gap first.
    for (let i = 0; i < 10; i++) session.onCallerAudio(Buffer.alloc(320));
    const before = sent.length;
    stt.onInterim(word);
    await new Promise((r) => setTimeout(r, 200));
    const stopped = sent.slice(before + 2).every((f) => rms(f) <= 200);
    await session.finish('completed');
    return { stopped, logs };
  }

  it('"Wait", "Stop", "No", "Excuse me" stop it at once, and the log says how soon after the caller\'s voice', async () => {
    for (const w of ['Wait.', 'stop', 'No', 'Excuse me']) {
      const { stopped, logs } = await talkOver(w);
      expect(stopped).toBe(true);
      const b = logs.find((l) => l.e === 'voice_local_barge_in');
      expect(b?.d).toMatchObject({ words: w.split(' ').length, was_playing: true });
      expect(b?.d.after_voice_ms).toBeGreaterThanOrEqual(0);
      expect(b?.d.after_voice_ms).toBeLessThan(1_000);
    }
  }, 40_000);

  it('"Okay" or "Yes" from a caller following along does not stop it', async () => {
    for (const w of ['Okay', 'yes']) {
      const { stopped, logs } = await talkOver(w);
      expect(stopped).toBe(false);
      expect(logs.some((l) => l.e === 'voice_local_barge_in')).toBe(false);
    }
  }, 30_000);

  it('decides from loudness heard in the last second, and from the words', () => {
    expect(isBargeIn('wait', 120)).toBe(true);
    expect(isBargeIn('hold on', 120)).toBe(true);
    expect(isBargeIn('I want to report', 900)).toBe(true);
    expect(isBargeIn('okay', 50)).toBe(false);
    expect(isBargeIn('wait', null)).toBe(false); // nothing loud heard: the agent's own echo or noise
    expect(isBargeIn('wait please', 1_500)).toBe(false); // the loud sound was long ago
    expect(STOP_WORD.test('waiting')).toBe(false);
  });
});

describe('checklist H2: a silent caller is asked whether they are there, then the call ends', () => {
  // Since 1 Dec 2026 with fixed, approved lines, never the model: asked to reply to a silent caller, the model
  // told one what they were calling for.
  it('after 12 s of silence: "are you still there?" twice, then goodbye and the call ends; the model is never asked', async () => {
    let offset = 0;
    let closed = false;
    let modelCalls = 0;
    const spoken: string[] = [];
    const session = new VoiceSession(
      {
        sendAudio: () => undefined,
        close: () => (closed = true),
        stt: async () => ({ send: () => undefined, close: () => undefined }),
        assistantVoice: new CachedSpeech({ name: 't', synthesize: async (t: string) => (spoken.push(t), Buffer.alloc(320)) } as any, null),
        governorVoice: null,
        now: () => Date.now() + offset,
        llm: async function* () {
          modelCalls++;
          yield { type: 'text' as const, delta: 'You are asking about the Commissioner for Information.' };
        },
        tools: [],
        runTool: async () => ({ ok: true }),
        log: () => undefined,
      },
      { systemPrompt: 'test', opening: 'Hello.', personal: [] },
    );
    await session.start();
    for (let i = 0; i < 3 && !closed; i++) {
      const quiet = Date.now() + 3_000;
      while (Date.now() < quiet && session.busy) await new Promise((r) => setTimeout(r, 50));
      await new Promise((r) => setTimeout(r, 100));
      offset += 12_500; // twelve and a half silent seconds
      await new Promise((r) => setTimeout(r, 1_500));
    }
    const until = Date.now() + 4_000;
    while (Date.now() < until && !closed) await new Promise((r) => setTimeout(r, 50));
    expect(modelCalls).toBe(0);
    expect(spoken.filter((t) => /Hello, are you still there\?|Please go ahead, I am listening\./.test(t)).length).toBeGreaterThanOrEqual(2);
    expect(spoken.some((t) => /Goodbye\./.test(t))).toBe(true);
    expect(spoken.join(' ')).not.toMatch(/Commissioner/);
    expect(closed).toBe(true);
    expect(session.outcome).toBe('completed');
  }, 30_000);
});

describe('the call summary never invents a call', () => {
  // 27 Nov: a call with no caller words was summarised as a grant enquiry
  // with "reference number 123456" that nobody ever said.
  const opening = { role: 'agent', message: 'Welcome back, Steven. Are you still calling from Rantya, Gyel B ward, Jos South?' };

  it('says plainly that no caller speech was received, without asking the model', () => {
    expect(callSummaryRequest([opening, { role: 'agent', message: 'Are you still on the line, Steven?' }])).toEqual({ fixed: NO_CALLER_SPEECH_SUMMARY });
    expect(callSummaryRequest([opening, { role: 'user', message: '   ' }])).toEqual({ fixed: NO_CALLER_SPEECH_SUMMARY });
  });

  it('with caller words, gives the model the transcript and forbids adding anything', () => {
    const req = callSummaryRequest([opening, { role: 'user', message: 'Yes, I am.' }]) as any;
    expect(req.messages[0].content).toMatch(/Use ONLY what the transcript says\. Never add a request, reference number/);
    expect(req.messages[1].content).toBe(`Assistant: ${opening.message}\nCaller: Yes, I am.`);
  });
});

describe('hearing every voice before choosing one', () => {
  it('reads the sentence and the voices, and refuses a voice Spitch does not have', () => {
    expect(parseSampleArgs([])).toEqual({ sentence: SAMPLE_SENTENCE, voices: [...SPITCH_VOICES] });
    expect(parseSampleArgs(['Hello', 'there.', '--voices', 'Amina, jude'])).toEqual({ sentence: 'Hello there.', voices: ['amina', 'jude'] });
    expect(() => parseSampleArgs(['--voices', 'nanpan'])).toThrow(/Not a Spitch voice: nanpan/);
  });

  it('gives a link for each voice, lists a refusal instead of stopping, and speaks the line\'s pronunciations', async () => {
    const saved = process.env.LOCAL_VOICE_PRONOUNCE;
    process.env.LOCAL_VOICE_PRONOUNCE = 'Plateau=Plah-toe';
    const said: string[] = [];
    try {
      const out = await renderVoiceSamples(
        { sentence: 'Welcome to Plateau State.', voices: ['amina', 'hana', 'jude'] },
        (voice) => ({
          name: 'spitch',
          synthesize: async (t: string) => {
            if (voice === 'hana') throw new Error('Spitch TTS refused (HTTP 400) voice not available for en');
            said.push(`${voice}:${t}`);
            return Buffer.alloc(1600);
          },
        }),
        { upload: async (name) => `voice-samples/${name}`, link: async (p) => `https://example.test/${p}` },
      );
      expect(out.map((o) => o.voice)).toEqual(['amina', 'hana', 'jude']);
      expect(out[0].link).toMatch(/voice-amina\.wav$/);
      expect(out[1]).toEqual({ voice: 'hana', refused: expect.stringMatching(/not available for en/) });
      expect(out[2].link).toMatch(/voice-jude\.wav$/);
      expect(said).toEqual(['amina:Welcome to Plah-toe State.', 'jude:Welcome to Plah-toe State.']);
    } finally {
      if (saved === undefined) delete process.env.LOCAL_VOICE_PRONOUNCE;
      else process.env.LOCAL_VOICE_PRONOUNCE = saved;
    }
  });
});

describe('permanent pronunciations confirmed by the owner', () => {
  it('says Gyel B as "Gyell B", in replies, whatever the case, and never inside another word', () => {
    expect(pronounced('You are in Gyel B ward, Jos South.')).toBe('You are in Gyell B ward, Jos South.');
    expect(pronounced('GYEL D')).toBe('Gyell D');
    expect(pronounced('Gyelbo')).toBe('Gyelbo');
  });
});

describe('multilingual phone line: English, Hausa (Amina), and Nigerian Pidgin (Lucy)', () => {
  const savedKey = process.env.SPITCH_API_KEY;
  const savedHausa = process.env.SPITCH_HAUSA_VOICE;
  afterEach(() => {
    if (savedKey === undefined) delete process.env.SPITCH_API_KEY;
    else process.env.SPITCH_API_KEY = savedKey;
    if (savedHausa === undefined) delete process.env.SPITCH_HAUSA_VOICE;
    else process.env.SPITCH_HAUSA_VOICE = savedHausa;
  });

  it('uses Deepgram nova-3 language=ha for Hausa and keeps English keyterms intact for English', () => {
    const enUrl = new URL(deepgramUrl('en'));
    const haUrl = new URL(deepgramUrl('ha'));
    expect(enUrl.searchParams.get('language')).toBe('en');
    expect(enUrl.searchParams.getAll('keyterm').length).toBeGreaterThan(0);
    expect(haUrl.searchParams.get('language')).toBe('ha');
    expect(haUrl.searchParams.getAll('keyterm')).toEqual([]);
  });

  it('defaults the Hausa Spitch engine to Amina (language=ha) and honours SPITCH_HAUSA_VOICE', () => {
    process.env.SPITCH_API_KEY = 'sp-test';
    delete process.env.SPITCH_HAUSA_VOICE;
    const def = hausaTtsFromEnv() as SpitchTts;
    expect(def).toBeInstanceOf(SpitchTts);
    expect(def.language).toBe('ha');
    expect(def.voice).toBe('amina');

    process.env.SPITCH_HAUSA_VOICE = 'zainab';
    expect((hausaTtsFromEnv() as SpitchTts).voice).toBe('zainab');
  });

  it('hot-swaps STT and TTS to Hausa (Amina) or Pidgin (Lucy) via set-call-language without breaking English', async () => {
    const sttLangs: string[] = [];
    const lucySaid: string[] = [];
    const aminaSaid: string[] = [];
    const savedProfiles: Array<Record<string, any>> = [];
    let sttEv: any = null;
    const tone = Buffer.alloc(16 * 120);
    for (let i = 0; i < tone.length / 2; i++) tone.writeInt16LE(Math.round(4000 * Math.sin(i / 3)), i * 2);

    let turn = 0;
    const session = new VoiceSession(
      {
        sendAudio: () => undefined,
        close: () => undefined,
        stt: async (ev, opts) => {
          sttLangs.push(opts?.language ?? 'en');
          sttEv = ev;
          return { send: () => undefined, close: () => undefined };
        },
        assistantVoice: new CachedSpeech({ name: 'spitch', voice: 'lucy', synthesize: async (t: string) => (lucySaid.push(t), tone) } as any, null),
        hausaVoice: new CachedSpeech({ name: 'spitch', voice: 'amina', synthesize: async (t: string) => (aminaSaid.push(t), tone) } as any, null),
        governorVoice: null,
        llm: async function* (messages) {
          const last = messages[messages.length - 1];
          if (last.role === 'user' && /Hausa/i.test(last.content)) {
            yield { type: 'tool_calls' as const, calls: [{ id: 'lang1', type: 'function' as const, function: { name: 'set-call-language', arguments: '{"language":"ha"}' } }] };
            return;
          }
          if (last.role === 'tool' && turn === 0) {
            turn++;
            yield { type: 'text' as const, delta: 'Sannu da zuwa, ta yaya zan iya taimaka maka yau?' };
            return;
          }
          if (last.role === 'user' && /Pidgin/i.test(last.content)) {
            yield { type: 'tool_calls' as const, calls: [{ id: 'lang2', type: 'function' as const, function: { name: 'set-call-language', arguments: '{"language":"pcm"}' } }] };
            return;
          }
          yield { type: 'text' as const, delta: 'No wahala, how I fit help you today?' };
        },
        tools: localToolDefinitions({ contactCentre: true }),
        runTool: async (name, args) => {
          if (name === 'update-caller-profile') savedProfiles.push(args);
          return { ok: true };
        },
        log: () => undefined,
      },
      { systemPrompt: callSystemPrompt(plateau as any, { name: 'Kangyang', gender: 'female' } as any, { sip_callerstatus: 'new' }, new Date()), opening: 'Hello.', personal: [] },
    );

    await session.start();
    await new Promise((r) => setTimeout(r, 200));
    expect(sttLangs).toEqual(['en']);

    sttEv.onFinal('Hausa please', true);
    for (let i = 0; i < 100 && (session.busy || aminaSaid.length === 0); i++) await new Promise((r) => setTimeout(r, 20));
    expect(sttLangs).toEqual(['en', 'ha']);
    expect(aminaSaid).toContain('Sannu da zuwa, ta yaya zan iya taimaka maka yau?');

    sttEv.onFinal('Switch to Pidgin', true);
    for (let i = 0; i < 100 && (session.busy || !lucySaid.some((s) => /No wahala/.test(s))); i++) await new Promise((r) => setTimeout(r, 20));
    expect(sttLangs).toEqual(['en', 'ha', 'en']);
    expect(lucySaid.some((s) => /No wahala/.test(s))).toBe(true);
    expect(savedProfiles.map((p) => p.preferredLanguage)).toEqual(['Hausa', 'Pidgin']);

    await session.finish('completed');
  }, 15_000);

  it('plays English fillers in English, Hausa fillers in Hausa, and Pidgin fillers in Pidgin (never mixing languages)', async () => {
    const savedAck = process.env.LOCAL_VOICE_ACK_AFTER_MS;
    process.env.LOCAL_VOICE_ACK_AFTER_MS = '150';
    try {
      const tone = Buffer.alloc(16 * 120);
      for (let i = 0; i < tone.length / 2; i++) tone.writeInt16LE(Math.round(4000 * Math.sin(i / 3)), i * 2);
      const mem = new Map<string, Buffer>();
      const cache = { get: (k: string) => mem.get(k) ?? null, put: (k: string, v: Buffer) => mem.set(k, v) } as any;
      const voice = new CachedSpeech({ name: 'spitch', voice: 'lucy', synthesize: async () => tone } as any, cache);
      const hausaVoice = new CachedSpeech({ name: 'spitch', voice: 'amina', synthesize: async () => tone } as any, cache);
      for (const line of [...ALL_FILLERS, ...ALL_PIDGIN_FILLERS]) voice.install(line, tone);
      for (const line of ALL_HAUSA_FILLERS) hausaVoice.install(line, tone);

      const startCall = async (initialPhase: 'en' | 'switch-ha' | 'switch-pcm') => {
        const logs: Array<{ event: string; data?: any }> = [];
        let sttEv: any = null;
        let phase: 'en' | 'switch-ha' | 'ha' | 'switch-pcm' | 'pcm' = initialPhase;
        const session = new VoiceSession(
          {
            sendAudio: () => undefined,
            close: () => undefined,
            stt: async (ev) => {
              sttEv = ev;
              return { send: () => undefined, close: () => undefined };
            },
            assistantVoice: voice,
            hausaVoice,
            governorVoice: null,
            llm: async function* (messages) {
              const last = messages[messages.length - 1];
              if (phase === 'en') {
                await new Promise((r) => setTimeout(r, 300));
                yield { type: 'text' as const, delta: 'Sure. Which area is that?' };
                return;
              }
              if (phase === 'switch-ha' && last.role === 'user') {
                yield { type: 'tool_calls' as const, calls: [{ id: 'ha1', type: 'function' as const, function: { name: 'set-call-language', arguments: '{"language":"ha"}' } }] };
                return;
              }
              if (phase === 'switch-ha' && last.role === 'tool') {
                yield { type: 'text' as const, delta: 'Sannu da zuwa. Me ya faru?' };
                return;
              }
              if (phase === 'ha') {
                await new Promise((r) => setTimeout(r, 300));
                yield { type: 'text' as const, delta: 'Na gode sosai da bayanin ka.' };
                return;
              }
              if (phase === 'switch-pcm' && last.role === 'user') {
                yield { type: 'tool_calls' as const, calls: [{ id: 'pcm1', type: 'function' as const, function: { name: 'set-call-language', arguments: '{"language":"pcm"}' } }] };
                return;
              }
              if (phase === 'switch-pcm' && last.role === 'tool') {
                yield { type: 'text' as const, delta: 'No wahala. Wetin happen?' };
                return;
              }
              await new Promise((r) => setTimeout(r, 300));
              yield { type: 'text' as const, delta: 'I don hear you well.' };
            },
            tools: localToolDefinitions({ contactCentre: true }),
            runTool: async () => ({ ok: true }),
            log: (event, data) => logs.push({ event, data }),
          },
          // Every agent line asks: only an answer to a question is thanked (owner, 2 Dec 2026).
          { systemPrompt: 'test', opening: 'Hello. How may I help you?', personal: [] },
        );
        await session.start();
        await new Promise((r) => setTimeout(r, 250));
        const runTurn = async (said: string) => {
          sttEv.onFinal(said, true);
          await new Promise((r) => setTimeout(r, 50));
          const until = Date.now() + 5_000;
          while (Date.now() < until && session.busy) await new Promise((r) => setTimeout(r, 20));
        };
        return { session, logs, setPhase: (p: typeof phase) => (phase = p), runTurn };
      };

      const enCall = await startCall('en');
      await enCall.runTurn('I have a question about water.');
      const enAck = enCall.logs.filter((l) => l.event === 'voice_local_ack').pop()?.data?.text;
      expect(THANKS_LINES.en).toContain(enAck);
      await enCall.session.finish('completed');

      const haCall = await startCall('switch-ha');
      await haCall.runTurn('Hausa please.');
      haCall.setPhase('ha');
      await haCall.runTurn('Ina son rahoto game da hanya.');
      const haAck = haCall.logs.filter((l) => l.event === 'voice_local_ack').pop()?.data?.text;
      expect(THANKS_LINES.ha).toContain(haAck);
      await haCall.session.finish('completed');

      const pcmCall = await startCall('switch-pcm');
      await pcmCall.runTurn('Pidgin please.');
      pcmCall.setPhase('pcm');
      await pcmCall.runTurn('Our road spoil for Bukuru.');
      const pcmAck = pcmCall.logs.filter((l) => l.event === 'voice_local_ack').pop()?.data?.text;
      expect(THANKS_LINES.pcm).toContain(pcmAck);
      await pcmCall.session.finish('completed');
    } finally {
      if (savedAck === undefined) delete process.env.LOCAL_VOICE_ACK_AFTER_MS;
      else process.env.LOCAL_VOICE_ACK_AFTER_MS = savedAck;
    }
  }, 20_000);

  it('sends reasoning_effort="none" for gemini-* models and omits it for OpenAI models', async () => {
    const savedModel = process.env.LOCAL_VOICE_LLM_MODEL;
    const savedKey = process.env.OPENAI_API_KEY;
    process.env.OPENAI_API_KEY = 'test-key';
    const bodies: any[] = [];
    const fakeFetch = (async (_url: any, init: any) => {
      bodies.push(JSON.parse(init.body));
      const enc = new TextEncoder();
      const stream = new ReadableStream({
        start(c) {
          c.enqueue(enc.encode('data: {"choices":[{"delta":{"content":"Hi"}}]}\n\ndata: [DONE]\n\n'));
          c.close();
        },
      });
      return new Response(stream, { status: 200 });
    }) as any;
    try {
      process.env.LOCAL_VOICE_LLM_MODEL = 'gemini-3.8-flash';
      for await (const _ of streamChat([{ role: 'user', content: 'hi' }], [], new AbortController().signal, fakeFetch)) { /* drain */ }
      process.env.LOCAL_VOICE_LLM_MODEL = 'gpt-4o';
      for await (const _ of streamChat([{ role: 'user', content: 'hi' }], [], new AbortController().signal, fakeFetch)) { /* drain */ }
      expect(bodies[0].reasoning_effort).toBe('none');
      expect(bodies[1].reasoning_effort).toBeUndefined();
    } finally {
      if (savedModel === undefined) delete process.env.LOCAL_VOICE_LLM_MODEL;
      else process.env.LOCAL_VOICE_LLM_MODEL = savedModel;
      if (savedKey === undefined) delete process.env.OPENAI_API_KEY;
      else process.env.OPENAI_API_KEY = savedKey;
    }
  });

  it('preserves Gemini extra_content.google.thought_signature across streamed tool-call chunks', async () => {
    const savedKey = process.env.OPENAI_API_KEY;
    process.env.OPENAI_API_KEY = 'test-key';
    const sig = { google: { thought_signature: 'Ep8BCpwB_test_sig' } };
    const fakeFetch = (async () => {
      const enc = new TextEncoder();
      const stream = new ReadableStream({
        start(c) {
          c.enqueue(
            enc.encode(
              `data: ${JSON.stringify({
                choices: [{ delta: { tool_calls: [{ index: 0, id: 'call_1', type: 'function', function: { name: 'set-call-language', arguments: '{"lang' }, extra_content: sig }] } }],
              })}\n\n`,
            ),
          );
          c.enqueue(
            enc.encode(
              `data: ${JSON.stringify({
                choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: 'uage":"ha"}' } }] } }],
              })}\n\n`,
            ),
          );
          c.enqueue(enc.encode('data: [DONE]\n\n'));
          c.close();
        },
      });
      return new Response(stream, { status: 200 });
    }) as any;
    try {
      const events = [];
      for await (const ev of streamChat([{ role: 'user', content: 'Hausa' }], [], new AbortController().signal, fakeFetch)) events.push(ev);
      expect(events).toEqual([
        {
          type: 'tool_calls',
          calls: [{ id: 'call_1', type: 'function', function: { name: 'set-call-language', arguments: '{"language":"ha"}' }, extra_content: sig }],
        },
      ]);
    } finally {
      if (savedKey === undefined) delete process.env.OPENAI_API_KEY;
      else process.env.OPENAI_API_KEY = savedKey;
    }
  });

  it('sanitizes Gemini message history (consecutive turns, empty stubs, trailing assistant, orphaned tools) and retries once on HTTP 503', async () => {
    const validCall = { id: 'c_ok', type: 'function' as const, function: { name: 'search-knowledge', arguments: '{"q":"water"}' } };
    const danglingCall = { id: 'c_drop', type: 'function' as const, function: { name: 'lookup-customer', arguments: '{}' } };
    const cleaned = prepareGeminiMessages([
      { role: 'system', content: 'sys' },
      { role: 'user', content: '[The caller chose Hausa for this call.]' },
      { role: 'user', content: 'Hausa' },
      { role: 'assistant', content: '' },
      { role: 'assistant', content: 'Na gode.' },
      { role: 'tool', tool_call_id: 'c_orphan', content: '{"ok":true}' },
      { role: 'user', content: 'Hanya ta lalace.' },
      { role: 'assistant', content: null, tool_calls: [danglingCall] },
      { role: 'user', content: 'Bari in sake fada.' },
      { role: 'assistant', content: null, tool_calls: [validCall] },
      { role: 'tool', tool_call_id: 'c_ok', content: '{"found":true}' },
      { role: 'assistant', content: 'Wane yanki?' },
    ]);
    expect(cleaned).toEqual([
      { role: 'system', content: 'sys' },
      { role: 'user', content: '[The caller chose Hausa for this call.]\nHausa' },
      { role: 'assistant', content: 'Na gode.' },
      { role: 'user', content: 'Hanya ta lalace.\nBari in sake fada.' },
      { role: 'assistant', content: null, tool_calls: [validCall] },
      { role: 'tool', tool_call_id: 'c_ok', content: '{"found":true}' },
    ]);

    const savedKey = process.env.OPENAI_API_KEY;
    process.env.OPENAI_API_KEY = 'test-key';
    let attempts = 0;
    const fakeFetch = (async () => {
      attempts++;
      if (attempts === 1) return new Response('{"error":{"code":503,"message":"high demand"}}', { status: 503 });
      const enc = new TextEncoder();
      const stream = new ReadableStream({
        start(c) {
          c.enqueue(enc.encode('data: {"choices":[{"delta":{"content":"Sannu"}}]}\n\ndata: [DONE]\n\n'));
          c.close();
        },
      });
      return new Response(stream, { status: 200 });
    }) as any;
    try {
      const events = [];
      for await (const ev of streamChat([{ role: 'user', content: 'hi' }], [], new AbortController().signal, fakeFetch)) events.push(ev);
      expect(attempts).toBe(2);
      expect(events).toEqual([{ type: 'text', delta: 'Sannu' }]);
    } finally {
      if (savedKey === undefined) delete process.env.OPENAI_API_KEY;
      else process.env.OPENAI_API_KEY = savedKey;
    }
  });
});
