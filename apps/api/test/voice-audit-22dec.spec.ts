/** The calls of 22 Dec 2026, 11:00 to 15:00, audited. One block for each fault, with the callers' own words (names changed). */
import type { ChatMessage, LlmEvent } from '../src/voice-local/llm';
import { heardPlace, nameLooksWrong } from '../src/agent-tools/plateau-vocabulary';
import { isCallerEnquiry } from '../src/voice-local/fillers';
import { CachedSpeech } from '../src/voice-local/tts';
import { asksForInformation, plainOffer, readyReply, takingAReport, unbackedFacts, VoiceSession } from '../src/voice-local/voice-session';

jest.setTimeout(30_000);
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
const LOUD = Buffer.alloc(320);
for (let i = 0; i < 160; i++) LOUD.writeInt16LE(i % 2 ? 6000 : -6000, i * 2);

describe('A. a lookup line only when something is being looked up', () => {
  it.each([
    'What?',
    'Hello?',
    'What did you say?',
    "Hello? I said I'm calling from Jos.",
    "Yeah. I'm just calling to appreciate the Plateau State government for what they are doing.",
    'Yeah. What should I explain my name?',
    'Hello? Yes, Mary. I hear you.',
    'Okay. Sorry?',
    'Can I call back? Oh, hello?',
    'When you say what is on my mind, in what aspect,',
    'Hello? You said the reference number is 4662?',
    "Hello? I'm sorry. I'm asking about your reference number.",
    'But we, the masses, are using the government because you cannot afford that of the private. And then we cannot get what we want. We cannot get better service.',
    "My experience is from there, then I've seen on social media where people are complaining about them.",
    'How may Plateau State Government assist me? Hello?',
  ])('not a question for the records: %s', (said) => {
    expect({ asks: asksForInformation(said), enquiry: isCallerEnquiry(said) }).toEqual({ asks: false, enquiry: false });
  });
  it.each([
    'Okay. What is the current Plateau State government budget?',
    'Who is the who who is the chairman for Shendam local government?',
    'How many local government do we have? In Plateau state?',
    'Can you can you give me road projects by Ministry of Works? In the state.',
    'Yes. What I want to know is the projects executed by RAAMP. In the state.',
    'I want to have an information about the road projects around Jos East',
    'Do you have any project at all? That is ongoing in Mangu local government?',
    'I live in Bokkos and the road is bad. When will the government repair it?',
  ])('a question for the records: %s', (said) => expect(asksForInformation(said) || isCallerEnquiry(said)).toBe(true));
});

describe('D. "Hello?"', () => {
  it('on a quiet line it is answered at once with the question they missed', () => {
    expect(readyReply('Hello? Hello?', 'Thank you. Where are you calling from?')).toEqual({ kind: 'can_hear', text: 'Yes, I can hear you clearly. Where are you calling from?' });
  });
});

describe('F. a name the caller knows by its letters', () => {
  const heard = 'My mother died at JUTH, the hospital.';
  it('JUTH in full is not a new fact', () => expect(unbackedFacts('You said staff at Jos University Teaching Hospital were slow.', 'found: nothing', heard)).toBeNull());
  it('another hospital still is', () => expect(unbackedFacts('You said staff at Bingham University Teaching Hospital were slow.', 'found: nothing', heard)).not.toBeNull());
});

describe('G. names a person must check', () => {
  it.each(['status double', 'Caleb Mutfwang', 'Governor Mutfwang'])('%s', (n) => expect(nameLooksWrong(n)).toBe(true));
  it.each(['Mary Gyang', 'Yusuf Domshak', "Nanret D'Anjuma"])('fine: %s', (n) => expect(nameLooksWrong(n)).toBe(false));
});

describe('H. Jos inside a longer place', () => {
  it.each([['Rayfield Joss', 'Rayfield Jos'], ['Jaws, Plateau State', 'Jos, Plateau State'], ["Joe's compound, Rantya", "Joe's compound, Rantya"]])('%s', (a, b) => expect(heardPlace(a)).toBe(b));
});

describe('I. plain words', () => {
  it.each([
    ["What's on your mind, ma?", 'What would you like help with, ma?'],
    ['What is on your mind today?', 'What would you like help with today?'],
    ['Where are you calling from?', 'Where are you calling from?'],
  ])('%s', (a, b) => expect(plainOffer(a)).toBe(b));
});

describe('J. feedback is a report too: the call is not ended on it unregistered', () => {
  it.each([
    "Is there anything else you'd like us to include in your feedback?",
    'What would you like to add to your feedback, sir?',
    'Is that an accurate summary of your feedback?',
    'Sir, is the summary I just read back accurate?',
  ])('%s', (s) => expect(takingAReport(s)).toBe(true));
  it('thanks for feedback is not', () => expect(takingAReport('Thank you for your feedback.')).toBe(false));
});

