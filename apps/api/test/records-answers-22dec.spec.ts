/**
 * The calls of 22 Dec 2026, 11:00 to 15:00: the same question was answered on one call and "I don't have that
 * information" on the next. Every question here was asked by a caller, as recognition wrote it.
 */
import { searchTrackedProjects } from '../src/agent-tools/project-search';
import { loadPlateauMdas, searchPlateauMda } from '../src/agent-tools/mda-search';
import { normalizePlateauSearchQuery, plateauLgaFact } from '../src/agent-tools/plateau-locations';

describe('Local Government names as phone recognition writes them', () => {
  it.each([
    ['The road projects in just east.', 'Jos East'],
    ['road projects around just this local government area, East local government area?', 'Jos East'],
    ['projects in Jaws East', 'Jos East'],
    ["projects in Joe's South", 'Jos South'],
    ['ongoing projects in Manguru local government', 'Mangu'],
    ['What about Mango Roads in Mango?', 'Mangu'],
    ['list of projects in Kwampang local government area', "Qua'an Pan"],
    ['projects in Shandam local government', 'Shendam'],
  ])('%s', (said, lga) => {
    expect(searchTrackedProjects(said)?.lga).toBe(lga);
  });

  it.each([
    ['projects in Jos East local government', 'projects in Jos East local government'],
    ['a village just south of Mangu', 'a village just south of Mangu'],
    ['the price of a mango', 'the price of a mango'],
    ['I just want the road projects', 'I just want the road projects'],
  ])('left alone: %s', (said, same) => expect(normalizePlateauSearchQuery(said)).toBe(same));
});

describe('projects of one agency', () => {
  const agencies = (q: string) => [...new Set((searchTrackedProjects(q, { limit: 200 })?.top ?? []).map((p) => p.agency))];
  it.each([
    ['road projects by Ministry of Works in the state', 'Ministry of Works and Transport'],
    ['What projects is the Ministry of Works doing?', 'Ministry of Works and Transport'],
    ['R A A M P projects', 'Rural Access and Agricultural Marketing Project'],
    ['Rural Access and Agricultural Marketing Project completed roads', 'Rural Access and Agricultural Marketing Project'],
    ['what is RAAMP doing', 'Rural Access and Agricultural Marketing Project'],
    ['what the road maintenance agency is doing', 'Plateau State Roads Maintenance Agency'],
    ['projects by the Ministry of Housing', 'Ministry of Housing and Urban Development'],
    ['JMDB projects', 'Jos Metropolitan Development Board'],
  ])('%s', (q, agency) => expect(agencies(q)).toEqual([agency]));

  it('none of that kind: says so, and gives what the records do list there', () => {
    const r = searchTrackedProjects('completed Roads Maintenance Agency projects in Mangu');
    expect(r?.summary).toMatch(/^The records list no completed project by the Plateau State Roads Maintenance Agency in Mangu LGA\./);
    expect(r?.summary).toMatch(/Found \d+ tracked government projects? in Mangu LGA/);
  });

  it.each(['Who heads the Roads Maintenance Agency?', 'Who is the general manager of the road maintenance agency?', 'where is the office of the Plateau Specialist Hospital'])(
    'who runs an agency, or where it is, is not a question about its projects: %s',
    (q) => expect(searchTrackedProjects(q)).toBeNull(),
  );

  it('an office named only as a place is not the agency', () => {
    expect(new Set(agencies('water projects in Jos North')).size).toBeGreaterThan(1);
  });
});

describe('a question that only mentions Plateau State is not about the Ministry of Justice', () => {
  it.each(['who is the first lady of Plateau State', 'what is the current Plateau State government budget', 'How many hotels are in Plateau State'])('%s', (q) =>
    expect(searchPlateauMda(q)).toBeNull(),
  );
  it('no office answers to a name every office shares', () => {
    const shared = loadPlateauMdas().flatMap((m) => m.aliases.filter((a) => /^(plateau|plateau state|jos|state|government|ministry|agency|board)$/.test(a)).map((a) => `${m.acronym}: ${a}`));
    expect(shared).toEqual([]);
  });
  it('the Ministry of Justice still answers for itself', () => expect(searchPlateauMda('who is the commissioner for justice')?.mda.acronym).toBe('MOJ'));
});

describe('the 17 Local Government Areas', () => {
  it.each(['How many local government do we have? In Plateau state?', 'number of local government areas in Plateau State', 'list the local governments in Plateau', 'what are the LGAs in Plateau State'])('%s', (q) => {
    const said = plateauLgaFact(q)!;
    expect(said).toMatch(/^Plateau State has 17 Local Government Areas: /);
    for (const lga of ['Bassa', 'Jos East', "Qua'an Pan", 'Wase']) expect(said).toContain(lga);
  });
  it.each(['Who is the chairman of Shendam local government?', 'how many projects are in Mangu local government', 'how many wards are in Jos North local government', 'where is the local government office', 'how many local government chairmen are women'])(
    'not that question: %s',
    (q) => expect(plateauLgaFact(q)).toBeNull(),
  );
});
