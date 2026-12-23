/**
 * The server's own voice line, end to end, against the REAL app and database.
 *
 * A fake Asterisk speaks the AudioSocket protocol over a real TCP socket to the
 * real listener. Only the three paid providers are replaced (speech
 * recognition, the model, speech synthesis) — every tool call, the caller
 * lookup, the call log, the recording and the fallback decision are the
 * production code. What a sandbox cannot do is place a real phone call or
 * reach Azure; that is what the live-call checklist (deploy/vps/PHASE3.md) is for.
 */
import * as fs from 'fs';
import * as net from 'net';
import * as os from 'os';
import * as path from 'path';
import request from 'supertest';
import { INestApplication } from '@nestjs/common';
import { prisma } from '@ace/database';
import { createTestApp } from './support/create-test-app';
import { createTenant, dropTenant, type TestTenant } from './support/tenant';
import { LocalVoiceService, QUEUE_CALLBACK_REASON } from '../src/voice-local/local-voice.service';
import { FRAME_BYTES, FrameReader, KIND, encodeFrame, uuidFromPayload, uuidToPayload } from '../src/voice-local/audiosocket';
import { SentenceSplitter, type ChatMessage, type LlmEvent } from '../src/voice-local/llm';
import { CachedSpeech, StaticGovernorAudio, isCacheable, type SpeechEngine } from '../src/voice-local/tts';
import { TtsCache } from '../src/voice-local/tts-cache';
import { localToolDefinitions, runLocalTool } from '../src/voice-local/voice-tools';
import { ALL_FILLERS, isGreetingReply, openingSegments, PREFETCHED_SEARCH_NOTE, speakable, spokenParts } from '../src/voice-local/voice-session';
import { assistantStaticLines, governorLines, prerender, SCRIPT_QUOTES, scriptLines } from '../src/voice-local/prerender';
import { PLATEAU_FEMALE_NAMES, PLATEAU_MALE_NAMES, SYSTEM_PROMPT } from '../src/agent-tools/agent-tool-catalog';
import type { SttEvents } from '../src/voice-local/stt';
import { testCall } from '../src/voice-local/post-deploy-call';
import { THANKS_LINES } from '../src/voice-local/fillers';

// These tests cover the thank-you filler's behaviour when it is on; it is off by default since 19 Dec 2026
// (thanksFillerOn). The default is tested in voice-local.spec.ts.
process.env.LOCAL_VOICE_THANKS_FILLER = 'on';

const SECRET = 'local-voice-test-secret-0123456789';
const saved = { ...process.env };
let app: INestApplication;
let voice: LocalVoiceService;
let tenant: TestTenant;
let port = 0;
let storage: string;

/** A tone whose length says how many words were spoken: 40 ms each, so tests stay fast. */
class FakeEngine implements SpeechEngine {
  said: string[] = [];
  /** Texts that fail the FIRST time they are asked for, like a slow first render that times out. */
  failOnce = new Set<string>();
  constructor(readonly name: string, readonly fail = false, public delayMs = 0) {}
  async synthesize(text: string): Promise<Buffer> {
    if (this.delayMs) await new Promise((r) => setTimeout(r, this.delayMs));
    if (this.fail) throw new Error(`${this.name} down`);
    if (this.failOnce.delete(text)) throw new Error('The operation was aborted due to timeout');
    this.said.push(text);
    const words = text.split(/\s+/).length;
    const out = Buffer.alloc(words * 40 * 16);
    for (let i = 0; i < out.length / 2; i++) out.writeInt16LE(Math.round(4000 * Math.sin(i / 3)), i * 2);
    return out;
  }
}

/** Scripted recognition: the test decides when the caller "says" something. */
let stt: { events: SttEvents | null; received: number; fail: boolean };
/** The model's turns, answered from what the conversation holds so far. */
let modelCalls: ChatMessage[][];
/** What the session asked the provider to cache, per call. */
let warmed: ChatMessage[][] = [];

/**
 * Set during the deploy's test call (post-deploy-call.ts): every turn gets text of its own. A shared sentence
 * ("Sorry, could you say that again?") would be cached by that call and play instantly in a later test that needs
 * it slow to synthesise (the acknowledgement test).
 */
let testCallTurns = 0;

function scriptedModel(messages: ChatMessage[]): LlmEvent[] {
  modelCalls.push(messages.map((m) => ({ ...m })) as ChatMessage[]);
  const last = messages[messages.length - 1];
  if (testCallTurns) return [{ type: 'text', delta: `Test call reply number ${testCallTurns++}.` }];
  if (last.role === 'user' && /December/i.test(last.content)) {
    return [{ type: 'tool_calls', calls: [{ id: 't1', type: 'function', function: { name: 'search-knowledge', arguments: '{"query":"December events"}' } }] }];
  }
  // The search result: from the model's own search, or from the line's search before the model (PREFETCHED_SEARCH_NOTE).
  if (last.role === 'tool' || (last.role === 'user' && String(last.content).startsWith(PREFETCHED_SEARCH_NOTE))) {
    return [{ type: 'text', delta: 'There is one event this December, the Jos Carnival. ' }, { type: 'text', delta: 'Is there anything else I can help you with?' }];
  }
  if (last.role === 'user' && /goodbye|no thank/i.test(last.content)) {
    return [
      { type: 'text', delta: 'Thank you for calling. Goodbye.' },
      { type: 'tool_calls', calls: [{ id: 't2', type: 'function', function: { name: 'end_call', arguments: '{}' } }] },
    ];
  }
  return [{ type: 'text', delta: 'Sorry, could you say that again?' }];
}

async function* asStream(events: LlmEvent[]): AsyncGenerator<LlmEvent> {
  for (const e of events) {
    await new Promise((r) => setTimeout(r, 5));
    yield e;
  }
}

/** A fake Asterisk: sends the UUID, then 20 ms of silence every 20 ms, and collects what it is played. */
function asterisk(uuid: string) {
  const sock = net.connect(port, '127.0.0.1');
  const reader = new FrameReader();
  const played: Buffer[] = [];
  let closed = false;
  const closedP = new Promise<void>((resolve) => sock.on('close', () => ((closed = true), resolve())));
  sock.on('data', (c) => {
    for (const f of reader.push(c)) if (f.kind === KIND.AUDIO) played.push(f.payload);
  });
  sock.on('error', () => undefined);
  sock.on('connect', () => sock.write(encodeFrame(KIND.UUID, uuidToPayload(uuid))));
  let loud = false;
  const loudFrame = Buffer.alloc(FRAME_BYTES);
  for (let i = 0; i < FRAME_BYTES / 2; i++) loudFrame.writeInt16LE(Math.round(6000 * Math.sin(i / 2)), i * 2);
  const ticker = setInterval(() => {
    if (!closed && sock.writable) sock.write(encodeFrame(KIND.AUDIO, loud ? loudFrame : Buffer.alloc(FRAME_BYTES)));
  }, 20);
  return {
    played,
    /** The caller is talking (loud frames), as Asterisk would send while they speak. */
    talking: (on: boolean) => void (loud = on),
    closed: closedP,
    isClosed: () => closed,
    hangUp: () => sock.end(encodeFrame(KIND.HANGUP)),
    stop: () => {
      clearInterval(ticker);
      sock.destroy();
    },
  };
}

const until = async (cond: () => boolean, ms = 8_000) => {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error('timed out waiting');
    await new Promise((r) => setTimeout(r, 20));
  }
};

async function register(from: string, to = '+2348000000456', secret = SECRET) {
  const res = await request(app.getHttpServer())
    .post('/api/voice-local/register')
    .type('form')
    .send({ secret, from, to });
  return res;
}

let assistant: FakeEngine;
let governor: FakeEngine;

beforeAll(async () => {
  storage = fs.mkdtempSync(path.join(os.tmpdir(), 'ace-voice-'));
  process.env.STORAGE_DIR = storage;
  delete process.env.SUPABASE_URL;
  delete process.env.SUPABASE_SERVICE_ROLE_KEY;
  process.env.LOCAL_VOICE_PIPELINE = '1';
  // These calls test everything else about the line: the opening ends with
  // "How may I help you today?" as before. The language question has its own test.
  process.env.LOCAL_VOICE_ASK_LANGUAGE = '0';
  process.env.LOCAL_VOICE_SECRET = SECRET;
  process.env.DEEPGRAM_API_KEY = 'dg-test-key-not-used';
  process.env.OPENAI_API_KEY = process.env.OPENAI_API_KEY || 'sk-test-not-used-in-this-suite';
  app = await createTestApp();
  tenant = await createTenant(app, 'voice-local');
  await prisma.organization.update({
    where: { id: tenant.orgId },
    data: {
      welcomeMessage:
        '<governor>{greeting}, and welcome to the Test Citizen Contact Centre. Our virtual assistant, {name}, will help you now.</governor> <break time="1.0s" /> I\'m {name}, the virtual assistant. How may I help you today?',
    },
  });
  process.env.LOCAL_VOICE_ORGANIZATION_SLUG = (await prisma.organization.findUnique({ where: { id: tenant.orgId } }))!.slug;

  voice = app.get(LocalVoiceService);
  // Every clip is HEARD before it is kept (speech-check.ts). The Deepgram key above is a dummy,
  // so stand in for the listener: these fake clips say exactly their text.
  (voice as any).clipCheck = async (text: string) => ({ ok: true, heard: text, extras: [] });
  voice.stt = async (events) => {
    if (stt.fail) throw new Error('Speech recognition did not connect within 5 s');
    stt.events = events;
    return { send: () => void stt.received++, close: () => undefined };
  };
  voice.llm = (messages) => asStream(scriptedModel(messages));
  voice.warmLlm = async (messages) => void warmed.push(messages.map((m) => ({ ...m })) as ChatMessage[]);
  voice.assistantEngine = () => assistant;
  voice.governorEngine = () => governor;
  port = await voice.listen(0);
});

beforeEach(() => {
  stt = { events: null, received: 0, fail: false };
  modelCalls = [];
  assistant = new FakeEngine('azure');
  governor = new FakeEngine('elevenlabs');
});

