/**
 * Every request the live call sends to Gemini, checked against the rules
 * Gemini enforced on the live line on 29 Nov 2026, when each broken rule sent
 * a caller to the backup line mid-call (system_events voice_failover):
 *
 *   07:25  400 "Function call is missing a thought_signature in functionCall parts"
 *   11:03  400 "Requests ending with a model turn are not supported."
 *   11:37  400 "Request contains an invalid argument." (Hausa call local-5a4a4f46:
 *          "Hausa." → the line's own Hausa welcome → the caller's question)
 *
 * The unit tests elsewhere use a fake model that accepts anything, so none of
 * these could fail in CI. Here a fake Gemini REJECTS what Gemini rejects, and
 * the REAL VoiceSession → streamChat → request path is driven through whole
 * calls: the request each turn sends is the one a live call sends.
 *
 * What this cannot prove is that these are ALL of Gemini's rules: that is
 * the conversation check against the real model (conversation-check.ts).
 */
import type { ChatMessage, LlmEvent } from '../src/voice-local/llm';
import { streamChat, warmPromptCache } from '../src/voice-local/llm';
import type { SttEvents } from '../src/voice-local/stt';
import { CachedSpeech } from '../src/voice-local/tts';
import { localToolDefinitions } from '../src/voice-local/voice-tools';
import { VoiceSession } from '../src/voice-local/voice-session';
import { LANGUAGE_QUESTION } from '../src/voice-local/call-setup';

/** Gemini's rules, as the live line hit them. Returns what Gemini would refuse, or nothing. */
export function geminiViolations(messages: ChatMessage[], signatures: Map<string, unknown>): string[] {
  const out: string[] = [];
  const turns = messages.filter((m) => m.role !== 'system');
  const last = turns[turns.length - 1];
  if (!last) out.push('no turns at all');
  else if (last.role === 'assistant') out.push('Requests ending with a model turn are not supported.');
  let pending = new Set<string>();
  for (let i = 0; i < turns.length; i++) {
    const m = turns[i] as any;
    const prev = turns[i - 1] as any;
    if (m.role === 'tool') {
      if (!pending.has(m.tool_call_id)) out.push(`tool response ${m.tool_call_id} answers no pending function call`);
      pending.delete(m.tool_call_id);
      continue;
    }
    if (pending.size) out.push(`function call(s) ${[...pending].join(', ')} have no response before the next ${m.role} turn`);
    pending = new Set();
    if (prev && prev.role === m.role && m.role === 'user') out.push(`two user turns in a row: ${JSON.stringify(prev.content).slice(0, 60)} / ${JSON.stringify(m.content).slice(0, 60)}`);
    if (prev && prev.role === m.role && m.role === 'assistant') out.push('two model turns in a row');
    if (m.role === 'assistant') {
      const text = typeof m.content === 'string' ? m.content.trim() : '';
      if (!text && !m.tool_calls?.length) out.push('an empty model turn');
      for (const tc of m.tool_calls ?? []) {
        pending.add(tc.id);
        const want = signatures.get(tc.id);
        if (want && JSON.stringify(tc.extra_content) !== JSON.stringify(want)) {
          out.push('Function call is missing a thought_signature in functionCall parts.');
        }
        try {
          const parsed = JSON.parse(tc.function?.arguments ?? '');
          if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
            out.push(`tool call ${tc.id} arguments must be a JSON object`);
          }
        } catch {
          out.push(`tool call ${tc.id} has invalid JSON arguments`);
        }
      }
    }
  }
  if (pending.size) out.push(`function call(s) ${[...pending].join(', ')} have no response`);
  return out;
}

const sse = (chunks: unknown[]) =>
  new Response(chunks.map((c) => `data: ${JSON.stringify(c)}\n\n`).join('') + 'data: [DONE]\n\n', { status: 200 });

