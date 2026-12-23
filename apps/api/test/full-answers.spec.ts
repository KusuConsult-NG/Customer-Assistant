import { agentPromptFor, TEAM_PERSONAS } from '../src/agent-tools/agent-tool-catalog';
import { loadPlateauMdas, searchPlateauMda } from '../src/agent-tools/mda-search';
import { searchTrackedProjects } from '../src/agent-tools/project-search';
import { FULL_ANSWER_NOTE, FULL_ANSWER_RULE } from '../src/agent-tools/full-answers';
import { normalizePlateauSearchQuery } from '../src/agent-tools/plateau-locations';
import { revenueFigures } from '../src/agent-tools/recorded-totals';
import { CachedSpeech } from '../src/voice-local/tts';
import { SentenceSplitter, type LlmEvent } from '../src/voice-local/llm';
import { knowledgeGuidance, VoiceSession } from '../src/voice-local/voice-session';
import { callSystemPrompt } from '../src/voice-local/call-setup';

/** The old rule, in any of the words it was given in. */
const MORE_LATER = /three (?:items )?at a time|two or three at a time|first three|ask whether to continue|top 3|\bTop \d+:|offer to share more|like to hear more|most important thing/i;

/**
 * Owner, 23 Dec 2026: "it should pull up all the responses instead of saying
 * one and then asking if the caller wants more details." The project search
 * handed over three of 48 and told the assistant to offer more, which a second
 * search could not give.
 */
describe('project answers hold every project that answers', () => {
  it('names every one of a short list, and offers nothing', () => {
    const r = searchTrackedProjects('projects in Kanke')!;
    expect(r.localMatches).toBeGreaterThan(3);
    expect(r.top.length).toBe(r.localMatches);
    for (const p of r.top) expect(r.summary).toContain(p.title.replace(/\s+/g, ' ').trim());
    expect(r.summary).not.toMatch(MORE_LATER);
  });

  it('says how a long list breaks down, describes ten and names the rest', () => {
    const r = searchTrackedProjects('road projects in Jos South')!;
    expect(r.localMatches).toBeGreaterThan(15);
    expect(r.top).toHaveLength(10);
    expect(r.summary).toMatch(/\d+ (?:ongoing|completed)/);
    expect(r.summary.split('\nThe others:')[1].split(';').length).toBeGreaterThan(5);
    expect(r.summary).not.toMatch(MORE_LATER);
    // The whole answer reaches the model: a tool result is cut at 12,000 characters.
    expect(r.summary.length).toBeLessThan(9_000);
  });

  it('a road question is answered with roads', () => {
    for (const p of searchTrackedProjects('road projects in Jos South')!.top) {
      expect(p.title).toMatch(/\b(roads?|highway|bridge|asphalt|flyover|interchange|culvert|junction|bypass|expressway|corridor)\b/i);
    }
  });

  it('does not count projects for the whole State as being in one LGA', () => {
    const r = searchTrackedProjects('completed projects in Wase')!;
    expect(r.localMatches).toBe(2);
    expect(r.top).toHaveLength(2);
    expect(r.summary).toMatch(/2 .*in Wase LGA/);
    expect(r.summary).toMatch(/Another \d+ cover several local governments or the whole State/);
  });
});

