/**
 * The check on every finished call (owner-approved, 2 Dec 2026): the release
 * gate's rules applied to each real call, stored as rule codes and turns only.
 */
import { callFlags, turnsFromTranscript } from '../src/voice-local/call-quality';
import { alertsFor, summarizeCallQuality, summarizeQueue, type HealthSnapshot } from '../src/monitoring/monitoring.service';
import type { TranscriptTurn } from '../src/voice-local/voice-session';

const a = (message: string, toolCalls?: TranscriptTurn['toolCalls']): TranscriptTurn => ({ role: 'agent', message, atSecs: 0, ...(toolCalls ? { toolCalls } : {}) });
const u = (message: string): TranscriptTurn => ({ role: 'user', message, atSecs: 0 });

/** Call 95994c45 (1 Dec 2026), from its stored transcript: the turns that went wrong. */
const PICTDA: TranscriptTurn[] = [
  a('Good evening, and welcome to the Plateau State Government Citizen Contact Centre. Which language would you prefer: English, Hausa, or Pidgin?'),
  u('English.'),
  a('Welcome back, Dattong. Are you still calling from PRTV, Riyom ward, Jos South?'),
  u('Yes.'),
  a('Thank you for confirming that, sir. Now, how may the Plateau State Government assist you today?'),
  u('Who eats that tongue in the government?'),
  a('Sir, I don\'t have any information about "who eats that tongue" in the Plateau State Government records. Would you like me to arrange for a desk officer to call you back?', [{ name: 'search-knowledge', arguments: '{"query":"who eats that tongue"}' }]),
  u('Pidgin. Pidgin. Pigga. Plateau said ICT Development Agency.'),
  a('Oga, I no get information for Plateau State ICT Development Agency DG for di records wey I see now.'),
  u("You didn't hear me well, though. You didn't hear me well."),
  a('Thank you for clarifying, sir. Would you like me to arrange for a desk officer to call you back?'),
];
// The line switched to Pidgin on the caller's 4th turn (transcript index 7, before the reply at 8).
const PICTDA_SWITCHES = [{ atTranscript: 8, language: 'pcm' as const }];

describe('the transcript as turns', () => {
  it('skips the opening, keeps each turn\'s replies and tools, and puts a switch on the turn that caused it', () => {
    const turns = turnsFromTranscript(PICTDA, PICTDA_SWITCHES);
    expect(turns.map((t) => t.caller)).toEqual([
      'English.',
      'Yes.',
      'Who eats that tongue in the government?',
      'Pidgin. Pidgin. Pigga. Plateau said ICT Development Agency.',
      "You didn't hear me well, though. You didn't hear me well.",
    ]);
    expect(turns[2].calls).toEqual([{ name: 'search-knowledge', args: { query: 'who eats that tongue' } }]);
    expect(turns[3].switchedTo).toBe('pcm');
    expect(turns.filter((t) => t.switchedTo)).toHaveLength(1);
  });

  it('joins a caller who carried on into one turn, as the line answers them', () => {
    const turns = turnsFromTranscript([a('Hello.'), u('I want to report'), u('a broken borehole.'), a('I am sorry to hear that.')]);
    expect(turns).toHaveLength(1);
    expect(turns[0].caller).toBe('I want to report a broken borehole.');
  });
});

