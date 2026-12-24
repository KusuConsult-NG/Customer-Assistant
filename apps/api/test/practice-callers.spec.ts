/**
 * Faults found by practice callers (24 Dec 2026): 18 invented citizens, played by a second model, spoke to the real call
 * code. Each test is one thing that went wrong in those conversations.
 */
import { randomBytes } from 'crypto';
import * as fs from 'fs';
import { INestApplication } from '@nestjs/common';
import { prisma } from '@ace/database';
import { createTestApp } from './support/create-test-app';
import { createTenant, dropTenant, TestTenant } from './support/tenant';
import { AgentToolsService, incidentKind } from '../src/agent-tools/agent-tools.service';
import { nameLooksWrong } from '../src/agent-tools/plateau-vocabulary';
import { loadTrackedProjects, searchTrackedProjects } from '../src/agent-tools/project-search';
import { supportAnswer } from '../src/agent-tools/recorded-totals';
import { callSummaryRequest } from '../src/voice-local/local-voice.service';
import { CachedSpeech } from '../src/voice-local/tts';
import type { ChatMessage, LlmEvent } from '../src/voice-local/llm';
import { declinedName, languageChoice, nameAskedEnough, plainOffer, presumedPurpose, referenceLine, VoiceSession } from '../src/voice-local/voice-session';

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
jest.setTimeout(60_000);

describe('the language chosen with something else said', () => {
  it.each([
    'English. But abeg I want to talk to a real person now, I have called two times before about our light',
    'Why are you repeating yourself? I said English now! I do not want to talk to robot. Put me through to a human being',
    'English is fine. But I do not want to give my name.',
    'I just said English. Please listen. I want to make a report but I will not give my name.',
    'Ah, I do not hear well. You said English abi? Yes, I speak English small, my daughter. English. Is there help for widows?',
    'English, English, please. There is fire! Petrol tanker near houses here',
    'Okay English will do, I want to ask about the road in our village',
  ])('English: %s', (said) => expect(languageChoice(said)).toBe('en'));
  it('Hausa and Pidgin the same way', () => {
    expect(languageChoice('Hausa. I want to report that there is no water in our village')).toBe('ha');
    expect(languageChoice('Pidgin is better. I wan know when dem go finish the road')).toBe('pcm');
  });
  it.each([
    'I live in Hausa quarters. There has been no water there for a month',
    'My son failed English. I want to ask about the school in Bukuru',
    'Is the form in English? I want to apply for a scholarship this year',
    'The Hausa community and the English school are quarrelling about the land',
    'Someone stole my pigeon. I want to report it to the police in Jos',
    'I do not speak English. I want to report that there is no water here',
    'I no sabi English. I wan report say light no dey for our area',
  ])('still not a choice: %s', (said) => expect(languageChoice(said)).toBeNull());
});

describe('a caller who will not give their name', () => {
  it.each([
    'English is fine. But I do not want to give my name.',
    'I want to make a report but I will not give my name.',
    'I won’t say my name, I am afraid.',
    'I said I will not give my name.',
    'I do not want my name out.',
    "I'd rather not say.",
    'Can I stay anonymous?',
    'I no go talk my name.',
  ])('%s', (said) => expect(declinedName(said)).toBe(true));
  it.each(['My name is Joy Sunday.', 'I will not give up until the road is done.', 'They did not give my brother his money.', 'I do not want to give a bribe.'])('not a refusal: %s', (said) =>
    expect(declinedName(said)).toBe(false),
  );
});

/** A call whose model runs `tool` once, then says each reply; `result` is what the tool returned. */
async function call(first: string, replies: string[], tool: string, result: object, args = '{"query":"x","subject":"x"}', opening = 'How may I help you today?') {
  const said: string[] = [];
  let stt: any = null;
  let n = 0;
  const s = new VoiceSession(
    {
      sendAudio: () => undefined, close: () => undefined,
      stt: async (ev: any) => ((stt = ev), { send: () => undefined, close: () => undefined }),
      assistantVoice: new CachedSpeech({ name: 't', voice: 'v', synthesize: async (t: string) => (said.push(t), Buffer.alloc(3200, 1)) } as any, null),
      governorVoice: null,
      llm: async function* (_m: ChatMessage[]): AsyncGenerator<LlmEvent> {
        const i = n++;
        if (i === 0) return void (yield { type: 'tool_calls', calls: [{ id: 'c1', type: 'function', function: { name: tool, arguments: args } }] } as any);
        yield { type: 'text', delta: replies[i - 1] ?? '' };
      },
      tools: [], runTool: async () => result, log: () => undefined,
    } as any,
    { systemPrompt: 'test', opening, personal: [], nameOnFile: false } as any,
  );
  await s.start();
  await wait(400);
  said.length = 0;
  stt.onFinal(first, true);
  await wait(2_500);
  await s.finish('completed');
  return said.join(' ');
}

