/**
 * The December Tourism Month 2026 lineup answers the questions callers ask.
 *
 * The document is search-knowledge's source for these events, and the agent
 * only speaks the passage relevantPassage() picks from it. Each event is one
 * self-contained line (date, event, venue, organiser) so the line that answers
 * the question carries everything needed — these pin that it does.
 */
import { readFileSync } from 'fs';
import { join } from 'path';
import { relevantPassage } from '../src/agent-tools/relevant-passage';
import { SEARCH_KNOWLEDGE_PASSAGE_CHARS } from '../src/agent-tools/agent-tools.service';
import { agentPromptFor } from '../src/agent-tools/agent-tool-catalog';

const DOC = readFileSync(
  join(__dirname, '..', '..', '..', 'data', 'mda-knowledge', 'December-Tourism-Month-2026-Events.md'),
  'utf8'
);

describe('December Tourism Month 2026 events', () => {
  it.each([
    ['When is the New Year crossover and fireworks?', /31 December 2026 to 1 January 2027[\s\S]*Secretariat Flyover Bridge/],
    ['Where is the Jos Food Festival?', /Jos Food Festival[\s\S]*Christmas Market, Jos/],
    ['When does the Jos Family Christmas Festival hold?', /18 to 28 December 2026 — Jos Family Christmas Festival[\s\S]*Jonah Jang Way/],
    ['Tell me about Urban Fest', /22 to 27 December 2026 — Urban Fest[\s\S]*Azi Nyako Youth Centre/],
    ['When is the Plateau Cultural Carnival?', /10 to 12 December 2026[^\n]*— Plateau Cultural Carnival/],
    ['When is PLAFEST?', /March 2027 — PLAFEST/],
  ])('%s', (question, answer) => {
    // At the size search-knowledge hands the agent (an event line with its theme and venues is ~800 characters).
    const passage = relevantPassage([DOC], question, SEARCH_KNOWLEDGE_PASSAGE_CHARS);
    expect(passage).toMatch(answer);
  });

  it('a question word inside a name ("What CAN I do", the Christian Association of Nigeria, CAN) does not narrow the lineup to one line', () => {
    const passage = relevantPassage([DOC], 'What can I do in Jos this Christmas?', SEARCH_KNOWLEDGE_PASSAGE_CHARS)!;
    expect(passage.split('\n').filter((l) => l.startsWith('- **')).length).toBeGreaterThanOrEqual(13);
  });

  it('hands the phone agent EVERY event for a broad question, not the first few', () => {
    // 1,200 characters stopped part-way through the lineup and the caller was
    // given the first events as if they were all of them.
    const passage = relevantPassage([DOC], 'What events are happening in December?', SEARCH_KNOWLEDGE_PASSAGE_CHARS)!;
    for (const event of ['Jos Family Christmas Festival', 'Jos Food Festival', 'Urban Fest', 'New Year Crossover', 'Plateau Cultural Carnival', 'ONE Movie Fest']) {
      expect(passage).toContain(event);
    }
  });

  it.each([
    'What can I do in Jos this Christmas?',
    'What are the activities for the festive season?',
    'What is on for ONE PLATEAU FEST?',
  ])('gives every event when the question names the lineup by another of its names: %s', (question) => {
    // These matched only the "Also known as" line, so the caller got the
    // introduction and four lines instead of the events.
    const passage = relevantPassage([DOC], question, SEARCH_KNOWLEDGE_PASSAGE_CHARS)!;
    for (const event of ['Jos Family Christmas Festival', 'Urban Fest', 'New Year Crossover']) {
      expect(passage).toContain(event);
    }
  });

  it('tells the phone agent to search before ever saying it does not have something', () => {
    // A caller heard the whole lineup one evening and was told it was not
    // there the next morning: whether to search was left to the model.
    const prompt = agentPromptFor({ name: 'Plateau State Government Citizen Contact Centre', slug: 'plateau-state', timezone: 'Africa/Lagos', welcomeMessage: null, aiPersonaPrompt: null } as any);
    expect(prompt).toContain('SEARCH EVERY TIME');
    expect(prompt).toMatch(/Never tell a caller something is not available[^\n]*unless search-knowledge was called for it in this call/);
  });

  it('tells the phone agent to give all of it, paced, rather than shorten it', () => {
    const prompt = agentPromptFor({ name: 'Plateau State Government Citizen Contact Centre', slug: 'plateau-state', timezone: 'Africa/Lagos', welcomeMessage: null, aiPersonaPrompt: null } as any);
    expect(prompt).toContain('COMPLETE ANSWERS');
    expect(prompt).toMatch(/give three at a time, then ask "Shall I continue\?"/);
  });

  it('lists all thirteen events and PLAFEST', () => {
    const events = DOC.match(/^- \*\*[^*]+ — [^*]+\*\*/gm) ?? [];
    expect(events).toHaveLength(14);
  });

  it('says plainly where a date or venue is not fixed yet', () => {
    expect(DOC).toMatch(/Plateau Cultural Carnival[^\n]*venue to be announced/);
    expect(DOC).toMatch(/Jos Food Festival[^\n]*to be confirmed/);
    expect(DOC).toMatch(/do not guess one/);
  });

  it('marks what has already taken place as concluded (30 Nov 2026), and the rest as ongoing or upcoming', () => {
    const line = (name: string) => DOC.split('\n').find((l) => l.includes(name)) ?? '';
    for (const done of ['2nd Plateau Youth Tourism Roundtable', 'TinCity Fashion Week', 'ONE PLATEAU FEST launch', 'Unity Christmas Carols and Praise Festival']) {
      expect({ done, line: /CONCLUDED/.test(line(done)) }).toEqual({ done, line: true });
    }
    expect(line('Enchanting Plateau Exhibition')).toMatch(/ONGOING: the exhibition ends on 1 December 2026/);
    for (const ahead of ['Plateau Cultural Carnival', 'Jos Family Christmas Festival', 'Urban Fest', 'New Year Crossover']) {
      expect({ ahead, concluded: /CONCLUDED/.test(line(ahead)) }).toEqual({ ahead, concluded: false });
    }
    expect(line('Unity Christmas Carols and Praise Festival')).toMatch(/27 to 29 November 2026[\s\S]*Ten Commandments Prayer Ground \/ Prayer Altar, Du/);
    expect(DOC).toMatch(/tell a caller so, and do not invite them to attend/);
  });
});
