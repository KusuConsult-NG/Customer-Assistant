/**
 * scripts/check-live-facts.js — npm run facts:live
 *
 * Does the running server tell callers what the official records in this
 * release say? Compares the greeting, the assistant's instructions, every
 * knowledge document, the generated FAQs and the search index with what
 * `npm run facts:refresh` would write. Reads only; changes nothing.
 *
 * deploy.sh runs it after every deploy and only warns: it exits 1 on a
 * difference, which the deploy shows and carries on.
 */
const path = require('path');
const { stateDocuments, chunkText, STATE_PERSONA_PROMPT, STATE_WELCOME_MESSAGE } = require('./update-state-info-center');
const { generatedFaqs, orphanFaqs, CATEGORY, WITHDRAWN_CATEGORY } = require('./seed-state-faqs');

/** The day a document was refreshed is not a fact; everything else must match. */
// The date ends a document, so a passage can end inside it, or be only what is left of it ("6-12-24.").
const undated = (text) => String(text).replace(/updated \d{4}-\d\d-\d\d/g, 'updated').replace(/updated [\d-]{1,9}$/, 'updated').replace(/^[\d-]{1,10}(?=\.?$)/, '');

const some = (list) => `${list.slice(0, 3).join('; ')}${list.length > 3 ? `; and ${list.length - 3} more` : ''}`;

/**
 * What the server holds that the records do not say.
 * live: { welcomeMessage, aiPersonaPrompt, documents: [{title, chunks}],
 *         faqs: [{question, answer, category, isActive}], search: [text] or null }
 */
function differences(live) {
  const out = [];
  if (live.welcomeMessage !== STATE_WELCOME_MESSAGE) out.push('The greeting callers hear is not the one in data/official-greeting.json.');
  if (live.aiPersonaPrompt !== STATE_PERSONA_PROMPT) out.push("The assistant's instructions, which name the leaders and the budget, are not this release's.");

  const missing = [];
  const old = [];
  const wanted = new Set();
  for (const { title, body } of stateDocuments()) {
    const chunks = chunkText(body).map(undated);
    for (const c of chunks) wanted.add(c);
    const held = live.documents.filter((d) => d.title === title);
    if (!held.length) missing.push(title);
    else if (!held.every((d) => d.chunks.map(undated).join('\0') === chunks.join('\0'))) old.push(title);
  }
  if (missing.length) out.push(`${missing.length} documents are not on the server: ${some(missing)}.`);
  if (old.length) out.push(`${old.length} documents are not what the records say: ${some(old)}.`);

  // An officer's own FAQ with the same question is theirs to word.
  const byQuestion = new Map(live.faqs.map((f) => [f.question.trim().toLowerCase(), f]));
  const faqs = generatedFaqs().filter((f) => {
    const held = byQuestion.get(f.question.toLowerCase());
    return !held || held.category === WITHDRAWN_CATEGORY || ((held.category ?? CATEGORY) === CATEGORY && held.answer !== f.answer);
  });
  if (faqs.length) out.push(`${faqs.length} FAQ answers are missing or old: ${some(faqs.map((f) => f.question))}.`);

  // Written by us once, and no longer what the records say: a former head is still being named.
  const orphans = orphanFaqs(live.faqs, generatedFaqs());
  if (orphans.length) out.push(`${orphans.length} FAQs are no longer in the records and are still given to callers: ${some(orphans.map((f) => f.question))}.`);

  // What staff uploaded or wrote is theirs, but must not give a number that was withdrawn.
  const { withdrawnNumbers, loadRecords } = require('./official-facts');
  const ours = new Set([...stateDocuments().map((d) => d.title), ...generatedFaqs().map((f) => f.question.toLowerCase())]);
  const records = loadRecords();
  const theirs = [
    ...live.documents.map((d) => [d.title, d.title, d.chunks.join('\n')]),
    ...live.faqs.filter((f) => f.isActive !== false && !orphans.includes(f)).map((f) => [f.question.toLowerCase(), `The FAQ "${f.question}"`, f.answer]),
  ].filter(([key]) => !ours.has(key));
  const numbers = [...new Set(theirs.flatMap(([, where, text]) => withdrawnNumbers(where, text, records)))];
  if (numbers.length) out.push(`Correct on the Knowledge or FAQ page (facts:refresh does not touch these): ${numbers.join('; ')}.`);

  if (!live.search) out.push('The search index could not be read, so it was not checked.');
  else {
    const found = new Set(live.search.map(undated));
    const held = new Set(live.documents.flatMap((d) => d.chunks.map(undated)));
    const absent = [...wanted].filter((c) => !found.has(c)).length;
    const stale = [...found].filter((c) => !held.has(c)).length;
    if (absent || stale) out.push(`The search index is out of step: ${absent} passages missing, ${stale} old ones still there.`);
  }
  return out;
}

/** Every passage in the organisation's search index, or null when it cannot be read. */
async function searchPassages(orgId) {
  const url = process.env.QDRANT_URL || 'http://localhost:6333';
  const headers = { 'content-type': 'application/json', ...(process.env.QDRANT_API_KEY ? { 'api-key': process.env.QDRANT_API_KEY } : {}) };
  const out = [];
  try {
    for (let offset = null; ; ) {
      const res = await fetch(`${url}/collections/org_${orgId}/points/scroll`, {
        method: 'POST', headers, signal: AbortSignal.timeout(15_000),
        body: JSON.stringify({ limit: 256, with_payload: ['content'], with_vector: false, ...(offset ? { offset } : {}) }),
      });
      if (!res.ok) return null;
      const { result } = await res.json();
      out.push(...result.points.map((p) => p.payload?.content ?? ''));
      offset = result.next_page_offset;
      if (!offset) return out;
    }
  } catch {
    return null;
  }
}

async function main() {
  require(path.join(__dirname, '..', 'apps', 'api', 'dist', 'config', 'load-env.js'));
  const { PrismaClient } = require('@prisma/client');
  const prisma = new PrismaClient();
  try {
    const org = await prisma.organization.findFirst({
      where: { slug: 'plaschema' }, select: { id: true, welcomeMessage: true, aiPersonaPrompt: true },
    });
    if (!org) throw new Error('No organization with slug "plaschema".');
    const documents = await prisma.knowledgeDocument.findMany({
      where: { organizationId: org.id },
      select: { title: true, chunks: { select: { content: true }, orderBy: { chunkIndex: 'asc' } } },
    });
    const found = differences({
      ...org,
      documents: documents.map((d) => ({ title: d.title, chunks: d.chunks.map((c) => c.content) })),
      faqs: await prisma.faqEntry.findMany({ where: { organizationId: org.id }, select: { question: true, answer: true, category: true, isActive: true } }),
      search: await searchPassages(org.id),
    });
    for (const f of found) console.log(`✘ ${f}`);
    if (found.length) {
      console.log('To put the official records on the server (it never replaces a saved greeting; change that in Settings), when the line is quiet:');
      console.log('  sudo docker compose --env-file server.env -f docker-compose.yml exec -T api npm run facts:refresh');
      process.exitCode = 1;
    } else console.log('✓ Callers are told what the official records say.');
  } finally {
    await prisma.$disconnect();
  }
}

module.exports = { differences };

if (require.main === module) {
  main().catch((err) => {
    console.error(`The check could not run: ${err.message}`);
    process.exit(1);
  });
}