it('nobody in a fire is asked their full name', async () => {
  const heard = await call('There is fire near our houses, please send someone!', ['Your report is with the Fire Service. Move away from the smoke now.'], 'create-ticket', {
    ok: true, speak: 'Registered. Reference 9 5 1 1 8.', data: { ticketNumber: '95118', incidentKind: 'fire' },
  });
  expect(heard).toMatch(/Move away/);
  expect(heard).not.toMatch(/full name/);
});

it('nobody in a medical emergency is asked their full name, nor loses "112" to a search', async () => {
  const heard = await call('My mother has collapsed and she cannot breathe!', ['I am so sorry. Call 112 now, or get her to the nearest hospital at once.'], 'search-knowledge', { ok: true, data: { found: false } });
  expect(heard).toMatch(/nearest hospital/);
  expect(heard).not.toMatch(/full name|anything else/i);
});

it('a reference the reply left out is given by the line', async () => {
  const result = { ok: true, speak: 'Your unique complaint reference number is 1 9 5 0 4.', data: { ticketNumber: '19504' } };
  const heard = await call('Yes, that is correct.', ['Your report is registered. Keep your photos handy.'], 'create-ticket', result);
  expect(heard.replace(/\D/g, '')).toContain('19504');
  const given = await call('Yes, that is correct.', ['Your report is registered. Your reference number is 1 9 5 0 4.'], 'create-ticket', result);
  expect(given.replace(/\D/g, '')).toBe('19504');
});

it('in Hausa the reference is said in Hausa numbers', () => expect(referenceLine('ha', '89777')).toMatch(/takwas, tara, bakwai, bakwai, bakwai/));

describe('after the caller\'s details are saved', () => {
  const save = (say: string, after: string[], first = 'My name is Grace Bitrus from Bukuru') => {
    const args = JSON.stringify({ fullName: 'Grace Bitrus', community: 'Bukuru', say });
    return call(first, after, 'update-caller-profile', { ok: true, data: {} }, args);
  };
  const ASK = 'Thank you for providing those details. Now, how may the Plateau State Government assist you today? Please state the reason for your call.';
  it('the question is asked once, and the model is not made to speak again', async () => {
    const heard = await save(ASK, [`${ASK} This is in English. I have not used a stage direction. So stop. End of turn.`]);
    expect(heard.match(/reason for your call/g)).toHaveLength(1);
    expect(heard).not.toMatch(/stage direction|End of turn/);
  });
  it('a Pidgin caller is asked where they are calling from', async () => {
    expect(await save('Thank you well well. Abeg, where you dey call from?', [], 'My name na Blessing Audu')).toMatch(/where you dey call from\?/);
  });
});

it('the model talking to itself is never spoken, nor anything after it', async () => {
  const heard = await call('Who heads it?', ['The office is in Jos. I have not used a stage direction. No more.'], 'search-knowledge', { ok: true, speak: 'The office is in Jos.' });
  expect(heard).toMatch(/office is in Jos/);
  expect(heard).not.toMatch(/stage|No more/);
});

it('nobody in danger is asked whether there is anything else', async () => {
  const heard = await call('The fire is spreading, are they coming?', ['Move away from the smoke now.'], 'create-ticket', { ok: true, speak: 'Reference 9 5 1 1 8.', data: { ticketNumber: '95118', incidentKind: 'fire' } });
  expect(heard).not.toMatch(/anything else|other question/);
});

describe('a report is marked for an office, never "sent" there: nothing here sends it', () => {
  it.each([
    ['Your report was sent to the Fire Service and flagged urgent.', 'Your report is marked for the Fire Service and flagged urgent.'],
    ['Your report has been sent to Jos Electricity Distribution', 'Your report is marked for Jos Electricity Distribution'],
    ['Your report has been flagged as urgent and sent to the Plateau State Fire Service.', 'Your report has been flagged as urgent and marked for the Plateau State Fire Service.'],
    ['Your complaint was forwarded urgently to the Water Board.', 'Your complaint is marked for the Water Board.'],
    ['The records say the report was presented to the Governor.', 'The records say the report was presented to the Governor.'],
    ['You can have the form sent to your office.', 'You can have the form sent to your office.'],
  ])('%s', (said, spoken) => expect(plainOffer(said)).toBe(spoken));
});

