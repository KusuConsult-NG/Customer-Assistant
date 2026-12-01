/**
 * The full conversation check against the server's model (gpt-4.1), 1 Dec 2026,
 * after 23f6337:
 * - C8 run 3: the model ended its answer with "Is there anything else I can
 *   help you with today?", so the new caller was never asked their name;
 * - C9 run 2: "Thank you for your question." before a search, then nothing;
 * - C9 run 3: "…in Jos South, or do you need information about a particular
 *   person or office?" passed the guard because "Jos South" was the caller's;
 * - "What's she?" was looked up in the records;
 * - the check itself did not pass the name-on-file setting, and a returning
 *   caller was asked for their name without the check noticing.
 */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import type { ChatMessage, LlmEvent } from '../src/voice-local/llm';
import { CachedSpeech } from '../src/voice-local/tts';
import { TtsCache } from '../src/voice-local/tts-cache';
import { FOLLOW_UP_LINES } from '../src/voice-local/fillers';
import { allProblems, nameOnFileFor, scenarios } from '../src/voice-local/conversation-check';
import { VoiceSession, isGenericMoreQuestion, notForTheRecords, presumedPurpose } from '../src/voice-local/voice-session';

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** One question to a session whose model searches first, then says each of `rounds` in turn. */
async function call(opts: { rounds: string[]; nameOnFile?: boolean; lang?: 'ha' | 'pcm'; first?: string }) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ace-nameq-'));
  const said: string[] = [];
  const voice = new CachedSpeech({ name: 't', voice: 'v', synthesize: async (t: string) => (said.push(t), Buffer.alloc(3200, 1)) } as any, new TtsCache(dir));
  const logs: string[] = [];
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
      assistantVoice: voice,
      hausaVoice: voice,
      governorVoice: null,
      llm: async function* (_m: ChatMessage[]): AsyncGenerator<LlmEvent> {
        const i = n++;
        if (i === 0) {
          if (opts.rounds[0]) yield { type: 'text', delta: opts.rounds[0] };
          return void (yield { type: 'tool_calls', calls: [{ id: 's1', type: 'function', function: { name: 'search-knowledge', arguments: '{"query":"Commissioner for Health"}' } }] } as any);
        }
        if (opts.rounds[i]) yield { type: 'text', delta: opts.rounds[i] };
      },
      tools: [],
      runTool: async () => ({ ok: true, speak: "Commissioner for Health: Dr. Nicholas Ba'amlong.", data: { found: true } }),
      log: (e: string) => void logs.push(e),
    } as any,
    { systemPrompt: 'test', opening: 'How may I help you today?', personal: [], nameOnFile: opts.nameOnFile, ...(opts.lang ? { initialLanguage: opts.lang } : {}) },
  );
  await s.start();
  await wait(400);
  said.length = 0;
  stt.onFinal(opts.first ?? 'Who is the Commissioner for Health?', true);
  await wait(2_500);
  await s.finish('completed');
  fs.rmSync(dir, { recursive: true, force: true });
  return { heard: said.join(' '), logs };
}

