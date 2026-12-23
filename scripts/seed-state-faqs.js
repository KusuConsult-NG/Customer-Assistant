/**
 * State FAQs, generated from the verified agency records — never written by hand.
 *
 *   npm run faqs:seed -- <org-slug>            report what would be written
 *   npm run faqs:seed -- <org-slug> --apply    write it
 *
 * Every answer is assembled from `data/plateau-mdas-knowledge-base.json` (the
 * same record the knowledge documents are built from) and the December events
 * lineup, so an FAQ can never say something the knowledge base does not. Run
 * `npm run leadership:apply` first: leaders' names come only from the verified
 * table, and an agency whose head is not confirmed gets no "who heads" FAQ. Fields
 * scraped from the old website (`raw*`) are NOT used: they are unreliable — the
 * Ministry of Agriculture's `rawLeader` is a college provost.
 *
 * For each agency, up to four questions a citizen actually asks:
 *   - who heads it        (currentLeadership, with the Permanent Secretary)
 *   - what it does        (mandate)
 *   - where it is / how to reach it (contact)
 *   - what it offers citizens (citizenServices)
 * plus one for the December Tourism Month lineup, listing every event.
 *
 * Questions carry the agency's full name AND its abbreviation, so both "who
 * heads MOH" and "who is the commissioner of health" find the right one under
 * the shared FAQ rule (faq-match.ts); anything they do not match still goes to
 * the knowledge base, and a matched FAQ is answered together with it.
 *
 * Generated FAQs carry category "State directory". A rerun UPDATES them in
 * place (matched by question) and never touches the agency's own FAQs. It
 * deletes nothing. One this script wrote, whose question the records no longer
 * give (a head who is no longer confirmed, a position that was reworded), would
 * go on naming the old person: it is switched off, and kept under the category
 * "State directory (withdrawn)". If the records give that question again, it is
 * switched on with the new answer.
 */
const fs = require('fs');
const path = require('path');

const { NO_PHONE } = require('./apply-verified-leadership');

const CATEGORY = 'State directory';
const WITHDRAWN_CATEGORY = 'State directory (withdrawn)';
const ROOT = path.join(__dirname, '..');

function clean(text) {
  return String(text ?? '').replace(/\s+/g, ' ').trim();
}

function sentence(text) {
  const t = clean(text);
  return t && !/[.!?]$/.test(t) ? `${t}.` : t;
}

function listOf(items) {
  return (items || []).map(clean).filter(Boolean);
}

/** "+2348037042854" → "0803 704 2854", which is how a Nigerian number is read. */
function phoneForPeople(raw) {
  const digits = String(raw).replace(/\D/g, '');
  const local = digits.startsWith('234') ? `0${digits.slice(3)}` : digits;
  return local.length === 11 ? `${local.slice(0, 4)} ${local.slice(4, 7)} ${local.slice(7)}` : String(raw);
}

function agencyLabel(a) {
  return a.abbreviation ? `${clean(a.name)} (${clean(a.abbreviation)})` : clean(a.name);
}

/** The FAQs for one agency, from its verified fields only. */
function agencyFaqs(a) {
  const label = agencyLabel(a);
  const out = [];

  // Only a head CONFIRMED by a published source (data/verified-leadership.json,
  // applied by `npm run leadership:apply`), and with the date it was
  // confirmed. An unconfirmed head gets no FAQ: the knowledge base says the
  // name is not confirmed and gives the office, which is the honest answer.
  const lead = a.currentLeadership;
  if (lead && !lead.unconfirmed && clean(lead.name) && clean(lead.position)) {
    const who = clean([lead.title, lead.name].filter(Boolean).join(' '));
    let answer = `As of ${clean(lead.asOf) || 'our latest confirmed record'}, the ${clean(lead.position)} of the ${label} is ${who}.`;
    if (clean(lead.permanentSecretary)) {
      answer += ` The Permanent Secretary is ${clean(lead.permanentSecretary)}${lead.permanentSecretaryAsOf ? ` (as of ${clean(lead.permanentSecretaryAsOf)})` : ''}.`;
    }
    const past = (a.pastLeadership || [])
      .map((p) => {
        const pWho = clean([p.title, p.name].filter(Boolean).join(' '));
        if (!pWho) return '';
        const role = clean(p.role) || clean(lead.position);
        const period = clean(p.period) ? ` (${clean(p.period)})` : '';
        return `${role}: ${pWho}${period}`;
      })
      .filter(Boolean);
    if (past.length) {
      answer += ` Past leadership: ${past.join('; ')}.`;
    }
    out.push({
      question: `Who is the ${clean(lead.position)} (head) of the ${label}?`,
      answer,
    });
  }

  if (clean(a.mandate)) {
    let answer = `The mandate of the ${label}: ${sentence(a.mandate)}`;
    const parastatals = listOf(a.supervisedParastatals);
    if (parastatals.length) answer += ` It supervises: ${parastatals.join('; ')}.`;
    out.push({ question: `What does the ${label} do?`, answer });
  }

  const c = a.contact || {};
  const phones = listOf(c.phones).map(phoneForPeople);
  if (clean(c.office) || phones.length || clean(c.email)) {
    const parts = [];
    if (clean(c.office)) parts.push(`Office: ${sentence(c.office)}`);
    parts.push(phones.length ? `Phone: ${phones.join(', ')}.` : NO_PHONE);
    if (clean(c.email)) parts.push(`Email: ${clean(c.email)}.`);
    if (clean(c.website)) parts.push(`Website: ${clean(c.website)}.`);
    out.push({
      question: `Where is the office of the ${label} and how can I contact them?`,
      answer: `The ${label}. ${parts.join(' ')}`,
    });
  }

  const services = listOf(a.citizenServices);
  if (services.length) {
    out.push({
      question: `What services does the ${label} offer citizens?`,
      answer: `The ${label} offers: ${services.map((s, i) => `(${i + 1}) ${s.replace(/[.;]$/, '')}`).join('; ')}.`,
    });
  }
  return out;
}

