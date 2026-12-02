/** The search probe (agent-tools/search-probe.ts) judges an answer by the place the question asked about, as the index spells it. */
import { placeAskedAbout, QUAAN_PAN_QUESTIONS } from '../src/agent-tools/search-probe';

describe('search probe', () => {
  it('reads every way Qua\'an Pan is heard as the index\'s spelling', () => {
    for (const q of QUAAN_PAN_QUESTIONS.filter((x) => !/Shendam/.test(x))) {
      expect(placeAskedAbout(q)?.test("Projects in Qua'an Pan LGA")).toBe(true);
      expect(placeAskedAbout(q)?.test('Projects in Shendam LGA')).toBe(false);
    }
  });
  it('uses the place named in any other question', () => {
    expect(placeAskedAbout('What projects are in Shendam?')?.test('Shendam LGA: a road')).toBe(true);
    expect(placeAskedAbout('who is the commissioner')).toBeNull();
  });
});
