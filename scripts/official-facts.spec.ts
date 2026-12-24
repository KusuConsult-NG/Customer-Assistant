/**
 * One official record for each fact, and every copy agrees with it.
 *
 * The same fact lived in many files, so a correction in one was undone by
 * another: the 2023 cabinet came back through the Services Guide, a budget
 * total through the FAQs, an old greeting through the refresh script. Owner,
 * 22 Dec 2026: "how can we avoid doing this circle of fixes?"
 */
import { readFileSync } from 'fs';
import { join } from 'path';
// eslint-disable-next-line @typescript-eslint/no-var-requires
const facts = require('./official-facts.js');

const guide = (f: string) => readFileSync(join(__dirname, '..', 'data', 'mda-knowledge', f), 'utf8');
const services = guide('Plateau-State-Supplemental-Services-Guide.md');
const records = facts.loadRecords();

describe('the facts as they are in this checkout', () => {
  it('has no copy that disagrees with the official record', () => {
    expect(facts.problems()).toEqual([]);
  });

  it('names the verified chairman of every local government, and nobody else', () => {
    for (const { lga, chairman } of records.lgas.lgas) {
      expect(services).toMatch(new RegExp(`\\| ${lga} \\| ${chairman.title} ${chairman.name}[^|]* \\|`));
    }
    expect(services).not.toMatch(/Musa Danda|Dalyop Solomon|APC candidates/);
  });

  it('names the serving commissioners in the contact directory', () => {
    expect(services).toMatch(/\| Ministry of Finance \| Mrs\. Grace Dongkum Shwarta[^|]* \| Not published \|/);
    expect(services).not.toMatch(/Christian Dung Pam|Hyelni Yohanna|Bawa-Adamu|Dachung Musa Bagos|Jim Pam Wayas/);
  });
});

describe('what the check catches', () => {
  const leaders = (text: string) => facts.wrongLeaders('x.md', text, records);
  const budget = (text: string) => facts.wrongBudgets('x.md', text, records);

  it('a wrong name under a post', () => {
    expect(leaders('**Commissioner**: Arc. Samuel Nanchang Jatau (Lands)')).toHaveLength(1); // a real officer, but no commissioner
    expect(leaders('- **Director-General**: Hon. Dr. Dachung Musa Bagos (confirmed 2024)')).toHaveLength(1);
    expect(leaders('- **Rector**: Dr. Nobody Atall.')).toHaveLength(1);
    expect(leaders('- **Commissioner for Finance**: Hon. Peter I. Gwom')).toHaveLength(1);
    expect(leaders('- **Commissioner for Finance**: Mrs. Grace Dongkum Shwarta (as of August 2026)')).toEqual([]);
  });

  it('a title in brackets does not let any name through', () => {
    expect(leaders('- **Commissioner**: Dr. (Mrs.) Kachollom Pyam Gang')).toEqual([]);
    expect(leaders('- **Commissioner**: Dr. (Mrs.) Somebody Else')).toHaveLength(1);
  });

  it('but not a former holder shown as former', () => {
    expect(leaders('- **Former Director-General**: Hon. Somebody Else (2019–2023)')).toEqual([]);
    expect(leaders('## Past Leadership\n- **Commissioner**: Hon. Somebody Else (2019)')).toEqual([]);
  });

  it("a year's budget total that is not that year's", () => {
    expect(budget('The 2026 budget is ₦914.86 billion.')).toHaveLength(1);
    expect(budget('the 2025 budget of ₦817.51 billion')).toHaveLength(1);
    expect(budget('The 2026 budget is ₦817.51 billion, after ₦609.17B for 2025.')).toEqual([]);
    expect(budget('2026 budget for a clinic: ₦20.00 million')).toEqual([]);
  });

  it('a fact with no source', () => {
    const r = JSON.parse(JSON.stringify(records));
    delete r.leadership.leaders.MOF.source;
    delete r.budget.fiscalYears[0].source;
    delete r.greeting.source;
    expect(facts.missingSources(r)).toHaveLength(3);
  });
});

describe('one greeting', () => {
  it('is read from its record by the script that sets it up', () => {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const { STATE_WELCOME_MESSAGE } = require('./update-state-info-center.js');
    expect(STATE_WELCOME_MESSAGE).toBe(records.greeting.text);
    expect(records.greeting.text).toMatch(/May I have your full name and where you are calling from\?$/);
  });
});

describe('the check of the live server', () => {
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const { differences } = require('./check-live-facts.js');
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const { stateDocuments, chunkText, STATE_PERSONA_PROMPT } = require('./update-state-info-center.js');
  const live = () => {
    const chunks = stateDocuments().map((d: any) => ({ title: d.title, chunks: chunkText(d.body) }));
    return {
      welcomeMessage: records.greeting.text, aiPersonaPrompt: STATE_PERSONA_PROMPT, documents: chunks,
      faqs: facts.generatedFaqs(), search: chunks.flatMap((d: any) => d.chunks),
    };
  };

  it('a refresh date cut in two between passages is still only a date (false alarm on the 24 Dec 2026 deploy)', () => {
    const chunks = (body: string) => chunkText(body.replace(/updated \d{4}-\d\d-\d\d/g, 'updated 2026-11-07'));
    const documents = stateDocuments().map((d: any) => ({ title: d.title, chunks: chunks(d.body) }));
    expect(documents.some((d: any) => d.chunks.some((c: string) => /^[\d-]{1,9}\.?$/.test(c)))).toBe(true);
    expect(differences({ ...live(), documents, search: documents.flatMap((d: any) => d.chunks) })).toEqual([]);
  });

  it('finds nothing when the server says what the records say', () => {
    expect(differences(live())).toEqual([]);
  });

  it('ignores only the date a document was refreshed', () => {
    const s = live();
    s.documents[0].chunks = s.documents[0].chunks.map((c: string) => c.replace(/updated \d{4}-\d\d-\d\d/, 'updated 2026-01-01'));
    s.search = s.documents.flatMap((d: any) => d.chunks);
    expect(differences(s)).toEqual([]);
  });

  it('names the greeting, a document, an FAQ and the search index when they are old', () => {
    const s = live();
    s.welcomeMessage = 'May I have your full name?';
    const i = s.documents.findIndex((d: any) => /Budget and Financial/.test(d.title));
    s.documents[i] = { ...s.documents[i], chunks: ['₦914.86 billion'] };
    s.faqs = s.faqs.map((f: any, n: number) => (n ? f : { ...f, answer: 'old' }));
    s.search = s.search.slice(1);
    const said = differences(s).join('\n');
    for (const w of [/greeting/i, /Budget and Financial/, /FAQ/, /search/i]) expect(said).toMatch(w);
    expect(differences(s)).toHaveLength(4);
  });

  it('says when a document is missing', () => {
    const s = live();
    s.documents.pop();
    expect(differences(s).join()).toMatch(/not on the server/);
  });

  it('the State-wide totals have a source, and a document that says something else is caught', () => {
    expect(facts.changedTotals(records)).toEqual([]);
    const caught = facts.changedTotals(records, 'Plateau State collected ₦62 billion.');
    expect(caught).toHaveLength(4);
    for (const topic of ['schools', 'teachers', 'revenue', 'support']) expect(caught.join()).toContain(`the ${topic} totals`);
    expect(facts.missingSources({ ...records, totals: { revenue: { text: 'x' } } })).toContain('the revenue totals has no source');
  });
});