describe('projects are read newest first, three and then "which local government?" (owner, 23 Dec 2026)', () => {
  const years = (r: any) => r.top.map((p: any) => p.year ?? 0);
  const newestFirst = (ys: number[]) => ys.every((y, i) => i === 0 || ys[i - 1] >= y);
  it.each(['road projects by Ministry of Works in the state', 'projects by RAAMP', 'completed road maintenance agency projects', 'road projects in Jos South', 'projects in Kanke', 'ongoing projects in Mangu', 'health projects', 'water projects', 'projects in Jos North', 'agriculture projects'])(
    '"%s" goes 2026, 2025, 2024, 2023',
    (q) => {
      const r = searchTrackedProjects(q)!;
      expect(newestFirst(years(r))).toBe(true);
      expect(years(r)[0]).toBe(2026);
    },
  );

  it('with no place named: three to say, the question about the local government, and the rest kept for later', () => {
    const r = searchTrackedProjects('road projects by Ministry of Works in the state')!;
    const [now, later] = r.summary.split('\nIf they want more without naming a place');
    expect(now.match(/^\d+\. /gm)).toHaveLength(3);
    expect(now).toMatch(/ask which local government area/);
    expect(later).toMatch(/\n4\. /);
  });

  it('a local government already named is not asked for again: its projects are all there', () => {
    for (const q of ['road projects in Jos South', 'projects in Kanke']) expect(searchTrackedProjects(q)!.summary).not.toMatch(/ask which local government area/);
  });

  it('three or fewer are simply given, and a question about a total is answered with the total', () => {
    const few = searchTrackedProjects('Bisichi Fan Mangu Halle road')!;
    expect(few.summary).toMatch(/Mangu Halle/);
    expect(searchTrackedProjects('How many schools have been constructed?')!.summary).not.toMatch(/ask which local government area/);
  });

  it('what they asked for comes first, newest first among those', () => {
    const solar = searchTrackedProjects('solar projects')!.top.map((p) => (/solar/i.test(`${p.title} ${p.ward} ${p.details}`) ? p.year ?? 0 : -1));
    expect(solar[0]).toBe(2025); // the newest there is
    expect(newestFirst(solar)).toBe(true);
    expect(newestFirst(years(searchTrackedProjects('school projects in Mangu')))).toBe(true);
  });

  it('small repairs are not what the caller hears first', () => {
    for (const p of searchTrackedProjects('health projects')!.top.slice(0, 3)) expect(p.title).not.toMatch(/fence|workshop/i);
  });

  it('a project asked for by name comes before newer ones', () => {
    expect(searchTrackedProjects('Pankshin Wokkos road')!.top[0].title).toMatch(/Wokkos/);
    expect(searchTrackedProjects('Zamko Mabudi road project')!.top[0].title).toMatch(/Zamko/);
  });

  it('everything the government has done: the total, the three newest and the same question', () => {
    const r = searchTrackedProjects('What has the governor done?')!;
    expect(r.top).toHaveLength(3);
    for (const p of r.top) expect(p.year).toBe(2026);
    expect(r.summary).toMatch(/Which local government area/);
  });

  it('the rule the agent follows says so', () => {
    expect(FULL_ANSWER_RULE).toMatch(/projects?.*newest first/i);
    expect(FULL_ANSWER_NOTE).toMatch(/projects?.*newest/i);
  });
});

it('a ward or community is answered with its own projects, not the whole local government', () => {
  const r = searchTrackedProjects('projects in Rantya')!;
  expect(r.summary).toMatch(/^Found \d+ tracked government projects? .*in Rantya, Jos South LGA/);
  const found = Number(/^Found (\d+)/.exec(r.summary)![1]);
  expect(found).toBeLessThan(30);
  for (const p of r.top) expect(`${p.title} ${p.ward} ${p.details}`).toMatch(/rantya/i);
  expect(r.summary).toMatch(/Another \d+ are elsewhere in Jos South LGA/);
  // A town named like its local government: the caller means the local government.
  expect(searchTrackedProjects('school projects in Bokkos')!.summary).toMatch(/^Found \d+ .* in Bokkos LGA/);
});

it.each([
  ['Work runs from D. B. Zang Junction through Gyel. Next is Bukuru.', ['Work runs from D. B. Zang Junction through Gyel.', 'Next is Bukuru.']],
  ['The route goes through F. S. Atahiru Drive in Rantya. It is complete.', ['The route goes through F. S. Atahiru Drive in Rantya.', 'It is complete.']],
  ['The address ends with dot N G. Is there anything else?', ['The address ends with dot N G.', 'Is there anything else?']],
])('initials in a road\'s name are not the end of a sentence: %s', (text, pieces) => {
  const s = new SentenceSplitter();
  const out = [...text].flatMap((c) => s.push(c));
  expect([...out, s.flush()].filter(Boolean)).toEqual(pieces);
});

