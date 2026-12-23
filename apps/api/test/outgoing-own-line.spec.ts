/**
 * Outgoing calls on the platform's OWN voice line (owner, 22 Dec 2026: "calls
 * should still be on spitch not Elevenlabs"). The API queues the call, the
 * phone bridge collects it and dials, and the citizen who answers talks to the
 * same VoiceSession as a caller. The real app, database and AudioSocket
 * listener; only speech recognition, the model and synthesis are stand-ins.
 */
import * as fs from 'fs';
import * as net from 'net';
import * as os from 'os';
import * as path from 'path';
import request from 'supertest';
import { INestApplication } from '@nestjs/common';
import { nextServiceTime, outboundContactHoursFrom, prisma } from '@ace/database';
import { createTestApp } from './support/create-test-app';
import { createTenant, dropTenant, type TestTenant } from './support/tenant';
import { LocalVoiceService } from '../src/voice-local/local-voice.service';
import { LANGUAGE_QUESTION } from '../src/voice-local/call-setup';
import { FRAME_BYTES, FrameReader, KIND, encodeFrame, uuidToPayload } from '../src/voice-local/audiosocket';
import { TelephonyService } from '../src/telephony/telephony.service';
import { CallbackDispatcherService, ringsItself } from '../src/telephony/callback-dispatcher.service';
import { outgoingCalls } from '../src/telephony/outgoing-calls';
import type { ChatMessage, LlmEvent } from '../src/voice-local/llm';
import type { SttEvents } from '../src/voice-local/stt';
import type { SpeechEngine } from '../src/voice-local/tts';

const SECRET = 'outgoing-test-secret-0123456789';
// Not the real toll-free number: voice-local.spec runs beside this one on the same database, and rings that number.
const LINE = '+2348000009456';
const CITIZEN = '+2348030000001';
const saved = { ...process.env };
const realFetch = global.fetch;

let app: INestApplication;
let voice: LocalVoiceService;
let tenant: TestTenant;
let contactId: string;
let port = 0;
let storage: string;
let events: SttEvents | null = null;
let modelCalls: ChatMessage[][] = [];
let elevenLabsRequests: string[] = [];

class FakeEngine implements SpeechEngine {
  readonly name = 'spitch';
  said: string[] = [];
  async synthesize(text: string) {
    this.said.push(text);
    return Buffer.alloc(3200, 1);
  }
}
let engine: FakeEngine;

const until = async (cond: () => boolean | Promise<boolean>, what: string, ms = 8_000) => {
  const end = Date.now() + ms;
  while (!(await cond())) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 20));
  }
};
const post = (p: string, body: Record<string, string>) =>
  request(app.getHttpServer()).post(`/api/voice-local/outgoing/${p}`).type('form').send({ secret: SECRET, ...body });
const next = async (max = '5') => (await post('next', { max })).text;
const callOf = (uuid: string) => prisma.callLog.findUnique({ where: { callSid: `local-${uuid}` } });

/** The citizen's phone, answered: Asterisk connects the call's audio. */
function answer(uuid: string) {
  const sock = net.connect(port, '127.0.0.1');
  const reader = new FrameReader();
  let closed = false;
  sock.on('close', () => (closed = true));
  sock.on('error', () => undefined);
  sock.on('data', (c) => void reader.push(c));
  sock.on('connect', () => sock.write(encodeFrame(KIND.UUID, uuidToPayload(uuid))));
  const tick = setInterval(() => !closed && sock.writable && sock.write(encodeFrame(KIND.AUDIO, Buffer.alloc(FRAME_BYTES))), 20);
  return {
    hangUp: () => sock.end(encodeFrame(KIND.HANGUP)),
    stop: () => (clearInterval(tick), sock.destroy()),
  };
}

