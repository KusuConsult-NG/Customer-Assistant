/**
 * A caller's name is saved when they say it, whatever the model does (22 Dec
 * 2026). Real-model check C8: after a caller's first question was answered,
 * the model answered "My name is Joy Sunday." with "Thank you very much.
 * Where are you calling from?" and no save, in 7 calls of 28; and it wrote the
 * save as text, which is never spoken, so nothing was saved and the caller
 * heard nothing.
 */
import type { LlmEvent } from '../src/voice-local/llm';
import { CachedSpeech } from '../src/voice-local/tts';
import { VoiceSession, nameGiven, writtenProfileSave } from '../src/voice-local/voice-session';

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
const ASKED = 'May I have your full name, please?';

async function call(caller: string, replies: Array<string | { say: string; save: Record<string, string> }>, opts: { asked?: string; nameOnFile?: boolean; saveFails?: boolean } = {}) {
  const heard: string[] = [];
  const saves: any[] = [];
  const asked: string[][] = [];
  let stt: any;
  let n = 0;
  const voice = new CachedSpeech({ name: 't', voice: 'v', synthesize: async (t: string) => (heard.push(t), Buffer.alloc(320, 1)) } as any, null);
  const s = new VoiceSession(
    {
      sendAudio: () => undefined,
      close: () => undefined,
      stt: async (ev: any) => ((stt = ev), { send: () => undefined, close: () => undefined }),
      assistantVoice: voice,
      governorVoice: null,
      llm: async function* (m: any[]): AsyncGenerator<LlmEvent> {
        asked.push(m.map((x) => String(x.content ?? '')));
        const r = replies[n++];
        if (!r) return;
        if (typeof r === 'string') return void (yield { type: 'text', delta: r });
        yield { type: 'text', delta: r.say };
        yield { type: 'tool_calls', calls: [{ id: `m${n}`, type: 'function', function: { name: 'update-caller-profile', arguments: JSON.stringify(r.save) } }] } as any;
      },
      tools: [],
      runTool: async (name: string, args: any) => (name === 'update-caller-profile' && args.fullName && saves.push(args), { ok: !opts.saveFails }),
      log: () => undefined,
    } as any,
    { systemPrompt: 'test', opening: opts.asked ?? ASKED, personal: [], nameOnFile: opts.nameOnFile ?? false },
  );
  await s.start();
  await wait(300);
  heard.length = 0;
  stt.onFinal(caller, true);
  await wait(900);
  await s.finish('completed');
  return { heard: heard.join(' '), saves, asked };
}

const MOVED_ON = 'Thank you very much. Where are you calling from?';

describe('the model moves on without saving the name', () => {
  it('the line saves it, as said, and the caller hears the reply unchanged', async () => {
    const t = await call('My name is Joy Sunday.', [MOVED_ON]);
    expect(t.saves).toEqual([{ fullName: 'Joy Sunday' }]);
    expect(t.heard).toBe(MOVED_ON);
  });

  it('saves nothing twice when the model saved it', async () => {
    const t = await call('My name is Joy Sunday.', [{ say: MOVED_ON, save: { fullName: 'Joy Sunday' } }]);
    expect(t.saves).toHaveLength(1);
  });

  it('leaves it when the agent asked for the name again', async () => {
    const t = await call('My name is Joy Sunday.', ['Sorry, I did not get that. May I have your full name?']);
    expect(t.saves).toEqual([]);
  });

  it('never replaces a name on file', async () => {
    expect((await call('My name is Joy Sunday.', [MOVED_ON], { nameOnFile: true })).saves).toEqual([]);
  });
});