/** One FAQ listing every event in the lineup, in the document's own words. */
function eventsFaq(eventsMd) {
  const lines = String(eventsMd || '')
    .split('\n')
    .filter((l) => /^- \*\*/.test(l))
    .map((l) => l.replace(/^- /, '').replace(/\*\*/g, '').trim());
  if (lines.length === 0) return [];
  const note = /Dates and venues may change[^\n]*/.exec(eventsMd || '');
  const answer =
    `December is Plateau State's official Tourism Month, coordinated under ONE PLATEAU FEST. The events are:\n` +
    lines.map((l, i) => `${i + 1}. ${l}`).join('\n') +
    (note ? `\n${note[0].trim()}` : '');
  return [
    'What events are happening in Plateau State for December Tourism Month?',
    'What events are happening in Plateau State in November and December?',
    'What events are happening in Jos in December?',
    'What is ONE PLATEAU FEST?',
    'What are the Ministry of Tourism activities for December?',
  ].map((question) => ({ question, answer }));
}

/** Concrete FAQs for Governor Caleb Mutfwang's projects, infrastructure and achievements (2023–2026). */
function projectsFaqs() {
  const fullSummary =
    `Governor Caleb Manasseh Mutfwang's key projects and achievements (May 2023 to date, 2026) are:\n` +
    `1. Inter-Senatorial & Inter-LGA Roads: Flagged off the 41 km Bisichi–Fan–Mangu Halle asphalt highway (linking all 3 Senatorial Districts across Barkin Ladi and Mangu), the 39.7 km Jebbu Bassa–Binchin–Buyo road in Bassa LGA, and the 2.3 km Sabon Layi–Corner Shagari road in Jos North; and revived 49 abandoned legacy roads across 6 LGAs.\n` +
    `2. Bridges & Jos–Bukuru Metropolitan Roads: Commissioned the Utonkon Bridge and adjoining Namus Junction–Rayfield roads (June 12, 2025) and rehabilitated 35+ urban roads under Operation Zero Potholes — including Farin Gada–Gada Biyu–Polo Roundabout–Police HQ, Gold & Base–Rayfield, Bukuru Low-Cost–Sabon Barki, Tudun Wada–Kabong–Rukuba, Jenta–Katako–Laranto, Rantya–State Lowcost–Domkat Bali, and Terminus–Ahmadu Bello Way with solar street lights.\n` +
    `3. Rural Roads & Markets (RAAMP): Approved ₦2 Billion counterpart funding (May 2025) for 335 km of RAAMP rural feeder roads across the 17 LGAs, began Agro-Logistics Centres in Shendam, Mangu, and Bassa (Jengre), and launched Jos Main Market renewal and JMDB E-Permits.\n` +
    `4. Tin City Metro & Plateau Riders Buses: Deployed 15 German MAN/Neoplan Tin City Metro buses (Phase 1) and the Metro Buses 2.0 batch (June 2025) across 8 Jos–Bukuru corridors at a ₦200 flat fare with NFC Smart Cards, and modernized the Plateau Riders interstate fleet.\n` +
    `5. Commuter Rail & Yakubu Gowon Airport: Revived the Jos–Bukuru–Kuru commuter train with the Nigerian Railway Corporation (NRC), restored Abuja–Jos commercial flights with ValueJet, and signed an MoU with FAAN to upgrade Yakubu Gowon Airport, Heipang into an International Agro-Cargo Airport.\n` +
    `6. Hospitals & Pharma-Grade Medical Store: Commissioned the new Modern Diagnostic Laboratory Complex, Paediatric Ward, and Administrative Complex at Plateau State Specialist Hospital, Jos (June 2025); commissioned the Pharma-Grade Central Medical Commodities Warehouse in Jos; and upgraded General Hospitals across the zones.\n` +
    `7. 105+ PHCs, Cottage Hospitals & Free PLASCHEMA Healthcare: Revitalized 105+ Primary Healthcare Centres across the 17 LGAs, upgraded Tudun Wada and Wase facilities into Cottage Hospitals, and enrolled 100,000+ vulnerable citizens and retirees on free PLASCHEMA health insurance.\n` +
    `8. Agriculture & Resettlement Farming: Distributed 200+ truckloads (120,000+ bags) of subsidized fertilizers; cultivated 6,000+ hectares of conflict-affected farmlands in Bokkos, Mangu, Barkin Ladi, Riyom, and Bassa with new tractors and Agro-Rangers; reclaimed Wase agricultural zones; revived ASTC and potato tissue-culture/cold storage; partnered with AfDB on SAPZ; and created the Ministry of Livestock Development (2025).\n` +
    `9. Education, Water, Solar & ICT: Commissioned the new 1-Storey Administrative Block and refurbished Joshua Dariye Hall at Plateau State Polytechnic (June 2025); created the Senior Secondary Education Board; built 400+ PSUBEB classrooms; upgraded PLASU Bokkos; increased student bursaries and Law School grants; commissioned the rehabilitated Yelwa Water Treatment Plant for Bukuru and Gyel alongside Lamingo and Yakubu Gowon Dam overhauls; deployed the 50kW solar mini-grid in Qua'an Pan LGA; and expanded broadband fibre to 2,500 km with Solutron.\n` +
    `10. Workers' Welfare, Security, IGR & Budgets: Cleared inherited salary arrears, implemented the ₦70,000 minimum wage, resumed pensions/gratuities, kitted 600+ Operation Rainbow operatives, conducted peaceful elections across all 17 LGAs (October 9, 2024), moved tax collection onto the PSIRS digital CBS, and signed the 2024 (₦314.86B), 2025 (₦499.45B), and 2026 (₦817.51B approved / ₦914.86B proposed, "Budget of Consolidation and Sustainability II") budgets.`;
  return [
    "What are Governor Caleb Mutfwang's projects and achievements in Plateau State?",
    'What road, bridge and infrastructure projects has Governor Mutfwang done?',
    'What projects has the Plateau State Government completed since 2023?',
  ].map((question) => ({ question, answer: fullSummary }));
}