describe('the flags on a finished call', () => {
  it('flag every rule the PICTDA call broke, with codes and turns only — none of the caller\'s words', () => {
    const flags = callFlags(PICTDA, PICTDA_SWITCHES);
    expect(flags).toEqual([
      { turn: 3, code: 'declined_misheard_words' },
      { turn: 4, code: 'unrequested_language_switch' },
      { turn: 4, code: 'wrong_language' },
      { turn: 5, code: 'caller_not_heard' },
      // The live call offered a desk-officer callback again and again (five times in the full transcript).
      { turn: 5, code: 'repeated_question' },
    ]);
    expect(JSON.stringify(flags)).not.toMatch(/tongue|Pidgin|PICTDA|Dattong|Riyom|hear me/i);
  });

  it('pass a call that went well', () => {
    const good = [
      a('Good evening. Which language would you prefer: English, Hausa, or Pidgin?'),
      u('English.'),
      a('How may I help you today?'),
      u('Who is the Commissioner for Information?'),
      a('The Commissioner for Information and Communication is Rt. Hon. Joyce Lohya Ramnap, M N I.', [{ name: 'search-knowledge', arguments: '{}' }]),
      u('Thank you, goodbye.'),
      a('Thank you for calling. Goodbye.'),
    ];
    expect(callFlags(good, [])).toEqual([]);
  });

  it('flag a question asked twice, but not a short confirmation asked twice by design', () => {
    const t = [
      a('Hello.'),
      u('Hello.'),
      a('Which ward and community are you calling from?'),
      u('Rantya.'),
      a('Is that correct? Which ward and community are you calling from?'),
      u('Yes it is correct.'),
      a('Is that correct?'),
    ];
    expect(callFlags(t, [])).toEqual([{ turn: 2, code: 'repeated_question' }]);
  });

  it('flag a call that failed over, and a switch the caller asked for is not a flag', () => {
    expect(callFlags([a('Hello.'), u('Hello?'), a('How may I help?')], [], 'en', 'model: Language model refused (HTTP 429)')).toEqual([{ turn: 1, code: 'call_failed' }]);
    const asked = [a('Hello.'), u('Please speak Pidgin.'), a('Wetin I fit do for you?')];
    expect(callFlags(asked, [{ atTranscript: 2, language: 'pcm' }])).toEqual([]);
  });

  it('does not flag silence check-ins or re-asking after "Hello?" as repeated_question (live calls f685a24f & 0d2a1271)', () => {
    const checkIns = [
      a('Which language would you prefer: English, Hausa, or Pidgin?'),
      u('English.'),
      a('How may the Plateau State Government assist you today?'),
      a('Hello, are you still there? Please go ahead, I am listening.'),
      a('Hello, are you still there? Please go ahead, I am listening.'),
      a('Thank you for calling. Goodbye.'),
    ];
    expect(callFlags(checkIns, [])).toEqual([]);

    const lineCheck = [
      a('Which language would you prefer?'),
      u('English.'),
      a('Welcome back, Dattong. Are you still calling from Miyadico, Rayfield ward, Jos South?'),
      u('Hello?'),
      a('Yes, I can hear you clearly, sir. Are you still calling from Miyadico, Rayfield ward, Jos South?'),
      u('Yes, please.'),
      a('Thank you for confirming that, sir.'),
    ];
    expect(callFlags(lineCheck, [])).toEqual([]);
  });
});

describe('on the System Health page', () => {
  const now = new Date('2026-12-02T12:00:00Z');
  const snap = (events: any[]): HealthSnapshot => ({
    now,
    external: { last: { at: now, status: 'ok', detail: {} }, checks24h: 288, failed24h: 0 },
    providers: [],
    voice: { enabled: true, ready: true, missing: [], spitchCircuitOpen: false },
    phone: { callsToday: 3, failoversLastHour: 0, failovers24h: [], lastFailover: null },
    queue: summarizeQueue([], now),
    backup: { last: { at: now, status: 'ok', detail: { offsite: true } } },
    disk: { freePercent: 60, freeGb: 100 },
    callQuality: summarizeCallQuality(events),
  });
  const ev = (status: string, flags: Array<{ turn: number; code: string }>, callSid = 'local-95994c45-1e18-4bef-b47c-51bb0c7a2dfe') => ({ status, createdAt: now, detail: { callSid, flags } });

  it('counts calls per rule and lists the flagged calls', () => {
    const q = summarizeCallQuality([
      ev('ok', []),
      ev('flagged', [{ turn: 4, code: 'wrong_language' }, { turn: 4, code: 'unrequested_language_switch' }]),
      ev('flagged', [{ turn: 2, code: 'wrong_language' }], 'local-11111111-1e18-4bef-b47c-51bb0c7a2dfe'),
    ]);
    expect(q.checked24h).toBe(3);
    expect(q.flagged24h).toBe(2);
    expect(q.byCode).toEqual([{ code: 'wrong_language', calls: 2 }, { code: 'unrequested_language_switch', calls: 1 }]);
    expect(q.recent).toHaveLength(2);
  });

  it('warns on a rule a caller hears as wrong; a caller saying they were not heard alone is listed, not alerted', () => {
    expect(alertsFor(snap([ev('flagged', [{ turn: 4, code: 'wrong_language' }])])).map((x) => x.id)).toContain('call-quality');
    expect(alertsFor(snap([ev('flagged', [{ turn: 5, code: 'caller_not_heard' }])])).map((x) => x.id)).not.toContain('call-quality');
    expect(alertsFor(snap([ev('ok', [])])).map((x) => x.id)).not.toContain('call-quality');
  });
});