async function call(replies: string[], opts: { synthMs?: number; clipBytes?: number } = {}) {
  const requests: ChatMessage[][] = [];
  const logs: string[] = [];
  const toStt: Buffer[] = [];
  let stt: any = null;
  let frames = 0;
  const s = new VoiceSession(
    {
      sendAudio: (f: Buffer) => void (f.some((b) => b) && frames++),
      close: () => undefined,
      stt: async (ev: any) => ((stt = ev), { send: (f: Buffer) => void toStt.push(f), close: () => undefined }),
      assistantVoice: new CachedSpeech({ name: 't', voice: 'v', synthesize: async (t: string) => (await wait(/^How may/.test(t) ? 1 : opts.synthMs ?? 1), Buffer.alloc(/^How may/.test(t) ? 3_200 : opts.clipBytes ?? 3_200, 9)) } as any, null),
      governorVoice: null,
      llm: async function* (m: ChatMessage[]): AsyncGenerator<LlmEvent> {
        requests.push(m.map((x) => ({ ...x })) as ChatMessage[]);
        yield { type: 'text', delta: replies[Math.min(requests.length - 1, replies.length - 1)] };
      },
      tools: [],
      runTool: async () => ({ ok: true }),
      log: (e: string) => logs.push(e),
    } as any,
    { systemPrompt: 'test', opening: 'How may I help you today?', personal: [], nameOnFile: true },
  );
  await s.start();
  await wait(600);
  frames = 0;
  return { s, stt, requests, logs, toStt, frames: () => frames };
}

describe('C. a reply the caller never heard is not kept as said', () => {
  it('the second reply is made without the first, in the history and the record', async () => {
    const c = await call(['The first answer nobody heard.', 'The answer to all of it.'], { synthMs: 1_200 });
    c.stt.onFinal('The road in our village is bad.', true);
    await wait(500);
    c.stt.onInterim('and the bridge');
    c.stt.onFinal('And the bridge has fallen.', true);
    await wait(2_000);
    expect(c.requests).toHaveLength(2);
    expect(JSON.stringify(c.requests[1])).not.toMatch(/nobody heard/);
    expect(c.s.transcript.map((t) => t.message).join(' | ')).not.toMatch(/nobody heard/);
    expect(c.s.transcript.filter((t) => t.role === 'agent').map((t) => t.message)).toEqual(['How may I help you today?', 'The answer to all of it.']);
    await c.s.finish('completed');
  });
});

describe('D. "Hello?" while the agent is speaking', () => {
  // 8 s of speech at 8 kHz, 16 bit.
  const long = { clipBytes: 128_000 };
  it('does not cut the agent off, and is kept in the record', async () => {
    const c = await call(['Your reference number is on its way to you.'], long);
    c.stt.onFinal('The road in our village is bad.', true);
    await wait(700);
    const before = c.frames();
    expect(before).toBeGreaterThan(0);
    c.s.onCallerAudio(LOUD);
    c.stt.onInterim('Hello? Hello?');
    c.stt.onFinal('Hello? Hello?', true);
    await wait(1_000);
    expect(c.logs).not.toContain('voice_local_barge_in');
    expect(c.frames()).toBeGreaterThan(before + 30);
    expect(c.requests).toHaveLength(1);
    expect(c.s.transcript.some((t) => t.role === 'user' && t.message === 'Hello? Hello?')).toBe(true);
    await c.s.finish('completed');
  });
  it('anything more still stops the agent at once', async () => {
    const c = await call(['Your reference number is on its way to you.'], long);
    c.stt.onFinal('The road in our village is bad.', true);
    await wait(700);
    c.s.onCallerAudio(LOUD);
    c.stt.onInterim('Hello? I did not');
    expect(c.logs).toContain('voice_local_barge_in');
    await c.s.finish('completed');
  });
});

describe('L. a line that sends nothing while the caller is quiet', () => {
  it('recognition is given silence for the gap, so it can tell the caller has stopped', async () => {
    const c = await call(['Thank you.']);
    for (let i = 0; i < 5; i++) c.s.onCallerAudio(LOUD);
    const at = c.toStt.length;
    await wait(1_200);
    const gap = c.toStt.slice(at);
    expect(gap.length).toBeGreaterThan(35);
    expect(gap.length).toBeLessThan(65);
    expect(gap.every((f) => f.length === 320 && f.every((b) => b === 0))).toBe(true);
    await c.s.finish('completed');
  });
  it('nothing is added while their sound keeps coming', async () => {
    const c = await call(['Thank you.']);
    c.s.onCallerAudio(LOUD);
    c.toStt.length = 0;
    for (let i = 0; i < 25; i++) {
      c.s.onCallerAudio(LOUD);
      await wait(20);
    }
    expect(c.toStt.every((f) => f === LOUD || f.equals(LOUD))).toBe(true);
    await c.s.finish('completed');
  });
  it('words still being recognised when they hang up are kept in the record', async () => {
    const c = await call(['Thank you.']);
    c.stt.onInterim('and there is no light in our area');
    c.s.callerHungUp();
    await wait(50);
    expect(c.s.transcript.pop()?.message).toBe('and there is no light in our area');
  });
});