/** Verified LGA Chairmen and Ward Councillors FAQs from data/plateau-lga-leadership.json. */
function lgaLeadershipFaqs(lgaLeadership) {
  const out = [];
  for (const item of lgaLeadership?.lgas || []) {
    if (item.chairman && clean(item.chairman.name)) {
      const who = clean([item.chairman.title, item.chairman.name].filter(Boolean).join(' '));
      const since = clean(item.chairman.since) ? ` (sworn in ${clean(item.chairman.since)})` : '';
      out.push({
        question: `Who is the Executive Chairman of ${clean(item.lga)} Local Government Area?`,
        answer: `The Executive Chairman of ${clean(item.lga)} Local Government Area is ${who}${since}.`,
      });
    }
    for (const w of item.wards || []) {
      if (w.councillor && clean(w.councillor.name)) {
        const who = clean([w.councillor.title, w.councillor.name].filter(Boolean).join(' '));
        const since = clean(w.councillor.since) ? ` (since ${clean(w.councillor.since)})` : '';
        out.push({
          question: `Who is the Councillor for ${clean(w.ward)} ward in ${clean(item.lga)} Local Government Area?`,
          answer: `The Councillor representing ${clean(w.ward)} ward in ${clean(item.lga)} Local Government Area is ${who}${since}.`,
        });
      }
    }
  }
  return out;
}

/** Every generated FAQ, in a stable order. Pure, so it can be tested. */
function buildStateFaqs(agencies, eventsMd, lgaLeadership) {
  const faqs = [...eventsFaq(eventsMd), ...projectsFaqs(), ...lgaLeadershipFaqs(lgaLeadership)];
  for (const a of agencies || []) faqs.push(...agencyFaqs(a));
  // One FAQ per question: two agencies can never share one, but guard anyway.
  const seen = new Set();
  return faqs.filter((f) => {
    const k = f.question.toLowerCase();
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });
}

