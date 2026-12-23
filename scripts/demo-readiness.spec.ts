/** File storage is judged as the API judges it: this server keeps files on its own disk. */
import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
// eslint-disable-next-line @typescript-eslint/no-var-requires
const { probeStorage, results } = require('./demo-readiness.js');

describe('demo-readiness: file uploads', () => {
  const saved = { ...process.env };
  const dir = mkdtempSync(join(tmpdir(), 'ready-'));
  const probe = async (storageDir?: string) => {
    delete process.env.SUPABASE_URL;
    delete process.env.SUPABASE_SERVICE_ROLE_KEY;
    if (storageDir === undefined) delete process.env.STORAGE_DIR;
    else process.env.STORAGE_DIR = storageDir;
    results.length = 0;
    await probeStorage();
    return results[0];
  };
  afterAll(() => {
    process.env = saved;
    rmSync(dir, { recursive: true, force: true });
  });

  it('is working with STORAGE_DIR on this disk', async () => {
    expect(await probe(dir)).toMatchObject({ state: 'OK' });
  });

  it('says so when that folder is not there, or nothing is set', async () => {
    expect(await probe(join(dir, 'missing'))).toMatchObject({ state: 'DEGRADED', detail: expect.stringContaining('ENOENT') });
    const none = await probe();
    expect(none).toMatchObject({ state: 'DEGRADED', detail: 'STORAGE_DIR not set' });
    expect(JSON.stringify(none)).not.toMatch(/supabase/i);
  });
});
