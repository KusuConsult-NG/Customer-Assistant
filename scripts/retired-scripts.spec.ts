/**
 * One-off scripts that carry old facts, or cut the backup line, must not do it
 * when somebody runs them: 6 unconfirmed heads, 46 old phone numbers and 9 old
 * leaders came back when they were tried on a copy (23 Dec 2026).
 */
import { spawnSync } from 'child_process';
import { createHash } from 'crypto';
import { existsSync, readFileSync, readdirSync } from 'fs';
import { join } from 'path';

const ROOT = join(__dirname, '..');
// No database is reachable: a script that got as far as asking for one says so.
const run = (script: string, ...args: string[]) =>
  spawnSync('node', [join(__dirname, script), ...args], {
    encoding: 'utf8',
    env: { ...process.env, DATABASE_URL: 'postgresql://x:x@127.0.0.1:1/x', DIRECT_URL: 'postgresql://x:x@127.0.0.1:1/x' },
  });
const records = () => {
  const h = createHash('sha256');
  for (const f of readdirSync(join(ROOT, 'data', 'mda-knowledge')).filter((n) => n.endsWith('.md')).sort()) h.update(f).update(readFileSync(join(ROOT, 'data', 'mda-knowledge', f)));
  h.update(readFileSync(join(ROOT, 'data', 'plateau-mdas-knowledge-base.json')));
  h.update(String(existsSync(join(ROOT, 'docs', 'plateau-state-mdas-comprehensive-knowledge.md'))));
  return h.digest('hex');
};

describe('retired scripts', () => {
  it.each([
    ['build-mda-knowledge.js', []],
    ['build-mda-knowledge.js', ['--apply']],
    ['fix-stale-leadership.js', []],
    ['fix-stale-leadership.js', ['--apply']],
    ['seed-plateau-mdas.js', ['plaschema', '--apply']],
  ])('%s %j refuses, changes nothing, and names the right commands', (script, args) => {
    const before = records();
    const r = run(script, ...args);
    expect(records()).toBe(before);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('npm run leadership:apply -- --apply');
    expect(r.stderr).toContain('npm run facts:check');
    expect(r.stderr).not.toMatch(/Can't reach|ECONNREFUSED/);
  });
});

describe('clear-agent-id', () => {
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const { clearAgentId } = require('./clear-agent-id.js');
  const db = () => ({
    organization: { findFirst: jest.fn(async () => ({ id: 'o1', name: 'Agency' })) },
    hostedAgentConfig: { count: jest.fn(async () => 1), updateMany: jest.fn(async () => ({ count: 1 })) },
  });

  it('only reports unless --apply is given', async () => {
    const p = db();
    const said: string[] = [];
    await clearAgentId(p, false, (l: string) => said.push(l));
    expect(p.hostedAgentConfig.updateMany).not.toHaveBeenCalled();
    expect(said.join('\n')).toMatch(/Report only[\s\S]*--apply/);
    await clearAgentId(p, true, () => undefined);
    expect(p.hostedAgentConfig.updateMany).toHaveBeenCalledWith({ where: { organizationId: 'o1' }, data: { agentId: null } });
  });
});