it('an office profile gives all its services', () => {
  const mda = loadPlateauMdas().find((m) => m.services.length > 4)!;
  const r = searchPlateauMda(`What services does ${mda.name} offer?`)!;
  expect(r.mda.name).toBe(mda.name);
  for (const s of mda.services) expect(r.summary).toContain(s);
});

describe('one rule for how much to say', () => {
  const org = { name: 'Plateau State Government Citizen Contact Centre', slug: 'plaschema', timezone: 'Africa/Lagos', welcomeMessage: null, aiPersonaPrompt: null } as any;
  const local = (o: any) => callSystemPrompt(o, TEAM_PERSONAS.nanpan as any, {} as any, new Date('2026-12-23T09:00:00Z'));
  it.each([
    ['the agency script', () => agentPromptFor(org)],
    ['the phone line', () => local(org)],
    ['a search result', () => knowledgeGuidance({ ok: true, speak: 'Five events', data: { found: true } })],
  ])('%s says all at once, and never a few and then more', (_name, text) => {
    expect(text()).toMatch(/COMPLETE ANSWERS/);
    expect(text()).not.toMatch(MORE_LATER);
  });
});

/** A line whose clock can be moved on, playing whatever is spoken as `ms` of sound. */
async function line(ms: number, llm: () => AsyncGenerator<LlmEvent> = async function* () {}) {
  let offset = 0;
  let stt: any = null;
  let closed = false;
  let sent = 0;
  const s = new VoiceSession(
    {
      sendAudio: (f: Buffer) => void (sent += f.some((b) => b !== 0) ? 1 : 0),
      close: () => (closed = true),
      stt: async (ev: any) => ((stt = ev), { send: () => undefined, close: () => undefined }),
      assistantVoice: new CachedSpeech({ name: 't', synthesize: async () => Buffer.alloc(ms * 16, 1) } as any, null),
      governorVoice: null,
      now: () => Date.now() + offset,
      llm,
      tools: [],
      runTool: async () => ({ ok: true }),
      log: () => undefined,
    } as any,
    { systemPrompt: 'test', opening: 'Hello.', personal: [] },
  );
  await s.start();
  return { s, forward: (by: number) => (offset += by), closed: () => closed, sent: () => sent, stt: () => stt };
}

it('a caller quietly listening to a long answer is not hung up on', async () => {
  const l = await line(8_000);
  await new Promise((r) => setTimeout(r, 300));
  l.forward(200_000); // over three minutes since the caller last spoke, and the assistant is still speaking
  await new Promise((r) => setTimeout(r, 1_500));
  expect(l.sent()).toBeGreaterThan(20);
  expect(l.closed()).toBe(false);
  await l.s.finish('completed');
}, 15_000);

