/**
 * scripts/official-facts.js — npm run facts:check
 *
 * One official record for each fact citizens are told, and every copy agrees:
 *
 *   leaders     data/verified-leadership.json, data/plateau-lga-leadership.json
 *   budget      data/plateau-state-budget-data.json
 *   greeting    data/official-greeting.json
 *
 * The copies are the knowledge documents, the generated FAQs and the persona.
 * CI runs this (official-facts.spec.ts), so a change where a copy disagrees
 * with its record, or a new fact has no source, cannot be merged. What the
 * live server holds is checked after each deploy by check-live-facts.js.
 */
const fs = require('fs');
const path = require('path');
const { loadVerified, plannedWrites, contactRows } = require('./apply-verified-leadership');
const { generatedFaqs } = require('./seed-state-faqs');
const { stateDocuments, STATE_PERSONA_PROMPT } = require('./update-state-info-center');

const ROOT = path.join(__dirname, '..');
const data = (file) => JSON.parse(fs.readFileSync(path.join(ROOT, 'data', file), 'utf8'));

function loadRecords() {
  return {
    leadership: loadVerified(),
    lgas: data('plateau-lga-leadership.json'),
    budget: data('plateau-state-budget-data.json'),
    greeting: data('official-greeting.json'),
  };
}

/** Everything a citizen can be answered from: [where, text]. */
function copies() {
  return [
    ...stateDocuments().map((d) => [d.title, d.body]),
    ...generatedFaqs().map((f) => [`FAQ "${f.question}"`, `${f.question}\n${f.answer}`]),
    ['the persona', STATE_PERSONA_PROMPT],
  ];
}

// ── Leaders ────────────────────────────────────────────────────────────────

const POSTS = /\b(Commissioner|Director[- ]General|DG|Rector|Vice[- ]Chancellor|Provost|Executive Chairman|Executive Secretary|General Manager|Governor|Speaker|Head of Civil Service)\b/i;
const FORMER = /\b(former|past|previous|ex-|immediate past)\b/i;
const TITLE = '(?:\\(?(?:Hon|Dr|Prof|Engr|Barr|Arc|Mr|Mrs|Ms|Pharm|Alh|Comr|Bldr)\\.\\)?)';
const TITLES = new RegExp(`^(?:(?:${TITLE}|His Excellency|Her Excellency|Right Honourable|Ngo),?\\s*)+`);