it('a frightened caller who says goodbye mid-report is asked whether to register it', async () => {
  const heard = await call(
    'No I am too scared. I just wanted to say it happened. Thank you. Goodbye.', ['Goodbye.'], 'end_call', {}, '{}',
    "Yes, you can report what happened without naming the office. Is there any other detail you'd feel safe including in the report?",
  );
  expect(heard).toMatch(/your report is not registered yet\. Shall I register it now\?/);
});

it('"Yes, na so. Bye." to the read-back is a yes: the report is registered, not asked about again', async () => {
  const heard = await call(
    'Yes, na so e be. Three weeks now, nothing. Just do your work. Bye.', ['Your report is registered.'], 'create-ticket',
    { ok: true, speak: 'Reference 4 8 9 4 3.', data: { ticketNumber: '48943' } }, '{"subject":"x"}',
    'Is there any detail you would like us to include in your report? Before I register the report, please confirm: a broken transformer has left Rantya without power for three weeks. Is that accurate?',
  );
  expect(heard).toMatch(/report is registered/);
  expect(heard).not.toMatch(/Before you go/);
});

it('"No, I just wanted the score" to the name question is a no', () => {
  const asked = (said: string) => nameAskedEnough([{ role: 'assistant', content: 'I can arrange a callback. May I have your full name?' }, { role: 'user', content: said }]);
  expect(asked('No, I just wanted the score.')).toBe(true);
  expect(asked('No wahala, my name na Blessing.')).toBe(false);
});

describe('the name is not asked over and over', () => {
  const agent = (...said: string[]) => said.map((content) => ({ role: 'assistant' as const, content }));
  it.each([
    [['May I have your full name for the report?', 'We can proceed without it.'], true],
    [["You don't have to give it again. Is there a landmark?", 'May I kindly know your full name?'], true],
    [['May I have your full name?', 'To get started, may I kindly know your full name?'], true],
    [['May I have your full name, please?'], false],
    [['Which language would you prefer?'], false],
  ])('%j: enough is %s', (said, enough) => expect(nameAskedEnough(agent(...said))).toBe(enough));
});

it('"if you\'re looking for a job" guesses nothing; "you\'re asking about the Commissioner" still does', () => {
  const heard = 'English Ruth Jos Jobs please';
  expect(presumedPurpose("If you're looking for current vacancies, I don't have that information.", heard)).toBeNull();
  expect(presumedPurpose("You're asking about the Commissioner for Health.", heard)).not.toBeNull();
});

it('"Ruth Jos", a name and a place run together, is flagged for staff', () => {
  expect(nameLooksWrong('Ruth Jos')).toBe(true);
  expect(nameLooksWrong('Ruth Bitrus')).toBe(false);
});

describe('years in a project question', () => {
  const years = (q: string) => searchTrackedProjects(q)?.year;
  it.each(['Bokkos LGA projects from 2023 to present', 'Bokkos projects 2024, 2025 and 2026', 'Bokkos projects since 2023', 'Bokkos projects 2023 to date'])(
    '%s: every year', (q) => expect(years(q)).toBeUndefined());
  it('one year asked for: that year', () => expect(years('Bokkos projects in 2024')).toBe(2024));
  it('"bokus", as recognition writes it, is Bokkos', () =>
    expect(String(searchTrackedProjects('projects in bokus kwan pan and langtang south')?.lga)).toMatch(/Bokkos/));
});

describe('nobody hurt is not a medical emergency', () => {
  it.each([
    'crops destroyed by herders last night. no injuries. security no one was injured.',
    'the wall fell but nobody was hurt and there were no casualties or injuries',
    'an old wall; without any injury',
  ])('%s', (t) => expect(incidentKind(t)).not.toBe('medical'));
  it.each(['two people were injured on the road', 'there was an accident, no ambulance came, a man is injured', 'no help has come and she is bleeding'])('still medical: %s', (t) =>
    expect(incidentKind(t)).toBe('medical'),
  );
  it.each(['my mother has collapsed at home and is struggling to breathe', 'the man collapsed in the market', 'a child is not able to breathe well', 'she fainted at the bus stop'])('a person who collapses is a medical emergency, never a fallen building: %s', (t) =>
    expect(incidentKind(t)).toBe('medical'),
  );
  it.each(['a building collapsed on two people', 'the bridge has collapsed and a man is trapped', 'the school wall collapsed'])('a building that falls is still a disaster: %s', (t) =>
    expect(incidentKind(t)).toBe('disaster'),
  );
  it('nor are gunmen forgotten because nobody was hurt', () => expect(incidentKind('gunmen attacked, no one was injured')).toBe('security'));
});

