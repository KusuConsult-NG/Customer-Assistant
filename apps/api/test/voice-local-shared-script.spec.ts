/**
 * 22 Dec 2026, real requests: gpt-6.2-sol reuses only a beginning that ends at a marked point, and the caller's name and
 * the clock sat inside the one message holding the script. Six callers, six full writes of about 12,700 tokens (about 3
 * US cents each at the owner's prices). With the shared script marked, the second caller on reused it.
 */
import { TEAM_PERSONAS } from '../src/agent-tools/agent-tool-catalog';
import { callSystemPrompt } from '../src/voice-local/call-setup';
import { PER_CALL_HEADING, toResponsesInput } from '../src/voice-local/llm';

const org: any = { name: 'Plateau State Government Citizen Contact Centre', slug: 'plaschema', timezone: 'Africa/Lagos', welcomeMessage: 'Hi.', aiPersonaPrompt: null };
const input = (name: string, at: string): any[] => {
  const content = callSystemPrompt(org, { ...TEAM_PERSONAS.sarah, name }, { sip_callerstatus: 'returning', sip_callername: `Caller ${name}`, representative_name: name, organization_name: org.name }, new Date(at));
  return toResponsesInput([{ role: 'system', content }, { role: 'user', content: 'Hello' }] as any);
};
const a = input('Ada', '2026-12-22T08:00:00Z');
const b = input('Lydia', '2026-12-23T15:40:00Z');

it('everything before the marker is the same for two callers, and is nearly all of it', () => {
  expect(a[0].content[0].prompt_cache_breakpoint).toEqual({ mode: 'explicit' });
  expect(a[0].content[0]).toEqual(b[0].content[0]);
  expect(a[0].content[0].text).not.toMatch(/Caller Ada|= "Ada"|It is now/);
  expect(a[0].content[1].text.length).toBeLessThan(1_500);
});
it('nothing of the script is lost, and the call’s own details follow', () => {
  const text = a[0].content.map((c: any) => c.text).join('');
  expect(text).toContain('Never read the place back');
  expect(a[0].content[1].text.startsWith(PER_CALL_HEADING)).toBe(true);
  expect(a[0].content[1].text).toMatch(/Caller Ada[\s\S]*Caller status: returning/);
});
it('a message with no per-call part is sent as it is', () =>
  expect(toResponsesInput([{ role: 'system', content: 'Be brief.' }] as any)).toEqual([{ role: 'developer', content: 'Be brief.' }]));
