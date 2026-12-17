/**
 * Every request to the model in a reply is logged with its timing
 * (voice_local_model_round): which replies wait on a second request, and
 * whether the model saves before it speaks (17 Dec 2026: replies whose only
 * tool was a profile save waited 1.3 s longer than replies with none).
 */
import type { ChatMessage, LlmEvent, ToolCall } from '../src/voice-local/llm';
import { CachedSpeech } from '../src/voice-local/tts';
import { VoiceSession } from '../src/voice-local/voice-session';

jest.setTimeout(15_000);

const save: LlmEvent = {
  type: 'tool_calls',
  calls: [{ id: 'c1', type: 'function', function: { name: 'update-caller-profile', arguments: '{"community":"Rantya"}' } } as ToolCall],
};

it('logs each model request in a reply, with its timing and tools, and no caller words', async () => {
  let stt: any = null;
  const logs: Array<{ e: string; d: any }> = [];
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
      // Saves first, says nothing; asked again, it speaks.
      llm: async function* (messages: ChatMessage[]) {
        if (messages[messages.length - 1].role === 'tool') {
          yield { type: 'text', delta: 'Rantya, Jos North. Is that right?' } as LlmEvent;
        } else {
          yield save;
        }
      },
      tools: [],
      runTool: async () => ({ ok: true }),
      log: (e, d) => logs.push({ e, d }),
    },
    { systemPrompt: 'test', opening: 'Hello.', personal: [], nameOnFile: true },
  );
  await s.start();
  await new Promise((r) => setTimeout(r, 300));
  stt.onFinal('I live in Rantya.', true);
  const until = Date.now() + 5_000;
  while (Date.now() < until && (!logs.some((l) => l.e === 'voice_local_model_round' && l.d.round === 1) || s.busy)) {
    await new Promise((r) => setTimeout(r, 20));
  }
  await s.finish('completed');

  const rounds = logs.filter((l) => l.e === 'voice_local_model_round').map((l) => l.d);
  expect(rounds).toHaveLength(2);
  expect(rounds[0]).toMatchObject({ round: 0, first_text_ms: null, text_chars: 0, tools: ['update-caller-profile'] });
  expect(rounds[1]).toMatchObject({ round: 1, tools: [] });
  expect(rounds[1].first_text_ms).toEqual(expect.any(Number));
  for (const r of rounds) {
    expect(r.end_ms).toEqual(expect.any(Number));
    expect(JSON.stringify(r)).not.toMatch(/Rantya/);
  }
});
