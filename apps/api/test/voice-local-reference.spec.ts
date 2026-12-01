/**
 * The full conversation check against the server's model (gpt-4.1), 1 Dec 2026:
 * - before any report was created: "Your report has now been registered in our
 *   system. Your unique complaint reference number is PS-20261201-001." (made up;
 *   the save-claim guard missed "has NOW been");
 * - answers from the records ending with no question (the caller is left in
 *   silence), and a new caller who asked a question first never asked their name;
 * - the check itself flagged "keep you updated" as a save claim.
 */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import type { ChatMessage, LlmEvent } from '../src/voice-local/llm';
import { CachedSpeech } from '../src/voice-local/tts';
import { TtsCache } from '../src/voice-local/tts-cache';
import { FOLLOW_UP_LINES } from '../src/voice-local/fillers';
import { scenarios, modelWords } from '../src/voice-local/conversation-check';
import { UNISSUED_REFERENCE_NOTE, VoiceSession, isSaveClaim, unissuedReference } from '../src/voice-local/voice-session';

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe('a registration is never claimed, and a reference never given, before the system issues one', () => {
  it.each([
    'Your report has now been registered in our system.',
    'Your complaint has just been recorded.',
    'Your report is now registered.',
    'I have logged it in our system.',
  ])('a save claim: %s', (s) => expect(isSaveClaim(s)).toBe(true));
  it('not a save claim: "This will help us keep you updated on your report."', () => {
    expect(isSaveClaim('This will help us keep you updated on your report.')).toBe(false);
  });

  it('a reference number no tool issued is caught; one that was issued is not', () => {
    expect(unissuedReference('Your unique complaint reference number is PS-20261201-001.', '')).toBe('20261201001');
    expect(unissuedReference('Your reference number is 4 8 2 1 3.', '{"ok":true,"reference":"48213"}')).toBeNull();
    expect(unissuedReference('Your reference number is 4 8 2 1 3.', '{"ok":true,"reference":"52719"}')).toBe('48213');
    // Not a reference: no reference word, or only a year or a short number.
    expect(unissuedReference('The carnival runs from 20 to 27 December 2026.', '')).toBeNull();
    expect(unissuedReference('Your reference was sent in 2026.', '')).toBeNull();
    // The caller's own number in the same sentence is theirs, not a made-up reference.
    expect(unissuedReference('Your reference is 52719 and we will call 08031234567.', '{"reference":"52719"}', 'my number is 0803 123 4567')).toBeNull();
  });

  it('on a call: the made-up reference is never heard; the model is told, and the real one is heard after create-ticket', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ace-ref-'));
    const said: string[] = [];
    const voice = new CachedSpeech({ name: 't', voice: 'v', synthesize: async (t: string) => (said.push(t), Buffer.alloc(3200, 1)) } as any, new TtsCache(dir));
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
          const last = String(m[m.length - 1].content ?? '');
          if (m[m.length - 1].role === 'tool') return void (yield { type: 'text', delta: 'Your report has been registered. Your reference number is 4 8 2 1 3. Is there anything else?' });
          if (last.startsWith(UNISSUED_REFERENCE_NOTE)) {
            return void (yield { type: 'tool_calls', calls: [{ id: 't1', type: 'function', function: { name: 'create-ticket', arguments: '{"summaryConfirmed":true}' } }] } as any);
          }
          yield { type: 'text', delta: 'Your report has now been registered in our system. Your unique complaint reference number is PS-20261201-001.' };
        },
        tools: [],
        runTool: async () => ({ ok: true, reference: '48213' }),
        log: () => undefined,
      } as any,
      { systemPrompt: 'test', opening: 'Is this an accurate summary of your complaint?', personal: [] },
    );
    await s.start();
    await wait(400);
    said.length = 0;
    stt.onFinal('Yes, that is correct.', true);
    await wait(2_500);
    const heard = said.join(' ');
    expect(heard).not.toMatch(/PS-20261201-001|has now been registered/);
    expect(heard).toMatch(/Your reference number is 4 8 2 1 3/);
    await s.finish('completed');
    fs.rmSync(dir, { recursive: true, force: true });
  });
});

