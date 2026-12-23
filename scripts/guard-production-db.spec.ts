/**
 * The guard must know production when it sees it. Until 23 Dec 2026 it knew
 * only the hosting companies, and took this server's own database
 * (`postgres:5432` on the compose network) for a developer's machine.
 */
import { spawnSync } from 'child_process';
import { join } from 'path';

const GUARD = join(__dirname, 'guard-production-db.js');
const run = (url: string | undefined, extra: Record<string, string> = {}) => {
  const env: Record<string, string | undefined> = { ...process.env, ...extra, DATABASE_URL: url };
  if (!extra.ALLOW_PRODUCTION_DB) delete env.ALLOW_PRODUCTION_DB;
  if (url === undefined) delete env.DATABASE_URL;
  return spawnSync('node', [GUARD, 'a test'], { encoding: 'utf8', env: env as NodeJS.ProcessEnv });
};

describe('guard-production-db', () => {
  it.each([
    ['CI', 'postgresql://ace:ace@localhost:5432/ace_ci'],
    ['a developer', 'postgresql://ace@127.0.0.1:5432/ace_dev'],
    ['IPv6', 'postgresql://ace@[::1]:5432/ace_dev'],
    ['the socket', 'postgresql://ace@localhost/ace_dev?host=/var/run/postgresql'],
    ['the socket, no host', 'postgresql:///ace_dev?host=/var/run/postgresql'],
  ])('lets a local database through: %s', (_who, url) => {
    expect(run(url).status).toBe(0);
  });

  it.each([
    ['this server’s own database', 'postgresql://ace:hunter2@postgres:5432/ace?connection_limit=20'],
    ['a private address', 'postgresql://ace:hunter2@10.0.0.5:5432/ace'],
    ['a hosted one', 'postgresql://ace:hunter2@db.example.supabase.com:5432/postgres'],
    ['a remote host in the query', 'postgresql://ace:hunter2@localhost/ace?host=db.example.com'],
    ['a cloud socket', 'postgresql://ace:hunter2@localhost/ace?host=/cloudsql/project'],
    ['two hosts', 'postgresql://ace:hunter2@localhost:5432,db.example.com:5432/ace'],
    ['one it cannot read', 'not a url'],
  ])('refuses %s, without printing the password', (_which, url) => {
    const r = run(url);
    expect(r.status).toBe(1);
    expect(r.stderr).toMatch(/Refusing to run a test/);
    expect(r.stderr + r.stdout).not.toContain('hunter2');
  });

  it('ALLOW_PRODUCTION_DB=1 lets it through, out loud; any other value does not', () => {
    const url = 'postgresql://ace:hunter2@postgres:5432/ace';
    const r = run(url, { ALLOW_PRODUCTION_DB: '1' });
    expect(r.status).toBe(0);
    expect(r.stderr).toMatch(/ALLOW_PRODUCTION_DB/);
    expect(run(url, { ALLOW_PRODUCTION_DB: '0' }).status).toBe(1);
  });
});
