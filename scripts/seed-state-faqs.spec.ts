/**
 * The State FAQs are generated from the verified records, and they lead the
 * right question to the right answer under the shared FAQ rule.
 */
import { readFileSync } from 'fs';
import { join } from 'path';
// eslint-disable-next-line @typescript-eslint/no-var-requires
const { buildStateFaqs, phoneForPeople, planFaqs, generatedFaqs, CATEGORY, WITHDRAWN_CATEGORY } = require('./seed-state-faqs.js');
import { bestFaqMatch } from '../packages/database/src/faq-match';

const ROOT = join(__dirname, '..');
const agencies = JSON.parse(readFileSync(join(ROOT, 'data', 'plateau-mdas-knowledge-base.json'), 'utf8'));
const eventsMd = readFileSync(join(ROOT, 'data', 'mda-knowledge', 'December-Tourism-Month-2026-Events.md'), 'utf8');
const faqs: Array<{ question: string; answer: string }> = buildStateFaqs(agencies, eventsMd);
const ORG = 'Plateau State Government Citizen Contact Centre';

const answerFor = (q: string) => {
  const m = bestFaqMatch(faqs, q, ORG);
  return m ? faqs.find((f) => f.answer === m.answer)!.question : null;
};

describe('State FAQs', () => {
  it('lists EVERY event of the December lineup in one answer', () => {
    const events = faqs.find((f) => /December Tourism Month/.test(f.question))!;
    const count = (eventsMd.match(/^- \*\*/gm) ?? []).length;
    expect(events.answer.split('\n').filter((l) => /^\d+\. /.test(l))).toHaveLength(count);
    expect(events.answer).toContain('Urban Fest');
    expect(events.answer).toMatch(/to be announced|Dates and venues may change/);
  });

  it('says only what the record says — leadership, honours and all', () => {
    const moic = faqs.find((f) => /\(MOIC\)\?$/.test(f.question) && /head/.test(f.question))!;
    expect(moic.answer).toContain('Right Honourable Joyce Lohya Ramnap, mni');
    // The scraped `raw*` fields are never used: MARD's rawLeader is a college provost.
    expect(faqs.some((f) => /Provost/.test(f.answer) && /MARD/.test(f.question))).toBe(false);
  });

  it('reads phone numbers the way people dial them', () => {
    expect(phoneForPeople('+2348037042854')).toBe('0803 704 2854');
  });

  it.each([
    ['What events are happening in December in Plateau?', /December Tourism Month/],
    ['events for November, December in Plateau State', /December Tourism Month/],
    ['events in Jos', /December Tourism Month/],
    ['activities by the Ministry of Tourism for December', /December Tourism Month/],
    ['ONE PLATEAU FEST', /December Tourism Month/],
    ["What are Governor Mutfwang's projects and achievements?", /projects and achievements/],
    ['What road and infrastructure projects has Governor Mutfwang done?', /projects and achievements/],
    ['Who is the commissioner of health?', /head\) of the Ministry of Health/],
    ['What does the Ministry of Health do?', /^What does the Ministry of Health/],
    ['How can I contact the Water Board?', /office of the Plateau State Water Board/],
    ['What services does PLASCHEMA offer?', /services does the .*PLASCHEMA/],
  ])('"%s" reaches the right FAQ', (q, expected) => {
    expect(answerFor(q)).toMatch(expected);
  });

  it('leaves questions no FAQ asks to the knowledge base', () => {
    expect(answerFor('Tell me about Urban Fest')).toBeNull();
    expect(answerFor('How do I pay my taxes?')).toBeNull();
  });
});

describe('an FAQ whose question the records no longer give', () => {
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const { differences } = require('./check-live-facts.js');
  const ours = generatedFaqs().map((f: any, i: number) => ({ id: `g${i}`, ...f, category: CATEGORY, isActive: true }));
  const old = { id: 'old', question: 'Who is the Commissioner for Old Things (head) of the Ministry of Old Things (MOT)?', answer: 'As of 2024, it is Hon. Example Person.', category: CATEGORY, isActive: true };
  const staff = [
    { id: 's1', question: 'Who is the Commissioner for Old Things (head) of the Ministry of Old Things?', answer: 'Ask the desk.', category: 'General', isActive: true },
    { id: 's2', question: 'Where do I park at the secretariat?', answer: 'At the gate.', category: CATEGORY, isActive: true },
  ];
  const aboutFaqs = (faqs: unknown[]) => differences({ documents: [], faqs, search: null }).filter((d: string) => /FAQ/.test(d));

  it('is switched off, and staff-written ones are never touched', () => {
    const plan = planFaqs([...ours, old, ...staff], generatedFaqs());
    expect(plan.toWithdraw.map((f: any) => f.id)).toEqual(['old']);
    expect(plan.toCreate).toEqual([]);
    expect(plan.toUpdate).toEqual([]);
  });

  it('is reported by facts:live while it is still given to callers', () => {
    expect(aboutFaqs([...ours, ...staff])).toEqual([]);
    expect(aboutFaqs([...ours, ...staff, old]).join()).toMatch(/no longer in the records.*Old Things \(head\)/);
    expect(aboutFaqs([...ours, ...staff, { ...old, isActive: false, category: WITHDRAWN_CATEGORY }])).toEqual([]);
  });

  it('is switched on again, with the new answer, when the records give it again', () => {
    const [first, ...rest] = ours;
    const withdrawn = { ...first, answer: 'the former head', isActive: false, category: WITHDRAWN_CATEGORY };
    expect(planFaqs([withdrawn, ...rest], generatedFaqs()).toUpdate).toEqual([
      { id: first.id, question: first.question, data: { answer: first.answer, category: CATEGORY, isActive: true } },
    ]);
    expect(aboutFaqs([withdrawn, ...rest]).join()).toMatch(/missing or old/);
  });

  it('leaves one that staff switched off themselves', () => {
    const [first, ...rest] = ours;
    const plan = planFaqs([{ ...first, isActive: false }, ...rest, { ...old, isActive: false }], generatedFaqs());
    expect(plan).toEqual({ toCreate: [], toUpdate: [], toWithdraw: [] });
  });

  it('every question the script writes for an agency or LGA is one it can recognise later', () => {
    const agencyOrLga = ours.filter((f: any) => !/Mutfwang|Plateau State Government completed|December|November|ONE PLATEAU FEST/.test(f.question));
    expect(planFaqs(agencyOrLga, []).toWithdraw).toHaveLength(agencyOrLga.length);
    expect(agencyOrLga.length).toBeGreaterThan(150);
  });
});
