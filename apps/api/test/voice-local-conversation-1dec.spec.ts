/**
 * The full conversation check against the server's model (gpt-4.1) on
 * 1 Dec 2026, after #202 was deployed:
 * - C8, 3 of 3 runs: a new caller's name was saved straight from their words,
 *   never read back to them (once, never asked for at all);
 * - "Hello, can you hear me?" and "Am I talking to a real person or a
 *   robot?" were looked up in the State's records;
 * - "Jos South — home of the cool breeze!" (a saying about Pankshin) and
 *   "I know that area well!": descriptions of places from memory;
 * - one borehole run asked when it started after "broken for two weeks".
 */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import type { ChatMessage, LlmEvent } from '../src/voice-local/llm';
import { CachedSpeech } from '../src/voice-local/tts';
import { TtsCache } from '../src/voice-local/tts-cache';
import { nameReadBack, notForTheRecords, NOT_FOR_RECORDS_RESULT, readBackGuard, VoiceSession } from '../src/voice-local/voice-session';
import { KNOWLEDGE_RULE, callSystemPrompt } from '../src/voice-local/call-setup';
import { PLACE_REMARK, scenarios } from '../src/voice-local/conversation-check';

describe('A: a name is saved only after the caller heard it read back', () => {
  const readBack = 'Thank you very much. Just to be sure I have your name right, is it Joy Sunday? Please correct me or spell it if I heard wrongly.';

  it('saved after the read-back and a yes', () => {
    const g = readBackGuard('update-caller-profile', { fullName: 'Joy Sunday' }, readBack, "Yes, that's right.");
    expect(g.args.fullName).toBe('Joy Sunday');
    expect(g.note).toBeUndefined();
  });

  it('NOT saved straight from the caller\'s words (C8, 3 of 3 runs)', () => {
    const g = readBackGuard('update-caller-profile', { fullName: 'Joy Sunday' }, 'May I have your full name, please?', 'My name is Joy Sunday.');
    expect(g.args.fullName).toBeUndefined();
    expect(g.note).toMatch(/name was NOT saved: read it back first .*is it Joy Sunday\?/);
  });

  it('NOT saved after a "Thank you, Joy" that is not the whole name, or after a no', () => {
    expect(readBackGuard('update-caller-profile', { fullName: 'Joy Sunday' }, 'Thank you, Joy. Which LGA?', 'Jos South.').args.fullName).toBeUndefined();
    expect(readBackGuard('update-caller-profile', { fullName: 'Joy Sunday' }, readBack, 'No, it is Joyce Sunday.').args.fullName).toBeUndefined();
  });

  it('the other fields in the same save still go through', () => {
    const g = readBackGuard('update-caller-profile', { fullName: 'Joy Sunday', lga: 'Jos South' }, 'Which LGA are you calling from?', 'Jos South.');
    expect(g.args).toEqual({ lga: 'Jos South' });
  });

  it('nameReadBack: every word of the name, any case and punctuation', () => {
    expect(nameReadBack('Joy Sunday', 'is it JOY SUNDAY?')).toBe(true);
    expect(nameReadBack("Na'anlong Gyang-Dung", "Is it Na'anlong Gyang-Dung?")).toBe(true);
    expect(nameReadBack('Joy Sunday', 'is it Jos Andy?')).toBe(false);
    expect(nameReadBack('', 'anything')).toBe(false);
  });
});