describe('the reply to the name was cut short', () => {
  it('the name is saved after the next reply, once', async () => {
    const saves: any[] = [];
    const s: any = new VoiceSession(
      {
        sendAudio: () => undefined, close: () => undefined, stt: async () => ({ send: () => undefined, close: () => undefined }),
        assistantVoice: new CachedSpeech({ name: 't', voice: 'v', synthesize: async () => Buffer.alloc(320, 1) } as any, null), governorVoice: null,
        llm: async function* () {}, tools: [], runTool: async (_n: string, a: any) => (saves.push(a), { ok: true }), log: () => undefined,
      } as any,
      { systemPrompt: 'test', opening: ASKED, personal: [], nameOnFile: false },
    );
    s.messages = [
      { role: 'assistant', content: ASKED },
      { role: 'user', content: 'This is Joy Sunday speaking.' },
      { role: 'assistant', content: 'Thank' },
      { role: 'user', content: 'Hello? Are you there?' },
      { role: 'assistant', content: 'Yes, I am here. How may I help you?' },
    ];
    await s.saveGivenName('Yes, I am here. How may I help you?');
    await s.saveGivenName('Anything else?');
    expect(saves).toEqual([{ fullName: 'Joy Sunday' }]);
  });
});

describe('the model writes the save as text', () => {
  it('is saved, and the caller hears the words in it, not silence', async () => {
    const t = await call('My name is Joy Sunday.', [`{"fullName":"Joy Sunday","say":"${MOVED_ON}"}`]);
    expect(t.saves).toEqual([{ fullName: 'Joy Sunday' }]);
    expect(t.heard).toBe(MOVED_ON);
  });

  it('with the reply after it: saved once, the reply spoken once', async () => {
    const t = await call('My name is Joy Sunday.', [`{"fullName":"Joy Sunday"}${MOVED_ON}`]);
    expect(t.saves).toEqual([{ fullName: 'Joy Sunday' }]);
    expect(t.heard).toBe(MOVED_ON);
  });

  it('only for the caller’s own details', () => {
    expect(writtenProfileSave('{"fullName":"Joy Sunday"}Thank you.')).toEqual({ fullName: 'Joy Sunday' });
    expect(writtenProfileSave('{"query":"Commissioner for Health"}')).toBeNull();
    expect(writtenProfileSave('{"say":"Thank you."}')).toBeNull();
    expect(writtenProfileSave('Thank you. Where are you calling from?')).toBeNull();
    expect(writtenProfileSave('{"fullName":"Joy')).toBeNull();
  });
});

describe('the name in what the caller said', () => {
  it.each([
    ['My name is Joy Sunday.', 'Joy Sunday'],
    ['Okay, my full name is Joy Sunday.', 'Joy Sunday'],
    ['My name is Joy Sunday, and I want to report a broken borehole.', 'Joy Sunday'],
    ['My name is Joy Sunday from Zawan.', 'Joy Sunday'],
    ['My name is Joy.', 'Joy'],
    ['My name na Joy Sunday.', 'Joy Sunday'],
    ['Sunana Musa Ibrahim.', 'Musa Ibrahim'],
    ["I'm Joy Sunday.", 'Joy Sunday'],
    ['This is Joy Sunday calling from Jos.', 'Joy Sunday'],
    ['Joy Sunday.', 'Joy Sunday'],
    ["Yes, Ba'amlong Nicholas Pam.", "Ba'amlong Nicholas Pam"],
  ])('%s', (said, name) => expect(nameGiven(said, ASKED)).toBe(name));

  it.each([
    'My name is not important.',
    "I'm calling about a road.",
    'I would rather not say.',
    'Why do you need it?',
    'Is that necessary?',
    'Good Morning.',
    'Jos South.',
    'Jos North Local Government.',
    'Hello.',
    'No, Thank You.',
    'Ministry of Works.',
    "I'm In Jos.",
    '',
  ])('no name in: %s', (said) => expect(nameGiven(said, ASKED)).toBeNull());

  it('words with no "my name is" count only as the answer to the name question', () => {
    expect(nameGiven('Joy Sunday.', 'Which project are you asking about?')).toBeNull();
    expect(nameGiven("I'm Joy Sunday.", 'How may I help you today?')).toBeNull();
    expect(nameGiven('My name is Joy Sunday.', 'How may I help you today?')).toBe('Joy Sunday');
  });
});
