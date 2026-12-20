/**
 * What the phone line enforces itself, whatever the model does: a number is
 * read back before it counts as confirmed, a knowledge answer comes with how
 * to speak it, a named LGA is saved, and a reply that has already spoken and
 * saved is not sent to the model a second time (conversation check, 28 Nov 2026).
 */
import type { ChatMessage, LlmEvent, ToolCall } from '../src/voice-local/llm';
import { streamChat } from '../src/voice-local/llm';
import { CachedSpeech } from '../src/voice-local/tts';
import { deepgramUrl, endpointingMs, ENDPOINTING_MS, utteranceEndMs, UTTERANCE_END_MS } from '../src/voice-local/stt';
import {
  agentWordsBeforeCaller,
  digitsSpoken,
  isCallerRefusal,
  knowledgeGuidance,
  isOfficeClaim,
  UNSEARCHED_OFFICE_NOTE,
  UNBACKED_FACT_NOTE,
  unbackedFacts,
  lgaNamed,
  readBackGuard,
  spellingPatienceMs,
  soundsUnfinished,
  unfinishedPatienceMs,
  stillSpelling,
  unconfirmedReport,
  VoiceSession,
  sameClosingAsBefore,
  wordsWithSave,
} from '../src/voice-local/voice-session';
import { MORE_LINES, nextMoreLine } from '../src/voice-local/fillers';
import { localToolDefinitions, SAY_WITH_SAVE_DESCRIPTION } from '../src/voice-local/voice-tools';
import { assistantStaticLines, hausaStaticLines } from '../src/voice-local/prerender';
import { reviewItems, renderReview, KNOWN_TROUBLE } from '../src/voice-local/pronunciation-review';
import { callSystemPrompt, scriptForCaller } from '../src/voice-local/call-setup';
import { PLATEAU_LGAS } from '@ace/database';

jest.setTimeout(30_000);

// These pin what the line does when the MODEL searches (as it still does whenever the line's own search, made
// before the model answers, found nothing). The line's own search is covered in voice-local-prefetch.spec.ts.
let savedPrefetch: string | undefined;
beforeAll(() => {
  savedPrefetch = process.env.LOCAL_VOICE_PREFETCH_SEARCH;
  process.env.LOCAL_VOICE_PREFETCH_SEARCH = '0';
});
afterAll(() => {
  if (savedPrefetch === undefined) delete process.env.LOCAL_VOICE_PREFETCH_SEARCH;
  else process.env.LOCAL_VOICE_PREFETCH_SEARCH = savedPrefetch;
});

const call = (name: string, args: object): LlmEvent => ({
  type: 'tool_calls',
  calls: [{ id: `c${Math.random()}`, type: 'function', function: { name, arguments: JSON.stringify(args) } } as ToolCall],
});

/** A session with a scripted model (`reply` decides from the history) and a recording tool runner. */
async function session(
  reply: (messages: ChatMessage[]) => LlmEvent[],
  runTool: (name: string, args: Record<string, any>) => any = () => ({ ok: true }),
) {
  let stt: any = null;
  const tools: Array<{ name: string; args: Record<string, any> }> = [];
  const logs: string[] = [];
  let modelCalls = 0;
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
      llm: async function* (messages) {
        modelCalls++;
        for (const e of reply(messages)) yield e;
      },
      tools: [],
      runTool: async (name, args) => {
        tools.push({ name, args });
        return runTool(name, args);
      },
      log: (e) => logs.push(e),
    },
    // A caller whose name is on file: these tests are about the guards, not about asking a new caller's name
    // (for a new caller, a generic "anything else?" is swapped for the name question, 1 Dec 2026).
    { systemPrompt: 'test', opening: 'Hello.', personal: [], nameOnFile: true },
  );
  await s.start();
  await new Promise((r) => setTimeout(r, 300));
  const heardBy = () => stt;
  const say = async (line: string) => {
    stt.onFinal(line, true);
    await new Promise((r) => setTimeout(r, 60));
    const until = Date.now() + 5_000;
    while (Date.now() < until && s.busy) await new Promise((r) => setTimeout(r, 20));
  };
  return { s, say, stt: heardBy, tools, logs, messages: () => (s as any).messages as ChatMessage[], modelCalls: () => modelCalls };
}

const last = (m: ChatMessage[]) => m[m.length - 1];
const lastUser = (m: ChatMessage[]) => String([...m].reverse().find((x) => x.role === 'user')?.content ?? '');

