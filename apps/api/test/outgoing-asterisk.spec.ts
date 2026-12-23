/**
 * Outgoing calls on a REAL Asterisk running the REAL dialplan and the REAL
 * collector (infra/sip-bridge/outgoing.sh), against a stand-in carrier (SIPp)
 * that asks for the line's password as Alphatech does, then answers, says
 * engaged, or lets it ring. Skipped unless ASTERISK_OUTGOING_E2E=1.
 *
 * Render first with ALPHATECH_HOST=127.0.0.1:5070 ALPHATECH_IP=127.0.0.1
 * API_PORT=4555 AUDIOSOCKET_PORT=9192, start Asterisk, and run outgoing.sh
 * with the same values and OUTGOING_RING_SECONDS=4.
 */
import { execSync, spawn, type ChildProcess } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { INestApplication } from '@nestjs/common';
import { prisma } from '@ace/database';
import { createTestApp } from './support/create-test-app';
import { createTenant, dropTenant, type TestTenant } from './support/tenant';
import { LocalVoiceService } from '../src/voice-local/local-voice.service';
import { TelephonyService } from '../src/telephony/telephony.service';
import { outgoingCalls } from '../src/telephony/outgoing-calls';
import type { SttEvents } from '../src/voice-local/stt';
import type { SpeechEngine } from '../src/voice-local/tts';

const run = process.env.ASTERISK_OUTGOING_E2E === '1' ? describe : describe.skip;
const until = async (cond: () => boolean | Promise<boolean>, what: string, ms = 15_000) => {
  const end = Date.now() + ms;
  while (!(await cond())) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 100));
  }
};

const reply = (code: string, extra = '', body = '') =>
  `<send><![CDATA[\nSIP/2.0 ${code}\n[last_Via:]\n[last_From:]\n[last_To:];tag=[call_number]c\n[last_Call-ID:]\n[last_CSeq:]\nContact: <sip:[local_ip]:[local_port]>\n${extra}${body ? `Content-Type: application/sdp\nContent-Length: [len]\n\n${body}` : 'Content-Length: 0\n'}\n]]></send>\n`;
const SDP = 'v=0\no=u 1 1 IN IP4 [local_ip]\ns=-\nc=IN IP4 [media_ip]\nt=0 0\nm=audio [media_port] RTP/AVP 0\na=rtpmap:0 PCMU/8000\n';
/** The carrier: refuses the first INVITE until it carries the line's credentials, then does `then`. */
const carrier = (then: string) => `<?xml version="1.0"?><scenario name="carrier">
<recv request="INVITE"/>${reply('401 Unauthorized', 'WWW-Authenticate: Digest realm="pbx", nonce="abc123"\n')}<recv request="ACK"/>
<recv request="INVITE"><action><ereg regexp="username=.1000." search_in="hdr" header="Authorization:" check_it="true" assign_to="1"/><log message="to=[last_Request_URI] [last_From:]"/></action></recv><Reference variables="1"/>
${reply('180 Ringing')}${then}</scenario>`;
const ANSWERS = `${reply('200 OK', '', SDP)}<recv request="ACK"/><recv request="BYE" timeout="20000"/>${reply('200 OK')}`;
const ENGAGED = `${reply('486 Busy Here')}<recv request="ACK"/>`;
const RINGS_OUT = `<recv request="CANCEL"/>${reply('200 OK')}`;

