/**
 * Three script rules tightened after the gpt-6.2-sol conversation check on the
 * production server (14 Dec 2026): the decline wording, a number choice that
 * is not a confirmation, and no second lookup of a caller the call has found.
 */
import { KNOWLEDGE_RULE } from '../src/voice-local/call-setup';
import { LOCAL_LOOKUP_DESCRIPTION, localToolDefinitions } from '../src/voice-local/voice-tools';
import { agentToolCatalog } from '../src/agent-tools/agent-tool-catalog';

const tool = (name: string) => localToolDefinitions().find((t) => t.function.name === name)!;

describe('script rules tightened on 14 Dec 2026', () => {
  it('a question the records do not answer is declined in the script\'s own words', () => {
    expect(KNOWLEDGE_RULE).toMatch(/in these words in English: "I don't have that information"/);
    expect(KNOWLEDGE_RULE).toMatch(/never "I couldn't verify" or "I couldn't find"/);
  });

  it('saying which number to use is not the yes that books a callback', () => {
    expect(tool('request-callback').function.description).toMatch(/"use the number I am calling from"\) is not that yes/);
  });

  it('on the phone line the caller is not looked up again; the backup line keeps its own instruction', () => {
    const local = tool('lookup-customer');
    expect(local.function.description).toBe(LOCAL_LOOKUP_DESCRIPTION);
    expect(local.function.description).toMatch(/do not call it/);
    expect(local.function.description).not.toMatch(/EVERY conversation/);
    const backup: any = (agentToolCatalog({ baseUrl: 'http://x.invalid', authorization: 'x' }) as any)['lookup-customer'].toolConfig;
    expect(backup.description).toMatch(/start of EVERY conversation/);
  });

  it('the tools keep their order (part of the cached prefix)', () => {
    const names = localToolDefinitions().map((t) => t.function.name);
    expect(names[names.length - 1]).toBe('end_call');
    expect(new Set(names).size).toBe(names.length);
  });
});