describe('an answer from the records never ends in silence', () => {
  async function call(opts: { reply: string; nameOnFile?: boolean; lang?: 'ha' | 'pcm'; first?: string }) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ace-follow-'));
    const said: string[] = [];
    const engine = { name: 't', voice: 'v', synthesize: async (t: string) => (said.push(t), Buffer.alloc(3200, 1)) };
    const voice = new CachedSpeech(engine as any, new TtsCache(dir));
    const logs: Array<{ e: string; d: any }> = [];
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
        hausaVoice: voice,
        governorVoice: null,
        llm: async function* (m: ChatMessage[]): AsyncGenerator<LlmEvent> {
          if (m[m.length - 1].role === 'tool') return void (yield { type: 'text', delta: opts.reply });
          yield { type: 'tool_calls', calls: [{ id: 's1', type: 'function', function: { name: 'search-knowledge', arguments: '{"query":"Commissioner for Health"}' } }] } as any;
        },
        tools: [],
        runTool: async () => ({ ok: true, speak: 'Commissioner for Health: Dr. Nicholas Ba\'amlong.', data: { found: true } }),
        log: (e: string, d: any) => void logs.push({ e, d }),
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

  it('a returning caller: the answer, then "Is there anything else I can assist you with today?"', async () => {
    const t = await call({ reply: "The Commissioner for Health is Dr. Nicholas Ba'amlong.", nameOnFile: true });
    expect(t.heard).toMatch(/Ba'amlong\..*Is there anything else I can assist you with today\?/);
  });

  it('C8, a new caller with no name on file: the answer, then the name question', async () => {
    const t = await call({ reply: "The Commissioner for Health is Dr. Nicholas Ba'amlong.", nameOnFile: false });
    expect(t.heard).toMatch(/Ba'amlong\..*To get started, may I kindly know your full name\?/);
  });

  it('a new caller who declined to give a name is not asked again', async () => {
    const t = await call({ reply: "The Commissioner for Health is Dr. Nicholas Ba'amlong.", nameOnFile: false, first: "I'd rather not give my name. Who is the Commissioner for Health?" });
    expect(t.heard).toMatch(/Is there anything else I can assist you with today\?/);
    expect(t.heard).not.toMatch(/full name/);
  });

  it('an answer that already asks something gets nothing added', async () => {
    const t = await call({ reply: "The Commissioner for Health is Dr. Nicholas Ba'amlong. Anything else?", nameOnFile: true });
    expect(t.heard).not.toMatch(/Is there anything else I can assist you with today/);
  });

  it.each([
    ['ha', FOLLOW_UP_LINES.more.ha],
    ['pcm', FOLLOW_UP_LINES.more.pcm],
  ] as const)('in %s: the approved line in that language', async (lang, line) => {
    const t = await call({ reply: "Kwamishinan Lafiya shi ne Dr. Nicholas Ba'amlong.", nameOnFile: true, lang });
    expect(t.heard).toContain(line);
  });

  it('the approved lines', () => {
    expect(FOLLOW_UP_LINES).toEqual({
      name: { en: 'To get started, may I kindly know your full name?', ha: 'Don Allah, mene ne cikakken sunanku?', pcm: 'Abeg, wetin be your full name?' },
      more: { en: 'Is there anything else I can assist you with today?', ha: 'Akwai wani abu kuma da zan iya taimaka muku da shi?', pcm: 'Anything else wey I fit help you with today?' },
    });
  });
});

describe('the conversation check', () => {
  const byName = (re: RegExp) => scenarios({ name: 'Plateau' }).find((s) => re.test(s.name))!;
  const turn = (replies: string[], calls: Array<{ name: string; args: any }> = []) => ({ said: '', replies, calls }) as any;

  it('no longer flags "keep you updated" as a save claim', () => {
    const hello = byName(/^new caller says hello/);
    expect(hello.check([turn(['Yes, I can hear you. This will help us keep you updated on your report. May I have your name?'])])).toEqual([]);
  });

  it('flags a reference given before any report or callback was created, and accepts one given after', () => {
    const hello = byName(/^new caller says hello/);
    expect(hello.check([turn(['Yes, I can hear you. Your unique complaint reference number is PS-20261201-001. May I have your name?'])]).join('\n')).toMatch(
      /gave a reference number before any report or callback was created/,
    );
    expect(hello.check([turn(['Yes, I can hear you. Your reference number is 4 8 2 1 3. Anything else?'], [{ name: 'create-ticket', args: {} }])])).toEqual([]);
  });

  it('judges the language of the model\'s words, not the line\'s own follow-up', () => {
    expect(modelWords(`The Commissioner for Information is Rt. Hon. Joyce Lohya Ramnap. ${FOLLOW_UP_LINES.more.ha}`)).toBe('The Commissioner for Information is Rt. Hon. Joyce Lohya Ramnap.');
  });
});
