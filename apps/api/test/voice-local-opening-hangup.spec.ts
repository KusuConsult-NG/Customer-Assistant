/**
 * A caller who hangs up during the opening. Every clip of the opening is
 * requested at once; before 17 Dec 2026 the ones still being made carried on
 * after the call ended, a failed one was tried again (and a failed Governor
 * part was made a second time in the assistant's voice), and the missing
 * filler was made afterwards. All of it held Spitch slots (20 on Tier 4)
 * that the next callers' openings and replies waited for.
 */
import { CachedSpeech } from '../src/voice-local/tts';
import { VoiceSession } from '../src/voice-local/voice-session';

jest.setTimeout(15_000);

/** An engine that never finishes on its own, like Spitch under load: it ends only when its request is aborted. */
function slowEngine(name: string) {
  const requests: Array<{ text: string; signal?: AbortSignal }> = [];
  const engine = {
    name,
    synthesize: (text: string, signal?: AbortSignal) => {
      requests.push({ text, signal });
      return new Promise<Buffer>((_, reject) => {
        if (!signal) return; // never settles: what the call used to leave behind
        if (signal.aborted) return reject(new Error('aborted'));
        signal.addEventListener('abort', () => reject(new Error('This operation was aborted')), { once: true });
      });
    },
  };
  return { engine, requests };
}

function session(withGovernor: boolean) {
  const assistant = slowEngine('assistant');
  const governor = slowEngine('governor');
  const logs: string[] = [];
  const s = new VoiceSession(
    {
      sendAudio: () => undefined,
      close: () => undefined,
      stt: async () => ({ send: () => undefined, close: () => undefined }),
      assistantVoice: new CachedSpeech(assistant.engine as any, null),
      governorVoice: withGovernor ? new CachedSpeech(governor.engine as any, null) : null,
      llm: async function* () {
        /* the caller never speaks */
      },
      tools: [],
      runTool: async () => ({ ok: true }),
      log: (e) => logs.push(e),
    },
    {
      systemPrompt: 'test',
      opening: `${withGovernor ? '<governor>Good morning, citizens.</governor> <break time="1.0s" /> ' : ''}Hello, I am Lucy. This call may be recorded. How may I help you today?`,
      personal: [],
      nameOnFile: true,
    },
  );
  return { s, assistant, governor, logs };
}

const tick = (ms = 50) => new Promise((r) => setTimeout(r, ms));

describe('a caller who hangs up during the opening', () => {
  it('cancels every opening clip still being made, and makes nothing more', async () => {
    const { s, assistant, logs } = session(false);
    const started = s.start();
    await tick();
    expect(assistant.requests.map((r) => r.text)).toEqual(['Hello, I am Lucy.', 'This call may be recorded.', 'How may I help you today?']);
    expect(assistant.requests.every((r) => r.signal && !r.signal.aborted)).toBe(true);

    await s.finish('caller_hung_up');
    await started;
    await tick(150);

    expect(assistant.requests.every((r) => r.signal?.aborted)).toBe(true);
    // No retry of a clip, and no missing filler made for a call that is over.
    expect(assistant.requests).toHaveLength(3);
    expect(logs.filter((l) => /voice_local_(opening_retry|failed_over)/.test(l))).toEqual([]);
  });

  it('does not make the Governor part again in the assistant voice after the caller has gone', async () => {
    const { s, assistant, governor, logs } = session(true);
    const started = s.start();
    await tick();
    expect(governor.requests.map((r) => r.text)).toEqual(['Good morning, citizens.']);

    await s.finish('caller_hung_up');
    await started;
    await tick(150);

    expect(governor.requests[0].signal?.aborted).toBe(true);
    expect(assistant.requests.map((r) => r.text)).not.toContain('Good morning, citizens.');
    expect(assistant.requests).toHaveLength(3);
    expect(logs.filter((l) => /voice_local_(governor_unavailable|opening_retry|failed_over)/.test(l))).toEqual([]);
  });
});