describe('helpers', () => {
  it('hears the digits a sentence says, written or in words (English, Hausa, and Pidgin)', () => {
    expect(digitsSpoken('Shall we call you on 0 8 0 3, one two three, four five zero zero?')).toBe('08031234500');
    expect(digitsSpoken('Lambar ita ce sifili takwas sifili uku, ɗaya biyu uku, huɗu biyar shida bakwai?')).toBe('08031234567');
    expect(digitsSpoken('sifiri takwas sifili tara, daya biyu uku, hudu biyar shida tara')).toBe('08091234569');
    expect(digitsSpoken('How may I help you today?')).toBe('');
  });

  it('recognises Hausa and Pidgin refusals and allows Hausa and Pidgin confirmations', () => {
    for (const no of [
      'No, that is wrong.',
      "A'a, babu komai.",
      'A’a, ba wannan ba.',
      'Ba haka ba, Gyel B ne.',
      'Ba daidai ba.',
      'Babu.',
      'No be so, na Bukuru.',
      'E no correct.',
      'Na lie.',
    ]) {
      expect(isCallerRefusal(no)).toBe(true);
      expect(unconfirmedReport('create-ticket', { summaryConfirmed: true }, no)).toMatchObject({ ok: false });
    }
    for (const yes of ['Yes, that is right.', 'Eh, haka ne.', 'I, daidai ne.', 'Gaskiya ne.', 'Na so, e correct.']) {
      expect(isCallerRefusal(yes)).toBe(false);
      expect(unconfirmedReport('create-ticket', { summaryConfirmed: true }, yes)).toBeNull();
    }
    // Ongoing emergencies are never held back even if the caller starts with Hausa "A'a".
    expect(unconfirmedReport('create-ticket', { summaryConfirmed: true, isOngoing: true }, "A'a, har yanzu suna harbi")).toBeNull();
  });

  it('enforces number and location read-backs in Hausa and Pidgin too', () => {
    const hausaReadBack = 'Za mu kira ka a sifili takwas sifili uku, daya biyu uku, hudu biyar sifili sifili. Haka ne?';
    expect(readBackGuard('request-callback', { numberConfirmed: true }, hausaReadBack, 'Eh, haka ne.').note).toBeUndefined();
    expect(readBackGuard('request-callback', { numberConfirmed: true }, hausaReadBack, "A'a, ba wannan ba.").args.numberConfirmed).toBe(false);
    expect(readBackGuard('request-callback', { numberConfirmed: true }, 'Za mu kira ka a lambar ka?', 'Eh.').args.numberConfirmed).toBe(false);
    expect(
      readBackGuard(
        'update-caller-profile',
        { community: 'Rantya', ward: 'Rantya', lga: 'Jos North', locationConfirmed: true },
        'Kana Rantya, gundumar Rantya, Jos North. Daidai ne?',
        'Ba haka ba, Gyel B ne.',
      ).args.locationConfirmed,
    ).toBeUndefined();
    expect(stillSpelling('sifili takwas sifili uku', 'Don Allah faɗi lambar wayar da za mu kira ka.')).toBe(true);
  });

  it("finds the agent's words the caller just answered", () => {
    const m: ChatMessage[] = [
      { role: 'system', content: 's' },
      { role: 'assistant', content: 'Is it 0 8 0 3 1 2 3 4 5 6 7?' },
      { role: 'user', content: 'Yes.' },
      { role: 'assistant', content: null, tool_calls: [] },
    ];
    expect(agentWordsBeforeCaller(m)).toBe('Is it 0 8 0 3 1 2 3 4 5 6 7?');
    expect(agentWordsBeforeCaller([{ role: 'user', content: 'Hi' }])).toBe('');
  });

  it('a callback is booked only after the number was read back and not refused', () => {
    expect(readBackGuard('request-callback', { numberConfirmed: true }, 'Shall we call you on your number?', 'Yes').args.numberConfirmed).toBe(false);
    expect(readBackGuard('request-callback', { numberConfirmed: true }, 'Is it 0 8 0 3 1 2 3 4 5 0 0?', 'Yes, that is right.').note).toBeUndefined();
    expect(readBackGuard('request-callback', { numberConfirmed: true }, 'Is it 0 8 0 3 1 2 3 4 5 0 0?', 'No, it is another one.').args.numberConfirmed).toBe(false);
    expect(readBackGuard('request-callback', { numberConfirmed: false }, '', 'Yes').note).toBeUndefined(); // asking for the number is the first step
  });

  it("a hidden-number caller's number is saved only once they heard it read back; the rest of the save goes ahead", () => {
    const held = readBackGuard('update-caller-profile', { lga: 'Jos South', alternativePhone: '08031234567', alternativePhoneConfirmed: true }, 'Could you give me a number?', 'It is 0803 123 4567.');
    expect(held.args).toEqual({ lga: 'Jos South' });
    expect(held.note).toMatch(/NOT saved.*0 8 0 3 1 2 3 4 5 6 7/);
    const kept = readBackGuard('update-caller-profile', { alternativePhone: '08031234567', alternativePhoneConfirmed: true }, 'Let me read that back: 0803 123 4567. Is that correct?', 'Yes, that is correct.');
    expect(kept.args.alternativePhoneConfirmed).toBe(true);
  });

  it('a location is marked confirmed only after it was read back and not refused (both cheaper models saved it with the read-back)', () => {
    const loc = { community: 'Rantya', ward: 'Rantya', lga: 'Jos North', locationConfirmed: true };
    const early = readBackGuard('update-caller-profile', loc, 'Are you still calling from Kabong, Jos South?', "No. I'm now calling from Rantya, Rantya ward, still in Jos North.");
    expect(early.args).toEqual({ community: 'Rantya', ward: 'Rantya', lga: 'Jos North' }); // the flag goes; the tool then asks for the read-back
    expect(early.note).toMatch(/NOT marked confirmed/);
    const readBack = readBackGuard('update-caller-profile', loc, 'So you are now in Rantya, Rantya ward, Jos North. Is that correct?', "Yes, that's correct.");
    expect(readBack.args).toEqual(loc);
    expect(readBack.note).toBeUndefined();
    expect(readBackGuard('update-caller-profile', loc, 'So you are in Rantya, Rantya ward, Jos North?', 'No, Gyel B.').args.locationConfirmed).toBeUndefined();
  });

  it('a number is never saved unconfirmed, and never one the caller did not hear', () => {
    const g = readBackGuard('update-caller-profile', { lga: 'Jos South', alternativePhone: '08012345678' }, 'Which LGA?', 'Jos South.');
    expect(g.args).toEqual({ lga: 'Jos South' });
    expect(g.note).toMatch(/NOT saved.*0 8 0 1 2 3 4 5 6 7 8/);
  });

  it('a knowledge answer comes with how to speak it: three at a time, or no answer and a callback offer', () => {
    expect(knowledgeGuidance({ ok: true, speak: 'Five events…', data: { found: true } })).toMatch(/more than three.*first three.*whether to continue/);
    // The owner's rule of 29 Nov 2026: the index only; nothing found -> say so and offer the callback, in the same reply.
    expect(knowledgeGuidance({ ok: true, speak: 'Five events…', data: { found: true } })).toMatch(/Answer ONLY from this result; add nothing from your own knowledge/);
    expect(knowledgeGuidance({ ok: true, speak: 'The Commissioner for Health…', data: { found: true } })).toMatch(/different office or topic, do NOT read it aloud — say plainly/);
    expect(knowledgeGuidance({ ok: true, speak: 'The Commissioner for Health…', data: { found: true } }, { prefetched: true })).toMatch(/different office or topic, do NOT read it aloud — call search-knowledge with your own clear English query/);
    const none = knowledgeGuidance({ ok: true, speak: '', data: { found: false } });
    expect(none).toMatch(/Do NOT answer from your own knowledge/);
    expect(none).toMatch(/you do not have that information and, in the SAME reply, offer to book a desk-officer callback/);
    expect(none).not.toMatch(/confident|general information/);
  });

  it('knows a sentence that says who holds an office, in English, Hausa and Pidgin, and not one that only mentions an office', () => {
    for (const t of [
      'The Commissioner for Health in Plateau State is Dr. Nicholas Ba\'amlong.',
      'The Commissioner for Agriculture in Plateau State is Hon. Peter Nyam Gai.',
      'Rt. Hon. Joyce Lohya Ramnap, M N I, is the Commissioner for Information and Communication.',
      'The Commissioner for Information and Communication na Rt. Hon. Joyce Lohya Ramnap, M N I.',
      'Kwamishiniyar Yada Labarai da Sadarwa ta Jihar Filato ita ce Rt. Hon. Joyce Lohya Ramnap, M N I.',
      'The Governor of Plateau State is Barr. Caleb Mutfwang.',
      'The Permanent Secretary is Mrs Jane Dung.',
    ]) expect({ t, office: isOfficeClaim(t) }).toEqual({ t, office: true });
    for (const t of [
      'Your report will be directed to the appropriate government office.',
      'Who is the Commissioner for Health?',
      'I do not have the name of the Commissioner for Agriculture. Would you like a desk officer to call you back?',
      'The Ministry of Health is in charge of hospitals.',
      'Thank you for calling the Plateau State Government Citizen Contact Centre.',
      'The Governor\'s greeting is played at the start of the call.',
    ]) expect({ t, office: isOfficeClaim(t) }).toEqual({ t, office: false });
  });

  it('an office-holder named without searching is never heard: the model is told to search, and answers from the result', async () => {
    const { s, say, tools, logs, messages } = await session((m) => {
      const last = m[m.length - 1];
      if (last.role === 'tool') return [{ type: 'text', delta: 'The Commissioner for Health is Dr. Nicholas Ba\'amlong. Anything else?' }];
      if (last.role === 'user' && /Note from the system.*without searching/.test(String(last.content))) return [call('search-knowledge', { query: 'Commissioner for Health' })];
      if (last.role === 'user' && /Commissioner for Health/.test(String(last.content))) return [{ type: 'text', delta: 'The Commissioner for Health is Dr. Someone Frommemory. Anything else?' }];
      return [{ type: 'text', delta: 'How may I help?' }];
    }, (name) => (name === 'search-knowledge' ? { ok: true, speak: "The Commissioner for Health is Dr. Nicholas Ba'amlong.", data: { found: true } } : { ok: true }));
    await say('Who is the Commissioner for Health?');
    const heard = s.transcript.filter((t: any) => t.role === 'agent').map((t: any) => t.message).join(' | ');
    expect(heard).not.toMatch(/Frommemory/);
    expect(heard).toMatch(/Nicholas Ba'amlong/);
    expect(tools.map((t) => t.name)).toContain('search-knowledge');
    expect(logs).toContain('voice_local_unsearched_office');
    expect(messages().some((m) => m.role === 'user' && m.content === UNSEARCHED_OFFICE_NOTE)).toBe(true);
    await s.finish('completed');
  });

  it('a name said in the same reply as the search waits for the result; a name from the result is spoken at once', async () => {
    const { s, say, logs } = await session((m) => {
      const last = m[m.length - 1];
      if (last.role === 'tool') return [{ type: 'text', delta: 'The Commissioner for Information is Rt. Hon. Joyce Lohya Ramnap.' }];
      return [{ type: 'text', delta: 'The Commissioner for Information is Hon. Guess Work. ' }, call('search-knowledge', { query: 'Commissioner for Information' })];
    }, (name) => (name === 'search-knowledge' ? { ok: true, speak: 'The Commissioner for Information is Rt. Hon. Joyce Lohya Ramnap.', data: { found: true } } : { ok: true }));
    await say('Who is the Commissioner for Information?');
    const heard = s.transcript.filter((t: any) => t.role === 'agent').map((t: any) => t.message).join(' | ');
    expect(heard).not.toMatch(/Guess Work/);
    expect(heard).toMatch(/Joyce Lohya Ramnap/);
    expect(logs.filter((l) => l === 'voice_local_unsearched_office')).toHaveLength(1);
    await s.finish('completed');
  });

  it('a search whose arguments could not be read does not count as a search: a name said after it is still held', async () => {
    let searches = 0;
    const { s, say, logs } = await session((m) => {
      const last = m[m.length - 1];
      if (last.role === 'tool' && searches === 0) return [{ type: 'text', delta: 'The Commissioner for Health is Dr. Someone Frommemory. Anything else?' }];
      if (last.role === 'tool') return [{ type: 'text', delta: "The Commissioner for Health is Dr. Nicholas Ba'amlong. Anything else?" }];
      if (last.role === 'user' && /Note from the system.*without searching/.test(String(last.content))) return [call('search-knowledge', { query: 'Commissioner for Health' })];
      // Gemini streamed arguments that are not JSON (29 Nov 2026): the tool never runs.
      return [{ type: 'tool_calls', calls: [{ id: 'bad1', type: 'function', function: { name: 'search-knowledge', arguments: '{"query": "Commiss' } } as ToolCall] }];
    }, (name) => {
      if (name === 'search-knowledge') searches++;
      return name === 'search-knowledge' ? { ok: true, speak: "The Commissioner for Health is Dr. Nicholas Ba'amlong.", data: { found: true } } : { ok: true };
    });
    await say('Who is the Commissioner for Health?');
    const heard = s.transcript.filter((t: any) => t.role === 'agent').map((t: any) => t.message).join(' | ');
    expect(heard).not.toMatch(/Frommemory/);
    expect(heard).toMatch(/Nicholas Ba'amlong/);
    expect(searches).toBe(1);
    expect(logs).toContain('voice_local_unsearched_office');
    await s.finish('completed');
  });

  it('after a search, a sentence adding facts the result does not have is never heard (30 Nov 2026, all languages)', () => {
    const result = JSON.stringify({ ok: true, speak: 'The Commissioner for Information and Communication is Rt. Hon. Joyce Lohya Ramnap, M N I.', data: { found: true } });
    const earlier = 'Who is the Commissioner for Information? How may I help you today?';
    // Added from memory on the 30 Nov deploy check, in English and Pidgin: held.
    expect(unbackedFacts('She also oversees Tourism, Culture and Hospitality.', result, earlier)).toEqual(['tourism', 'culture', 'hospitality']);
    expect(unbackedFacts('She dey also oversee the Ministry of Tourism, Culture and Hospitality.', result, earlier)).toEqual(['ministry', 'tourism', 'culture', 'hospitality']);
    expect(unbackedFacts('She was appointed in 2019.', result, earlier)).toEqual(['2019']);
    // The answer itself, in English and as a Hausa rendering that names the same person: spoken.
    for (const ok of [
      'The Commissioner for Information and Communication is Rt. Hon. Joyce Lohya Ramnap, M N I.',
      'Kwamishiniyar Yaɗa Labarai da Sadarwa ta Jihar-Filato ita ce Rt. Hon. Joyce Lohya Ramnap, M N I.',
      'For the latest updates, you can also visit the official Plateau State Government website at plateaustate.gov.ng.',
      'Is there anything else I can assist you with today, or may I go ahead and end the call?',
      'Anything else I fit assist you with today, abi make I end the call?',
    ]) expect({ ok, held: unbackedFacts(ok, result, earlier) }).toEqual({ ok, held: null });
    // What the caller said earlier in the call is known.
    expect(unbackedFacts('Your report about Rantya has been noted.', result, 'I live in Rantya.')).toBeNull();
  });

  it('a word that opens a new sentence inside one spoken piece is not a name (deploy test call, 14 Dec 2026)', () => {
    // Short sentences are spoken together, so "…in Bukuru. Could you…" reaches the guard as one piece, and the
    // capitalised "Could" was held as an unbacked fact; the line spoke its own name question in its place.
    const result = JSON.stringify({ ok: true, speak: 'Kugiya Market is in Bukuru, Jos South.', data: { found: true } });
    const earlier = 'Where is Kugiya Market?';
    for (const ok of [
      'Yes, that is right. Could you please tell me your full name?',
      'I am glad to help! May I have your name?',
      'That is all on it. What else can I help you with?',
    ]) expect({ ok, held: unbackedFacts(ok, result, earlier) }).toEqual({ ok, held: null });
    // A name later in the new sentence is still checked, and so is a name after a title's full stop.
    expect(unbackedFacts('Yes, that is right. Contact Madaki Gyang there.', result, earlier)).toEqual(['madaki', 'gyang']);
    expect(unbackedFacts('It is managed by Dr. Gyang.', result, earlier)).toEqual(['gyang']);
  });

  it('the session: an added fact after the search is not heard; an answer made only of added facts is asked again from the result', async () => {
    const result = { ok: true, speak: "The Commissioner for Health is Dr. Nicholas Ba'amlong.", data: { found: true } };
    let rounds = 0;
    const { s, say, logs, messages } = await session((m) => {
      const last = m[m.length - 1];
      if (last.role === 'tool') {
        rounds++;
        return [{ type: 'text', delta: "The Commissioner for Health is Dr. Nicholas Ba'amlong. He also chairs the Plateau Hospitals Board. Anything else?" }];
      }
      if (last.role === 'user' && /Note from the system/.test(String(last.content))) return [{ type: 'text', delta: "Dr. Nicholas Ba'amlong is the Commissioner for Health." }];
      return [call('search-knowledge', { query: 'Commissioner for Health' })];
    }, (name) => (name === 'search-knowledge' ? result : { ok: true }));
    await say('Who is the Commissioner for Health?');
    const heard = s.transcript.filter((t: any) => t.role === 'agent').map((t: any) => t.message).join(' | ');
    expect(heard).toMatch(/Nicholas Ba'amlong\. Anything else\?/);
    expect(heard).not.toMatch(/Hospitals Board/);
    expect(logs).toContain('voice_local_unbacked_fact');
    expect(messages().some((m) => m.role === 'user' && m.content === UNBACKED_FACT_NOTE)).toBe(false);
    await s.finish('completed');

    const t = await session((m) => {
      const last = m[m.length - 1];
      if (last.role === 'tool') return [{ type: 'text', delta: 'He also chairs the Plateau Hospitals Board.' }];
      if (last.role === 'user' && String(last.content) === UNBACKED_FACT_NOTE) return [{ type: 'text', delta: "The Commissioner for Health is Dr. Nicholas Ba'amlong." }];
      return [call('search-knowledge', { query: 'Commissioner for Health' })];
    }, (name) => (name === 'search-knowledge' ? result : { ok: true }));
    await t.say('Who is the Commissioner for Health?');
    const heard2 = t.s.transcript.filter((x: any) => x.role === 'agent').map((x: any) => x.message).join(' | ');
    expect(heard2).not.toMatch(/Hospitals Board/);
    expect(heard2).toMatch(/Nicholas Ba'amlong/);
    expect(t.messages().some((m) => m.role === 'user' && m.content === UNBACKED_FACT_NOTE)).toBe(true);
    await t.s.finish('completed');
    expect(rounds).toBe(1);
  });

  // 19 Dec 2026, call 73e4d654: the first part of a sentence, cut at its comma to speak sooner, was held (facts not in
  // the search result) and the rest was spoken alone: the caller heard "including in Barkin Ladi." out of nowhere.
  it('when the first part of a sentence is held, the rest of that sentence is not heard either', async () => {
    const result = { ok: true, speak: 'Operation Rainbow coordinates community patrols.', data: { found: true } };
    const { s, say } = await session((m) => {
      const last = m[m.length - 1];
      if (last.role === 'tool') {
        return [{ type: 'text', delta: 'The state deployed 600 officers under Operation Rainbow last year, including in Barkin Ladi. Operation Rainbow coordinates community patrols.' }];
      }
      if (last.role === 'user' && /Note from the system/.test(String(last.content))) return [{ type: 'text', delta: 'Operation Rainbow coordinates community patrols.' }];
      return [call('search-knowledge', { query: 'security' })];
    }, (name) => (name === 'search-knowledge' ? result : { ok: true }));
    await say('What has the government done about security in Barkin Ladi?');
    const heard = s.transcript.filter((t: any) => t.role === 'agent').map((t: any) => t.message).join(' | ');
    expect(heard).not.toMatch(/including in Barkin Ladi/);
    expect(heard).not.toMatch(/600/);
    expect(heard).toMatch(/Operation Rainbow coordinates community patrols/);
    await s.finish('completed');
  });

  // 19 Dec 2026, 11:53 UTC call: "Please, go ahead with your question. Is there anything else I can assist you with today?"
  it('no "anything else?" after inviting a question, or after a question already asked in the same reply', async () => {
    const one = await session(() => [{ type: 'text', delta: 'Please, go ahead with your question. Is there anything else I can assist you with today?' }]);
    await one.say('I just want to ask a few questions. May I proceed?');
    const heard = one.s.transcript.filter((t: any) => t.role === 'agent').map((t: any) => t.message).join(' | ');
    expect(heard).toMatch(/go ahead with your question\./);
    expect(heard).not.toMatch(/anything else/);
    expect(one.logs).toContain('voice_local_extra_closing_dropped');
    await one.s.finish('completed');

    const two = await session(() => [{ type: 'text', delta: 'Would you like me to book a callback from a desk officer? Is there anything else I can help with?' }]);
    await two.say('Nobody has fixed the road.');
    const heard2 = two.s.transcript.filter((t: any) => t.role === 'agent').map((t: any) => t.message).join(' | ');
    expect(heard2).toMatch(/book a callback/);
    expect(heard2).not.toMatch(/anything else/);
    await two.s.finish('completed');

    const three = await session(() => [{ type: 'text', delta: 'The office is at Liberty Boulevard in Jos. Is there anything else I can assist you with today?' }]);
    await three.say('Where is the office?');
    expect(three.s.transcript.filter((t: any) => t.role === 'agent').map((t: any) => t.message).join(' | ')).toMatch(/anything else/);
    await three.s.finish('completed');
  });

  // Owner, 19 Dec 2026: "Is there anything else I can assist you with today?" after every answer sounded repeated.
  it('the "anything else" line rotates: never the same twice in a row, every wording pre-recorded', () => {
    const said: string[] = [];
    for (let i = 0; i < 9; i++) {
      const l = nextMoreLine('en', said);
      if (said.length) expect(l).not.toBe(said[said.length - 1]);
      said.push(l);
    }
    expect(new Set(said.slice(0, 4))).toEqual(new Set(MORE_LINES.en));
    expect(nextMoreLine('pcm', [MORE_LINES.pcm[0]])).toBe(MORE_LINES.pcm[1]);
    expect(nextMoreLine('ha', [MORE_LINES.ha[0]])).toBe(MORE_LINES.ha[0]);
    const clips = assistantStaticLines({ name: 'Plateau State Government', slug: 'plateau-state', welcomeMessage: null } as any);
    for (const l of [...MORE_LINES.en, ...MORE_LINES.pcm]) expect(clips).toContain(l);
    expect(hausaStaticLines().length).toBeGreaterThan(0);
  });

  it('sameClosingAsBefore: the first part of the closing question, against the last reply', () => {
    const prev: ChatMessage[] = [{ role: 'assistant', content: 'Its office is in Jos. Is there anything else I can assist you with today?' }];
    expect(sameClosingAsBefore('Is there anything else I can assist you with today, or may I go ahead and end the call?', prev, [])).toBe(true);
    expect(sameClosingAsBefore('Do you have any other question for me?', prev, [])).toBe(false);
    expect(sameClosingAsBefore('Is there anything else I can assist you with today?', [{ role: 'assistant', content: 'Its office is in Jos.' }], [])).toBe(false);
  });

  it('the model asking the same closing question as its last reply is heard in another wording', async () => {
    const t = await session(() => [{ type: 'text', delta: 'The office is on Liberty Boulevard in Jos. Is there anything else I can assist you with today?' }]);
    await t.say('Where is the office?');
    await t.say('And what time does it open?');
    const agent = t.s.transcript.filter((x: any) => x.role === 'agent').map((x: any) => x.message);
    const last2 = agent.slice(-2);
    expect(last2[0]).toMatch(/anything else I can assist you with today\?$/);
    expect(last2[1]).not.toMatch(/anything else I can assist you with today/);
    expect(MORE_LINES.en.some((l) => last2[1].endsWith(l))).toBe(true);
    expect(t.logs).toContain('voice_local_closing_varied');
    await t.s.finish('completed');
  });

  it('an answer held back in full never leaves an empty message in the history: OpenAI refuses it and the caller goes to the backup line (2 Dec 2026)', async () => {
    // The replay gate's baseline on 2 Dec 2026 (call 5046b837, 2 of 3 runs): "Invalid value for 'content': expected a
    // string, got null" at messages[9]. Every sentence of a reply was held (an added fact), no tool was called, and the
    // reply was still kept as { role: 'assistant', content: null }, which OpenAI rejects with HTTP 400.
    const result = { ok: true, speak: "The Commissioner for Health is Dr. Nicholas Ba'amlong.", data: { found: true } };
    const invalid: string[] = [];
    const t = await session((m) => {
      // What OpenAI checks: every message has string content, except an assistant message that calls tools.
      m.forEach((x: any, i) => {
        const ok = typeof x.content === 'string' || (x.role === 'assistant' && x.tool_calls?.length);
        if (!ok) invalid.push(`messages[${i}] ${x.role} content=${JSON.stringify(x.content)}`);
      });
      const last = m[m.length - 1];
      if (last.role === 'tool') return [{ type: 'text', delta: 'He also chairs the Plateau Hospitals Board.' }];
      if (last.role === 'user' && String(last.content) === UNBACKED_FACT_NOTE) return [{ type: 'text', delta: "The Commissioner for Health is Dr. Nicholas Ba'amlong." }];
      return [call('search-knowledge', { query: 'Commissioner for Health' })];
    }, (name) => (name === 'search-knowledge' ? result : { ok: true }));
    await t.say('Who is the Commissioner for Health?');
    expect(invalid).toEqual([]);
    expect(t.messages().filter((x: any) => x.role === 'assistant' && x.content == null && !x.tool_calls?.length)).toEqual([]);
    expect(t.s.transcript.filter((x: any) => x.role === 'agent').map((x: any) => x.message).join(' | ')).toMatch(/Nicholas Ba'amlong/);
    await t.s.finish('completed');
  });

  it('what is sent to OpenAI never holds an assistant message with neither words nor tool calls, whatever the history holds', async () => {
    const saved = { key: process.env.OPENAI_API_KEY, model: process.env.LOCAL_VOICE_LLM_MODEL };
    process.env.OPENAI_API_KEY = 'sk-test';
    process.env.LOCAL_VOICE_LLM_MODEL = 'gpt-4.1';
    let sent: any = null;
    const fetchImpl = (async (_url: string, init: any) => {
      sent = JSON.parse(init.body);
      return new Response('data: [DONE]\n\n', { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
    }) as any;
    const history: ChatMessage[] = [
      { role: 'system', content: 'test' },
      { role: 'user', content: 'Who is the Commissioner?' },
      { role: 'assistant', content: null },
      { role: 'assistant', content: '   ' },
      { role: 'assistant', content: null, tool_calls: [{ id: 'a', type: 'function', function: { name: 'search-knowledge', arguments: '{}' } }] },
      { role: 'tool', tool_call_id: 'a', content: '{}' },
      { role: 'user', content: 'Note' },
    ];
    try {
      for await (const _ of streamChat(history, [], new AbortController().signal, fetchImpl)) void _;
    } finally {
      process.env.OPENAI_API_KEY = saved.key;
      if (saved.model === undefined) delete process.env.LOCAL_VOICE_LLM_MODEL;
      else process.env.LOCAL_VOICE_LLM_MODEL = saved.model;
    }
    expect(sent.messages.map((m: any) => m.role)).toEqual(['system', 'user', 'assistant', 'tool', 'user']);
    expect(sent.messages[2].tool_calls).toHaveLength(1);
  });

  it('an answer named before the search holds the rest of that response, so nothing is said before the answer (30 Nov 2026)', async () => {
    const { s, say, logs } = await session((m) => {
      const last = m[m.length - 1];
      if (last.role === 'tool') return [{ type: 'text', delta: 'The Commissioner for Information and Communication is Rt. Hon. Joyce Lohya Ramnap. Is there anything else?' }];
      // What the deploy check showed: the answer, an addition and the closing question, all with the search call.
      return [
        { type: 'text', delta: 'The Commissioner for Information and Communication is Rt. Hon. Joyce Lohya Ramnap. She also oversees Tourism, Culture and Hospitality. Is there anything else I can help you with?' },
        call('search-knowledge', { query: 'Commissioner for Information' }),
      ];
    }, (name) => (name === 'search-knowledge' ? { ok: true, speak: 'The Commissioner for Information and Communication is Rt. Hon. Joyce Lohya Ramnap.', data: { found: true } } : { ok: true }));
    await say('Who is the Commissioner for Information?');
    const heard = s.transcript.filter((t: any) => t.role === 'agent').map((t: any) => t.message).filter(Boolean);
    // The first thing heard after the opening is the answer from the result.
    expect(heard[heard.length - 1]).toBe('The Commissioner for Information and Communication is Rt. Hon. Joyce Lohya Ramnap. Is there anything else?');
    expect(heard.join(' | ')).not.toMatch(/Tourism|Is there anything else I can help you with/);
    expect(logs).toContain('voice_local_unsearched_office');
    await s.finish('completed');
  });

  it('a caller may pause 0.8 s before their turn ends, in every language; the server setting still sets it', () => {
    const saved = process.env.LOCAL_VOICE_ENDPOINTING_MS;
    try {
      delete process.env.LOCAL_VOICE_ENDPOINTING_MS;
      expect(ENDPOINTING_MS).toBe(800);
      for (const lang of ['en', 'ha'] as const) expect(new URL(deepgramUrl(lang)).searchParams.get('endpointing')).toBe('800');
      process.env.LOCAL_VOICE_ENDPOINTING_MS = '650';
      expect(endpointingMs()).toBe(650);
      for (const bad of ['', 'abc', '50', '9000']) {
        process.env.LOCAL_VOICE_ENDPOINTING_MS = bad;
        expect(endpointingMs()).toBe(800);
      }
    } finally {
      if (saved === undefined) delete process.env.LOCAL_VOICE_ENDPOINTING_MS;
      else process.env.LOCAL_VOICE_ENDPOINTING_MS = saved;
    }
  });

  it('names the one LGA a caller said, never a guess', () => {
    expect(lgaNamed('Jos South.', PLATEAU_LGAS)).toBe('Jos South');
    expect(lgaNamed("I'm in Bokkos", PLATEAU_LGAS)).toBe('Bokkos');
    expect(lgaNamed('Yes.', PLATEAU_LGAS)).toBeNull();
    expect(lgaNamed('Jos South or Jos North', PLATEAU_LGAS)).toBeNull();
  });
});

describe('the session enforces it', () => {
  it('turns a callback booked without a read-back into the read-back step, then books it after the yes', async () => {
    const t = await session(
      (m) => {
        const l = last(m);
        if (l.role === 'tool') return [{ type: 'text', delta: 'Shall we call you on 0 8 0 3 1 2 3 4 5 0 0? Is that correct?' }];
        const u = lastUser(m);
        if (/callback/.test(u)) return [{ type: 'text', delta: 'Shall we call you on the number you are calling from?' }];
        if (/^Yes please/.test(u)) return [call('request-callback', { reason: 'officer', numberConfirmed: true })];
        if (/^Yes, that is right/.test(u)) return [call('request-callback', { reason: 'officer', numberConfirmed: true })];
        return [{ type: 'text', delta: 'Okay.' }];
      },
      (name, args) => (args.numberConfirmed ? { ok: true, data: { reference: '52719' } } : { ok: false, speak: 'Shall we call you on 0 8 0 3 1 2 3 4 5 0 0?' }),
    );
    await t.say('I want a callback.');
    await t.say('Yes please.');
    await t.say('Yes, that is right.');
    await t.s.finish('completed');
    expect(t.tools.map((c) => c.args.numberConfirmed)).toEqual([false, true]);
    expect(t.logs).toContain('voice_local_readback_required');
    const toolMsg = t.messages().find((x) => x.role === 'tool');
    expect(String((toolMsg as any).content)).toMatch(/Not booked yet/);
  });

  it('tells the model how to speak a knowledge answer', async () => {
    const t = await session(
      (m) => (last(m).role === 'tool' ? [{ type: 'text', delta: 'There are five events. Would you like the first three?' }] : [call('search-knowledge', { query: 'events' })]),
      () => ({ ok: true, speak: 'Five events in December…', data: { found: true } }),
    );
    await t.say('What events are on in December?');
    await t.s.finish('completed');
    const toolMsg = t.messages().find((x) => x.role === 'tool');
    expect(JSON.parse(String((toolMsg as any).content)).howToSpeakIt).toMatch(/first three/);
  });

  it('saves the LGA the caller named when the agent moved on to ward and community without saving it', async () => {
    const t = await session((m) => {
      const u = lastUser(m);
      if (/report/.test(u)) return [{ type: 'text', delta: 'Please, which Local Government Area of Plateau State are you calling from?' }];
      if (/Jos South/.test(u)) return [{ type: 'text', delta: 'Thank you. Could you also tell me your ward and community?' }];
      return [{ type: 'text', delta: 'Okay.' }];
    });
    await t.say('I want to report a broken borehole.');
    await t.say('Jos South.');
    await t.s.finish('completed');
    expect(t.tools).toEqual([{ name: 'update-caller-profile', args: { lga: 'Jos South' } }]);
    expect(t.logs).toContain('voice_local_lga_saved');
  });

  it('does not save an LGA mentioned outside an answer to the LGA question, or one the agent saved itself', async () => {
    const t = await session((m) => {
      const u = lastUser(m);
      if (/Jos South/.test(u)) return [{ type: 'text', delta: 'Which ward is the road in?' }];
      return [{ type: 'text', delta: 'How may I help you today?' }];
    });
    await t.say('Hello.');
    await t.say('The road in Jos South is broken.');
    await t.s.finish('completed');
    expect(t.tools).toEqual([]);
  });

  it('speaks and saves in one trip: no second model request when the reply already asked its question and the save succeeded', async () => {
    const t = await session((m) =>
      last(m).role === 'tool'
        ? [{ type: 'text', delta: 'Thank you.' }]
        : [{ type: 'text', delta: 'Alright, Jos South. Could you also tell me your ward and community?' }, call('update-caller-profile', { lga: 'Jos South' })],
    );
    await t.say('Jos South.');
    await t.s.finish('completed');
    expect(t.modelCalls()).toBe(1);
    expect(t.logs).toContain('voice_local_second_trip_skipped');
  });

  it('still asks the model again when the save failed, so it can put it right', async () => {
    const t = await session(
      (m) =>
        last(m).role === 'tool'
          ? [{ type: 'text', delta: 'Sorry, could you repeat your ward?' }]
          : [{ type: 'text', delta: 'Thank you. Could you also tell me your community?' }, call('update-caller-profile', { ward: 'X' })],
      () => ({ ok: false, message: 'refused' }),
    );
    await t.say('Gyel B ward.');
    await t.s.finish('completed');
    expect(t.modelCalls()).toBe(2);
    expect(t.logs).not.toContain('voice_local_second_trip_skipped');
  });
});

describe('the words written into a save (update-caller-profile say, 20 Dec 2026: 24 of 24 profile-only first requests said nothing)', () => {
  const thenAsked = 'Thank you for confirming that. Where in Plateau State are you calling from?';
  const readBack = 'Just to be sure I have your name right, is it Samuel Wilson?';
  const saidToCaller = (m: ChatMessage[]) => m.filter((x) => x.role === 'assistant').map((x) => String(x.content ?? '')).join(' | ');

  it('speaks them once the save succeeds, keeps them out of the save, and makes no second model request', async () => {
    const t = await session((m) =>
      /My name is/.test(lastUser(m)) ? [{ type: 'text', delta: readBack }] : last(m).role === 'tool' ? [{ type: 'text', delta: 'Where in Plateau State are you calling from?' }] : [call('update-caller-profile', { fullName: 'Samuel Wilson', say: thenAsked })],
    );
    await t.say('My name is Samuel Wilson.');
    const before = t.modelCalls();
    await t.say('Yes, that is correct.');
    await t.s.finish('completed');
    expect(t.tools).toEqual([{ name: 'update-caller-profile', args: { fullName: 'Samuel Wilson' } }]);
    expect(t.modelCalls() - before).toBe(1);
    expect(saidToCaller(t.messages())).toContain(thenAsked);
    expect(t.logs).toEqual(expect.arrayContaining(['voice_local_said_with_save', 'voice_local_second_trip_skipped']));
  });

  it('never speaks them when the save failed: the model is asked again, as before', async () => {
    const t = await session(
      (m) => (last(m).role === 'tool' ? [{ type: 'text', delta: 'Could you spell your name for me, please?' }] : [call('update-caller-profile', { fullName: 'Jos South', say: 'Thank you, Jos South. Where are you calling from?' })]),
      () => ({ ok: false, message: 'a place, not a name' }),
    );
    await t.say('My name is Jos South.');
    await t.s.finish('completed');
    expect(t.modelCalls()).toBe(2);
    expect(saidToCaller(t.messages())).not.toContain('Thank you, Jos South');
    expect(saidToCaller(t.messages())).toContain('Could you spell your name');
    expect(t.logs).not.toContain('voice_local_said_with_save');
  });

  it('does not speak them twice when the model also spoke in the same response', async () => {
    const t = await session((m) =>
      /My name is/.test(lastUser(m))
        ? [{ type: 'text', delta: readBack }]
        : last(m).role === 'tool'
          ? [{ type: 'text', delta: 'Okay.' }]
          : [{ type: 'text', delta: 'Thank you. Where in Plateau State are you calling from?' }, call('update-caller-profile', { fullName: 'Samuel Wilson', say: thenAsked })],
    );
    await t.say('My name is Samuel Wilson.');
    const before = t.modelCalls();
    await t.say('Yes, that is correct.');
    await t.s.finish('completed');
    expect(t.modelCalls() - before).toBe(1);
    expect(saidToCaller(t.messages())).not.toContain(thenAsked);
    expect(t.logs).not.toContain('voice_local_said_with_save');
  });

  it('only for a response that did nothing but save the profile', () => {
    const c = (name: string, args: object) => (call(name, args) as any).calls[0] as ToolCall;
    expect(wordsWithSave([c('update-caller-profile', { lga: 'Mangu', say: ' Thank you. Which community? ' })])).toBe('Thank you. Which community?');
    expect(wordsWithSave([c('update-caller-profile', { lga: 'Mangu', say: 'A?' }), c('update-caller-profile', { ward: 'B', say: 'A?' })])).toBe('A?');
    expect(wordsWithSave([c('update-caller-profile', { lga: 'Mangu', say: 'A?' }), c('search-knowledge', { query: 'x' })])).toBe('');
    expect(wordsWithSave([c('update-caller-profile', { lga: 'Mangu' })])).toBe('');
    expect(wordsWithSave([])).toBe('');
  });

  it('is offered to the model as a required field of the profile save on this line only, and LOCAL_VOICE_SAY_WITH_SAVE=off removes it', () => {
    const profile = () => localToolDefinitions({ contactCentre: true }).find((x) => x.function.name === 'update-caller-profile')!.function.parameters as any;
    expect(profile().properties.say.description).toBe(SAY_WITH_SAVE_DESCRIPTION);
    expect(profile().required).toContain('say');
    expect(localToolDefinitions({ contactCentre: true }).filter((x) => (x.function.parameters as any).properties?.say).map((x) => x.function.name)).toEqual(['update-caller-profile']);
    process.env.LOCAL_VOICE_SAY_WITH_SAVE = 'off';
    try {
      expect(profile().properties.say).toBeUndefined();
      expect(profile().required ?? []).not.toContain('say');
    } finally {
      delete process.env.LOCAL_VOICE_SAY_WITH_SAVE;
    }
  });
});

describe('the script sent per call', () => {
  const org: any = { name: 'Plateau State Government Citizen Contact Centre', slug: 'plateau-state', timezone: 'Africa/Lagos', welcomeMessage: '<governor>x</governor>' };
  const prompt = (status: string) => callSystemPrompt(org, { id: 'x', name: 'Ngozi', gender: 'female' } as any, { sip_callerstatus: status }, new Date('2026-11-28T10:00:00Z'));

  it('carries only the instructions for this kind of caller, and never the rule for calls this line does not place', () => {
    const fresh = prompt('new');
    expect(fresh).toMatch(/NEW OR UNPROFILED CALLER/);
    expect(fresh).not.toMatch(/  - RETURNING CALLER \(status/);
    expect(fresh).not.toMatch(/  - CORRECTIONS: when a returning caller/);
    const back = prompt('returning');
    expect(back).toMatch(/  - RETURNING CALLER \(status/);
    expect(back).toMatch(/  - CORRECTIONS: when a returning caller/);
    expect(back).not.toMatch(/NEW OR UNPROFILED CALLER/);
    const unsure = prompt('unknown');
    for (const rule of [/NEW OR UNPROFILED CALLER/, /  - RETURNING CALLER \(status/, /  - CORRECTIONS:/]) expect(unsure).toMatch(rule);
    for (const p of [fresh, back, unsure]) expect(p).not.toMatch(/WHEN WE CALLED THEM/);
    // Smaller for a known kind of caller; the place-name corrections stay in every one.
    expect(fresh.length).toBeLessThan(unsure.length);
    for (const p of [fresh, back, unsure]) expect(p).toMatch(/Galby/);
    expect(scriptForCaller('a\n- WHEN WE CALLED THEM x\nb', undefined)).toBe('a\nb');
  });

  it('never asks what the caller already said', () => {
    expect(prompt('new')).toMatch(/Never ask a question the caller has already answered in this call/);
  });

  it('asks for the spoken reply in the save itself (its say field), or in the same response when that is switched off', () => {
    expect(prompt('new')).toMatch(/put your spoken reply \(your thanks and your next question\) in its say field/);
    process.env.LOCAL_VOICE_SAY_WITH_SAVE = 'off';
    try {
      expect(prompt('new')).toMatch(/write your spoken reply \(your thanks and your next question\) in the SAME response as the save, never a save on its own/);
    } finally {
      delete process.env.LOCAL_VOICE_SAY_WITH_SAVE;
    }
  });
});

describe('a caller who stops mid-sentence is not cut in on (30 Nov 2026: "the agent still interjects")', () => {
  it('knows a sentence that stops on a word sentences do not end on, in English, Hausa and Pidgin', () => {
    for (const t of [
      'My road is bad because',
      'I am calling about my',
      'There is no water and',
      'I want to know the road projects the governor has done in.',
      'Hanyar mu ta lalace saboda',
      'Ina kira game da',
      'The thing wey',
      'I wan tell you sey',
      'Um, I want to report, uh',
    ]) {
      expect({ t, unfinished: soundsUnfinished(t) }).toEqual({ t, unfinished: true });
    }
    for (const t of ['Jos North.', 'Yes.', 'My road is bad.', 'There is no water in Rantya', 'Hausa', 'Na gode.', 'English please', 'Where is it?', 'I came because of it.']) {
      expect({ t, unfinished: soundsUnfinished(t) }).toEqual({ t, unfinished: false });
    }
  });

  it('the waits are server settings: 1.5 s for the rest of a sentence, 1.5 s without words before a turn ends', () => {
    const saved = { u: process.env.LOCAL_VOICE_UNFINISHED_PATIENCE_MS, e: process.env.LOCAL_VOICE_UTTERANCE_END_MS };
    try {
      delete process.env.LOCAL_VOICE_UNFINISHED_PATIENCE_MS;
      delete process.env.LOCAL_VOICE_UTTERANCE_END_MS;
      expect(unfinishedPatienceMs()).toBe(1_500);
      expect(UTTERANCE_END_MS).toBe(1_500);
      expect(utteranceEndMs()).toBe(1_500);
      expect(new URL(deepgramUrl('en')).searchParams.get('utterance_end_ms')).toBe('1500');
      process.env.LOCAL_VOICE_UNFINISHED_PATIENCE_MS = '0';
      expect(unfinishedPatienceMs()).toBe(0);
      process.env.LOCAL_VOICE_UNFINISHED_PATIENCE_MS = 'nonsense';
      expect(unfinishedPatienceMs()).toBe(1_500);
    } finally {
      if (saved.u === undefined) delete process.env.LOCAL_VOICE_UNFINISHED_PATIENCE_MS;
      else process.env.LOCAL_VOICE_UNFINISHED_PATIENCE_MS = saved.u;
      if (saved.e === undefined) delete process.env.LOCAL_VOICE_UTTERANCE_END_MS;
      else process.env.LOCAL_VOICE_UTTERANCE_END_MS = saved.e;
    }
  });

  const echo = (m: ChatMessage[]) => [{ type: 'text' as const, delta: `You said: ${lastUser(m)}` }];

  it('waits through a pause after "because", and answers the whole sentence once', async () => {
    const t = await session(echo);
    const before = t.modelCalls();
    t.stt().onInterim('my road is bad because');
    t.stt().onFinal('My road is bad because', true);
    await new Promise((r) => setTimeout(r, 900)); // the caller pauses to think
    expect(t.modelCalls()).toBe(before); // not answered yet
    t.stt().onInterim('of the rain');
    t.stt().onFinal('of the rain.', true); // finished: answered at once
    await new Promise((r) => setTimeout(r, 300));
    expect(t.modelCalls()).toBe(before + 1);
    expect(lastUser(t.messages())).toBe('My road is bad because of the rain.');
    expect(t.s.hearing.bargeIns).toBe(0);
    await t.s.finish('completed');
  });

  it('a finished sentence is answered without any extra wait', async () => {
    const t = await session(echo);
    const before = t.modelCalls();
    const at = Date.now();
    t.stt().onFinal('My road is bad.', true);
    while (Date.now() - at < 1_000 && t.modelCalls() === before) await new Promise((r) => setTimeout(r, 10));
    expect(t.modelCalls()).toBe(before + 1);
    expect(Date.now() - at).toBeLessThan(500);
    await t.s.finish('completed');
  });

  it('a caller who never finishes the sentence is answered after the wait, not left in silence', async () => {
    const t = await session(echo);
    const before = t.modelCalls();
    const at = Date.now();
    t.stt().onFinal('I am calling about my', true);
    while (Date.now() - at < 4_000 && t.modelCalls() === before) await new Promise((r) => setTimeout(r, 20));
    expect(t.modelCalls()).toBe(before + 1);
    expect(Date.now() - at).toBeGreaterThanOrEqual(1_300);
    expect(t.logs).toContain('voice_local_unfinished_wait');
    await t.s.finish('completed');
  });
});

describe('spelling patience: a number read out in groups is one answer', () => {
  it('knows when the caller is part-way through a number or a spelling', () => {
    const asked = 'Could you please give me a telephone number we can reach you on?';
    expect(stillSpelling('It is 0803 123', asked)).toBe(true);
    expect(stillSpelling('zero eight zero three', asked)).toBe(true);
    expect(stillSpelling('It is 0803 123 4567', asked)).toBe(false); // a whole number
    expect(stillSpelling('Yes, use that one.', asked)).toBe(false); // words, not a number
    expect(stillSpelling('R A N', 'Could you spell your community for me?')).toBe(true);
    expect(stillSpelling('0803 123', 'How may I help you today?')).toBe(false); // not asked for one
  });

  it('reads LOCAL_VOICE_SPELLING_PATIENCE_MS, 0 to switch it off', () => {
    const saved = process.env.LOCAL_VOICE_SPELLING_PATIENCE_MS;
    try {
      delete process.env.LOCAL_VOICE_SPELLING_PATIENCE_MS;
      expect(spellingPatienceMs()).toBe(2_000);
      process.env.LOCAL_VOICE_SPELLING_PATIENCE_MS = '0';
      expect(spellingPatienceMs()).toBe(0);
      process.env.LOCAL_VOICE_SPELLING_PATIENCE_MS = '9000';
      expect(spellingPatienceMs()).toBe(2_000);
    } finally {
      if (saved === undefined) delete process.env.LOCAL_VOICE_SPELLING_PATIENCE_MS;
      else process.env.LOCAL_VOICE_SPELLING_PATIENCE_MS = saved;
    }
  });

  const asksForNumber = (m: ChatMessage[]) => {
    const u = lastUser(m);
    if (/report/.test(u)) return [{ type: 'text' as const, delta: 'Could you please give me a telephone number we can reach you on?' }];
    return [{ type: 'text' as const, delta: 'Thank you. Let me read that back.' }];
  };

  it('waits through a pause between groups, and answers the whole number', async () => {
    const t = await session(asksForNumber);
    await t.say('I want to report a broken road.');
    const before = t.modelCalls();
    t.stt().onInterim('it is 0803 123');
    t.stt().onFinal('It is 0803 123', true);
    await new Promise((r) => setTimeout(r, 800)); // the caller pauses mid-number
    expect(t.modelCalls()).toBe(before); // not taken as the end
    t.stt().onInterim('4567');
    t.stt().onFinal('4567.', true); // now a whole number: answered at once
    await new Promise((r) => setTimeout(r, 300));
    expect(t.modelCalls()).toBe(before + 1);
    expect(lastUser(t.messages())).toBe('It is 0803 123 4567.');
    await t.s.finish('completed');
  });

  it('a part-number the caller stops at is answered after the patience wait, not lost', async () => {
    const t = await session(asksForNumber);
    await t.say('I want to report a broken road.');
    const before = t.modelCalls();
    const at = Date.now();
    t.stt().onFinal('It is 0803 123', true);
    while (Date.now() - at < 4_000 && t.modelCalls() === before) await new Promise((r) => setTimeout(r, 20));
    expect(t.modelCalls()).toBe(before + 1);
    expect(Date.now() - at).toBeGreaterThanOrEqual(1_800);
    expect(t.logs).toContain('voice_local_spelling_patience');
    await t.s.finish('completed');
  });

  it('the wait restarts when the caller carries on: two seconds after their LAST group, not their first', async () => {
    const t = await session(asksForNumber);
    await t.say('I want to report a broken road.');
    const before = t.modelCalls();
    const at = Date.now();
    t.stt().onFinal('0803', true);
    await new Promise((r) => setTimeout(r, 1_500));
    // More words, with no end-of-turn signal from recognition yet: the wait must still restart.
    t.stt().onInterim('123');
    t.stt().onFinal('123', false);
    while (Date.now() - at < 6_000 && t.modelCalls() === before) await new Promise((r) => setTimeout(r, 20));
    expect(Date.now() - at).toBeGreaterThanOrEqual(3_300);
    expect(lastUser(t.messages())).toBe('0803 123');
    await t.s.finish('completed');
  });

  it('no patience when no number was asked for: the turn ends as usual', async () => {
    const t = await session((m) => [{ type: 'text', delta: /report/.test(lastUser(m)) ? 'How may I help you today?' : 'Okay.' }]);
    await t.say('I want to report a broken road.');
    const before = t.modelCalls();
    t.stt().onFinal('0803 123', true);
    await new Promise((r) => setTimeout(r, 300));
    expect(t.modelCalls()).toBe(before + 1);
    await t.s.finish('completed');
  });
});

describe('pronunciation review: the old dictionary, heard in the line\'s own voice', () => {
  it('lists every dictionary word and the known trouble words, without those already respelled', () => {
    const items = reviewItems(
      [
        { words: ['Mutfwang'], alias: 'Moot-fwang' },
        { words: ['Nanpan'], phoneme: 'nanpan', alphabet: 'ipa' },
        { words: ['Plateau'], alias: 'Plah-toh' },
      ],
      [{ written: 'Plateau' }],
    );
    expect(items.map((i) => i.word)).toEqual(['Mutfwang', 'Nanpan', ...KNOWN_TROUBLE.map((k) => k.word)]);
    expect(items[0]).toMatchObject({ spellings: ['Moot-fwang'], oldRule: 'said "Moot-fwang"' });
    expect(items[1]).toMatchObject({ spellings: [], oldRule: 'ipa /nanpan/' }); // heard as written; the listener says if it is wrong
    expect(items.find((i) => i.word === 'ward')!.sentence).toContain('{word} and community');
  });

  it('renders each take in each voice, numbered so a choice can be given back, and keeps going past a failure', async () => {
    const said: string[] = [];
    const engine = { name: 'spitch', synthesize: async (t: string) => { said.push(t); if (/wod/.test(t)) throw new Error('refused'); return Buffer.alloc(320); } } as any;
    const review = await renderReview(reviewItems([], []), [{ name: 'lucy', engine }], {
      upload: async (name) => name,
      link: async (p) => `https://x.test/${p}`,
    });
    expect(review[0].word).toBe('ward');
    expect(review[0].takes.map((t) => t.id)).toEqual(['1a', '1b', '1c', '1d']);
    expect(said[0]).toBe('Could you also tell me your ward and community?');
    expect(review[0].takes[3]).toMatchObject({ label: 'spelled: wod', failed: 'refused' });
    expect(review[0].takes[1].link).toMatch(/^https:\/\/x\.test\//);
  });
});