run('outgoing calls on a real Asterisk', () => {
  let app: INestApplication;
  let tenant: TestTenant;
  let voice: LocalVoiceService;
  let sipp: ChildProcess | null = null;
  let events: SttEvents | null = null;
  let callerFrames = 0;
  const said: string[] = [];
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sipp-'));
  const saved = { ...process.env };

  const phone = (then: string) => {
    const file = path.join(dir, 'uas.xml');
    fs.writeFileSync(file, carrier(then));
    // -aa answers the OPTIONS and REGISTER the bridge also sends.
    sipp = spawn('sipp', ['-sf', file, '-i', '127.0.0.1', '-p', '5070', '-nostdin', '-aa', '-trace_logs', '-trace_err', '-trace_msg', '-message_file', path.join(dir, 'msg.log')], { cwd: dir, stdio: 'ignore' });
  };
  const ring = async () => {
    const r: any = await app.get(TelephonyService).initiateOutboundCall(tenant.orgId, '08030000001');
    return r.callId as string;
  };
  const log = (sid: string) => prisma.callLog.findUnique({ where: { callSid: sid } });

  beforeAll(async () => {
    Object.assign(process.env, {
      LOCAL_VOICE_PIPELINE: '1',
      LOCAL_VOICE_SECRET: process.env.ASTERISK_LOCAL_VOICE_SECRET || 'asterisk-e2e-secret-0123456789',
      LOCAL_VOICE_REQUIRE_VOICE: '0',
      DEEPGRAM_API_KEY: 'unused',
      STORAGE_DIR: dir,
    });
    app = await createTestApp();
    tenant = await createTenant(app, 'outgoing-e2e');
    await prisma.telephonyConfig.create({ data: { organizationId: tenant.orgId, provider: 'SIP_TRUNK' as any, phoneNumber: '+2348000000456', isDefault: true } });
    voice = app.get(LocalVoiceService);
    voice.warmLlm = undefined;
    voice.stt = async (ev) => {
      events = ev;
      return { send: () => void callerFrames++, close: () => undefined };
    };
    const engine: SpeechEngine = {
      name: 'spitch',
      synthesize: async (t: string) => {
        said.push(t);
        return Buffer.alloc(6400, 3);
      },
    } as any;
    voice.assistantEngine = () => engine;
    await app.listen(4555, '127.0.0.1');
    await voice.listen(9192);
  }, 60_000);
  beforeEach(async () => {
    fs.rmSync(path.join(dir, 'msg.log'), { force: true });
    // The collector has asked at least once.
    await until(() => Date.now() - (outgoingCalls as any).bridgeSeenAt < 5_000, 'outgoing.sh to check in');
  });
  afterEach(() => void sipp?.kill('SIGKILL'));
  afterAll(async () => {
    await dropTenant(tenant?.orgId);
    await app?.close();
    process.env = saved;
  });

  it('rings the citizen with the line’s own login, and whoever answers talks to our voice line', async () => {
    phone(ANSWERS);
    const sid = await ring();
    await until(() => said.some((s) => /virtual assistant calling from/.test(s)), 'the greeting');
    const sent = fs.readFileSync(path.join(dir, 'msg.log'), 'utf8');
    expect(sent).toMatch(/^INVITE sip:\+2348030000001@127\.0\.0\.1:5070/m);
    expect(sent).toMatch(/From: [^\n]*<sip:1000@/);
    expect(sent).toMatch(/P-Asserted-Identity: [^\n]*\+2348000000456/);
    await until(() => (voice as any).live.values().next().value?.inGreeting() === false, 'the greeting to finish');
    // Counted with the calls coming in.
    expect(execSync('asterisk -rx "group show channels"', { encoding: 'utf8' })).toMatch(/inbound/);
    events!.onFinal('English', true);
    await until(() => said.some((s) => /anything we can help you with/.test(s)), 'the question');
    events!.onFinal('No thank you, goodbye.', true);
    await until(async () => (await log(sid))?.status === 'COMPLETED', 'the record');
    expect(await log(sid)).toMatchObject({ direction: 'OUTBOUND', toNumber: '+2348030000001' });
    await until(() => /0 active channels/.test(execSync('asterisk -rx "core show channels count"', { encoding: 'utf8' })), 'the phone to be put down');
  }, 60_000);

  it('engaged is recorded as BUSY', async () => {
    phone(ENGAGED);
    const sid = await ring();
    await until(async () => (await log(sid))?.status === 'BUSY', 'BUSY');
  }, 30_000);

  it('ringing out is recorded as NO_ANSWER, and rung only once', async () => {
    phone(RINGS_OUT);
    const sid = await ring();
    await until(async () => (await log(sid))?.status === 'NO_ANSWER', 'NO_ANSWER');
    await new Promise((r) => setTimeout(r, 3_000));
    const invites = fs.readFileSync(path.join(dir, 'msg.log'), 'utf8').split(/^-{20,}.*$/m).filter((m) => /^INVITE /m.test(m));
    expect(new Set(invites.map((m) => /^Call-ID: (\S+)/m.exec(m)?.[1])).size).toBe(1);
  }, 30_000);

  // 23 Dec 2026: Alphatech's own answers. Asterisk's DIALSTATUS calls the first and third of them "NOANSWER".
  it.each([
    ['503 Service Unavailable', 'Reason: Q.850;cause=16;text="NORMAL_CLEARING"\n', 'FAILED', 'SIP 503'],
    ['503 Service Unavailable', '', 'FAILED', 'SIP 503'],
    ['408 Request Timeout', 'Reason: Q.850;cause=16;text="NORMAL_CLEARING"\n', 'FAILED', 'SIP 408'],
    ['480 Temporarily Unavailable', '', 'NO_ANSWER', null],
  ])('the carrier answering "%s" (%j) is recorded as %s, network failure %s', async (code, extra, status, networkFailure) => {
    phone(`${reply(code, extra)}<recv request="ACK"/>`);
    const sid = await ring();
    await until(async () => !!(await log(sid))?.endedAt, 'the call to be closed');
    expect(await log(sid)).toMatchObject({ status, networkFailure });
  }, 30_000);
});
