/**
 * When the API dies during a call, every AudioSocket leg ends and Asterisk asks
 * the API how the call ended. The API is down, so CURL() gives nothing. Until
 * 23 Dec 2026 nothing was read as "the call is over" and every caller on the
 * line was hung up on, instead of going to the backup line.
 */
import { readFileSync } from 'fs';
import { join } from 'path';

const template = readFileSync(join(__dirname, '..', 'infra', 'sip-bridge', 'templates', 'extensions.conf.template'), 'utf8');
const code = template.split('\n').filter((l) => !/^\s*;/.test(l)).join('\n');
const context = (name: string) => code.split(`[${name}]`)[1].split(/\n\[/)[0];

describe('the API gives no answer at the end of the voice leg', () => {
  const after = context('bridge').split('/api/voice-local/outcome/')[1].split('Hangup()')[0];

  it.each(['', 'fallback', 'unknown'])('outcome "%s" goes to the backup line, not to Hangup', (word) => {
    expect(after).toContain(`GotoIf($["\${LVO}" = "${word}"]?elevenlabs)`);
  });

  it('never sends a call WE placed to ElevenLabs (owner, 22 Dec 2026)', () => {
    for (const c of ['outgoing', 'outgoing-answered']) {
      expect(context(c)).not.toMatch(/elevenlabs|Goto\w*\(\S*bridge|LVO/i);
      expect(context(c).trimEnd()).toMatch(/Hangup\(\)$/);
    }
  });
});