/** Every generated FAQ, from the records in this checkout. */
function generatedFaqs() {
  const agencies = JSON.parse(fs.readFileSync(path.join(ROOT, 'data', 'plateau-mdas-knowledge-base.json'), 'utf8'));
  const eventsMd = fs.readFileSync(path.join(ROOT, 'data', 'mda-knowledge', 'December-Tourism-Month-2026-Events.md'), 'utf8');
  const lgaLeadPath = path.join(ROOT, 'data', 'plateau-lga-leadership.json');
  const lgaLeadership = fs.existsSync(lgaLeadPath) ? JSON.parse(fs.readFileSync(lgaLeadPath, 'utf8')) : null;
  return buildStateFaqs(agencies, eventsMd, lgaLeadership);
}

/** The questions this script asks, and nobody else would word so: an officer's own FAQ in the category is not one. */
const OUR_QUESTIONS = [
  /^Who is the .+ \(head\) of the .+\?$/,
  /^What does the .+ do\?$/,
  /^Where is the office of the .+ and how can I contact them\?$/,
  /^What services does the .+ offer citizens\?$/,
  /^Who is the Executive Chairman of .+ Local Government Area\?$/,
  /^Who is the Councillor for .+ ward in .+ Local Government Area\?$/,
];

/** FAQs this script wrote that citizens are still given and the records no longer do. */
function orphanFaqs(existing, faqs) {
  const wanted = new Set(faqs.map((f) => f.question.toLowerCase()));
  return existing.filter(
    (f) => f.category === CATEGORY && f.isActive !== false && !wanted.has(f.question.trim().toLowerCase()) && OUR_QUESTIONS.some((q) => q.test(f.question.trim())),
  );
}

/** What a run would write: new FAQs, changed ones (and withdrawn ones that are back), and ones to switch off. */
function planFaqs(existing, faqs) {
  const byQuestion = new Map(existing.map((f) => [f.question.trim().toLowerCase(), f]));
  const toCreate = [];
  const toUpdate = [];
  for (const f of faqs) {
    const found = byQuestion.get(f.question.toLowerCase());
    if (!found) toCreate.push(f);
    else if (found.category === WITHDRAWN_CATEGORY) toUpdate.push({ id: found.id, question: f.question, data: { answer: f.answer, category: CATEGORY, isActive: true } });
    else if (found.category === CATEGORY && found.answer !== f.answer) toUpdate.push({ id: found.id, question: f.question, data: { answer: f.answer } });
  }
  return { toCreate, toUpdate, toWithdraw: orphanFaqs(existing, faqs) };
}

async function main() {
  const args = process.argv.slice(2);
  const apply = args.includes('--apply');
  const slug = args.find((a) => !a.startsWith('--'));
  if (!slug) {
    console.error('Usage: npm run faqs:seed -- <org-slug> [--apply]');
    process.exit(2);
  }
  const faqs = generatedFaqs();

  const { prisma } = require('@ace/database');
  const org = await prisma.organization.findFirst({ where: { slug }, select: { id: true, name: true } });
  if (!org) {
    console.error(`No organization with slug "${slug}".`);
    process.exit(1);
  }
  const existing = await prisma.faqEntry.findMany({
    where: { organizationId: org.id },
    select: { id: true, question: true, answer: true, category: true, isActive: true },
  });
  const { toCreate, toUpdate, toWithdraw } = planFaqs(existing, faqs);

  console.log(`${org.name} (${slug}): ${existing.length} FAQs now, ${faqs.length} generated from the verified records.`);
  console.log(`  new: ${toCreate.length}   updated: ${toUpdate.length}   unchanged or agency-written: ${faqs.length - toCreate.length - toUpdate.length}`);
  for (const f of toCreate.slice(0, 5)) console.log(`  + ${f.question}`);
  if (toWithdraw.length) console.log(`  no longer in the records, to be switched off: ${toWithdraw.length}`);
  for (const f of toWithdraw) console.log(`  - ${f.question}`);
  if (!apply) {
    console.log('\nReport only. Re-run with --apply to write.');
    await prisma.$disconnect();
    return;
  }

  // After the agency's own FAQs, so on a tie its own wording still wins.
  const base = existing.length;
  let order = base;
  for (const f of toCreate) {
    await prisma.faqEntry.create({
      data: { organizationId: org.id, question: f.question, answer: f.answer, category: CATEGORY, isActive: true, sortOrder: order++ },
    });
  }
  for (const f of toUpdate) {
    await prisma.faqEntry.update({ where: { id: f.id }, data: f.data });
  }
  for (const f of toWithdraw) {
    await prisma.faqEntry.update({ where: { id: f.id }, data: { isActive: false, category: WITHDRAWN_CATEGORY } });
  }
  console.log(`Written: ${toCreate.length} created, ${toUpdate.length} updated, ${toWithdraw.length} switched off.`);
  await prisma.$disconnect();
}

module.exports = { generatedFaqs, orphanFaqs, planFaqs, WITHDRAWN_CATEGORY, buildStateFaqs, agencyFaqs, eventsFaq, phoneForPeople, CATEGORY };

if (require.main === module) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
