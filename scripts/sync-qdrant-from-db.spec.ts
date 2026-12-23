/** The live search index is never emptied to rebuild it, and a failure stops the refresh. */
import { spawnSync } from 'child_process';
import { join } from 'path';
// eslint-disable-next-line @typescript-eslint/no-var-requires
const { syncIndex } = require('./sync-qdrant-from-db.js');

describe('sync-qdrant-from-db', () => {
  const chunk = (id: string) => ({ id, documentId: 'd', chunkIndex: 0, content: id });
  const setup = (inDb: string[], indexed: string[], over: { upsert?: () => Promise<void>; scrollStatus?: number } = {}) => {
    const index = new Set(indexed);
    const did: string[] = [];
    const db = { ids: [...inDb] };
    const deps = {
      org: { id: 'o' }, url: 'http://q', say: () => undefined,
      prisma: { documentChunk: { findMany: async () => db.ids.map(chunk) } },
      rag: { upsertChunks: over.upsert ?? (async (_o: string, cs: any[]) => { did.push('write'); cs.forEach((c) => index.add(c.chunkId)); }) },
      fetchImpl: async (url: string, init: any) => {
        const body = JSON.parse(init.body);
        if (url.includes('/scroll')) {
          if (over.scrollStatus) return new Response('no', { status: over.scrollStatus });
          const all = [...index];
          const from = body.offset ? all.indexOf(body.offset) : 0;
          // Two at a time, so that paging is exercised.
          return Response.json({ result: { points: all.slice(from, from + 2).map((id) => ({ id })), next_page_offset: all[from + 2] ?? null } });
        }
        did.push('delete');
        body.points.forEach((p: string) => index.delete(p));
        return Response.json({ result: {} });
      },
    };
    return { deps, index, did, db };
  };

  it('writes every passage first, then removes only the old ones', async () => {
    const { deps, index, did } = setup(['a', 'b', 'c'], ['old1', 'a', 'old2', 'old3']);
    expect(await syncIndex(deps)).toEqual({ written: 3, removed: 3 });
    expect([...index].sort()).toEqual(['a', 'b', 'c']);
    expect(did).toEqual(['write', 'delete']);
  });

  it('leaves the old index whole when writing fails', async () => {
    const { deps, index } = setup(['a'], ['old1', 'old2'], { upsert: async () => { throw new Error('embedding provider down'); } });
    await expect(syncIndex(deps)).rejects.toThrow('embedding provider down');
    expect([...index]).toEqual(['old1', 'old2']);
  });

  it('never empties the index because the database came back empty', async () => {
    const { deps, index } = setup([], ['old1']);
    await expect(syncIndex(deps)).rejects.toThrow(/left as it was/);
    expect([...index]).toEqual(['old1']);
  });

  it('keeps a passage uploaded while it ran', async () => {
    const { deps, index, db } = setup(['a'], []);
    const write = deps.rag.upsertChunks;
    deps.rag.upsertChunks = async (o: string, cs: any[]) => { await write(o, cs); db.ids.push('new'); index.add('new'); };
    await syncIndex(deps);
    expect([...index].sort()).toEqual(['a', 'new']);
  });

  it('fails when Qdrant refuses, and the command exits non-zero so facts:refresh stops', async () => {
    await expect(syncIndex(setup(['a'], [], { scrollStatus: 500 }).deps)).rejects.toThrow(/500/);
    const r = spawnSync('node', [join(__dirname, 'sync-qdrant-from-db.js')], {
      encoding: 'utf8', env: { ...process.env, DATABASE_URL: 'postgresql://x:x@127.0.0.1:1/x', DIRECT_URL: 'postgresql://x:x@127.0.0.1:1/x' },
    });
    expect(r.status).toBe(1);
  });
});
