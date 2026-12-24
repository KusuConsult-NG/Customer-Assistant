/**
 * One official phone number for each office.
 *
 * 23 Dec 2026: 0803 704 2854, the number of one mining company, was given to
 * callers for 35 offices, and the Services Guide held numbers nobody could
 * source. Numbers now come from data/official-contacts.json only.
 */
import { readFileSync } from 'fs';
import { join } from 'path';
// eslint-disable-next-line @typescript-eslint/no-var-requires
const facts = require('./official-facts.js');
// eslint-disable-next-line @typescript-eslint/no-var-requires
const { generatedFaqs } = require('./seed-state-faqs.js');

const read = (...p: string[]) => readFileSync(join(__dirname, '..', 'data', ...p), 'utf8');
const record = JSON.parse(read('official-contacts.json'));
const catalog: any[] = JSON.parse(read('plateau-mdas-knowledge-base.json'));
const phones = (abbr: string) => catalog.find((a) => a.abbreviation === abbr).contact.phones;

describe('the phone numbers callers are given', () => {
  it('are the ones in the record, and an office not in it has none', () => {
    for (const a of catalog) expect([a.abbreviation, a.contact.phones]).toEqual([a.abbreviation, record.offices[a.abbreviation]?.phones ?? []]);
    expect(phones('PSIRS')).toEqual(['+2348031230301', '+2347056990777']);
    expect(phones('MOF')).toEqual([]);
  });

  it('each belong to one office', () => {
    const all = Object.values<any>(record.offices).flatMap((o) => o.phones);
    expect(new Set(all).size).toBe(all.length);
    expect(catalog.filter((a) => a.contact.phones.includes('+2348037042854')).map((a) => a.abbreviation)).toEqual(['PMDC']);
  });

  it('each have a source and are whole Nigerian numbers', () => {
    for (const [abbr, o] of Object.entries<any>(record.offices)) {
      expect([abbr, !!o.source]).toEqual([abbr, true]);
      for (const p of o.phones) expect(p).toMatch(/^\+234[789]\d{9}$/);
    }
  });

  it('are the same in the Services Guide', () => {
    const guide = read('mda-knowledge', 'Plateau-State-Supplemental-Services-Guide.md');
    expect(guide).toMatch(/^\| PSIRS \|[^|]*\| 08031230301, 07056990777 \|/m);
    expect(guide).toMatch(/^\| Ministry of Finance \|[^|]*\| Not published \|/m);
  });

  it('are said to be unpublished, rather than left out, where there is none', () => {
    const finance = generatedFaqs().find((f: any) => /office of the Ministry of Finance/.test(f.question));
    expect(finance.answer).toMatch(/No phone number is published for this office/);
    const doc = facts.copies().find(([t]: string[]) => /Ministry of Finance/.test(t))[1];
    expect(doc).toMatch(/No phone number is published for this office/);
  });
});

describe('the check', () => {
  it('catches a withdrawn number however it is written, and leaves the emergency lines alone', () => {
    const w = (t: string) => facts.withdrawnNumbers('x', t, facts.loadRecords());
    for (const t of ['call 0700-752-8328', '+234 700 752 8328', '07033547890', '0703 354 7890']) expect(w(t)).toHaveLength(1);
    expect(w('call 0700-700-1111 or 0700-257-4222, 112 or 09064000112')).toEqual([]);
  });

  it('looks for them in everything the live server can answer from', () => {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const { differences } = require('./check-live-facts.js');
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const { stateDocuments, chunkText, STATE_PERSONA_PROMPT } = require('./update-state-info-center.js');
    const documents = stateDocuments().map((d: any) => ({ title: d.title, chunks: chunkText(d.body) }));
    const state = (extra: any[]) => ({
      welcomeMessage: facts.loadRecords().greeting.text, aiPersonaPrompt: STATE_PERSONA_PROMPT,
      documents: [...documents, ...extra], faqs: generatedFaqs(), search: [...documents, ...extra].flatMap((d: any) => d.chunks),
    });
    expect(differences(state([]))).toEqual([]);
    expect(differences(state([{ title: 'Uploaded leaflet', chunks: ['Call 0700-752-8328'] }])).join()).toMatch(/Uploaded leaflet.*0700-752-8328/);
  });
});