/** The words of a name, without titles or what follows in brackets. */
const words = (name) => String(name).replace(TITLES, '').replace(/\(.*|,.*/, '').toLowerCase().match(/[a-z'’-]{2,}/g) || [];

/** The same person: the first name and one other name both appear. */
function sameName(text, name) {
  const said = words(text);
  const known = words(name);
  return known.length > 0 && known.filter((w) => said.includes(w)).length >= Math.min(2, known.length);
}

/** Everyone the records name: { post, agency, name }. */
function office(records) {
  const { leaders, principalOfficers, institutionHeads } = records.leadership;
  return [
    ...Object.entries(leaders).map(([agency, l]) => ({ agency, post: l.position || '', name: l.name })),
    ...principalOfficers.map((o) => ({ agency: '', post: o.position, name: o.name })),
    ...institutionHeads.map((h) => ({ agency: h.institution, post: h.position, name: h.name })),
    ...records.lgas.lgas.map((l) => ({ agency: l.lga, post: 'Executive Chairman', name: l.chairman.name })),
  ].filter((p) => p.name);
}

const kind = (post) => (/director[- ]general|\bDG\b/i.test(post) ? 'director-general' : (POSTS.exec(post) || [''])[0].toLowerCase().replace('-', ' '));

/** "Post: Name" lines, and "Commissioner, Hon. Name" in a sentence, that name somebody else. */
function wrongLeaders(where, text, records) {
  const people = office(records);
  const out = [];
  const check = (label, name, line) => {
    const holders = people.filter((p) => kind(p.post) === kind(label) && !(kind(label) === 'governor' && /deputy/i.test(p.post) !== /deputy/i.test(label)));
    if (!holders.length) return;
    // "Commissioner for Finance" is one person, not any commissioner.
    const portfolio = (/\bfor ([A-Z][A-Za-z ,&]+)/.exec(label) || [])[1];
    const exact = portfolio ? holders.filter((p) => new RegExp(`for ${portfolio.trim()}`, 'i').test(p.post)) : [];
    const allowed = exact.length ? exact : holders;
    if (!allowed.some((p) => sameName(name, p.name))) out.push(`${where}: "${line.trim().slice(0, 140)}" is not who the records name`);
  };
  let past = false;
  for (const line of text.split('\n')) {
    if (/^#/.test(line)) past = FORMER.test(line);
    if (past || FORMER.test(line)) continue;
    const labelled = /^\s*(?:[-*]|\d+\.)?\s*\**([^*:|]{2,90}?)\**\s*:\**\s*(.+)$/.exec(line);
    if (labelled && POSTS.test(labelled[1]) && new RegExp(`^(?:${TITLE}|His Excellency|Her Excellency|Right Honourable)`).test(labelled[2])) {
      check(labelled[1], labelled[2], line);
      continue;
    }
    for (const m of line.matchAll(new RegExp(`\\bCommissioner,? (?:is )?(${TITLE}(?: ${TITLE})* [A-Z][\\w'’-]+(?: [A-Z][\\w'’.-]+)+)`, 'g'))) check('Commissioner', m[1], line);
  }
  return out;
}

// ── Budget ─────────────────────────────────────────────────────────────────

const AMOUNT = '₦([\\d,]+(?:\\.\\d+)?)\\s*(billion|bn|b|trillion)?\\b';

/** A year's budget total that is not one of that year's figures in the record. */
function wrongBudgets(where, text, records) {
  const out = [];
  const byYear = new Map(records.budget.fiscalYears.map((y) => [String(y.year), y]));
  const check = (year, before, digits, unit, line) => {
    const record = byYear.get(year);
    const amount = Number(digits.replace(/,/g, '')) * (/^t/i.test(unit || '') ? 1e12 : unit ? 1e9 : 1);
    if (!record || amount < 1e11) return; // a total, not one allocation in it
    const proposed = /propos|present/i.test(before);
    const figures = [record.totalBudget, record.revisedBudget, record.passedBudget, proposed && record.proposedBudget].filter(Boolean);
    const places = unit ? (digits.split('.')[1] || '').length : 0;
    const shown = (n) => (unit ? (n / 1e9).toFixed(places) : String(Math.round(n)));
    if (!figures.some((n) => shown(n) === shown(amount))) out.push(`${where}: "${line.trim().slice(0, 140)}" gives ${year} a total the record does not`);
  };
  let sectionYear = null;
  for (const line of text.split('\n')) {
    if (/^#/.test(line)) sectionYear = (/\b(20\d\d)\b.*budget/i.exec(line) || [])[1] || (/^## /.test(line) ? null : sectionYear);
    for (const m of line.matchAll(new RegExp(`\\b(20\\d\\d)\\b([^₦;.\\n]{0,15}\\bbudget\\b[^₦;.\\n]{0,90}?)${AMOUNT}`, 'gi'))) {
      if (/\b(20\d\d|by|increase\w*|raised|expenditure|allocat\w*|revenue)\b/i.test(m[2])) continue;
      check(m[1], m[2], m[3], m[4], line);
    }
    const total = new RegExp(`\\b(?:total budget|budget size|proposed budget)[^₦]{0,20}${AMOUNT}`, 'i').exec(line);
    if (sectionYear && total) check(sectionYear, line.slice(0, total.index + total[0].length), total[1], total[2], line);
  }
  return out;
}

// ── Sources ────────────────────────────────────────────────────────────────

/** Every fact in the records that says where it came from: [what, entry]. */
function sourced(records) {
  const { leaders, principalOfficers, institutionHeads } = records.leadership;
  return [
    ...Object.entries(leaders),
    ...principalOfficers.map((o) => [o.position, o]),
    ...institutionHeads.map((h) => [`${h.position}, ${h.institution}`, h]),
    ...records.budget.fiscalYears.map((y) => [`the ${y.year} budget`, y]),
    ['the local government chairmen', records.lgas],
    ['the greeting', records.greeting],
  ];
}

const missingSources = (records) =>
  sourced(records).filter(([, e]) => !e.source && !e.awaitingSource).map(([what]) => `${what} has no source`);

/** Facts still waiting for a source: shown at every check, but they do not block. */
const awaitingSources = (records) => [
  ...sourced(records).filter(([, e]) => e.awaitingSource).map(([what, e]) => `${what}: ${e.awaitingSource}`),
  ...contactConflicts(),
];

/**
 * Agencies whose number in the Services Guide is not the one on their own
 * record. Neither has a source, so nobody can say which is right: the agency
 * has to be asked. Shown at every check until it is settled.
 */
function contactConflicts() {
  const catalog = data('plateau-mdas-knowledge-base.json');
  const local = (n) => String(n).replace(/\D/g, '').replace(/^234/, '0');
  const out = [];
  for (const { row, abbr, phone } of contactRows()) {
    const own = catalog.find((a) => a.abbreviation === abbr)?.contact?.phones || [];
    if (!own.some((n) => local(n) === local(phone))) out.push(`the phone number of ${row}: ${phone} in the Services Guide, ${own.map(local).join(' / ') || 'none'} on the agency record`);
  }
  return out;
}

function problems() {
  const records = loadRecords();
  return [
    ...plannedWrites().map(([p]) => `${path.relative(ROOT, p)} does not say what the records say. Run: npm run leadership:apply -- --apply`),
    ...copies().flatMap(([where, text]) => [...wrongLeaders(where, text, records), ...wrongBudgets(where, text, records)]),
    ...missingSources(records),
  ];
}

module.exports = { loadRecords, copies, wrongLeaders, wrongBudgets, missingSources, awaitingSources, problems, generatedFaqs };

if (require.main === module) {
  const found = problems();
  for (const p of found) console.log(`✘ ${p}`);
  for (const w of awaitingSources(loadRecords())) console.log(`! Still needs a source: ${w}`);
  console.log(found.length ? `${found.length} to fix.` : 'Every copy says what the official records say.');
  process.exit(found.length ? 1 : 0);
}