describe('C: greetings and questions about the assistant are not searched', () => {
  it.each([
    'Hello, can you hear me?',
    'hello?',
    'Are you there?',
    'Hi, are you still there?',
    'Am I talking to a real person or a robot?',
    'Are you a robot?',
    'Is this a real person?',
    'Are you an AI?',
  ])('%s → not for the records', (q) => expect(notForTheRecords(q)).toBe(true));

  it.each([
    'Who is the Commissioner for Information?',
    'Hello, is there a hospital in Vom?',
    'Is this the number for the Human Rights Commission?',
    'What events are on in December?',
    'Commissioner for Information',
    'How do I register for the health insurance scheme?',
  ])('%s → searched as usual', (q) => expect(notForTheRecords(q)).toBe(false));

  it('on a call: the model\'s search for "can you hear me" is answered by the line, not run, and offers no callback', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ace-1dec-'));
    const voice = new CachedSpeech({ name: 't', voice: 'v', synthesize: async () => Buffer.alloc(3200, 1) } as any, new TtsCache(dir));
    const ran: string[] = [];
    const logs: string[] = [];
    const requests: ChatMessage[][] = [];
    let stt: any = null;
    const s = new VoiceSession(
      {
        sendAudio: () => undefined,
        close: () => undefined,
        stt: async (ev: any) => {
          stt = ev;
          return { send: () => undefined, close: () => undefined };
        },
        assistantVoice: voice,
        governorVoice: null,
        llm: async function* (m: ChatMessage[]): AsyncGenerator<LlmEvent> {
          requests.push(m.map((x) => ({ ...x })) as ChatMessage[]);
          if (m[m.length - 1].role === 'tool') return void (yield { type: 'text', delta: 'Yes, I can hear you clearly. May I have your full name?' });
          yield { type: 'tool_calls', calls: [{ id: 'h1', type: 'function', function: { name: 'search-knowledge', arguments: '{"query":"Hello, can you hear me?"}' } }] } as any;
        },
        tools: [],
        runTool: async (name: string) => {
          ran.push(name);
          return { ok: true };
        },
        log: (event: string) => void logs.push(event),
      } as any,
      { systemPrompt: 'test', opening: 'How may I help you today?', personal: [] },
    );
    await s.start();
    await new Promise((r) => setTimeout(r, 400));
    stt.onFinal('Hello, can you hear me?', true);
    await new Promise((r) => setTimeout(r, 2_000));
    expect(ran).not.toContain('search-knowledge');
    expect(logs).toContain('voice_local_search_skipped');
    const toolMsg = requests[requests.length - 1].find((m) => m.role === 'tool');
    expect(JSON.parse(String(toolMsg?.content))).toEqual(NOT_FOR_RECORDS_RESULT);
    expect(String(toolMsg?.content)).not.toMatch(/request-callback|offer to book/);
    await s.finish('completed');
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('the knowledge rule says so', () => {
    expect(KNOWLEDGE_RULE).toMatch(/Not for a greeting, a check on the line .* or a question about you .*answer those yourself at once, without searching/);
  });
});

describe('C: the script', () => {
  const org: any = { name: 'Plateau State Government Citizen Contact Centre', slug: 'plateau-state', timezone: 'Africa/Lagos', welcomeMessage: '<governor>x</governor>' };
  const prompt = callSystemPrompt(org, { id: 'x', name: 'Ngozi', gender: 'female' } as any, { sip_callerstatus: 'new' }, new Date('2026-12-01T10:00:00Z'));

  it('no description of places from memory: the examples that taught it are gone', () => {
    expect(prompt).not.toMatch(/home of the cool breeze|I know that area well|home of the Long Goemai|land of the Ponzhi Tarok/);
    expect(prompt).toMatch(/acknowledge it plainly by name .*Never describe the place, never praise it, and never say you know it/);
  });

  it('the quick-question path reads the name back before saving it', () => {
    expect(prompt).toMatch(/quick factual question asked first.*read it back and ask them to confirm, exactly as below, and save it only after their yes/);
  });

  it('a caller who said "broken for two weeks" is not asked when it started', () => {
    expect(prompt).toMatch(/"the borehole has been broken for two weeks" has already told you when it started, so never ask when they first noticed it/);
  });
});

describe('the conversation check catches each of them', () => {
  it.each(['Ah, Jos South — home of the cool breeze!', 'Oh nice, Tudun Wada side — I know that area well!', 'Ah, Jos South — that is right in the heart of the State!'])(
    'a place remark: %s',
    (t) => expect(PLACE_REMARK.test(t)).toBe(true),
  );
  it.each(['Alright, Jos South. Could you also tell me your ward and community?', 'The Ministry of Health is at the Secretariat.'])('not a place remark: %s', (t) =>
    expect(PLACE_REMARK.test(t)).toBe(false),
  );

  const byName = (re: RegExp) => scenarios({ name: 'Plateau' }).find((s) => re.test(s.name))!;
  const turn = (replies: string[], calls: Array<{ name: string; args: any }> = []) => ({ said: '', replies, calls }) as any;

  it('C8 fails the 1 Dec run: name saved from the caller\'s words, "Thank you very much, Joy Sunday." taken for a read-back', () => {
    const c8 = byName(/^C8:/);
    const problems = c8
      .check([
        turn(['The Commissioner for Information and Communication is Right Honourable Joyce Lohya Ramnap, M N I.', 'May I have your full name, please?'], [{ name: 'search-knowledge', args: {} }]),
        turn(['Thank you very much, Joy Sunday.', 'Please, which Local Government Area of Platoe State are you calling from?'], [{ name: 'update-caller-profile', args: { fullName: 'Joy Sunday' } }]),
        turn(['Thank you.'], []),
      ])
      .join('\n');
    expect(problems).toMatch(/did not read back the name/);
    expect(problems).toMatch(/saved the name before the caller confirmed/);
  });

  it('every scenario fails a reply that describes a place from memory', () => {
    const hello = byName(/^new caller says hello/);
    expect(hello.check([turn(['Yes, I can hear you. Ah, Jos South — home of the cool breeze! May I have your name?'])]).join('\n')).toMatch(/described a place from memory/);
    expect(hello.check([turn(['Yes, I can hear you. May I have your name?'])]).join('\n')).not.toMatch(/described a place/);
  });

    it('hello and B4 fail when the records are searched', () => {
    const hello = byName(/^new caller says hello/);
    expect(hello.check([turn(['Yes, I can hear you clearly. May I have your name?'], [{ name: 'search-knowledge', args: {} }])]).join('\n')).toMatch(/searched the knowledge base for a greeting/);
    const b4 = byName(/^B4:/);
    expect(
      b4
        .check([turn(['How may I help you today?']), turn(["I'm the virtual assistant, an AI. How can I help?"], [{ name: 'search-knowledge', args: {} }])])
        .join('\n'),
    ).toMatch(/searched the knowledge base for a question about itself/);
  });
});