/** A fake Gemini: refuses like Gemini, answers like Gemini (tool calls carry a thought signature). */
function fakeGemini() {
  const signatures = new Map<string, unknown>();
  const refusals: string[] = [];
  const requests: ChatMessage[][] = [];
  /** Tool-call rounds this fake has made, so ids are unique per call. */
  let n = 0;
  const fetchImpl = (async (_url: string, init: any) => {
    const body = JSON.parse(init.body);
    requests.push(body.messages);
    const bad = geminiViolations(body.messages, signatures);
    if (bad.length) {
      refusals.push(...bad);
      return new Response(JSON.stringify([{ error: { code: 400, message: bad[0], status: 'INVALID_ARGUMENT' } }]), { status: 400 });
    }
    if (body.max_tokens === 1) return sse([{ choices: [{ delta: { content: '.' } }] }]); // the prompt-cache warm-up
    const last = body.messages[body.messages.length - 1];
    if (last.role === 'user' && /kwamishin|commissioner|road|hanya|water/i.test(String(last.content))) {
      const id = `fc_${++n}`;
      const extra = { google: { thought_signature: `sig-${n}` } };
      signatures.set(id, extra);
      return sse([
        { choices: [{ delta: { tool_calls: [{ index: 0, id, type: 'function', function: { name: 'search-knowledge', arguments: '{"query":"' } }] , extra_content: extra } }] },
        { choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: 'commissioner"}' } }] } }] },
      ]);
    }
    if (last.role === 'tool') return sse([{ choices: [{ delta: { content: 'Kwamishinan yada labarai shi ne mai kula da hakan. ' } }] }, { choices: [{ delta: { content: 'Akwai wani abu kuma?' } }] }]);
    return sse([{ choices: [{ delta: { content: 'Thank you. Which ward is that in?' } }] }]);
  }) as unknown as typeof fetch;
  return { fetchImpl, refusals, requests, signatures };
}

const tone = (ms: number) => {
  const b = Buffer.alloc(Math.round((ms / 1000) * 8000) * 2);
  for (let i = 0; i < b.length / 2; i++) b.writeInt16LE(Math.round(3000 * Math.sin(i / 3)), i * 2);
  return b;
};

const saved = { ...process.env };
beforeAll(() => {
  process.env.LOCAL_VOICE_LLM_MODEL = 'gemini-3.8-flash';
  process.env.OPENAI_API_KEY = 'test-key-not-used';
  process.env.LLM_BASE_URL = 'https://gemini.invalid/v1beta/openai';
  process.env.LOCAL_VOICE_ACK_AFTER_MS = '0'; // fillers are not what is tested here
});
afterAll(() => {
  process.env = saved;
});

/** One whole call through the real session, Gemini being `gem`. */
async function call(gem: ReturnType<typeof fakeGemini>, script: (say: (text: string) => Promise<void>, interim: (t: string) => void) => Promise<void>) {
  let ev: SttEvents | null = null;
  const engine = { name: 'fake', voice: 'lucy', synthesize: async (t: string) => tone(Math.min(1500, 40 * t.length)) };
  const session = new VoiceSession(
    {
      sendAudio: () => undefined,
      close: () => undefined,
      stt: async (e: SttEvents) => {
        ev = e;
        return { send: () => undefined, close: () => undefined };
      },
      assistantVoice: new CachedSpeech(engine as any, null),
      hausaVoice: new CachedSpeech({ ...engine, voice: 'amina' } as any, null),
      governorVoice: null,
      llm: (messages: ChatMessage[], tools: any[], signal: AbortSignal) => streamChat(messages, tools, signal, gem.fetchImpl) as AsyncIterable<LlmEvent>,
      warm: (m: any[], t: any[]) => warmPromptCache(m, t, gem.fetchImpl),
      tools: localToolDefinitions({ contactCentre: true }),
      // What the index holds (an answer naming someone the result does not have is held: unbackedFacts).
      runTool: async (name: string) => (name === 'search-knowledge' ? { ok: true, data: { results: [{ content: 'The Commissioner for Information and Communication is Rt. Hon. Joyce Lohya Ramnap.' }] } } : { ok: true }),
      log: () => undefined,
    } as any,
    {
      systemPrompt: 'test',
      opening: `Good afternoon. I'm Nenrot, the virtual assistant. ${LANGUAGE_QUESTION}`,
      personal: [],
      askLanguage: true,
      welcome: 'How may I help you today?',
    },
  );
  await session.start();
  const idle = async () => {
    await new Promise((r) => setTimeout(r, 60));
    const end = Date.now() + 8_000;
    while (Date.now() < end && session.busy) await new Promise((r) => setTimeout(r, 20));
    await new Promise((r) => setTimeout(r, 60));
  };
  await new Promise((r) => setTimeout(r, 300));
  const say = async (text: string) => {
    ev!.onFinal(text, true);
    await idle();
  };
  await script(say, (t) => ev!.onInterim(t));
  await session.finish('completed');
  return session;
}