describe('C8: a new caller is asked their name even when the model asks "anything else?"', () => {
  it('the generic question is swapped for the name question: one question, never two', async () => {
    const t = await call({ rounds: ['', "The Commissioner for Health is Dr. Nicholas Ba'amlong. Is there anything else I can help you with today?"], nameOnFile: false });
    expect(t.heard).toMatch(/Ba'amlong\. To get started, may I kindly know your full name\?/);
    expect(t.heard).not.toMatch(/anything else/);
    expect(t.logs).toContain('voice_local_name_question_swapped');
  });

  it('a caller whose name is on file keeps "anything else?"', async () => {
    const t = await call({ rounds: ['', "The Commissioner for Health is Dr. Nicholas Ba'amlong. Is there anything else I can help you with today?"], nameOnFile: true });
    expect(t.heard).toMatch(/Is there anything else I can help you with today\?/);
    expect(t.heard).not.toMatch(/full name/);
  });

  it('a new caller who declined their name keeps "anything else?"', async () => {
    const t = await call({ rounds: ['', "The Commissioner for Health is Dr. Nicholas Ba'amlong. Is there anything else I can help you with today?"], nameOnFile: false, first: "I'd rather not give my name. Who is the Commissioner for Health?" });
    expect(t.heard).toMatch(/anything else/);
    expect(t.heard).not.toMatch(/full name/);
  });

  it('in Hausa: "Za ka so wani abu dabam?" is swapped for the Hausa name question', async () => {
    const t = await call({ rounds: ['', "Kwamishinan Lafiya shi ne Dr. Nicholas Ba'amlong. Za ka so wani abu dabam?"], nameOnFile: false, lang: 'ha' });
    expect(t.heard).toContain(FOLLOW_UP_LINES.name.ha);
    expect(t.heard).not.toMatch(/wani abu dabam/);
  });

  it.each([
    'Is there anything else I can help you with today?',
    'Is there anything else I can assist you with today, or may I go ahead and end the call?',
    'Za ka so wani abu dabam?',
    'Za ka so karin bayani?',
    'You fit need any other information?',
    'You want make I help you with any other thing?',
  ])('generic: %s', (q) => expect(isGenericMoreQuestion(q)).toBe(true));
  it.each(['Which ward are you calling from?', 'Would you like to hear the remaining two events?', 'Is that correct?'])('not generic: %s', (q) =>
    expect(isGenericMoreQuestion(q)).toBe(false),
  );
});

describe('C9 run 2: a reply that asked nothing across all its parts gets the follow-up', () => {
  it('"Thank you for your question." before the search and nothing after it', async () => {
    const t = await call({ rounds: ['Thank you for your question.', ''], nameOnFile: true });
    expect(t.heard).toMatch(/Thank you for your question\..*Is there anything else I can assist you with today\?/);
  });
  it('a question before the search counts: nothing added', async () => {
    const t = await call({ rounds: ['Could you say that again?', ''], nameOnFile: true });
    expect(t.heard).not.toMatch(/Is there anything else I can assist you with today/);
  });
});

describe('C9 run 3: an office, person or topic the caller never named is held, even beside their own words', () => {
  const heard = "Jos South I'm What's she?";
  it('held', () => {
    expect(
      presumedPurpose('Just to clarify, are you asking about the name of your ward and community in Jos South, or do you need information about a particular person or office?', heard),
    ).toEqual(expect.arrayContaining(['person', 'office']));
  });
  it('a topic the caller did name is still restated freely', () => {
    expect(presumedPurpose('Are you asking about the office of the Commissioner for Health?', 'Who is in the office of the Commissioner for Health?')).toBeNull();
  });
});

describe('a garbled fragment is not looked up', () => {
  it.each(["What's she?", "I'm.", 'Er what?'])('%s', (q) => expect(notForTheRecords(q)).toBe(true));
  // Three words can be a real question ("Where am I?", "Who is it?"): searched and answered as one.
  it.each(['Water Board?', 'PLASCHEMA registration', 'Who is the Governor?', 'What is NIN?', 'Who is it?', 'Where am I?'])('searched: %s', (q) =>
    expect(notForTheRecords(q)).toBe(false),
  );
});

describe('the check mirrors the live line', () => {
  it('name on file exactly as the live line decides it', () => {
    expect(nameOnFileFor({ sip_callerstatus: 'returning' })).toBe(true);
    expect(nameOnFileFor({ sip_callerstatus: 'partial' })).toBe(true);
    expect(nameOnFileFor({ sip_callerstatus: 'new' })).toBe(false);
  });

  it('a returning caller asked for their name fails any scenario', () => {
    const sc = scenarios({ name: 'Plateau' }).find((x) => /^returning caller asks who leads an office/.test(x.name))!;
    const turn = (replies: string[], calls: any[] = []) => ({ said: '', replies, calls }) as any;
    const asked = [turn(['Thank you, Steven. How may I help?']), turn(["The Commissioner for Health is Dr. Nicholas Ba'amlong.", 'To get started, may I kindly know your full name?'], [{ name: 'search-knowledge', args: {} }])];
    expect(allProblems(sc, asked).join('\n')).toMatch(/asked for the name of a caller whose name is on file/);
    const fine = [turn(['Thank you, Steven. How may I help?']), turn(["The Commissioner for Health is Dr. Nicholas Ba'amlong.", 'Is there anything else I can assist you with today?'], [{ name: 'search-knowledge', args: {} }])];
    expect(allProblems(sc, fine).join('\n')).not.toMatch(/asked for the name/);
  });
});