describe('totals the records hold (a call of 23 Dec 2026 was told there was no information)', () => {
  it('completed and ongoing asked for together are both given', () => {
    const r = searchTrackedProjects('How many roads have been completed and how many are ongoing')!;
    expect(r.summary).toMatch(/Status: .*\bongoing/);
    expect(r.summary).toMatch(/Status: .*\bcompleted/);
    // Asked alone, each is still the only one given.
    expect(searchTrackedProjects('completed roads')!.summary.split('\n')[0]).not.toMatch(/ongoing/);
  });

  it.each(['How many kilometer of roads have been constructed and completed', 'total length of roads', 'road construction kilometres completed and ongoing', 'how many km of road is still ongoing'])(
    '"%s" gives the recorded lengths first',
    (q) => {
      const first = searchTrackedProjects(q)!.summary.split('\n')[0];
      expect(first).toMatch(/1,089\.786 km/);
      expect(first).toMatch(/175\.416 km/);
      expect(first).toMatch(/21\.36%/);
    },
  );

  it('a question about schools built gives the schools being built, the classrooms repaired, and that none is recorded as finished', () => {
    const first = searchTrackedProjects('number of primary and secondary schools renovated or constructed')!.summary.split('\n')[0];
    expect(first).toMatch(/400\+? .*classrooms/);
    expect(first).toMatch(/55 new secondary schools/);
    expect(first).toMatch(/do not show any of the 55 as finished/);
    expect(first).toMatch(/1,222/);
  });

  it('roads and schools asked together get both totals', () => {
    const first = searchTrackedProjects('How many kilometres of roads have been completed? And the number of schools renovated or constructed.')!.summary.split('\n')[0];
    expect(first).toMatch(/1,089\.786 km/);
    expect(first).toMatch(/400\+? .*classrooms/);
  });

  it('no State total is given for one place, or for a question that is not about a total', () => {
    for (const q of ['how many kilometres of roads in Mangu', 'road projects in Jos South', 'completed roads', 'schools renovated in Bokkos'])
      expect(searchTrackedProjects(q)?.summary ?? '').not.toMatch(/1,089\.786|400\+? /);
  });

  it.each(['How many new teachers have been recruited?', 'number of secondary school teachers employed', 'how many schools have been constructed and how many new teachers have been recruited'])(
    '"%s" gives the teachers the records count, never added together',
    (q) => {
      const first = searchTrackedProjects(q)!.summary.split('\n')[0];
      expect(first).toMatch(/989/);
      expect(first).toMatch(/982/);
      expect(first).toMatch(/never add/i);
    },
  );

  it('what has been done in secondary school education gives both the schools and the teachers', () => {
    const first = searchTrackedProjects('What has this administration done in secondary school education?')!.summary.split('\n')[0];
    expect(first).toMatch(/55 new secondary schools/);
    expect(first).toMatch(/989/);
    expect(searchTrackedProjects('secondary education projects in Bokkos')?.summary ?? '').not.toMatch(/989 staff recruited/);
  });

  it('a job seeker is not answered with totals', () => {
    for (const q of ['how do I apply for a teaching job', 'is teachers recruitment open', 'I am a teacher and I have not been paid']) expect(searchTrackedProjects(q)?.summary ?? '').not.toMatch(/989/);
  });
});

describe('what the State has collected (calls of 23 Dec 2026)', () => {
  it.each([
    'internal revenue service has generated with regards to what is PAYE and what is non PAYE taxes for the year 2026',
    'How much internally generated revenue in 2026?',
    'PAYE and non-PAYE tax revenue 2026',
    'Plateau IGR 2025',
    'how much tax was collected last year',
  ])('"%s" gives the published totals and says what is not published', (q) => {
    const r = revenueFigures(q)!;
    expect(r).toMatch(/₦45\.1 billion/);
    expect(r).toMatch(/₦65 billion/);
    expect(r).toMatch(/not published|no published/i);
  });

  it.each(['how do I pay my tax', 'where is the internal revenue service', 'who is the chairman of PSIRS', 'how much is IGR in the 2027 budget', 'how do I get a tax clearance certificate', 'how much is road tax', 'phone number of the internal revenue service'])(
    '"%s" is not answered with them',
    (q) => expect(revenueFigures(q)).toBeNull(),
  );
});

describe('the rural roads project, as recognition writes it', () => {
  it.each(['projects executed by Ram in the state', 'projects executed by RAM', 'What has Ramp done', 'projects by ramp', 'rural agricultural road projects by RAMP'])('"%s" is RAAMP', (q) => {
    const said = normalizePlateauSearchQuery(q);
    expect(said).toMatch(/\bRAAMP\b/);
    expect(searchTrackedProjects(q)!.summary).toMatch(/^Found (37|40) tracked government projects .*by the Rural Access/);
  });
  it('a ram, and a wheelchair ramp, are not', () => {
    for (const q of ['price of a ram in the market', 'ram for sallah', 'wheelchair ramp at the hospital']) expect(normalizePlateauSearchQuery(q)).not.toMatch(/RAAMP/);
  });
});