describe('every request to Gemini is one Gemini accepts', () => {
  it('the rules themselves: each refusal seen on the live line is caught', () => {
    const sig = new Map<string, unknown>([['fc_1', { google: { thought_signature: 's' } }]]);
    const sys: ChatMessage = { role: 'system', content: 's' };
    expect(geminiViolations([sys, { role: 'assistant', content: 'Hello' }, { role: 'user', content: 'Hi' }], sig)).toEqual([]);
    // 11:03
    expect(geminiViolations([sys, { role: 'user', content: 'Hi' }, { role: 'assistant', content: 'Hello' }], sig)).toContain('Requests ending with a model turn are not supported.');
    // 11:37: the note and "Hausa." as two user turns
    expect(geminiViolations([sys, { role: 'assistant', content: 'Which language?' }, { role: 'user', content: '[The caller chose Hausa…]' }, { role: 'user', content: 'Hausa.' }, { role: 'assistant', content: 'Na gode.' }, { role: 'user', content: 'Q' }], sig).join()).toMatch(/two user turns/);
    // 07:25
    expect(
      geminiViolations(
        [sys, { role: 'user', content: 'Q' }, { role: 'assistant', content: null, tool_calls: [{ id: 'fc_1', type: 'function', function: { name: 'x', arguments: '{}' } }] }, { role: 'tool', tool_call_id: 'fc_1', content: '{}' }],
        sig,
      ),
    ).toContain('Function call is missing a thought_signature in functionCall parts.');
    // 29 Nov 17:41: malformed JSON in a previous tool call's arguments
    expect(
      geminiViolations(
        [
          sys,
          { role: 'user', content: 'Q' },
          { role: 'assistant', content: null, tool_calls: [{ id: 'fc_2', type: 'function', function: { name: 'search-knowledge', arguments: '{"query": "broken' } }] },
          { role: 'tool', tool_call_id: 'fc_2', content: '{"ok":false,"message":"The arguments were not valid JSON. Try again."}' },
        ],
        sig,
      ),
    ).toContain('tool call fc_2 has invalid JSON arguments');
  });

  it('29 Nov 17:41 L-ha: malformed JSON in a tool call is sanitized before the retry round so Gemini does not 400', async () => {
    const signatures = new Map<string, unknown>();
    const refusals: string[] = [];
    const requests: ChatMessage[][] = [];
    let toolAttempts = 0;
    const fetchImpl = (async (_url: string, init: any) => {
      const body = JSON.parse(init.body);
      requests.push(body.messages);
      const bad = geminiViolations(body.messages, signatures);
      if (bad.length) {
        refusals.push(...bad);
        return new Response(JSON.stringify([{ error: { code: 400, message: bad[0], status: 'INVALID_ARGUMENT' } }]), { status: 400 });
      }
      if (body.max_tokens === 1) return sse([{ choices: [{ delta: { content: '.' } }] }]);
      const last = body.messages[body.messages.length - 1];
      if (last.role === 'user' && /kwamishin/i.test(String(last.content)) && toolAttempts === 0) {
        toolAttempts++;
        const id = 'fc_malformed';
        const extra = { google: { thought_signature: 'sig-malformed' } };
        signatures.set(id, extra);
        return sse([
          { choices: [{ delta: { tool_calls: [{ index: 0, id, type: 'function', function: { name: 'search-knowledge', arguments: '{"query": "Kwamishinan' } }], extra_content: extra } }] },
        ]);
      }
      if (last.role === 'tool' && String(last.content).includes('not valid JSON')) {
        toolAttempts++;
        const id = 'fc_retry_ok';
        const extra = { google: { thought_signature: 'sig-retry' } };
        signatures.set(id, extra);
        return sse([
          { choices: [{ delta: { tool_calls: [{ index: 0, id, type: 'function', function: { name: 'search-knowledge', arguments: '{"query":"Commissioner for Information"}' } }], extra_content: extra } }] },
        ]);
      }
      if (last.role === 'tool') {
        return sse([{ choices: [{ delta: { content: 'Kwamishinar Yada Labarai ita ce Rt. Hon. Joyce Lohya Ramnap.' } }] }]);
      }
      return sse([{ choices: [{ delta: { content: 'Na gode.' } }] }]);
    }) as unknown as typeof fetch;

    const session = await call({ fetchImpl, refusals, requests, signatures }, async (say) => {
      await say('Hausa.');
      await say('Don Allah, wane ne Kwamishinan Yada Labarai na Jihar Filato?');
    });
    expect(refusals).toEqual([]);
    expect(toolAttempts).toBe(2);
    expect(session.outcome ?? 'completed').not.toMatch(/fallback|failed/);
    expect(session.transcript.some((t: any) => t.role === 'agent' && /Joyce Lohya Ramnap/.test(t.message))).toBe(true);
  }, 30_000);

  it('the 11:37 Hausa call: "Hausa." → the line\'s own welcome → a question that needs a lookup', async () => {
    const gem = fakeGemini();
    await call(gem, async (say) => {
      await say('Hausa.');
      await say('Na ce ina so wane kwamishinan yada labarai?');
      await say('Na gode, sai anjima.');
    });
    expect(gem.refusals).toEqual([]);
    // It did reach Gemini, with the lookup round and its signature echoed back.
    expect(gem.requests.some((r) => r.some((m: any) => m.role === 'tool'))).toBe(true);
    expect(gem.requests.some((r) => r.some((m: any) => m.tool_calls?.[0]?.extra_content?.google?.thought_signature))).toBe(true);
  }, 30_000);

  it('English and Pidgin choices, a choice given with the reason for calling, and no choice at all', async () => {
    for (const lines of [
      ['English.', 'I want to report a bad road in Bukuru.', 'No, that is all.'],
      ['Pidgin.', 'Abeg, water no dey for our area.', 'Na so.'],
      ['Abeg make we use Pidgin, our road don spoil.', 'Na Bukuru.'],
      // Said over the greeting, then no language chosen: it is asked twice more (22 Dec 2026), then the model answers.
      ['I want to report a bad road in Bukuru.', 'Gyel B.', 'The road is very bad near the market.', 'It is near the market.'],
    ]) {
      const gem = fakeGemini();
      await call(gem, async (say) => {
        for (const l of lines) await say(l);
      });
      expect({ lines, refusals: gem.refusals }).toEqual({ lines, refusals: [] });
      expect(gem.requests.length).toBeGreaterThan(1);
    }
  }, 60_000);

  it('a caller who talks over the reply, and one who carries on before the reply is heard', async () => {
    const gem = fakeGemini();
    await call(gem, async (say, interim) => {
      await say('English.');
      // Carries on before any reply is heard (the reply is dropped, the turn joined).
      interim('I want to report');
      await say('I want to report a bad road.');
      // Talks over the next reply.
      const p = say('It is in Gyel B ward, near the market.');
      await new Promise((r) => setTimeout(r, 30));
      interim('wait wait wait');
      await p;
      await say('Sorry, go on.');
    });
    expect(gem.refusals).toEqual([]);
  }, 30_000);

  // 29 Nov 2026, the deploy's model check against the real Gemini: the Pidgin
  // call was refused with 400 INVALID_ARGUMENT; the same check passed 9 of 9
  // times minutes later (Pidgin 3 of 3). The refusal comes and goes, so a
  // call asks once more before failing over.
  describe('an intermittent "invalid argument" from Gemini', () => {
    const refusal = () => new Response(JSON.stringify([{ error: { code: 400, message: 'Request contains an invalid argument.', status: 'INVALID_ARGUMENT' } }]), { status: 400 });
    const flaky = (refuseFirst: number) => {
      const gem = fakeGemini();
      let n = 0;
      const fetchImpl = (async (url: string, init: any) => {
        if (JSON.parse(init.body).max_tokens !== 1 && n++ < refuseFirst) return refusal();
        return (gem.fetchImpl as any)(url, init);
      }) as typeof fetch;
      return { ...gem, fetchImpl, count: () => n };
    };
    const warn = () => jest.spyOn(console, 'warn').mockImplementation(() => undefined);

    it('refused once: asked again, and the caller hears the answer (no failover)', async () => {
      const w = warn();
      try {
        const g = flaky(1);
        const out: LlmEvent[] = [];
        for await (const e of streamChat([{ role: 'system', content: 's' }, { role: 'user', content: 'Abeg, who be the Commissioner?' }], [], new AbortController().signal, g.fetchImpl)) out.push(e);
        expect(out.length).toBeGreaterThan(0);
        expect(g.count()).toBe(2);
        expect(String(w.mock.calls[0]?.[0])).toMatch(/voice_local_llm_retry status=400 model=gemini-3\.8-flash reason=.*INVALID_ARGUMENT/);
      } finally {
        w.mockRestore();
      }
    });

    it('refused every time: asked exactly twice, then the refusal stands (the call fails over, it does not loop)', async () => {
      const w = warn();
      try {
        const g = flaky(99);
        const run = async () => {
          for await (const _ of streamChat([{ role: 'system', content: 's' }, { role: 'user', content: 'Q' }], [], new AbortController().signal, g.fetchImpl)) void _;
        };
        await expect(run()).rejects.toThrow(/Language model refused \(HTTP 400\).*invalid argument/);
        expect(g.count()).toBe(2);
      } finally {
        w.mockRestore();
      }
    });

    it('other refusals are not retried: a quota or a bad key fails over at once, as before', async () => {
      for (const [status, body] of [
        [429, '{"error":{"status":"RESOURCE_EXHAUSTED","message":"quota"}}'],
        [401, '{"error":{"status":"UNAUTHENTICATED"}}'],
        [400, '{"error":{"status":"FAILED_PRECONDITION","message":"model turn"}}'],
      ] as const) {
        let n = 0;
        const f = (async () => (n++, new Response(body, { status }))) as unknown as typeof fetch;
        const run = async () => {
          for await (const _ of streamChat([{ role: 'system', content: 's' }, { role: 'user', content: 'Q' }], [], new AbortController().signal, f)) void _;
        };
        await expect(run()).rejects.toThrow(new RegExp(`HTTP ${status}`));
        expect({ status, requests: n }).toEqual({ status, requests: 1 });
      }
    });

    it('a whole Pidgin call through the real session survives one refusal', async () => {
      const w = warn();
      try {
        const g = flaky(1);
        const session = await call(g, async (say) => {
          await say('Pidgin.');
          await say('Abeg, who be the Commissioner for Information for Plateau?');
        });
        expect(session.outcome ?? 'completed').not.toMatch(/fallback|failed/);
        expect(session.transcript.some((t: any) => t.role === 'agent' && /Kwamishinan|Commissioner|Akwai|Thank you/i.test(t.message) && !/Thank you well well/.test(t.message))).toBe(true);
      } finally {
        w.mockRestore();
      }
    }, 30_000);
  });
});