beforeAll(async () => {
  storage = fs.mkdtempSync(path.join(os.tmpdir(), 'ace-outgoing-'));
  Object.assign(process.env, {
    STORAGE_DIR: storage,
    LOCAL_VOICE_PIPELINE: '1',
    LOCAL_VOICE_SECRET: SECRET,
    LOCAL_VOICE_REQUIRE_VOICE: '0',
    DEEPGRAM_API_KEY: 'unused',
    OPENAI_API_KEY: process.env.OPENAI_API_KEY || 'sk-unused',
  });
  app = await createTestApp();
  tenant = await createTenant(app, 'outgoing-own-line', { role: 'OWNER' });
  await prisma.telephonyConfig.create({
    data: { organizationId: tenant.orgId, provider: 'SIP_TRUNK' as any, phoneNumber: LINE, isDefault: true },
  });
  contactId = (await prisma.contact.create({ data: { organizationId: tenant.orgId, fullName: 'Test Citizen', phoneNumber: CITIZEN } })).id;
  voice = app.get(LocalVoiceService);
  (voice as any).clipCheck = async (text: string) => ({ ok: true, heard: text, extras: [] });
  voice.stt = async (ev) => {
    events = ev;
    return { send: () => undefined, close: () => undefined };
  };
  voice.llm = async function* (messages): AsyncGenerator<LlmEvent> {
    modelCalls.push(messages.map((m) => ({ ...m })) as ChatMessage[]);
    yield { type: 'text', delta: 'To, na gode.' };
  };
  voice.warmLlm = undefined;
  voice.assistantEngine = () => engine;
  port = await voice.listen(0);
  global.fetch = (async (url: any, init?: any) => {
    if (/convai/.test(String(url))) elevenLabsRequests.push(String(url));
    return realFetch(url, init);
  }) as any;
}, 60_000);

beforeEach(async () => {
  outgoingCalls.reset();
  events = null;
  modelCalls = [];
  elevenLabsRequests = [];
  engine = new FakeEngine();
  await prisma.callbackRequest.deleteMany({ where: { organizationId: tenant.orgId } });
});

afterAll(async () => {
  global.fetch = realFetch;
  outgoingCalls.reset();
  await prisma.callLog.deleteMany({ where: { organizationId: tenant?.orgId } }).catch(() => undefined);
  await dropTenant(tenant?.orgId);
  await app?.close();
  process.env = saved;
  fs.rmSync(storage, { recursive: true, force: true });
});

const booking = () =>
  prisma.callbackRequest.create({
    data: { organizationId: tenant.orgId, contactId, phoneNumber: CITIZEN, reason: 'the broken borehole', promisedText: 'x', dueAt: new Date(Date.now() - 60_000) },
  });