afterAll(async () => {
  await prisma.callLog.deleteMany({ where: { organizationId: tenant?.orgId } }).catch(() => undefined);
  await dropTenant(tenant?.orgId);
  await app?.close();
  process.env = saved;
  fs.rmSync(storage, { recursive: true, force: true });
});

describe('voice-local: a whole call over AudioSocket', () => {
  // These calls send silent audio with recognition faked: the words-without-voice check (1 Dec 2026) would rightly
  // drop every turn. It has its own tests (voice-local-silent-caller.spec.ts).
  const savedRequireVoice = process.env.LOCAL_VOICE_REQUIRE_VOICE;
  beforeAll(() => {
    process.env.LOCAL_VOICE_REQUIRE_VOICE = '0';
  });
  afterAll(() => {
    if (savedRequireVoice === undefined) delete process.env.LOCAL_VOICE_REQUIRE_VOICE;
    else process.env.LOCAL_VOICE_REQUIRE_VOICE = savedRequireVoice;
  });
  it('answers, uses the shared tools, hangs up on end_call, and records the call', async () => {
    const reg = await register('+2348031110001');
    expect(reg.status).toBe(200);
    expect(reg.text).toMatch(/^ok [0-9a-f-]{36}$/);
    const uuid = reg.text.split(' ')[1];

    const pbx = asterisk(uuid);
    try {
      // The opening: Governor's part in HIS voice, the rest in the assistant's.
      await until(() => assistant.said.length > 0 && stt.events !== null);
      expect(governor.said[0]).toMatch(/^Good (morning|afternoon|evening), and welcome to the Test Citizen Contact Centre/);
      expect(governor.said[0]).not.toContain('{name}');
      // Split per sentence so each caches and synthesises on its own.
      await until(() => assistant.said.length >= 2);
      expect(assistant.said.slice(0, 2)).toEqual([expect.stringMatching(/^I'm \w+, the virtual assistant\.$/), 'How may I help you today?']);
      await until(() => pbx.played.length > 20);
      expect(stt.received).toBeGreaterThan(0); // caller audio is reaching recognition

      // The stream never stops, even with nothing to say: a stopped RTP stream
      // makes the far end's jitter buffer resync and clip the next sentence.
      // At 50 frames a second, about 25 arrive in half a second either way.
      await until(() => pbx.played.length > 0 && pbx.played.slice(-10).every((f) => f.every((b) => b === 0)), 10_000);
      const before = pbx.played.length;
      await new Promise((r) => setTimeout(r, 500));
      const inHalfSecond = pbx.played.length - before;
      expect(inHalfSecond).toBeGreaterThanOrEqual(18);
      expect(inHalfSecond).toBeLessThanOrEqual(30);

      // The caller asks; the model calls the REAL search-knowledge tool.
      stt.events!.onInterim('what events');
      // The caller names the event, so the answer states nothing the test index lacks (unbackedFacts).
      stt.events!.onFinal('When is the Jos Carnival in December?', true);
      await until(() => assistant.said.some((s) => /Jos Carnival/.test(s)));
      // The REAL search-knowledge tool ran: its result reached the model, as a tool reply or in the line's note.
      const afterTool = modelCalls[modelCalls.length - 1];
      const toolReply = afterTool.find((m) => m.role === 'tool') as any;
      const note = afterTool.find((m) => m.role === 'user' && String(m.content).startsWith(PREFETCHED_SEARCH_NOTE)) as any;
      expect(toolReply ?? note).toBeTruthy();
      expect(JSON.parse(toolReply ? toolReply.content : String(note.content).slice(PREFETCHED_SEARCH_NOTE.length + 1))).toHaveProperty('ok');

      // The caller is done: the line plays the approved farewell itself, with no model call, and hangs up.
      const asked = modelCalls.length;
      stt.events!.onFinal('No thank you, goodbye.', true);
      await pbx.closed; // the server ended the AudioSocket leg
      expect(modelCalls.length).toBe(asked);
      expect(assistant.said.slice(-2)).toEqual(['We wish you a pleasant day.', 'Goodbye.']);
    } finally {
      pbx.stop();
    }

    // The dialplan asks what happened: completed → hang up, not fallback.
    const out = await request(app.getHttpServer()).get(`/api/voice-local/outcome/${uuid}`).query({ secret: SECRET });
    expect(out.text).toBe('completed');

    // Recorded through the one ingestion path, with our own recording.
    let log: any = null;
    for (let i = 0; i < 100 && !(log?.recordingUrl); i++) {
      log = await prisma.callLog.findUnique({ where: { callSid: `local-${uuid}` } });
      if (!log?.recordingUrl) await new Promise((r) => setTimeout(r, 100));
    }
    expect(log).toBeTruthy();
    expect(log.organizationId).toBe(tenant.orgId);
    expect(log.provider).toBe('SIP_TRUNK');
    expect(log.direction).toBe('INBOUND');
    expect(log.fromNumber).toBe('+2348031110001');
    expect(log.transcript).toContain('When is the Jos Carnival in December?');
    expect(log.recordingUrl).toMatch(/^local:/);

    // The check on every finished call ran, and stored codes and turns only: no caller's words.
    let quality: any = null;
    for (let i = 0; i < 50 && !quality; i++) {
      quality = await prisma.systemEvent.findFirst({ where: { kind: 'call_quality', detail: { path: ['callSid'], equals: `local-${uuid}` } } });
      if (!quality) await new Promise((r) => setTimeout(r, 100));
    }
    expect(quality).toBeTruthy();
    expect(['ok', 'flagged']).toContain(quality.status);
    expect(JSON.stringify(quality.detail)).not.toMatch(/Carnival|goodbye|December/i);

    // An officer can play it back; it is a real WAV of both sides.
    const rec = await request(app.getHttpServer())
      .get(`/api/calls/${log.id}/recording`)
      .set('Authorization', `Bearer ${tenant.token}`)
      .buffer(true)
      .parse((r, cb) => {
        const chunks: Buffer[] = [];
        r.on('data', (c: Buffer) => chunks.push(c));
        r.on('end', () => cb(null, Buffer.concat(chunks)));
      });
    expect(rec.status).toBe(200);
    const wav = Buffer.from(rec.body);
    expect(wav.subarray(0, 4).toString()).toBe('RIFF');
    expect(wav.readUInt16LE(22)).toBe(2); // caller and assistant, one channel each
  }, 30_000);

  it('the deploy\'s test call (post-deploy-call.ts) passes against the real line, and leaves NOTHING behind: no call log, no quality record, no contact', async () => {
    let uuid = '';
    const since = new Date();
    const contactsBefore = await prisma.contact.count({ where: { organizationId: tenant.orgId } });
    testCallTurns = 1;
    const stages = await testCall(
      {
        register: async () => {
          const r = await request(app.getHttpServer()).post('/api/voice-local/register').type('form').send({ secret: SECRET, from: '+2348031119999', to: '', testCall: '1' });
          uuid = r.text.split(' ')[1] ?? '';
          return r.text;
        },
        outcome: async (id) => (await request(app.getHttpServer()).get(`/api/voice-local/outcome/${id}`).query({ secret: SECRET })).text,
        host: '127.0.0.1',
        port,
        // The words are "heard" (scripted recognition) as their tone reaches the line.
        speak: async (text) => {
          setTimeout(() => stt.events?.onFinal(text, true), 150);
          return assistant.synthesize(text);
        },
      },
      // The fake voices speak 40 ms a word, so the thresholds are scaled down; the stages are the real ones.
      // pauseMs past the opening's own 1 s break, as in production, so the caller speaks after its question.
      { soundRms: 400, openingSoundMs: 300, pauseMs: 1_500, openingTimeoutMs: 10_000, replyTimeoutMs: 8_000, replySoundMs: 100, answerSoundMs: 100 },
    ).finally(() => void (testCallTurns = 0));
    expect(stages.map((s) => [s.stage, s.ok])).toEqual([
      ['register', true],
      ['opening', true],
      ['language', true],
      ['answer', true],
      ['outcome', true],
    ]);
    expect(uuid).toMatch(/^[0-9a-f-]{36}$/);
    // The model heard both of the test caller's turns: the call really went through recognition and the model.
    expect(modelCalls.some((m) => m.some((x) => x.role === 'user' && /Commissioner for Information/.test(String(x.content))))).toBe(true);
    // And the caller spoke after the opening, not into its pause.
    expect(modelCalls.some((m) => m.some((x) => x.role === 'user' && /while the greeting was still playing/.test(String(x.content))))).toBe(false);
    // Nothing kept: wait past the moment a citizen's call is recorded (the whole-call test sees it within a second).
    await new Promise((r) => setTimeout(r, 2_000));
    expect(await prisma.callLog.findUnique({ where: { callSid: `local-${uuid}` } })).toBeNull();
    expect(await prisma.systemEvent.count({ where: { kind: 'call_quality', detail: { path: ['callSid'], equals: `local-${uuid}` } } })).toBe(0);
    expect(await prisma.systemEvent.count({ where: { kind: 'voice_failover', createdAt: { gte: since } } })).toBe(0);
    expect(await prisma.contact.count({ where: { organizationId: tenant.orgId } })).toBe(contactsBefore);
  }, 40_000);

  it('a test call without the line\'s secret is refused like any other registration', async () => {
    const stages = await testCall({
      register: async () => (await request(app.getHttpServer()).post('/api/voice-local/register').type('form').send({ secret: 'wrong', from: '', to: '', testCall: '1' })).text,
      outcome: async () => '',
      host: '127.0.0.1',
      port,
      speak: async () => Buffer.alloc(0),
    });
    expect(stages).toHaveLength(1);
    expect(stages[0]).toMatchObject({ stage: 'register', ok: false });
  });

  it('falls back to ElevenLabs when speech recognition cannot connect — the caller is never left in silence', async () => {
    const since = new Date();
    stt.fail = true;
    const reg = await register('+2348031110002');
    const uuid = reg.text.split(' ')[1];
    const pbx = asterisk(uuid);
    try {
      await pbx.closed;
    } finally {
      pbx.stop();
    }
    const out = await request(app.getHttpServer()).get(`/api/voice-local/outcome/${uuid}`).query({ secret: SECRET });
    expect(out.text).toBe('fallback');
    // Counted for the System Health page, with the real reason.
    let recorded = 0;
    for (let i = 0; i < 50 && !recorded; i++) {
      recorded = await prisma.systemEvent.count({ where: { kind: 'voice_failover', status: 'deepgram', createdAt: { gte: since } } });
      if (!recorded) await new Promise((r) => setTimeout(r, 100));
    }
    expect(recorded).toBe(1);
  }, 15_000);

  it('falls back when the assistant voice fails during the opening', async () => {
    assistant = new FakeEngine('azure', true);
    const reg = await register('+2348031110003');
    const uuid = reg.text.split(' ')[1];
    const pbx = asterisk(uuid);
    try {
      await pbx.closed;
    } finally {
      pbx.stop();
    }
    expect((await request(app.getHttpServer()).get(`/api/voice-local/outcome/${uuid}`).query({ secret: SECRET })).text).toBe('fallback');
  }, 15_000);

  it('speaks the Governor part in the assistant voice when his recording cannot be made', async () => {
    governor = new FakeEngine('elevenlabs', true);
    const reg = await register('+2348031110004');
    const pbx = asterisk(reg.text.split(' ')[1]);
    try {
      // The opening's sentences are synthesised in parallel (and PLAYED in
      // order), so the fallback Governor line is not necessarily said first.
      await until(() => assistant.said.length >= 2);
      expect(assistant.said.some((t) => /^Good (morning|afternoon|evening), and welcome to the Test Citizen Contact Centre/.test(t))).toBe(true);
    } finally {
      pbx.hangUp();
      pbx.stop();
    }
  }, 15_000);

  it('passes the caller\'s audio to recognition while a slow opening is still being synthesised', async () => {
    // Before: audio was held back until the whole opening was ready, one
    // second kept and the rest dropped, so Deepgram heard nothing, closed
    // (1011) after ~10 s and the call failed over. A cold speech cache after a
    // voice change made exactly that happen on a real call.
    assistant = new FakeEngine('azure', false, 2_500);
    governor = new FakeEngine('elevenlabs', false, 2_500);
    const reg = await register('+2348031110006');
    const pbx = asterisk(reg.text.split(' ')[1]);
    try {
      await new Promise((r) => setTimeout(r, 2_000)); // the opening is not ready yet
      expect(assistant.said).toEqual([]);
      expect(stt.received).toBeGreaterThan(70); // ~2 s at 50 frames/s, not the 50 a buffer kept
    } finally {
      pbx.hangUp();
      pbx.stop();
    }
  }, 15_000);

  it('never keeps a clip the listener hears reading punctuation aloud, and says so in the log', async () => {
    const warned: string[] = [];
    const spy = jest.spyOn((voice as any).log, 'warn').mockImplementation((m: any) => void warned.push(String(m)));
    const keep = (voice as any).clipCheck;
    (voice as any).clipCheck = async (text: string) => ({ ok: false, heard: `${text} full stop`, extras: ['full stop'] });
    try {
      const text = 'Thank you for your patience while I look into that.';
      const speech: CachedSpeech = (voice as any).spoken(assistant);
      await speech.speak(text);
      await speech.settle();
      const cache = (voice as any).cache as TtsCache;
      await cache.flush();
      expect(speech.peek(text)).toBeNull();
      expect(warned.some((l) => l.startsWith('voice_local_clip_not_kept said=["full stop"]'))).toBe(true);
      // The sentence itself stays out of the log: it can be about the caller.
      expect(warned.some((l) => l.includes(text))).toBe(false);
    } finally {
      (voice as any).clipCheck = keep;
      spy.mockRestore();
    }
  });

  it('logs, when the call ends, how much of the caller reached us: audio, voice and words', async () => {
    // A live call on 27 Nov: the agent asked its question and never heard the
    // answer, and nothing in the log said whether the caller's audio had
    // arrived at all. The recording's caller side was zero for the whole call.
    const logged: string[] = [];
    const spy = jest.spyOn((voice as any).log, 'log').mockImplementation((m: any) => void logged.push(String(m)));
    const reg = await register('+2348031110011');
    const uuid = reg.text.split(' ')[1];
    const pbx = asterisk(uuid);
    try {
      await until(() => stt.events !== null);
      await new Promise((r) => setTimeout(r, 400)); // silence from the line
      pbx.talking(true);
      await new Promise((r) => setTimeout(r, 1_000)); // a second of voice
      pbx.talking(false);
      stt.events!.onInterim('yes I am');
      stt.events!.onFinal('Yes, I am.', false);
      await new Promise((r) => setTimeout(r, 200));
      pbx.hangUp();
      await until(() => logged.some((l) => l.startsWith(`voice_local_call_ended uuid=${uuid}`)), 8_000);
      const line = logged.find((l) => l.startsWith(`voice_local_call_ended uuid=${uuid}`))!;
      const num = (k: string) => Number(line.match(new RegExp(`${k}=([\\d.]+)`))![1]);
      expect(num('caller_audio_secs')).toBeGreaterThanOrEqual(1.4);
      expect(num('caller_voice_secs')).toBeGreaterThanOrEqual(0.8);
      expect(num('caller_voice_secs')).toBeLessThanOrEqual(1.3);
      expect(num('caller_peak')).toBeGreaterThan(3_000);
      expect(num('heard_interim')).toBe(1);
      expect(num('heard_final')).toBe(1);
      // The model's token use is on the same line (1 Dec 2026), whatever the fake model reported.
      for (const k of ['llm_requests', 'llm_warmups', 'llm_prompt_tokens', 'llm_cached_tokens', 'llm_output_tokens']) expect(line).toMatch(new RegExp(`${k}=\\d+`));
    } finally {
      spy.mockRestore();
      pbx.stop();
    }
  }, 20_000);

  // Owner, 19 Dec 2026: the thank-you filler talked over callers who paused mid-sentence (call fbea27ba). Off by default.
  it('by default no thank-you filler plays, even when the reply is slow', async () => {
    const was = process.env.LOCAL_VOICE_THANKS_FILLER;
    delete process.env.LOCAL_VOICE_THANKS_FILLER;
    const logged: string[] = [];
    const spy = jest.spyOn((voice as any).log, 'log').mockImplementation((m: any) => void logged.push(String(m)));
    // Its own reply text: the speech cache is shared, and a reply cached here would be instant in the next test.
    const savedLlm = voice.llm;
    voice.llm = async function* (): AsyncGenerator<LlmEvent> {
      yield { type: 'text', delta: 'Thank you. Which community in Plateau State is that?' };
    };
    const reg = await register('+2348031110017');
    const pbx = asterisk(reg.text.split(' ')[1]);
    try {
      await until(() => stt.events !== null);
      const cache = (voice as any).cache as TtsCache;
      for (const t of ALL_FILLERS) await new CachedSpeech(assistant, cache).speak(t, { alwaysCache: true });
      await until(() => pbx.played.length > 100 && pbx.played.slice(-70).every((f) => f.every((b) => b === 0)), 10_000);
      assistant.delayMs = 2_000;
      stt.events!.onFinal('Hello there.', true);
      await until(() => logged.some((l) => l.startsWith('voice_local_turn')), 6_000);
      expect(logged.some((l) => l.startsWith('voice_local_ack'))).toBe(false);
    } finally {
      voice.llm = savedLlm;
      process.env.LOCAL_VOICE_THANKS_FILLER = was;
      if (was === undefined) delete process.env.LOCAL_VOICE_THANKS_FILLER;
      spy.mockRestore();
      pbx.hangUp();
      pbx.stop();
    }
  }, 20_000);

  it('says a short acknowledgement from disk when the reply is slow to synthesise, and logs where the wait went', async () => {
    const logged: string[] = [];
    const spy = jest.spyOn((voice as any).log, 'log').mockImplementation((m: any) => void logged.push(String(m)));
    const reg = await register('+2348031110007');
    const pbx = asterisk(reg.text.split(' ')[1]);
    try {
      await until(() => stt.events !== null);
      // The fillers are on disk (the prerender puts them there on the server).
      const cache = (voice as any).cache as TtsCache;
      for (const t of ALL_FILLERS) await new CachedSpeech(assistant, cache).speak(t, { alwaysCache: true });
      // The opening has finished playing: silence for longer than its own 1 s pause.
      await until(() => pbx.played.length > 100 && pbx.played.slice(-70).every((f) => f.every((b) => b === 0)), 10_000);
      assistant.delayMs = 2_000; // a slow provider for the reply
      const asked = Date.now();
      stt.events!.onFinal('Hello there.', true);
      await until(() => logged.some((l) => l.startsWith('voice_local_ack')), 3_000);
      expect(Date.now() - asked).toBeLessThan(1_800); // well before the 2 s reply
      await until(() => logged.some((l) => l.startsWith('voice_local_turn')), 6_000);
      const turn = JSON.parse(logged.find((l) => l.startsWith('voice_local_turn'))!.replace(/^[^{]*/, ''));
      expect(turn.first_audio_ms).toBeGreaterThanOrEqual(2_000);
      expect(turn.model_ms).toBeLessThan(1_000);
    } finally {
      spy.mockRestore();
      pbx.hangUp();
      pbx.stop();
    }
  }, 20_000);

  it('fillers on a whole call (owner, 16 Dec 2026): none when the reply is quick, at most one thank-you per call, none on distress, and no double thanks', async () => {
    const logged: string[] = [];
    const spy = jest.spyOn((voice as any).log, 'log').mockImplementation((m: any) => void logged.push(String(m)));
    const cache = (voice as any).cache as TtsCache;
    for (const t of ALL_FILLERS) await new CachedSpeech(assistant, cache).speak(t, { alwaysCache: true });
    const savedLlm = voice.llm;
    let slow = false;
    let n = 0;
    voice.llm = async function* (): AsyncGenerator<LlmEvent> {
      n++;
      if (slow) await new Promise((r) => setTimeout(r, 2_200)); // slower than ACK_AFTER_MS (1.5 s)
      yield { type: 'text', delta: `Thank you. Which ward is number ${n} in?` };
    };
    const acks = () => logged.filter((l) => l.startsWith('voice_local_ack')).map((l) => JSON.parse(l.replace(/^[^{]*/, '')).text as string);
    const turns = () => logged.filter((l) => l.startsWith('voice_local_turn')).length;
    /** One call: `first` is said first, then a slow turn for each of `answers`. Returns the fillers it heard. */
    const call = async (from: string, first: string, answers: string[], expected: (i: number) => number) => {
      logged.length = 0;
      const reg = await register(from);
      const pbx = asterisk(reg.text.split(' ')[1]);
      try {
        await until(() => stt.events !== null);
        await until(() => pbx.played.length > 100 && pbx.played.slice(-70).every((f) => f.every((b) => b === 0)), 10_000);
        // A quick reply: no filler.
        slow = false;
        stt.events!.onFinal(first, true);
        await until(() => turns() === 1, 6_000);
        await new Promise((r) => setTimeout(r, 400));
        expect(acks()).toEqual([]);
        slow = true;
        // Every reply asks ("Which ward is number N in?"), so each slow turn is an answer to the agent.
        for (let i = 0; i < answers.length; i++) {
          const before = turns();
          stt.events!.onFinal(answers[i], true);
          await until(() => turns() === before + 1, 8_000);
          await new Promise((r) => setTimeout(r, 500));
          expect(acks()).toHaveLength(expected(i)); // at most one thank-you filler in the whole call
        }
        return acks();
      } finally {
        pbx.hangUp();
        pbx.stop();
        stt.events = null;
      }
    };
    try {
      const answers = ['Answer number 0.', 'Answer number 1.', 'Answer number 2.'];
      const calm = await call('+2348031110041', 'I want to ask about the carnival.', answers, () => 1);
      expect(calm).toHaveLength(1);
      for (const line of calm) expect(THANKS_LINES.en).toContain(line); // thank-yous only
      // The reply after a filler does not open with "Thank you." again.
      expect(assistant.said.some((t) => /^Which ward is number \d+ in\?$/.test(t))).toBe(true);

      // Words of distress are never thanked, even in answer to a question.
      const distress = await call('+2348031110042', 'There was a fire in our market and people are hurt.', ['People are bleeding, please help.', 'The fire is still burning.'], () => 0);
      expect(distress).toEqual([]);
    } finally {
      voice.llm = savedLlm;
      spy.mockRestore();
    }
  }, 120_000);

  it('a caller who talks over a filler stops it at once', async () => {
    const logged: string[] = [];
    const spy = jest.spyOn((voice as any).log, 'log').mockImplementation((m: any) => void logged.push(String(m)));
    const cache = (voice as any).cache as TtsCache;
    // Each filler 3 s long here (the fake voice's own clips are 0.1 s, over before anyone could talk over them).
    const long = Buffer.alloc(3 * 8000 * 2);
    for (let i = 0; i < long.length / 2; i++) long.writeInt16LE(Math.round(4000 * Math.sin(i / 3)), i * 2);
    const keyed = new CachedSpeech(assistant, cache);
    const before = new Map(ALL_FILLERS.map((t) => [t, cache.get(keyed.key(t))]));
    for (const t of ALL_FILLERS) cache.put(keyed.key(t), long);
    const savedLlm = voice.llm;
    voice.llm = async function* (_m, _t, signal): AsyncGenerator<LlmEvent> {
      await new Promise((r) => setTimeout(r, 4_000));
      if (!signal?.aborted) yield { type: 'text', delta: 'Which ward is that in?' };
    };
    const reg = await register('+2348031110043');
    const pbx = asterisk(reg.text.split(' ')[1]);
    try {
      await until(() => stt.events !== null);
      await until(() => pbx.played.length > 100 && pbx.played.slice(-70).every((f) => f.every((b) => b === 0)), 10_000);
      stt.events!.onFinal('I am calling about the water supply.', true);
      await until(() => logged.some((l) => l.startsWith('voice_local_ack')), 3_000);
      await until(() => pbx.played.slice(-3).some((f) => f.some((b) => b !== 0)), 2_000); // the filler is playing
      pbx.talking(true);
      await new Promise((r) => setTimeout(r, 300));
      // Before the real reply has started, the caller speaking again means
      // they had not finished: the half-made reply is dropped and the filler
      // with it (the same as a reply cut off by the caller).
      stt.events!.onInterim('wait wait please');
      await until(() => logged.some((l) => l.startsWith('voice_local_continuation')), 2_000);
      // Within a few frames the line is quiet: the rest of the 3 s filler is not played.
      await new Promise((r) => setTimeout(r, 200));
      expect(logged.find((l) => l.startsWith('voice_local_ack'))).toBeTruthy();
      expect(pbx.played.slice(-5).every((f) => f.every((x) => x === 0))).toBe(true);
    } finally {
      for (const [t, a] of before) if (a) cache.put(keyed.key(t), a);
      voice.llm = savedLlm;
      spy.mockRestore();
      pbx.talking(false);
      pbx.hangUp();
      pbx.stop();
    }
  }, 30_000);

  it('the language question: Hausa and Pidgin switch the call in code, English gets the welcome at once, and a caller who skips it is asked again', async () => {
    const logged: string[] = [];
    const spy = jest.spyOn((voice as any).log, 'log').mockImplementation((m: any) => void logged.push(String(m)));
    const savedStt = voice.stt;
    const savedLlm = voice.llm;
    const sttLanguages: string[] = [];
    process.env.LOCAL_VOICE_ASK_LANGUAGE = '1';
    voice.stt = async (events, opts) => {
      sttLanguages.push(opts?.language ?? 'en');
      stt.events = events;
      return { send: () => void stt.received++, close: () => undefined };
    };
    let calls: ChatMessage[][] = [];
    let slow = 0;
    voice.llm = async function* (messages): AsyncGenerator<LlmEvent> {
      calls.push(messages.map((m) => ({ ...m })) as ChatMessage[]);
      if (slow) await new Promise((r) => setTimeout(r, slow));
      yield { type: 'text', delta: 'Ina kwana. Me zan iya taimaka maka da shi?' };
    };
    const lastUser = (m: ChatMessage[]) => m.filter((x) => x.role === 'user').map((x) => x.content as string);
    const call = async (from: string, answer: string, then: (pbx: ReturnType<typeof asterisk>) => Promise<void>) => {
      logged.length = 0;
      sttLanguages.length = 0;
      calls = [];
      slow = 0;
      const reg = await register(from);
      const uuid = reg.text.split(' ')[1];
      const pbx = asterisk(uuid);
      try {
        await until(() => stt.events !== null);
        await until(() => pbx.played.length > 100 && pbx.played.slice(-70).every((f) => f.every((b) => b === 0)), 10_000);
        stt.events!.onFinal(answer, true);
        await then(pbx);
      } finally {
        pbx.hangUp();
        pbx.stop();
        stt.events = null;
      }
      return uuid;
    };
    try {
      const hausaCall = await call('+2348031110051', 'Hausa.', async () => {
        await until(() => logged.some((l) => l.startsWith('voice_local_language_switched')), 5_000);
        // Recognition reconnected in Hausa; the instant Hausa welcome played with zero LLM round trip.
        expect(sttLanguages).toEqual(['en', 'ha']);
        expect(JSON.parse(logged.find((l) => l.startsWith('voice_local_language_switched'))!.replace(/^[^{]*/, ''))).toMatchObject({ language: 'ha', stt: 'ha' });
        expect(calls).toHaveLength(0);
        // Next turn goes to the model with the Hausa lock note; no English filler plays even when slow.
        await new Promise((r) => setTimeout(r, 600));
        slow = 1_500;
        stt.events!.onFinal('Hanyar mu ta lalace.', true);
        await until(() => calls.length === 1, 5_000);
        expect(lastUser(calls[0]).slice(-3)).toEqual([
          '[The caller chose Hausa for this call. Reply only in Hausa from now on.]',
          'Hausa.',
          'Hanyar mu ta lalace.',
        ]);
        await new Promise((r) => setTimeout(r, 1_800));
        expect(logged.some((l) => l.startsWith('voice_local_ack'))).toBe(false);
      });
      // What the caller heard: the opening ended with the approved question, not "How may I help you today?".
      let heard = '';
      for (let i = 0; i < 100 && !heard.includes('Which language'); i++) {
        heard = (await prisma.callLog.findUnique({ where: { callSid: `local-${hausaCall}` } }))?.transcript ?? '';
        if (!heard.includes('Which language')) await new Promise((r) => setTimeout(r, 100));
      }
      const opening = heard.split('\n')[0];
      expect(opening).toContain('Which language would you prefer: English, Hausa, or Pidgin?');
      expect(opening).not.toContain('How may I help you today?');

      await call('+2348031110052', 'Pidgin please.', async () => {
        await until(() => logged.some((l) => l.startsWith('voice_local_language_switched')), 5_000);
        expect(sttLanguages).toEqual(['en']); // Pidgin is heard by the English recogniser
        expect(calls).toHaveLength(0); // instant Pidgin welcome from disk, no model round trip
        await new Promise((r) => setTimeout(r, 400));
        stt.events!.onFinal('Our road spoil.', true);
        await until(() => calls.length === 1, 5_000);
        expect(lastUser(calls[0]).some((t) => /^\[The caller chose Nigerian Pidgin for this call/.test(t))).toBe(true);
      });

      const englishCall = await call('+2348031110053', 'English.', async () => {
        await until(() => logged.some((l) => l.startsWith('voice_local_language_answer')), 5_000);
        await new Promise((r) => setTimeout(r, 1_000));
        expect(calls).toHaveLength(0); // said by the line itself: no model round trip
        expect(sttLanguages).toEqual(['en']);
        expect(logged.some((l) => l.startsWith('voice_local_language_switched'))).toBe(false);
      });
      // What was said, in order: the question, "English.", then the welcome the opening held back.
      let said = '';
      for (let i = 0; i < 100 && !/English\.[\s\S]*How may I help you today\?/.test(said); i++) {
        said = (await prisma.callLog.findUnique({ where: { callSid: `local-${englishCall}` } }))?.transcript ?? '';
        if (!/English\.[\s\S]*How may I help you today\?/.test(said)) await new Promise((r) => setTimeout(r, 100));
      }
      expect(said).toMatch(/Which language would you prefer: English, Hausa, or Pidgin\?[\s\S]*English\.[\s\S]*How may I help you today\?/);

      // A returning caller whose saved language is Hausa is still asked (owner, 30 Nov 2026): recognition
      // starts in English, and the caller can choose English this time and be heard.
      await prisma.contact.create({ data: { organizationId: tenant.orgId, phoneNumber: '+2348031110055', fullName: 'Ladi Gyang', preferredLanguage: 'Hausa' } });
      const savedHausaCall = await call('+2348031110055', 'English.', async () => {
        await until(() => logged.some((l) => l.startsWith('voice_local_language_answer')), 5_000);
        await new Promise((r) => setTimeout(r, 600));
        expect(sttLanguages).toEqual(['en']);
        expect(logged.some((l) => l.startsWith('voice_local_language_switched'))).toBe(false);
      });
      let savedHeard = '';
      for (let i = 0; i < 100 && !savedHeard.includes('Which language'); i++) {
        savedHeard = (await prisma.callLog.findUnique({ where: { callSid: `local-${savedHausaCall}` } }))?.transcript ?? '';
        if (!savedHeard.includes('Which language')) await new Promise((r) => setTimeout(r, 100));
      }
      expect(savedHeard.split('\n')[0]).toContain('Which language would you prefer: English, Hausa, or Pidgin?');

      await call('+2348031110054', 'I want to report a broken pipe in my street near the school.', async () => {
        // Not a choice: nothing moves on until they choose (owner, 22 Dec 2026).
        await until(() => logged.some((l) => l.startsWith('voice_local_language_answer')), 5_000);
        await new Promise((r) => setTimeout(r, 1_500));
        expect(calls).toHaveLength(0);
        // Once they have, the model has what they said first.
        stt.events!.onFinal('English.', true);
        await new Promise((r) => setTimeout(r, 1_500));
        expect(calls).toHaveLength(0);
        stt.events!.onFinal('My name is Joy Sunday.', true);
        await until(() => calls.length === 1, 5_000);
        expect(lastUser(calls[0]).slice(-3)).toEqual(['I want to report a broken pipe in my street near the school.', 'English.', 'My name is Joy Sunday.']);
        expect(sttLanguages).toEqual(['en']);
      });
    } finally {
      process.env.LOCAL_VOICE_ASK_LANGUAGE = '0';
      voice.stt = savedStt;
      voice.llm = savedLlm;
      spy.mockRestore();
    }
  }, 120_000);

  it('with LOCAL_VOICE_ASSISTANT_GENDER=female every call gets a female assistant: her name, the Governor naming her, the female voice', async () => {
    const savedEngine = voice.assistantEngine;
    const savedGender = process.env.LOCAL_VOICE_ASSISTANT_GENDER;
    const asked: Array<string | undefined> = [];
    voice.assistantEngine = (gender) => {
      asked.push(gender);
      return Object.assign(assistant, { name: 'spitch' }); // a voice with both genders, as Spitch is
    };
    try {
      for (const [setting, roster] of [['female', PLATEAU_FEMALE_NAMES], ['male', PLATEAU_MALE_NAMES]] as const) {
        process.env.LOCAL_VOICE_ASSISTANT_GENDER = setting;
        for (let i = 0; i < 4; i++) {
          asked.length = 0;
          assistant.said = [];
          governor.said = [];
          const reg = await register(`+23480311200${setting === 'female' ? 1 : 2}${i}`);
          const pbx = asterisk(reg.text.split(' ')[1]);
          try {
            await until(() => assistant.said.some((t) => /^I'm \S+, the virtual assistant\.$/.test(t)));
            const name = assistant.said.find((t) => /^I'm \S+, the virtual assistant\.$/.test(t))!.match(/^I'm (\S+),/)![1];
            expect(roster as readonly string[]).toContain(name);
            expect(governor.said[0]).toContain(name); // the Governor introduces the same assistant
            // The voice asked for: the probe (no gender), then only the chosen gender.
            expect(asked.filter(Boolean)).toEqual([setting]);
          } finally {
            pbx.hangUp();
            pbx.stop();
          }
        }
      }
    } finally {
      voice.assistantEngine = savedEngine;
      if (savedGender === undefined) delete process.env.LOCAL_VOICE_ASSISTANT_GENDER;
      else process.env.LOCAL_VOICE_ASSISTANT_GENDER = savedGender;
    }
  }, 60_000);

  it('logs how long recognition took to decide the caller had finished (endpoint_ms)', async () => {
    const logged: string[] = [];
    const spy = jest.spyOn((voice as any).log, 'log').mockImplementation((m: any) => void logged.push(String(m)));
    const reg = await register('+2348031110012');
    const pbx = asterisk(reg.text.split(' ')[1]);
    try {
      await until(() => stt.events !== null);
      await until(() => pbx.played.length > 100 && pbx.played.slice(-70).every((f) => f.every((b) => b === 0)), 10_000);
      stt.events!.onInterim('my name is');
      stt.events!.onInterim('my name is Steven');
      await new Promise((r) => setTimeout(r, 700)); // recognition waiting for silence
      stt.events!.onFinal('My name is Steven.', true, 430); // the end-of-turn result does not restart the wait
      await until(() => logged.some((l) => l.startsWith('voice_local_turn')), 6_000);
      const turn = JSON.parse(logged.find((l) => l.startsWith('voice_local_turn'))!.replace(/^[^{]*/, ''));
      expect(turn.endpoint_ms).toBeGreaterThanOrEqual(650);
      expect(turn.endpoint_ms).toBeLessThan(1_500);
      // How the turn ended and each step of the wait.
      expect(turn).toMatchObject({ ended_by: 'speech_final', silence_heard_ms: 430 });
      expect(turn.first_sentence_ms).toBeGreaterThanOrEqual(turn.model_ms);
      expect(turn.first_clip_ms).toBeGreaterThanOrEqual(turn.first_sentence_ms);
      expect(turn.first_audio_ms).toBeGreaterThanOrEqual(turn.first_clip_ms);
      // The next turn has only its end-of-turn result: no time is known, and the last turn's words are not reused.
      await new Promise((r) => setTimeout(r, 300));
      await until(() => pbx.played.slice(-70).every((f) => f.every((b) => b === 0)), 10_000); // the reply has played
      stt.events!.onFinal('Yes.', true);
      await until(() => logged.filter((l) => l.startsWith('voice_local_turn')).length >= 2, 8_000);
      const next = JSON.parse(logged.filter((l) => l.startsWith('voice_local_turn'))[1].replace(/^[^{]*/, ''));
      expect(next.endpoint_ms).toBeNull();
      expect(next.ended_by).toBe('speech_final');
      expect(next.silence_heard_ms).toBeNull(); // not given by recognition: not invented
    } finally {
      spy.mockRestore();
      pbx.hangUp();
      pbx.stop();
    }
  }, 20_000);

  it('sends every call the SAME script up front, with this call\'s values after it, and warms the cache with it', async () => {
    warmed = [];
    for (const from of ['+2348031110008', '+2348031110009']) {
      const reg = await register(from);
      const pbx = asterisk(reg.text.split(' ')[1]);
      try {
        await until(() => warmed.length >= (from.endsWith('8') ? 1 : 2));
      } finally {
        pbx.hangUp();
        pbx.stop();
      }
    }
    const [a, b] = warmed.map((m) => String(m[0].content));
    const head = (p: string) => p.slice(0, p.indexOf('## This call'));
    expect(head(a).length).toBeGreaterThan(10_000);
    expect(head(a)).toBe(head(b)); // byte-identical across calls: cacheable
    expect(head(a)).toContain('{{representative_name}}'); // unfilled
    expect(a).toMatch(/- \{\{representative_name\}\} = "\w+"/); // the value, after it
    expect(a).toMatch(/Never say you have updated, saved/);
  }, 30_000);

  it('a slow first render of an opening sentence is retried, not handed to the backup agent', async () => {
    // Production, after a speed change: every opening clip had to be made
    // again, the recording notice overran the time limit, and EVERY call
    // failed over to ElevenLabs ("opening: The operation was aborted due to timeout").
    const logged: string[] = [];
    const spy = jest.spyOn((voice as any).log, 'log').mockImplementation((m: any) => void logged.push(String(m)));
    (voice as any).cache = new TtsCache(fs.mkdtempSync(path.join(os.tmpdir(), 'ace-cold-'))); // cold, as after a speed change
    assistant.failOnce.add('How may I help you today?');
    const reg = await register('+2348031110010');
    const uuid = reg.text.split(' ')[1];
    const pbx = asterisk(uuid);
    try {
      await until(() => logged.some((l) => l.startsWith('voice_local_opening_retry')), 8_000);
      await until(() => assistant.said.includes('How may I help you today?'));
      await new Promise((r) => setTimeout(r, 300));
      expect(logged.some((l) => l.startsWith('voice_local_failed_over'))).toBe(false);
    } finally {
      spy.mockRestore();
      pbx.hangUp();
      pbx.stop();
    }
    await until(() => pbx.isClosed() || true);
    const out = await request(app.getHttpServer()).get(`/api/voice-local/outcome/${uuid}`).query({ secret: SECRET });
    expect(out.text).not.toBe('fallback');
  }, 20_000);

  it('after the prerender, a call synthesises none of the fixed opening sentences', async () => {
    const org = (await prisma.organization.findUnique({ where: { id: tenant.orgId } }))!;
    const cache = new TtsCache(fs.mkdtempSync(path.join(os.tmpdir(), 'ace-pre-')));
    (voice as any).cache = cache;
    const lines = assistantStaticLines(org as any);
    const r = await prerender(lines, new CachedSpeech(assistant, cache), cache, true, () => undefined);
    expect(r.failed).toEqual([]);
    assistant.said = [];
    const reg = await register('+2348031110011');
    const pbx = asterisk(reg.text.split(' ')[1]);
    try {
      await until(() => assistant.said.some((t) => /^I'm \w+, the virtual assistant\.$/.test(t)));
      await new Promise((r) => setTimeout(r, 300));
      // Only the sentence carrying this call's assistant name was made live.
      expect(assistant.said.filter((t) => lines.includes(t))).toEqual([]);
    } finally {
      pbx.hangUp();
      pbx.stop();
    }
  }, 20_000);

  it('takes an answer given in two halves as ONE turn, and never answers the first half', async () => {
    // Production: "I'm calling you from" was committed after a short pause,
    // the assistant asked its question again, and "Okay. Go ahead." was then
    // taken as a yes to the old location.
    const seen: ChatMessage[][] = [];
    voice.llm = (messages) => {
      seen.push(messages.map((m) => ({ ...m })) as ChatMessage[]);
      return (async function* () {
        await new Promise((r) => setTimeout(r, 600)); // the model takes a moment
        yield { type: 'text', delta: 'Thank you. Which ward is that in?' } as LlmEvent;
      })();
    };
    try {
      const reg = await register('+2348031110012');
      const pbx = asterisk(reg.text.split(' ')[1]);
      try {
        await until(() => stt.events !== null);
        // The opening has finished playing (silence for longer than its own 1 s pause).
        await until(() => pbx.played.length > 100 && pbx.played.slice(-70).every((f) => f.every((b) => b === 0)), 10_000);
        const before = assistant.said.length;
        stt.events!.onFinal("I'm calling you from", true);
        await new Promise((r) => setTimeout(r, 150)); // they carry on before any reply is heard
        stt.events!.onInterim('Rantya');
        stt.events!.onFinal('Rantya, Kabong ward.', true);
        await until(() => assistant.said.length > before, 5_000);
        await new Promise((r) => setTimeout(r, 900));
        const last = seen[seen.length - 1];
        const users = last.filter((m) => m.role === 'user').map((m) => m.content);
        expect(users).toEqual(["I'm calling you from Rantya, Kabong ward."]);
        // Exactly one reply was spoken, for the whole answer (the acknowledgements put on disk are not replies;
        // when a filler played at 350 ms, withoutEchoedAck strips the duplicated "Thank you.").
        const replies = assistant.said.slice(before).filter((t) => !ALL_FILLERS.includes(t));
        expect(replies).toHaveLength(1);
        expect(replies[0]).toMatch(/^(Thank you\. )?Which ward is that in\?$/);
        // And the model was asked once for the first half (dropped) and once for the whole: never answered twice.
        expect(seen.length).toBeLessThanOrEqual(2);
      } finally {
        pbx.hangUp();
        pbx.stop();
      }
    } finally {
      voice.llm = (messages) => asStream(scriptedModel(messages));
    }
  }, 20_000);

  it('"Good evening" said during the greeting is never taken as the answer to its question', async () => {
    // Production (call 55c886e5): the caller said "good evening" to the
    // Governor, recognition heard "Good.", and the reply "Thank you for
    // confirming that" played the moment "Are you still calling from
    // Rockhaven?" ended. The caller's real answer, "No", came after.
    assistant = new FakeEngine('azure', false, 400); // a greeting that takes a while
    (voice as any).cache = new TtsCache(fs.mkdtempSync(path.join(os.tmpdir(), 'ace-greet-'))); // every sentence synthesised here
    const reg = await register('+2348031110013');
    const pbx = asterisk(reg.text.split(' ')[1]);
    try {
      await until(() => stt.events !== null);
      await new Promise((r) => setTimeout(r, 150)); // the Governor's part is playing
      pbx.talking(true);
      stt.events!.onInterim('good evening');
      stt.events!.onFinal('Good.', true);
      pbx.talking(false);
      // The greeting plays to the end, untouched.
      await until(() => assistant.said.includes('How may I help you today?'), 8_000);
      await until(() => pbx.played.length > 100 && pbx.played.slice(-70).every((f) => f.every((b) => b === 0)), 10_000);
      expect(modelCalls).toEqual([]); // nothing was answered
      // The caller's actual answer is answered, and "Good." is not in what the model sees.
      stt.events!.onFinal('No, I have moved.', true);
      await until(() => modelCalls.length > 0, 5_000);
      const users = modelCalls[0].filter((m) => m.role === 'user').map((m) => m.content);
      expect(users).toEqual(['No, I have moved.']);
    } finally {
      pbx.hangUp();
      pbx.stop();
    }
  }, 30_000);

  it('a real statement made during the greeting is answered once the question has begun, marked as said before it', async () => {
    assistant = new FakeEngine('azure', false, 400);
    (voice as any).cache = new TtsCache(fs.mkdtempSync(path.join(os.tmpdir(), 'ace-greet-'))); // every sentence synthesised here
    const reg = await register('+2348031110014');
    const pbx = asterisk(reg.text.split(' ')[1]);
    try {
      await until(() => stt.events !== null);
      await new Promise((r) => setTimeout(r, 150));
      pbx.talking(true);
      stt.events!.onInterim('there is a fire');
      stt.events!.onFinal('There is a fire in my street.', true);
      pbx.talking(false);
      await new Promise((r) => setTimeout(r, 300));
      expect(modelCalls).toEqual([]); // held: the question has not been asked yet
      await until(() => modelCalls.length > 0, 10_000);
      // By then the question has been queued and the greeting was never cut.
      expect(assistant.said).toContain('How may I help you today?');
      const history = modelCalls[0];
      expect(history.map((m) => m.role)).toEqual(['system', 'assistant', 'user']);
      expect(history[2].content).toBe('(Said while the greeting was still playing, before you asked your question:) There is a fire in my street.');
    } finally {
      pbx.hangUp();
      pbx.stop();
    }
  }, 30_000);

  it('tells a reply to the greeting from a caller saying what they want', () => {
    for (const t of ['Good.', 'Good evening.', 'Hello?', 'Okay.', 'Thank you.', 'Yes.', 'Good afternoon, sir.']) expect(isGreetingReply(t)).toBe(true);
    for (const t of ['No.', 'There is a fire.', 'I want to report a broken borehole.', 'Rantya.', 'Good morning, I want to complain about the road.']) expect(isGreetingReply(t)).toBe(false);
  });

  it('a caller who hangs up is not handed to the backup agent', async () => {
    const reg = await register('+2348031110005');
    const uuid = reg.text.split(' ')[1];
    const pbx = asterisk(uuid);
    await until(() => assistant.said.length > 0);
    pbx.hangUp();
    pbx.stop();
    await until(() => voice.outcomeOf(uuid) !== 'unknown' && voice.outcomeOf(uuid) !== 'fallback');
    expect(voice.outcomeOf(uuid)).toBe('caller_hung_up');
  }, 15_000);
});

describe('voice-local: the Governor is only ever his approved recordings', () => {
  it('plays the three approved recordings; without them, his words in the assistant voice, never an AI copy of his', async () => {
    const savedEngine = voice.governorEngine;
    const savedSpitch = process.env.SPITCH_GOVERNOR_VOICE;
    const savedKey = process.env.SPITCH_API_KEY;
    voice.governorEngine = (LocalVoiceService as any).defaultGovernorEngine;
    try {
      const live = await (voice as any).governorVoice(tenant.orgId);
      expect(live?.engine?.name).toBe('governor-approved-wav');
      // The recordings missing, and a Spitch "Governor voice" configured (as on the server on 29 Nov 2026).
      process.env.SPITCH_GOVERNOR_VOICE = 'voice_clone_test';
      process.env.SPITCH_API_KEY = 'sp-test';
      const missing = jest.spyOn(StaticGovernorAudio, 'fromDisk').mockReturnValue(null);
      const errors = jest.spyOn((voice as any).log, 'error').mockImplementation(() => undefined);
      try {
        expect(await (voice as any).governorVoice(tenant.orgId)).toBeNull();
        expect(String(errors.mock.calls[0]?.[0])).toMatch(/voice_local_governor_recordings_missing/);
      } finally {
        missing.mockRestore();
        errors.mockRestore();
      }
      // The engine itself refuses to synthesise him.
      expect(() => (LocalVoiceService as any).defaultGovernorEngine('k')).toThrow(/never synthesised/);
    } finally {
      voice.governorEngine = savedEngine;
      if (savedSpitch === undefined) delete process.env.SPITCH_GOVERNOR_VOICE;
      else process.env.SPITCH_GOVERNOR_VOICE = savedSpitch;
      if (savedKey === undefined) delete process.env.SPITCH_API_KEY;
      else process.env.SPITCH_API_KEY = savedKey;
    }
  });
});

describe('voice-local: registration never costs a call', () => {
  it('refuses a wrong secret (the dialplan reads anything but ok as fallback)', async () => {
    const res = await register('+2348031110009', '+2348000000456', 'wrong');
    expect(res.status).toBe(403);
    expect(res.text.startsWith('ok')).toBe(false);
  });

  it('sends the call to ElevenLabs when switched off, or when a provider key is missing', async () => {
    process.env.LOCAL_VOICE_PIPELINE = '0';
    expect((await register('+2348031110010')).text).toBe('fallback disabled');
    process.env.LOCAL_VOICE_PIPELINE = '1';
    const keep = process.env.DEEPGRAM_API_KEY;
    delete process.env.DEEPGRAM_API_KEY;
    expect((await register('+2348031110010')).text).toBe('fallback not-ready');
    expect(voice.readiness().missing).toContain('DEEPGRAM_API_KEY');
    process.env.DEEPGRAM_API_KEY = keep;
  });

  it('a registration whose audio never arrives is fallback, and an unknown uuid is unknown', async () => {
    const uuid = (await register('+2348031110011')).text.split(' ')[1];
    expect(voice.outcomeOf(uuid)).toBe('fallback');
    expect(voice.outcomeOf('00000000-0000-0000-0000-000000000000')).toBe('unknown');
  });

  it('an AudioSocket connection with a uuid nobody registered is closed', async () => {
    const pbx = asterisk('11111111-2222-3333-4444-555555555555');
    await pbx.closed;
    pbx.stop();
    expect(voice.outcomeOf('11111111-2222-3333-4444-555555555555')).toBe('fallback');
  });
});

describe('voice-local: the waiting room (every line busy)', () => {
  const post = (path: string, body: Record<string, string>) =>
    request(app.getHttpServer()).post(`/api/voice-local/${path}`).type('form').send(body);
  const queueEvents = () =>
    prisma.systemEvent.findMany({ where: { kind: 'voice_queue', createdAt: { gte: started } }, orderBy: { createdAt: 'asc' } });
  let started: Date;
  beforeAll(() => {
    started = new Date(Date.now() - 1000);
  });
  afterAll(async () => {
    await prisma.systemEvent.deleteMany({ where: { kind: 'voice_queue', createdAt: { gte: started } } }).catch(() => undefined);
  });

  it('a caller who waited too long gets ONE callback request for the number they called from, marked for the officer', async () => {
    const from = '+2348031119001';
    const first = await post('queue-callback', { secret: SECRET, from, to: '+2348000000456' }).expect(200);
    expect(first.text).toMatch(/^ok \S+$/);
    const rows = await prisma.callbackRequest.findMany({ where: { organizationId: tenant.orgId, phoneNumber: from } });
    expect(rows).toHaveLength(1);
    expect(rows[0].reason).toBe(QUEUE_CALLBACK_REASON);
    expect(rows[0].status).toBe('PENDING');
    // Calling again while the first is still open: still one promise.
    expect((await post('queue-callback', { secret: SECRET, from, to: '+2348000000456' })).text).toMatch(/^ok /);
    expect(await prisma.callbackRequest.count({ where: { organizationId: tenant.orgId, phoneNumber: from } })).toBe(1);
    const cbs = async () => (await queueEvents()).filter((e) => e.status === 'callback');
    for (let i = 0; i < 100 && (await cbs()).length < 2; i++) await new Promise((r) => setTimeout(r, 30));
    const ev = await cbs();
    expect(ev.map((e) => (e.detail as any).duplicate)).toEqual([false, true]);
    // The caller's number is never in the event.
    expect(JSON.stringify(ev)).not.toContain('8031119001');
  });

  it('never promises a callback it cannot make: withheld or nonsense number, unknown dialled number, wrong secret', async () => {
    for (const from of ['', 'anonymous', 'Restricted', '123']) {
      expect((await post('queue-callback', { secret: SECRET, from, to: '+2348000000456' })).text).toBe('none withheld');
    }
    const slug = process.env.LOCAL_VOICE_ORGANIZATION_SLUG;
    delete process.env.LOCAL_VOICE_ORGANIZATION_SLUG;
    try {
      expect((await post('queue-callback', { secret: SECRET, from: '+2348031119002', to: '+2340000000000' })).text).toBe('none unknown-number');
    } finally {
      process.env.LOCAL_VOICE_ORGANIZATION_SLUG = slug;
    }
    const bad = await post('queue-callback', { secret: 'wrong', from: '+2348031119003', to: '+2348000000456' });
    expect(bad.status).toBe(403);
    expect(bad.text.startsWith('ok')).toBe(false);
    expect(await prisma.callbackRequest.count({ where: { organizationId: tenant.orgId, phoneNumber: { in: ['+2348031119002', '+2348031119003'] } } })).toBe(0);
  });

  it('records each waiting-room step as numbers only, and ignores anything else', async () => {
    expect((await post('queue-event', { secret: SECRET, event: 'joined', ticket: '7', waiting: '2' })).text).toBe('ok');
    expect((await post('queue-event', { secret: SECRET, event: 'admitted', ticket: '7', wait: '41' })).text).toBe('ok');
    expect((await post('queue-event', { secret: SECRET, event: 'drop table', ticket: '7' })).text).toBe('ignored');
    expect((await post('queue-event', { secret: SECRET, event: 'joined', ticket: '+2348031119004' })).text).toBe('ok');
    expect((await post('queue-event', { secret: 'wrong', event: 'joined', ticket: '8' })).status).toBe(403);
    const steps = async () => (await queueEvents()).filter((e) => e.status !== 'callback' && e.status !== 'callback_none');
    for (let i = 0; i < 100 && (await steps()).length < 3; i++) await new Promise((r) => setTimeout(r, 30));
    const ev = await steps();
    // In any order: each step is saved in the background, so two posted back to back can be saved either way
    // round (CI, 1 Dec 2026: "admitted" saved before "joined").
    const key = (x: unknown) => JSON.stringify(x);
    expect(ev.map((e) => [e.status, e.detail]).sort((a, b) => key(a).localeCompare(key(b)))).toEqual(
      [
        ['joined', { ticket: 7, waiting: 2 }],
        ['admitted', { ticket: 7, waitSeconds: 41 }],
        ['joined', {}], // a phone number is never kept, even sent as a ticket
      ].sort((a, b) => key(a).localeCompare(key(b))),
    );
  });
});

describe('voice-local: parts', () => {
  it('reassembles AudioSocket frames however TCP splits them', () => {
    const uuid = '0f0e0d0c-0b0a-0908-0706-050403020100';
    const stream = Buffer.concat([encodeFrame(KIND.UUID, uuidToPayload(uuid)), encodeFrame(KIND.AUDIO, Buffer.alloc(320, 7)), encodeFrame(KIND.HANGUP)]);
    const r = new FrameReader();
    const frames = [];
    for (let i = 0; i < stream.length; i += 5) frames.push(...r.push(stream.subarray(i, i + 5)));
    expect(frames.map((f) => f.kind)).toEqual([KIND.UUID, KIND.AUDIO, KIND.HANGUP]);
    expect(uuidFromPayload(frames[0].payload)).toBe(uuid);
    expect(frames[1].payload.length).toBe(320);
  });

  it('offers the model the catalog tools WITHOUT the parameters the platform supplies', async () => {
    const defs = localToolDefinitions();
    const names = defs.map((d) => d.function.name);
    expect(names).toContain('create-ticket');
    expect(names).toContain('end_call');
    expect(names).not.toContain('handoff');
    for (const d of defs) {
      expect(Object.keys(d.function.parameters.properties as object)).not.toContain('phoneNumber');
      expect(Object.keys(d.function.parameters.properties as object)).not.toContain('conversationId');
      expect((d.function.parameters.required as string[]).includes('phoneNumber')).toBe(false);
    }
    // ...and the session fills them, whatever the model tries to pass.
    const seen: any[] = [];
    const fakeTools: any = { checkBooking: async (_o: string, phone: string) => (seen.push(phone), { ok: true, message: 'none' }) };
    await runLocalTool(fakeTools, 'check-booking', { phoneNumber: '+2340000000000' }, { organizationId: 'o', callerNumber: '+2348031110012', conversationId: 'local-x' });
    expect(seen).toEqual(['+2348031110012']);
    // A tool that throws is an honest failure for the model, not a dead line.
    const r: any = await runLocalTool({ searchKnowledge: async () => { throw new Error('db down'); } } as any, 'search-knowledge', { query: 'x' }, { organizationId: 'o', callerNumber: '', conversationId: 'c' });
    expect(r.ok).toBe(false);
  });

  it('keeps general phrases on disk and never a number or the caller’s name', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ace-tts-'));
    const engine = new FakeEngine('azure');
    const speech = new CachedSpeech(engine, new TtsCache(dir));
    expect((await speech.speak('One moment, please.')).cached).toBe(false);
    expect((await speech.speak('One moment, please.')).cached).toBe(true);
    expect(engine.said).toEqual(['One moment, please.']);
    await speech.speak('Your reference is 4 8 2 1 3.');
    await speech.speak('Your reference is 4 8 2 1 3.');
    await speech.speak('Welcome back, Amina.', { personal: ['Amina'] });
    await speech.speak('Welcome back, Amina.', { personal: ['Amina'] });
    expect(engine.said.length).toBe(5);
    expect(isCacheable('Good morning, and welcome.')).toBe(true);
    expect(isCacheable('Call 112 now.')).toBe(false);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('evicts the least recently used clips past the size limit', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ace-tts-'));
    const cache = new TtsCache(dir, 2_500);
    for (let i = 0; i < 5; i++) cache.put(TtsCache.keyOf({ i }, 'x'), Buffer.alloc(1000));
    await cache.flush(); // written in the background
    expect(cache.sweep()).toBeGreaterThanOrEqual(2000);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('splits the opening into the Governor, the pause and the assistant', () => {
    expect(openingSegments('<governor>Good morning, welcome.</governor> <break time="1.0s" /> I\'m Dalyop. How may I help you today?')).toEqual([
      { kind: 'governor', text: 'Good morning, welcome.' },
      { kind: 'break', ms: 1000 },
      { kind: 'assistant', text: "I'm Dalyop. How may I help you today?" },
    ]);
    expect(openingSegments('Hello! How can I help?')).toEqual([{ kind: 'assistant', text: 'Hello! How can I help?' }]);
  });

  it('never sends stage directions, markdown or ellipses to the voice', () => {
    expect(speakable('Goodbye. [Ending the call now.]')).toBe('Goodbye.');
    expect(speakable('[Ending the call now.]')).toBe('');
    expect(speakable('Your reference is **48213**.')).toBe('Your reference is 48213.');
    expect(speakable('Let me check... one moment.')).toBe('Let me check, one moment.');
    // Tool arguments the model wrote as text (gpt-6.2-sol, 14 Dec 2026) are never read out, whole or cut by a sentence split.
    expect(speakable('{"fullName":"Joy Sunday"}Thank you, Joy Sunday.')).toBe('Thank you, Joy Sunday.');
    expect(speakable('{"lga":"Jos South","notes":{"a":"b"}} Which community are you calling from?')).toBe('Which community are you calling from?');
    expect(speakable('Thank you. {"notes":"Caller asked about')).toBe('Thank you.');
    expect(speakable('roads in Jos."} Which community are you calling from?')).toBe('Which community are you calling from?');
    expect(speakable('{"fullName":"Joy Sunday"}')).toBe('');
    // Ordinary speech with quotes is untouched.
    expect(speakable('You said "Rantya", is that right?')).toBe('You said "Rantya", is that right?');
    expect(speakable('Thank you, Steven.')).toBe('Thank you, Steven.');
    expect(ALL_FILLERS.every((a) => a.split(/\s+/).length >= 2)).toBe(true);
  });

  it('lets the first piece of a reply end at a comma, so the caller hears it sooner', () => {
    const sp = new SentenceSplitter({ firstAtComma: true });
    // Held until a clause follows the comma (three words, no sentence end), then cut there.
    expect(sp.push('Yes, the Jos Carnival opens on the twentieth, ')).toEqual([]);
    expect(sp.push('with a parade, then music. ')).toEqual(['Yes, the Jos Carnival opens on the twentieth,', 'with a parade, then music.']); // later pieces: sentences only
    expect(new SentenceSplitter({ firstAtComma: true }).push('Yes, sure. ')).toEqual([]); // too short to split early
    expect(new SentenceSplitter().push('Yes, the Jos Carnival opens on the twentieth, ')).toEqual([]);
  });

  it('never cuts the first piece just before the caller\'s name (sentences from the server run)', () => {
    const run = (text: string) => {
      const sp = new SentenceSplitter({ firstAtComma: true });
      const out: string[] = [];
      // Streamed a few characters at a time, as the model sends it.
      for (let i = 0; i < text.length; i += 4) out.push(...sp.push(text.slice(i, i + 4)));
      const rest = sp.flush();
      return rest ? [...out, rest] : out;
    };
    expect(run('Thank you for confirming that, Steven. Now, how may the Plateau State Government assist you today?')[0]).toBe('Thank you for confirming that, Steven.');
    expect(run("Thank you for that update, Steven. I've noted that you're now calling from Rantya.")[0]).toBe('Thank you for that update, Steven.');
    // A real clause after the comma still starts early.
    expect(run('Thank you for calling the centre, and I will help you with that today.')[0]).toBe('Thank you for calling the centre,');
  });

  it('speaks streamed text a sentence at a time', () => {
    const s = new SentenceSplitter();
    expect(s.push('There are three events this month. The fir')).toEqual(['There are three events this month.']);
    expect(s.push('st is the carnival. Ok.')).toEqual(['The first is the carnival.']);
    expect(s.flush()).toBe('Ok.');
  });

  it('never ends a sentence after a title, so there is no pause between "Dr." and the name', () => {
    const run = (text: string, step: number) => {
      const sp = new SentenceSplitter({ firstAtComma: true });
      const out: string[] = [];
      for (let i = 0; i < text.length; i += step) out.push(...sp.push(text.slice(i, i + step)));
      const rest = sp.flush();
      return rest ? [...out, rest] : out;
    };
    for (const step of [1, 4, 1000]) {
      expect(run("The Commissioner for Health in Plateau State is Dr. Nicholas Ba'amlong. Is there anything else?", step)).toEqual([
        "The Commissioner for Health in Plateau State is Dr. Nicholas Ba'amlong.",
        'Is there anything else?',
      ]);
      expect(run('The Speaker of the House is Rt. Hon. Joyce Lohya Ramnap. Anything else?', step)).toEqual([
        'The Speaker of the House is Rt. Hon. Joyce Lohya Ramnap.',
        'Anything else?',
      ]);
      expect(run('Please contact Engr. Davou Gyang or Mrs. Ladi Pam at the ministry. Thank you.', step)).toEqual([
        'Please contact Engr. Davou Gyang or Mrs. Ladi Pam at the ministry.',
        'Thank you.',
      ]);
    }
    // Words that merely end like a title still end a sentence; "no." ends one too.
    expect(run('The office is closed on Sundays, I am afraid. Is there anything else?', 1000)[0]).toBe('The office is closed on Sundays, I am afraid.');
    expect(run("I'm sorry, the answer is no. Is there anything else?", 1000)).toEqual(["I'm sorry, the answer is no.", 'Is there anything else?']);
    expect(run('You are in Gyel B. Is that correct?', 1000)).toEqual(['You are in Gyel B.', 'Is that correct?']);
  });

  it('pre-renders the assistant\'s fixed opening sentences, never one carrying a name', () => {
    const org: any = {
      name: 'Plateau State Government Citizen Contact Centre',
      slug: 'plateau-contact',
      timezone: 'Africa/Lagos',
      welcomeMessage:
        '<governor>{greeting}, and welcome. Our virtual assistant, {name}, will help you now.</governor> <break time="1.0s" /> I\'m {name}, the virtual assistant. To help us resolve your issue and follow up with you, this call is being recorded and your personal details will be logged into our citizen support system. How may I help you today?',
    };
    const lines = assistantStaticLines(org);
    expect(lines).toContain('To help us resolve your issue and follow up with you, this call is being recorded and your personal details will be logged into our citizen support system.');
    expect(lines).toContain('To get started, may I kindly know your full name?');
    for (const t of ALL_FILLERS) expect(lines).toContain(t);
    expect(lines.some((t) => /virtual assistant|Gwaman|Chundung|\{/.test(t))).toBe(false);
  });

  it('pre-renders the call script\'s fixed sentences exactly as a live reply sends them to the voice', () => {
    // Every quote is still in the script, word for word.
    for (const q of SCRIPT_QUOTES) expect(SYSTEM_PROMPT).toContain(`"${q}"`);
    const lines = scriptLines();
    // Respelled as a reply is (Plateau → Platoe), never the written form.
    expect(lines).toContain('Where are you calling from?');
    expect(lines.some((t) => /\bPlateau\b/.test(t))).toBe(false);
    // A sentence with a blank to fill differs per call: left out. The rest of its quote is kept.
    expect(lines.some((t) => /[[\]{}]|\d/.test(t))).toBe(false);
    expect(lines).not.toContain('You are reporting.'); // "[description]" removed: a sentence no call says
    expect(lines.some((t) => /reference number is/.test(t))).toBe(false);
    expect(lines).toContain('Is this an accurate summary of your complaint?');
    expect(lines).toContain('Please keep this number safe, as it will help you track the progress of your report and make subsequent enquiries.');
    // A long sentence is split at its comma, as say() splits it: the halves, not the whole, are what a call asks for.
    const long = 'Your voice matters, and we encourage you to continue using this platform to communicate your concerns, seek information and provide feedback on government services.';
    expect(spokenParts(long).length).toBeGreaterThan(1);
    for (const part of spokenParts(long)) expect(lines).toContain(part);
    expect(lines).not.toContain(long);
    // Exactly what say() sends for each sentence of each quote.
    expect(lines).toContain(spokenParts('Thank you for calling the Plateau State Government Citizen Contact Centre.')[0]);
  });

  it('pre-renders every Governor line once, so none needs ElevenLabs on a call', async () => {
    const org = {
      name: 'Plateau State Government Citizen Contact Centre',
      slug: 'plateau-contact',
      timezone: 'Africa/Lagos',
      welcomeMessage:
        '<governor>{greeting}, and welcome to the Plateau State Government Citizen Contact Centre. Our virtual assistant, {name}, will help you now.</governor> <break time="1.0s" /> I\'m {name}, the virtual assistant. How may I help you today?',
    };
    const lines = governorLines(org);
    // Every roster name, in all three times of day — and nothing else.
    expect(lines.length).toBe(PLATEAU_MALE_NAMES.length * 3);
    expect(lines.filter((l) => l.startsWith('Good morning')).length).toBe(PLATEAU_MALE_NAMES.length);
    expect(lines.every((l) => !/[{}<>]/.test(l))).toBe(true);
    // With Spitch and 'both', the line picks both male and female names, and the Governor names them all.
    const both = governorLines(org, true, 'both');
    // "Naankang" is on both rosters (Ngas "Naan-" names are unisex): same line, counted once.
    expect(both.length).toBe(new Set([...PLATEAU_MALE_NAMES, ...PLATEAU_FEMALE_NAMES]).size * 3);
    expect(both.some((l) => l.includes(PLATEAU_FEMALE_NAMES[0]))).toBe(true);
    // Female only (LOCAL_VOICE_ASSISTANT_GENDER=female): only the female assistants are named.
    const femaleOnly = governorLines(org, true, 'female');
    expect(femaleOnly.length).toBe(PLATEAU_FEMALE_NAMES.length * 3);
    const maleOnlyNames = PLATEAU_MALE_NAMES.filter((n) => !(PLATEAU_FEMALE_NAMES as readonly string[]).includes(n));
    expect(femaleOnly.some((l) => maleOnlyNames.some((n) => l.includes(`, ${n},`)))).toBe(false);
    expect(governorLines(org, true, 'male').length).toBe(PLATEAU_MALE_NAMES.length * 3);

    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ace-gov-'));
    const cache = new TtsCache(dir);
    const engine = new FakeEngine('elevenlabs');
    const speech = new CachedSpeech(engine, cache);
    const report = await prerender(lines.slice(0, 4), speech, cache, false, () => undefined);
    expect(report).toEqual({ present: 0, rendered: 0, replaced: 0, failed: [] });
    expect(engine.said).toEqual([]); // the report renders nothing
    expect((await prerender(lines.slice(0, 4), speech, cache, true)).rendered).toBe(4);
    expect((await prerender(lines.slice(0, 4), speech, cache, true)).present).toBe(4);
    // The call then finds it on disk: no provider is asked.
    expect((await speech.speak(lines[0], { alwaysCache: true })).cached).toBe(true);
    expect(engine.said.length).toBe(4);
    fs.rmSync(dir, { recursive: true, force: true });
  });
});
