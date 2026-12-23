/**
 * scripts/sync-qdrant-from-db.js: step 2 of `npm run facts:refresh`
 *
 * Makes the search index hold exactly the passages in PostgreSQL. PostgreSQL is
 * only read.
 *
 * Until 23 Dec 2026 this deleted the whole index first and exited 0 when the
 * rebuild failed: with the embedding provider down half way, callers were
 * answered from half the documents and the refresh carried on. Now every
 * passage is written first, the ones no longer in the database are removed only
 * after that, and any failure stops the refresh.
 */
const path = require('path');

const BATCH = 256;

async function syncIndex({ prisma, rag, org, url, apiKey, fetchImpl = fetch, say = console.log }) {
  const chunks = await prisma.documentChunk.findMany({
    where: { organizationId: org.id },
    select: { id: true, documentId: true, chunkIndex: true, content: true },
    orderBy: [{ documentId: 'asc' }, { chunkIndex: 'asc' }],
  });
  say(`Found ${chunks.length} passages in PostgreSQL.`);
  // No passages at all is a fault somewhere else, not a reason to empty the index.
  if (!chunks.length) throw new Error('PostgreSQL holds no passages for this agency. The search index was left as it was.');

  say('Embedding and writing them to Qdrant...');
  await rag.upsertChunks(org.id, chunks.map((c) => ({ chunkId: c.id, documentId: c.documentId, chunkIndex: c.chunkIndex, content: c.content })));

  const points = async (action, body) => {
    const res = await fetchImpl(`${url}/collections/org_${org.id}/points/${action}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...(apiKey ? { 'api-key': apiKey } : {}) },
      body: JSON.stringify(body),
    });
    if (!res.ok) throw new Error(`Qdrant answered ${res.status} to ${action}: ${(await res.text()).slice(0, 300)}`);
    return (await res.json()).result;
  };
  const indexed = [];
  for (let offset = null; ; ) {
    const page = await points('scroll', { limit: BATCH, with_payload: false, with_vector: false, ...(offset ? { offset } : {}) });
    indexed.push(...page.points.map((p) => String(p.id)));
    offset = page.next_page_offset;
    if (!offset) break;
  }
  // Read again AFTER the index: a document staff uploaded meanwhile is not an old one.
  const current = new Set((await prisma.documentChunk.findMany({ where: { organizationId: org.id }, select: { id: true } })).map((c) => c.id));
  const stale = indexed.filter((id) => !current.has(id));
  for (let i = 0; i < stale.length; i += BATCH) await points('delete?wait=true', { points: stale.slice(i, i + BATCH) });
  say(`✓ ${chunks.length} passages in the search index; ${stale.length} old ones removed.`);
  return { written: chunks.length, removed: stale.length };
}

async function main() {
  require(path.join(__dirname, '..', 'apps', 'api', 'dist', 'config', 'load-env.js'));
  const { PrismaClient } = require('@prisma/client');
  const { QdrantRAGService } = require(path.join(__dirname, '..', 'packages', 'orchestrator', 'dist', 'index.js'));
  const prisma = new PrismaClient();
  try {
    const org = await prisma.organization.findFirst({ where: { slug: 'plaschema' } });
    if (!org) throw new Error('Org not found');
    console.log(`Found org: ${org.name} (${org.id})`);
    await syncIndex({ prisma, rag: new QdrantRAGService(), org, url: process.env.QDRANT_URL || 'http://localhost:6333', apiKey: process.env.QDRANT_API_KEY });
  } finally {
    await prisma.$disconnect();
  }
}

module.exports = { syncIndex };

if (require.main === module) {
  main().catch((err) => {
    console.error(`The search index was NOT brought up to date: ${err.message}`);
    process.exitCode = 1;
  });
}