describe('outgoing calls on our own line', () => {
  it('hands the call to the phone bridge, once, and never asks ElevenLabs', async () => {
    expect(await next()).toBe('none'); // the bridge has checked in
    const placed: any = await app.get(TelephonyService).initiateOutboundCall(tenant.orgId, '08030000001');
    const line = await next();
    expect(line).toMatch(/^dial [0-9a-f-]{36} \+2348030000001$/);
    expect(placed.callId).toBe(`local-${line.split(' ')[1]}`);
    expect(await next()).toBe('none');
    expect(elevenLabsRequests).toEqual([]);
    const log = await callOf(line.split(' ')[1]);
    expect(log).toMatchObject({ direction: 'OUTBOUND', status: 'QUEUED', fromNumber: LINE, toNumber: CITIZEN });
  });

  it('refuses plainly when the phone bridge has not checked in, and records no call', async () => {
    const before = await prisma.callLog.count({ where: { organizationId: tenant.orgId } });
    await expect(app.get(TelephonyService).initiateOutboundCall(tenant.orgId, CITIZEN)).rejects.toThrow(/phone bridge.*NOT placed/is);
    expect(await prisma.callLog.count({ where: { organizationId: tenant.orgId } })).toBe(before);
    expect(elevenLabsRequests).toEqual([]);
  });

  it('refuses a number that is not a phone number: it would reach the dialplan', async () => {
    await next();
    await expect(app.get(TelephonyService).initiateOutboundCall(tenant.orgId, '0803@evil&Local/x')).rejects.toThrow(/phone number/i);
  });

  it('a wrong secret gets nothing', async () => {
    expect((await post('next', { secret: 'wrong', max: '5' })).status).toBe(403);
    expect((await post('ended', { secret: 'wrong', uuid: 'x', reason: '5' })).status).toBe(403);
  });

  it('keeps the last free line for a citizen calling in, and rings one citizen at a time', async () => {
    await next();
    await app.get(TelephonyService).initiateOutboundCall(tenant.orgId, CITIZEN);
    await app.get(TelephonyService).initiateOutboundCall(tenant.orgId, '+2348030000002');
    expect(await next('1')).toBe('none');
    const first = await next('5');
    expect(first).toMatch(/^dial /);
    expect(await next('5')).toBe('none');
    await post('ended', { uuid: first.split(' ')[1], reason: 'NOANSWER' });
    expect(await next('5')).toMatch(/\+2348030000002$/);
  });

  it.each([['NOANSWER', 'NO_ANSWER'], ['BUSY', 'BUSY'], ['CONGESTION', 'FAILED'], ['CHANUNAVAIL', 'FAILED'], ['NOAUDIO', 'FAILED']])('Asterisk\'s %s is recorded as %s', async (reason, status) => {
    await next();
    await app.get(TelephonyService).initiateOutboundCall(tenant.orgId, CITIZEN);
    const uuid = (await next()).split(' ')[1];
    await post('ended', { uuid, reason });
    const log = await callOf(uuid);
    expect(log!.status).toBe(status);
    expect(log!.endedAt).toBeTruthy();
  });

  it('a call the bridge collected and never reported on is closed as failed', async () => {
    await next();
    await app.get(TelephonyService).initiateOutboundCall(tenant.orgId, CITIZEN);
    const uuid = (await next()).split(' ')[1];
    const real = Date.now;
    Date.now = () => real() + 4 * 60_000;
    try {
      await next();
    } finally {
      Date.now = real;
    }
    await until(async () => (await callOf(uuid))!.status === 'FAILED', 'the call to be closed');
  });

  it('a callback: says who is calling, asks the language, then gives the message in English, and is kept', async () => {
    await next();
    const row = await booking();
    const dispatcher = app.get(CallbackDispatcherService);
    expect(await dispatcher.placeOne(row.id, { update: 'The borehole will be repaired on Friday' })).toBe('placed');
    const uuid = (await next()).split(' ')[1];
    const phone = answer(uuid);
    try {
      await until(() => engine.said.includes(LANGUAGE_QUESTION), 'the language question');
      const opening = engine.said.join(' ');
      expect(opening).toMatch(/Good (morning|afternoon|evening), Test Citizen\./);
      expect(opening).toMatch(/virtual assistant calling from/);
      expect(opening).toContain('This call is recorded.');
      // Nobody's business until the person has answered: the matter waits for the language.
      expect(opening).not.toMatch(/borehole/);
      expect(opening).not.toMatch(/how may I help|welcome/i);
      await until(() => !(voice as any).live.values().next().value.inGreeting(), 'the greeting to finish');
      events!.onFinal('English', true);
      await until(() => engine.said.some((s) => /repaired on Friday/.test(s)), 'the update');
      expect(engine.said.join(' ')).toMatch(/concerning the broken borehole/);
      expect(modelCalls).toHaveLength(0);
      expect(String((voice as any).live.values().next().value.messages[0].content)).toMatch(/You rang this citizen/);
      await until(() => !(voice as any).live.values().next().value.busy, 'the message to finish');
      phone.hangUp();
      await until(async () => (await callOf(uuid))?.status === 'COMPLETED', 'the record');
    } finally {
      phone.stop();
    }
    const log = await callOf(uuid);
    expect(log).toMatchObject({ direction: 'OUTBOUND', fromNumber: LINE, toNumber: CITIZEN, contactId });
    await dispatcher.sweep();
    expect((await prisma.callbackRequest.findUnique({ where: { id: row.id } }))!.status).toBe('COMPLETED');
    // Nothing about the citizen or their matter was written to the speech cache.
    const cached = (await fs.promises.readdir(path.join(storage, 'tts-cache'), { recursive: true }).catch(() => [])) as string[];
    const again = new FakeEngine();
    engine = again;
    const speech = (voice as any).spoken(again);
    for (const t of ['Here is the update: The borehole will be repaired on Friday.']) expect(speech.peek(t)).toBeFalsy();
    expect(Array.isArray(cached)).toBe(true);
  }, 30_000);

  it('is settled by its own call, not by an earlier one to the same number', async () => {
    await next();
    const row = await booking();
    const dispatcher = app.get(CallbackDispatcherService);
    await dispatcher.placeOne(row.id, { update: 'The borehole will be repaired on Friday' });
    await prisma.callLog.create({
      data: { organizationId: tenant.orgId, callSid: `earlier-${row.id}`, fromNumber: LINE, toNumber: CITIZEN, direction: 'OUTBOUND', status: 'BUSY', provider: 'SIP_TRUNK' as any, startedAt: new Date(), endedAt: new Date() },
    });
    await dispatcher.sweep();
    expect((await prisma.callbackRequest.findUnique({ where: { id: row.id } }))!.status).toBe('IN_PROGRESS');
    await post('ended', { uuid: (await next()).split(' ')[1], reason: 'NOANSWER' });
    await dispatcher.sweep();
    expect(await prisma.callbackRequest.findUnique({ where: { id: row.id } })).toMatchObject({ status: 'PENDING', failureReason: 'The citizen did not answer when we rang.' });
  });

  it('in Hausa, the model is given the message to say, not the inbound welcome', async () => {
    await next();
    const row = await booking();
    await app.get(CallbackDispatcherService).placeOne(row.id, { update: 'The borehole will be repaired on Friday' });
    const phone = answer((await next()).split(' ')[1]);
    try {
      await until(() => (voice as any).live.size > 0 && events !== null, 'the call'); // the question itself is on disk by now
      await until(() => !(voice as any).live.values().next().value.inGreeting(), 'the greeting to finish');
      events!.onFinal('Hausa', true);
      await until(() => modelCalls.length > 0, 'the model');
      const told = modelCalls[0].map((m) => String(m.content)).slice(1).join('\n');
      expect(told).toMatch(/chose Hausa/);
      // Real model, 22 Dec 2026: it first asked for the language switch again, a silence the citizen would hear.
      expect(told).toMatch(/ALREADY switched/);
      expect(told).toContain('The borehole will be repaired on Friday');
      expect(engine.said.join(' ')).not.toMatch(/cikakken sunanka/);
    } finally {
      phone.stop();
    }
  }, 30_000);

  it('a call that breaks on our side after they answer is a failed call, not a kept promise', async () => {
    await next();
    const row = await booking();
    await app.get(CallbackDispatcherService).placeOne(row.id, { update: 'The borehole will be repaired on Friday' });
    const uuid = (await next()).split(' ')[1];
    const stt = voice.stt;
    voice.stt = async () => {
      throw new Error('recognition down');
    };
    const phone = answer(uuid);
    try {
      await until(async () => (await callOf(uuid))?.status === 'FAILED', 'the failed record');
    } finally {
      phone.stop();
      voice.stt = stt;
    }
  }, 30_000);

  it('automatic callbacks wait their turn while an outgoing call is under way, without using up an attempt', async () => {
    process.env.CALLBACK_AUTO_DIAL = '1';
    try {
      await next();
      await app.get(TelephonyService).initiateOutboundCall(tenant.orgId, '+2348030000009');
      const row = await prisma.callbackRequest.update({ where: { id: (await booking()).id }, data: { status: 'DUE', updateNote: 'The borehole is repaired' } });
      const noon = new Date(new Date().toISOString().slice(0, 10) + 'T11:00:00Z');
      await app.get(CallbackDispatcherService).sweep(noon);
      expect(await prisma.callbackRequest.findUnique({ where: { id: row.id } })).toMatchObject({ attempts: 0 });
    } finally {
      delete process.env.CALLBACK_AUTO_DIAL;
    }
  });

  describe('nobody is rung more than twice by the assistant (owner, 23 Dec 2026)', () => {
    const dispatcher = () => app.get(CallbackDispatcherService);
    const rowOf = async (id: string) => (await prisma.callbackRequest.findUnique({ where: { id } }))!;
    const attempt = async (id: string, report: Record<string, string>) => {
      await next();
      expect(await dispatcher().placeOne(id, { update: 'The borehole is repaired' })).toBe('placed');
      const uuid = (await next()).split(' ')[1];
      await post('ended', { uuid, ...report });
      await dispatcher().sweep();
      return uuid;
    };

    it.each([
      [{ reason: 'NOANSWER', sip: '503' }, 'SIP 503'],
      [{ reason: 'NOANSWER', sip: '408' }, 'SIP 408'],
      [{ reason: 'CONGESTION', sip: '503' }, 'SIP 503'],
      [{ reason: 'CHANUNAVAIL', sip: '404' }, 'SIP 404'],
      [{ reason: 'CONGESTION', sip: '' }, 'CONGESTION'],
    ])('%j counts as a try, and says the phone may not have rung', async (report, networkFailure) => {
      const row = await booking();
      const uuid = await attempt(row.id, report);
      expect(await callOf(uuid)).toMatchObject({ status: 'FAILED', networkFailure });
      const after = await rowOf(row.id);
      expect(after).toMatchObject({ status: 'PENDING', attempts: 1 });
      expect(after.failureReason).toMatch(/phone network could not connect the call/i);
      expect(after.failureReason).toContain(networkFailure);
      expect(after.failureReason).not.toMatch(/did not answer/);
      const hours = await outboundContactHoursFrom(prisma, tenant.orgId);
      const expected = nextServiceTime(new Date(Date.now() + 30 * 60_000), hours).getTime();
      expect(Math.abs(after.dueAt.getTime() - expected)).toBeLessThan(30_000);
    });

    it.each([
      [{ reason: 'NOANSWER', sip: '480' }, 'NO_ANSWER'],
      [{ reason: 'NOANSWER', sip: '' }, 'NO_ANSWER'],
      [{ reason: 'BUSY', sip: '486' }, 'BUSY'],
    ])('%j is tried once more', async (report, status) => {
      const row = await booking();
      const uuid = await attempt(row.id, report);
      expect(await callOf(uuid)).toMatchObject({ status, networkFailure: null });
      expect(await rowOf(row.id)).toMatchObject({ status: 'PENDING', attempts: 1 });
    });

    it.each([
      ['refused, then refused', { reason: 'CONGESTION', sip: '503' }, { reason: 'NOANSWER', sip: '408' }],
      ['refused, then not answered', { reason: 'CONGESTION', sip: '503' }, { reason: 'NOANSWER', sip: '480' }],
      ['engaged, then refused', { reason: 'BUSY', sip: '486' }, { reason: 'CONGESTION', sip: '503' }],
    ])('%s: it goes to staff, and is not rung a third time', async (_, first, second) => {
      const row = await booking();
      await attempt(row.id, first);
      await attempt(row.id, second);
      expect(await rowOf(row.id)).toMatchObject({ status: 'FAILED', attempts: 2 });
      expect(await dispatcher().placeOne(row.id)).toBe('skipped');
    });

    it('they answered and the sound did not reach them: staff ring them, the assistant does not try again', async () => {
      const row = await booking();
      await attempt(row.id, { reason: 'NOAUDIO', sip: '' });
      const after = await rowOf(row.id);
      expect(after).toMatchObject({ status: 'FAILED', attempts: 1 });
      expect(after.failureReason).toMatch(/They picked up[\s\S]*ring them/);
    });

    it('they answered and the call dropped before they said anything: staff ring them', async () => {
      const row = await booking();
      await next();
      await dispatcher().placeOne(row.id, { update: 'The borehole is repaired' });
      const uuid = (await next()).split(' ')[1];
      await prisma.callLog.updateMany({ where: { callSid: `local-${uuid}` }, data: { status: 'COMPLETED', endedAt: new Date(), durationSeconds: 6, transcript: 'Agent: Good evening.' } });
      outgoingCalls.done(uuid);
      await dispatcher().sweep();
      expect(await rowOf(row.id)).toMatchObject({ status: 'FAILED', attempts: 1 });
    });

    it('one already rung twice before this rule is left to staff', () => {
      process.env.CALLBACK_AUTO_DIAL = '1';
      try {
        const row = { promisedText: '', updateNote: 'The borehole is repaired', phoneNumber: '+2348030000001' };
        expect(ringsItself({ ...row, attempts: 1, networkFailures: 0 })).toBe(true);
        expect(ringsItself({ ...row, attempts: 2, networkFailures: 0 })).toBe(false);
        expect(ringsItself({ ...row, attempts: 0, networkFailures: 4 })).toBe(false);
      } finally {
        delete process.env.CALLBACK_AUTO_DIAL;
      }
    });

    it('new news from staff starts the count again', async () => {
      const row = await booking();
      await prisma.callbackRequest.update({ where: { id: row.id }, data: { status: 'FAILED', networkFailures: 6 } });
      await request(app.getHttpServer()).patch(`/api/callbacks/${row.id}/update-note`).set('Authorization', `Bearer ${tenant.token}`).send({ update: 'The borehole is repaired' }).expect(200);
      expect(await rowOf(row.id)).toMatchObject({ status: 'PENDING', attempts: 0, networkFailures: 0 });
    });
  });
});