describe('the "0%" beside most projects is an empty box, not progress', () => {
  it('is never handed to the assistant', () => {
    expect(loadTrackedProjects().filter((p) => /\b0%/.test(p.status))).toEqual([]);
    expect(loadTrackedProjects().some((p) => /\(100%\)/.test(p.status))).toBe(true);
    const r = searchTrackedProjects('completed projects in Pankshin 2026')!;
    expect(r.summary).toMatch(/completed/i);
    expect(r.summary).not.toMatch(/\(0%\)/);
  });
});

describe('help for widows, older people and the poorest', () => {
  it.each([
    'Is the government giving anything for old women like me? Or for widows?',
    'help for widows',
    'support for elderly people',
    'Plateau State verified welfare and social assistance programmes for older women or widows, eligibility and how to apply',
    'cash transfer for poor households',
    'wetin government dey give old people',
  ])('is answered from the records: %s', (q) => {
    const a = supportAnswer(q)!;
    expect(a).toMatch(/State social register/);
    expect(a).toMatch(/Equity/);
    expect(a).toMatch(/200 widows/);
  });
  it.each(['Who is the Commissioner for Women Affairs?', 'Which hospital is for old people?', 'an old road in Jos needs help', 'phone number of the old people home', 'who gives support to farmers'])('not that question: %s', (q) =>
    expect(supportAnswer(q)).toBeNull(),
  );
  it('says only what the records say', () => {
    const hub = '../../data/mda-knowledge/accountability-hub/';
    const social = fs.readFileSync(`${hub}07-Projects-social-development.md`, 'utf8');
    expect(social).toMatch(/for 200 widows/);
    expect(social).toMatch(/Household items for the elderly and vulnerable: 700 Persons/);
    expect(fs.readFileSync(`${hub}06-Projects-general-programs.md`, 'utf8')).toMatch(/Wheel-Chairs, Blankets and Transportation to 500 aged/);
  });
});

it('the call list summary is given the references the system issued, never left to spell them from speech', () => {
  const r: any = callSummaryRequest([
    { role: 'user', message: 'Eh, haka ne.' },
    { role: 'agent', message: 'Lambar ita ce takwas, tara, bakwai, bakwai, bakwai.' },
  ], ['89777']);
  expect(r.messages[1].content).toMatch(/89777/);
});

describe('with the database', () => {
  let app: INestApplication;
  let t: TestTenant;
  let tools: AgentToolsService;
  const phone = () => `0803${String(parseInt(randomBytes(4).toString('hex'), 16)).slice(-7).padStart(7, '0')}`;
  beforeAll(async () => {
    app = await createTestApp();
    t = await createTenant(app, 'practice', { role: 'OWNER', industry: 'GOVERNMENT' });
    tools = app.get(AgentToolsService);
  });
  afterAll(async () => {
    await dropTenant(t?.orgId);
    await app?.close();
  });

  it.each(['', 'anonymous'])('a hidden number (%j) can book a callback on the number they give', async (hidden) => {
    const given = phone();
    const r = await tools.requestCallback(t.orgId, { phoneNumber: hidden, reason: 'a land dispute', callbackNumber: `${given.slice(0, 4)}, then ${given.slice(4, 7)}, then ${given.slice(7)}` } as any);
    expect(r.ok).toBe(true);
    expect((r.data as any).reference).toMatch(/^\d{5}/);
    expect(await prisma.callbackRequest.count({ where: { organizationId: t.orgId, phoneNumber: `+234${given.slice(1)}` } })).toBe(1);
  });
  it('and is asked for one when they gave none', async () => {
    const r = await tools.requestCallback(t.orgId, { phoneNumber: '', reason: 'a land dispute' } as any);
    expect(r).toMatchObject({ ok: false, data: { reason: 'number_not_shown' } });
  });

  it.each([
    ['Refuse has not been collected on our street for a month', /Environmental Protection and Sanitation Agency/],
    ['The borehole in the centre of our village has stopped', /Ministry of Water Resources/],
    ['The transformer in our area has broken down, no light for three weeks', /Ministry of Water Resources and Energy/],
    ['There is a gully from erosion beside our houses', /Ministry of Environment/],
    ['Potholes on the main road', /Ministry of Works/],
  ])('%s: marked for the office whose work it is', async (description, office) => {
    const r = await tools.createTicket(t.orgId, { phoneNumber: phone(), subject: 'Report', description, category: 'Infrastructure', summaryConfirmed: true } as any);
    expect((r.data as any).routedToMda).toMatch(office);
  });
});
