/**
 * Where a caller is calling from is saved when they say it, whatever the model
 * does (23 Dec 2026). Real-model check: a returning caller who had moved said
 * "Rantya.", was thanked for it, and nothing was saved in 4 calls of 16. The
 * check of the finished call fills only what is missing, so the old place
 * stayed on file and was asked about again on the next call.
 */
import type { LlmEvent } from '../src/voice-local/llm';
import { CachedSpeech } from '../src/voice-local/tts';
import { VoiceSession, placeGiven } from '../src/voice-local/voice-session';

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
const WHERE = 'Where are you calling from?';
const STILL = 'Welcome back, Steven. Are you still calling from Rockhaven?';
const MOVED_ON = 'Thank you for that information. How may the Plateau State Government assist you today?';

async function call(callers: string[], replies: Array<string | { say: string; save: Record<string, string> }>, opts: { asked?: string; cutOff?: boolean } = {}) {
  const heard: string[] = [];
  const saves: any[] = [];
  let stt: any;
  let n = 0;
  const s = new VoiceSession(
    {
      sendAudio: () => undefined,
      close: () => undefined,
      stt: async (ev: any) => ((stt = ev), { send: () => undefined, close: () => undefined }),
      assistantVoice: new CachedSpeech({ name: 't', voice: 'v', synthesize: async (t: string) => (heard.push(t), Buffer.alloc(320, 1)) } as any, null),
      governorVoice: null,
      llm: async function* (_m: any[], o: any): AsyncGenerator<LlmEvent> {
        const r = replies[n++];
        if (opts.cutOff && n === 2) {
          await wait(1_500);
          if (o?.signal?.aborted) return;
        }
        if (!r) return;
        if (typeof r === 'string') return void (yield { type: 'text', delta: r });
        yield { type: 'text', delta: r.say };
        yield { type: 'tool_calls', calls: [{ id: `m${n}`, type: 'function', function: { name: 'update-caller-profile', arguments: JSON.stringify(r.save) } }] } as any;
      },
      tools: [],
      runTool: async (name: string, args: any) => (name === 'update-caller-profile' && saves.push(args), { ok: true }),
      log: () => undefined,
    } as any,
    { systemPrompt: 'test', opening: opts.asked ?? STILL, personal: [], nameOnFile: true },
  );
  await s.start();
  await wait(300);
  heard.length = 0;
  for (const c of callers) {
    stt.onFinal(c, true);
    await wait(opts.cutOff && c === callers[1] ? 300 : 900);
  }
  await wait(opts.cutOff ? 1_500 : 0);
  await s.finish('completed');
  return { heard: heard.join(' '), saves };
}

describe('the model moves on without saving the place', () => {
  it('the line saves it, as said, once, and the caller hears the reply unchanged', async () => {
    const t = await call(['No.', 'Rantya.', 'Who is the governor?'], [WHERE, MOVED_ON, 'His Excellency Caleb Mutfwang.']);
    expect(t.saves).toEqual([{ community: 'Rantya' }]);
    expect(t.heard).toContain('Thank you for that information. How may the');
  });

  it('a place given with the no is saved too', async () => {
    expect((await call(["No. I'm not in Rockhaven. I am in Galby."], [MOVED_ON])).saves).toEqual([{ community: 'Galby' }]);
  });

  it('saves nothing twice when the model saved it', async () => {
    const t = await call(['No.', 'Rantya.', 'Thank you.'], [WHERE, { say: MOVED_ON, save: { community: 'Rantya' } }, 'You are welcome.']);
    expect(t.saves).toHaveLength(1);
  });

  it('leaves it when the agent asked for the place again', async () => {
    expect((await call(['No.', 'Rantya.'], [WHERE, `Sorry, I did not catch that. ${WHERE}`])).saves).toEqual([]);
  });

  it('a caller who goes on before the reply does not lose the place', async () => {
    const t = await call(['No.', 'Rantya.', 'I want to report a bad road.'], [WHERE, MOVED_ON, 'Where is the bad road?', 'Where is the bad road?'], { cutOff: true });
    expect(t.saves).toEqual([{ community: 'Rantya' }]);
  });
});

describe('what counts as the place', () => {
  it.each([
    ['Rantya.', WHERE, 'Rantya'],
    ["I'm calling from Bukuru.", WHERE, 'Bukuru'],
    ['Okay, from Angwan Rogo, please.', WHERE, 'Angwan Rogo'],
    ['Rantya, Jos South.', WHERE, 'Rantya, Jos South'],
    ['Zaria Road.', WHERE, 'Zaria Road'],
    ['I dey call from Bukuru.', 'Abeg, where you dey call from?', 'Bukuru'],
    ['Ina kira daga Bokkos.', 'Daga ina kake kira?', 'Bokkos'],
    ['Rantya. I want to report a bad road.', WHERE, 'Rantya'],
    ['No, Bukuru.', STILL, 'Bukuru'],
    ["No, I'm now calling from Mangu.", STILL, 'Mangu'],
    ['No, I have moved to Pankshin.', STILL, 'Pankshin'],
  ])('"%s" after "%s" is %s', (said, asked, place) => expect(placeGiven(said, asked)).toBe(place));

  it.each([
    ['No.', STILL],
    ['Yes.', STILL],
    ["Yes, I'm in Rockhaven.", STILL],
    ["No, I'm not.", STILL],
    ['No, Rockhaven.', STILL],
    ['From here.', WHERE],
    ["I'm at home.", WHERE],
    ["I'm calling from Plateau.", WHERE],
    ['Why do you want to know?', WHERE],
    ['Who is the governor?', WHERE],
    ['Good morning.', WHERE],
    ['English.', WHERE],
    ['I want to report a bad road in Bukuru.', WHERE],
    ["I'm in a meeting.", WHERE],
    ['Hello?', WHERE],
    ['My name is Joy Sunday.', WHERE],
    ['The road in Bukuru is bad.', 'How may I help you today?'],
    ['Bukuru.', 'Where is the bad road?'],
  ])('"%s" after "%s" is not', (said, asked) => expect(placeGiven(said, asked)).toBeNull());
});
