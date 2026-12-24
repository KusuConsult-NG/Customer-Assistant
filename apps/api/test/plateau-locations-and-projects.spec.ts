import {
  loadPlateauLgaLeadership,
  loadPlateauLocations,
  lookupLgaLeadership,
  normalizePlateauSearchQuery,
  resolvePlateauLocation,
} from '../src/agent-tools/plateau-locations';
import { loadTrackedProjects, searchTrackedProjects } from '../src/agent-tools/project-search';
import { loadPlateauMdas, searchPlateauMda } from '../src/agent-tools/mda-search';
import { prefetchMatchesToolQuery } from '../src/voice-local/voice-session';

describe('Plateau State location resolver (communities, wards, LGAs, postal codes)', () => {
  it('loads all 17 LGAs with verified wards and NIPOST postal codes', () => {
    const data = loadPlateauLocations();
    expect(data.lgas).toHaveLength(17);
    const totalWards = data.lgas.reduce((n, l) => n + l.wards.length, 0);
    expect(totalWards).toBeGreaterThanOrEqual(200);
  });

  it('maps communities and ASR aliases directly to their canonical Ward and LGA', () => {
    expect(resolvePlateauLocation('Rantya')).toEqual({
      kind: 'unique',
      match: expect.objectContaining({ lga: 'Jos South', ward: 'Gyel B', postalCode: '930104' }),
    });
    expect(resolvePlateauLocation('Zawan')).toEqual({
      kind: 'unique',
      match: expect.objectContaining({ lga: 'Jos South', ward: 'Zawan A', postalCode: '930104' }),
    });
    expect(resolvePlateauLocation('Zawan', 'Jos South')).toEqual({
      kind: 'unique',
      match: expect.objectContaining({ lga: 'Jos South', ward: 'Zawan A', postalCode: '930104' }),
    });
    expect(resolvePlateauLocation('Rantia State, Lagos')).toEqual({
      kind: 'unique',
      match: expect.objectContaining({ lga: 'Jos South', ward: 'Gyel B' }),
    });
    expect(resolvePlateauLocation('Kurgwi')).toEqual({
      kind: 'unique',
      match: expect.objectContaining({ lga: "Qua'an Pan", ward: 'Kurgwi', postalCode: '940114' }),
    });
    expect(resolvePlateauLocation('Mabudi')).toEqual({
      kind: 'unique',
      match: expect.objectContaining({ lga: 'Langtang South', ward: 'Mabudi', postalCode: '941107' }),
    });
    expect(resolvePlateauLocation('I am calling from Rayfield')).toEqual({
      kind: 'unique',
      match: expect.objectContaining({ lga: 'Jos South', ward: 'Du' }),
    });
    expect(resolvePlateauLocation('Kwan Pan')).toEqual({
      kind: 'lga_only',
      lga: "Qua'an Pan",
      postalCodePrefix: '940',
    });
  });

  it('maps 6-digit NIPOST Plateau postal codes to their Ward and LGA', () => {
    expect(resolvePlateauLocation('931103')).toEqual({
      kind: 'unique',
      match: expect.objectContaining({ lga: 'Barkin Ladi', ward: 'Heipang', postalCode: '931103', matchedOn: 'postal_code' }),
    });
    expect(resolvePlateauLocation('942108')).toEqual({
      kind: 'unique',
      match: expect.objectContaining({ lga: 'Wase', ward: 'Bashar', postalCode: '942108', matchedOn: 'postal_code' }),
    });
  });
});

describe('Plateau State LGA Chairmen & Ward Councillors lookup', () => {
  it('loads all 17 verified October 2024 LGA Executive Chairmen', () => {
    const data = loadPlateauLgaLeadership();
    expect(data.lgas).toHaveLength(17);
    expect(data.lgas.every((l) => l.chairman && l.chairman.name.length > 3)).toBe(true);
  });

  it('answers Chairman queries (including ASR aliases) and never invents unverified councillors', () => {
    expect(lookupLgaLeadership('Who is the Chairman of Jos South?')).toContain('Hon. Silas Patrick Dung');
    expect(lookupLgaLeadership('Who is the chairman of Kwan Pan?')).toContain('Hon. Christopher Audu Manshep');
    expect(lookupLgaLeadership('Who is the Chairman of Jos North LGA?')).toContain('Barr. John K. Chris');
    // Unverified ward councillor names are intentionally null so the assistant declines & offers a callback.
    expect(lookupLgaLeadership('Who is the councillor for Gyel B ward in Jos South?')).toBeNull();
  });
});

describe('Smart 2023-present government project search', () => {
  it('loads all 500+ tracked Accountability Hub projects from disk', () => {
    const projects = loadTrackedProjects();
    expect(projects.length).toBeGreaterThanOrEqual(500);
  });

  it('filters by LGA (including ASR spellings), prioritises local projects, and gives every one of them', () => {
    const waterJosNorth = searchTrackedProjects('What water projects has the government done in Jos North?');
    expect(waterJosNorth).not.toBeNull();
    expect(waterJosNorth!.lga).toBe('Jos North');
    expect(waterJosNorth!.localMatches).toBeGreaterThan(0);
    expect(waterJosNorth!.top.length).toBeGreaterThanOrEqual(waterJosNorth!.localMatches);
    expect(waterJosNorth!.top[0].lgas).toContain('Jos North');

    const quaanPan = searchTrackedProjects('What projects are in Kwan Pan?');
    expect(quaanPan).not.toBeNull();
    expect(quaanPan!.lga).toBe("Qua'an Pan");
    expect(quaanPan!.summary).toContain("Qua'an Pan");

    const barkin2025 = searchTrackedProjects('Projects in Barkin Ladi in 2025');
    expect(barkin2025).not.toBeNull();
    expect(barkin2025!.lga).toBe('Barkin Ladi');
    expect(barkin2025!.year).toBe(2025);
    expect(barkin2025!.top.every((p) => p.year === 2025)).toBe(true);

    const barkinRoads = searchTrackedProjects('What road projects has Governor Mutfwang done in Barkin Ladi?');
    expect(barkinRoads).not.toBeNull();
    expect(barkinRoads!.lga).toBe('Barkin Ladi');
    expect(barkinRoads!.top.every((p) => p.sector === 'Public Works & Roads')).toBe(true);

    // Everything the government has done: the total, the three newest, and which local government.
    const overview = searchTrackedProjects("What projects has Governor Mutfwang done in Plateau State?");
    expect(overview).not.toBeNull();
    expect(overview!.totalMatches).toBeGreaterThanOrEqual(500);
    expect(overview!.summary).toMatch(/Which local government area/);
  });

  it('normalizes phone-ASR mishearings (Pigda/DG of Pidgin/Datang/Pampa) before knowledge lookup', () => {
    expect(normalizePlateauSearchQuery('Who is the DG of Pigda?')).toBe('Who is the DG of PICTDA?');
    expect(normalizePlateauSearchQuery('Who is the DG of Pidgin?')).toBe('Who is the DG of PICTDA?');
    expect(normalizePlateauSearchQuery('Who is Datang in government?')).toBe('Who is Datong in government?');
    expect(normalizePlateauSearchQuery('Projects in Pampa')).toBe("Projects in Qua'an Pan");
  });

  it('routes broad "What has Governor Mutfwang done?" queries to the 15-second guided highlight', () => {
    const res = searchTrackedProjects('What has Governor Mutfwang done?');
    expect(res).not.toBeNull();
    expect(res!.totalMatches).toBeGreaterThan(200);
    expect(res!.summary).toMatch(/Local Government Area/i);
    expect(res!.summary).toMatch(/Which local government area/);
  });

  it('normalizes phone-ASR "root project" to "road project" and ranks real roads first (live call 7 Dec 2026)', () => {
    const res = searchTrackedProjects('I want to know the root project that the governor has done in');
    expect(res).not.toBeNull();
    expect(res!.sector).toBe('Public Works & Roads');
    expect(res!.top.length).toBe(10);
    expect(res!.top.every((p) => p.sector === 'Public Works & Roads')).toBe(true);
    expect(res!.top.every((p) => /\b(road|roads|highway|bridge|asphalt|flyover|interchange|culvert|junction)\b/i.test(p.title))).toBe(true);
    expect(res!.summary).not.toMatch(/PEPSA Staff Health Check-up|Solar Grid/i);
  });

  it('does not let "administration" hijack the sector filter or let project search hijack FAQ/service questions', () => {
    const adminQuery = searchTrackedProjects('What projects has the Mutfwang administration done in Jos South?');
    expect(adminQuery).not.toBeNull();
    expect(adminQuery!.sector).toBeUndefined();
    expect(adminQuery!.totalMatches).toBeGreaterThan(20);

    expect(searchTrackedProjects('How does PLASCHEMA work?')).toBeNull();
    expect(searchTrackedProjects('Do you work on Saturdays?')).toBeNull();
    expect(searchTrackedProjects('How do I register at a hospital?')).toBeNull();
    expect(searchTrackedProjects('Where is Jos University Teaching Hospital?')).toBeNull();
    expect(searchTrackedProjects('My road is bad in Rantya')).toBeNull();
    expect(searchTrackedProjects('Our borehole is broken in Kabong')).toBeNull();
  });

  it('lists all matching Chairmen when caller asks ambiguously for Jos or Langtang Chairman', () => {
    const jos = lookupLgaLeadership('Who is the Chairman of Jos?');
    expect(jos).toContain('Jos North');
    expect(jos).toContain('Jos South');
    expect(jos).toContain('Jos East');
    expect(jos).toContain('Silas Patrick Dung');

    const langtang = lookupLgaLeadership('Who is the Chairman of Langtang?');
    expect(langtang).toContain('Langtang North');
    expect(langtang).toContain('Langtang South');
  });

  it('returns full project metadata (% completion, agency, contract sum, RAAMP bundle note) for specific project follow-ups (live call 7 Dec 2026)', () => {
    const chibi = searchTrackedProjects('What is the contract sum and percentage completion of Da Chibi Rwang Street?');
    expect(chibi).not.toBeNull();
    expect(chibi!.top[0].title).toMatch(/Da Chibi Rwang Street/i);
    expect(chibi!.summary).toContain('0%');
    expect(chibi!.summary).toContain('₦1.25 billion');
    expect(chibi!.summary).toContain('Plateau State Roads Maintenance Agency');
    expect(chibi!.summary).toContain('2.205 km');

    const kwatas = searchTrackedProjects('What is the value of the Bod Washen Mabong Kwatas Road project?');
    expect(kwatas).not.toBeNull();
    expect(kwatas!.top[0].title).toMatch(/Kwatas/i);
    // "(0%)" is a box nobody filled in (308 of the 380 completed projects carry it), so it is not told; a real percentage is.
    expect(kwatas!.summary).not.toContain('(0%)');
    expect(kwatas!.summary).toContain('(72%)');
    expect(kwatas!.summary).toContain('Rural Access and Agricultural Marketing Project');
    expect(kwatas!.summary).toContain('₦5.54 billion');
    expect(kwatas!.summary).toContain('PL-2023-022');
  });

  it('answers Plateau State MDA leadership, location, and citizen service queries deterministically without hijacking unrelated topics', () => {
    const mdas = loadPlateauMdas();
    expect(mdas.length).toBeGreaterThanOrEqual(55);

    const moh = searchPlateauMda('Who is the Commissioner for Health?');
    expect(moh).not.toBeNull();
    expect(moh!.mda.acronym).toBe('MOH');
    expect(moh!.summary).toContain("Dr. Nicholas Ba'amlong");

    const ssg = searchPlateauMda('Who is the SSG?');
    expect(ssg).not.toBeNull();
    expect(ssg!.mda.acronym).toBe('OSGS');
    expect(ssg!.summary).toContain('Samuel Nanchang Jatau');

    const plaschema = searchPlateauMda('How does PLASCHEMA work?');
    expect(plaschema).not.toBeNull();
    expect(plaschema!.mda.acronym).toBe('PLASCHEMA');
    expect(plaschema!.summary).toContain('₦12,000/year');
    expect(plaschema!.summary).toContain('+2347007528328');
    expect(plaschema!.summary).toContain('info@plaschema.pl.gov.ng');

    const pictda = searchPlateauMda('Where is PICTDA located?');
    expect(pictda).not.toBeNull();
    expect(pictda!.mda.acronym).toBe('PICTDA');
    expect(pictda!.summary).toContain('Little Rayfield');
    expect(pictda!.summary).toContain('Dominic Datong Gwaman');

    // Never hijack December events, House of Assembly, or citizen defect reports
    expect(searchPlateauMda('What events are happening in December Tourism Month?')).toBeNull();
    expect(searchPlateauMda('Who is the Speaker of the Plateau State House of Assembly?')).toBeNull();
    expect(searchPlateauMda('My road is bad in Rantya')).toBeNull();
  });

  it('matches overlapping in-flight prefetch queries so slow vector searches are reused rather than duplicated', () => {
    expect(prefetchMatchesToolQuery('What events are happening in December in Plateau State?', 'December events Plateau State')).toBe(true);
    expect(prefetchMatchesToolQuery('How do I get a building permit in Jos?', 'building permit JMDB Jos')).toBe(true);
    expect(prefetchMatchesToolQuery('Who is the Commissioner for Health?', 'December Tourism Month events')).toBe(false);
  });

  it('answers serving commissioners and female commissioners directory queries from verified MDA profiles (live call 62a77c22)', () => {
    const allComms = searchPlateauMda('Give me 10 names of serving commissioners and their ministries in Plateau State');
    expect(allComms).not.toBeNull();
    expect(allComms!.mda.acronym).toBe('EXCO');
    expect(allComms!.mda.leadership.length).toBeGreaterThanOrEqual(18);
    expect(allComms!.summary).toContain('Joyce Lohya Ramnap');
    expect(allComms!.summary).toContain('Nicholas Ba\'amlong');

    const femaleComms = searchPlateauMda('Tell me five names of female political appointees and the ministries they occupy');
    expect(femaleComms).not.toBeNull();
    expect(femaleComms!.mda.leadership.length).toBeGreaterThanOrEqual(5);
    expect(femaleComms!.summary).toContain('Joyce Lohya Ramnap');
    expect(femaleComms!.summary).toContain('Grace Dongkum Shwarta');
    expect(femaleComms!.summary).toContain('Gloria Samuel Karuri');
    expect(femaleComms!.summary).toContain('Kachollom Pyam Gang');
    expect(femaleComms!.summary).toContain('Caroline Panglang Dafur');
  });

  it('loads all 58 MDA profiles (incl. hyphenated SDGs-PSU) and counts each commissioner once', () => {
    const mdas = loadPlateauMdas();
    expect(mdas).toHaveLength(58);
    expect(mdas.map((m) => m.acronym)).toEqual(expect.arrayContaining(['SDGs-PSU', 'MTC&H']));
    expect(searchPlateauMda('Who heads the Plateau SDGs Unit?')?.mda.acronym).toBe('SDGs-PSU');

    const all = searchPlateauMda('Who are the serving commissioners and their ministries?')!;
    const people = all.mda.leadership.map((l) => l.slice(l.indexOf(':') + 1).trim());
    expect(new Set(people).size).toBe(people.length);
    expect(all.mda.leadership.filter((l) => l.includes('Joyce Lohya Ramnap'))).toHaveLength(1);
    expect(all.mda.leadership).toHaveLength(20);

    const female = searchPlateauMda('Who are the female commissioners?')!;
    expect(female.mda.leadership).toHaveLength(5);
    expect(female.summary).toContain('has 5 verified female serving Commissioners');
  });

  it('normalizes phone-ASR "Anamo/Anamu" to Namu and "Governor Langtang/Bokkno Lalong" to Governor Lalong (live calls 5ae950ef & 0d2a1271)', () => {
    expect(normalizePlateauSearchQuery('Anamo Community project governor Mutfwang')).toBe('Namu Community project governor Mutfwang');
    expect(normalizePlateauSearchQuery('projects in Anamu community')).toBe('projects in Namu community');
    expect(normalizePlateauSearchQuery('Which are the projects that were started by Governor Langtang?')).toBe(
      'Which are the projects that were started by Governor Lalong?',
    );
    expect(normalizePlateauSearchQuery('projects started by Bokkno Lalong')).toBe('projects started by Governor Lalong');

    const namuProjects = searchTrackedProjects('projects in Anamu community');
    expect(namuProjects).not.toBeNull();
    expect(namuProjects!.summary).toMatch(/Namu/i);
  });
  it('answers a Jos South water question with water projects, not transformers or electricity (live call, 11 Dec 2026)', () => {
    const r = searchTrackedProjects('Do you know the water project in Jos South under this administration of Caleb Mutfwang?')!;
    expect(r).not.toBeNull();
    // The one in Jos South alone, and the five it shares with other local governments, all named.
    expect(r.totalMatches).toBeGreaterThanOrEqual(3);
    expect(r.summary.split('Also covering Jos South: ')[1].split('; ')).toHaveLength(r.totalMatches - r.top.length);
    expect(r.summary).not.toMatch(/toilet|transformer/i);
    for (const p of r.top) {
      expect(p.title).toMatch(/water|borehole|pipeline|wash/i);
      expect(p.title).not.toMatch(/transformer|electricity/i);
    }
    const kwang = loadTrackedProjects().find((p) => p.code === 'PL-2025-044')!;
    expect(kwang.sector).toBe('Energy');
    expect(searchTrackedProjects('electricity projects in Jos South')!.top.map((p) => p.code)).toContain('PL-2025-044');
  });
});

describe('Market questions name the market the state built', () => {
  // 11 Dec 2026: "What about the Kugiya market in Bukuru?" found no project: "market"
  // was no project word, and once it was, it narrowed the search to the Economic
  // sector, where none of the market builds are filed.
  it.each([
    ['What about the Kugiya market in Bukuru?', 'PL-2025-056'],
    ['Kugiya market', 'PL-2025-056'],
    ['Tell me about Terminus market', 'PL-2025-012'],
    ['What did government do at Kabong satellite market?', 'PL-2026-093'],
    ['Mangu market', 'PL-2026-039'],
    ['Jengre market', 'PL-2026-038'],
    ['Shendam market', 'PL-2026-037'],
  ])('%s → %s first', (q, code) => {
    expect(searchTrackedProjects(q)!.top[0].code).toBe(code);
  });

  it.each([
    'What is the price of maize in Bukuru market?',
    'Is Terminus market open on Sunday?',
    'When is Mangu market day?',
    'I want to buy shop in Kugiya market',
    'Jos Main Market Authority phone number',
    'Where is Kugiya market?',
    'Who is the chairman of Jos Main Market Authority?',
    'Which market sells cheap rice?',
    'The market in my area is dirty',
  ])('%s is not a project question', (q) => {
    expect(searchTrackedProjects(q)).toBeNull();
  });
});

describe('Several local governments named in one question', () => {
  // 22 and 23 Dec 2026: "projects in Bokkos, Namu ward and Qua'an Pan" searched one of them, and nothing said the other was left out.
  it.each([
    ["Which projects are there in Bokkos and Qua'an Pan?", ['Bokkos', "Qua'an Pan"]],
    ['road projects in Mangu, Jos East and Riyom', ['Mangu', 'Jos East', 'Riyom']],
    ['projects in Jos North and Jos South', ['Jos North', 'Jos South']],
    ['road projects in Wase, Kanam and Langtang', ['Wase', 'Kanam', 'Langtang North and Langtang South']],
    ['projects in Jos South, East and North', ['Jos South', 'Jos East', 'Jos North']],
    ['ongoing projects in Jos North and South', ['Jos North', 'Jos South']],
  ])('%s answers each', (q, lgas) => {
    const r = searchTrackedProjects(q)!;
    for (const lga of lgas) {
      expect(r.summary).toMatch(new RegExp(`Found \\d+ tracked[^\\n]*in ${lga} LGA`));
      expect(r.top.some((p) => p.lgas.some((l) => lga.includes(l)))).toBe(true);
    }
  });
  it('all of it fits what the phone line passes on (12,000 characters), so the last one named is not cut off', () => {
    for (const q of ['projects in Jos North and Jos South', 'projects in Jos North, Jos South and Mangu', 'projects in Jos North, Jos South, Mangu, Bokkos and Pankshin']) {
      expect(searchTrackedProjects(q)!.summary.length).toBeLessThan(10_500);
    }
  });
  it('none is read twice', () => {
    expect(searchTrackedProjects('projects in Jos South, East and North')!.summary.match(/Found \d+ tracked/g)).toHaveLength(3);
  });
  it('the kind asked for is kept for each, and a ward stays with its own local government', () => {
    expect(searchTrackedProjects('road projects in Mangu, Jos East and Riyom')!.top.every((p) => p.sector === 'Public Works & Roads')).toBe(true);
    const r = searchTrackedProjects("projects in Bokkos, Namu ward and Qua'an Pan")!;
    expect(r.summary).toMatch(/in Bokkos LGA/);
    expect(r.summary).toMatch(/in Namu, Qua'an Pan LGA/);
  });
  // 24 Dec 2026: "projects in Langtang North" was taken as its town, Langtang, and left out its two roads.
  it('each of the 17 asked for alone, and beside any other, is answered whole, with every project of its own (more than 15 are summed up)', () => {
    const lgas = loadPlateauLocations().lgas.map((l) => l.name);
    for (const a of lgas) {
      const r = searchTrackedProjects(`Which projects are in ${a}?`)!;
      expect(r.summary).toMatch(new RegExp(`^Found \\d+ tracked government projects in ${a} LGA`));
      const own = Number(/^Found (\d+)/.exec(r.summary)![1]) > 15 ? [] : loadTrackedProjects().filter((p) => p.lgas.length === 1 && p.lgas[0] === a);
      for (const p of own) {
        expect(r.summary).toContain(p.title.replace(/\s+/g, ' ').trim().slice(0, 30));
      }
      for (const b of lgas.filter((x) => x !== a)) {
        const both = searchTrackedProjects(`projects in ${a} and ${b}`)!.summary;
        expect(both).toContain(`in ${a} LGA`);
        expect(both).toContain(`in ${b} LGA`);
      }
    }
  });
  it('newest first for each of the 17: a word of the area\'s own name is not a project asked for by name', () => {
    for (const { name } of loadPlateauLocations().lgas) {
      const own = searchTrackedProjects(`Which projects are in ${name}?`)!.top.filter((p) => !p.isStatewide && p.lgas.length <= 4).map((p) => p.year ?? 0);
      expect({ name, years: own }).toEqual({ name, years: [...own].sort((a, b) => b - a) });
    }
  });
  it('the town is still found when it is the town that is said', () => {
    expect(resolvePlateauLocation('I am calling about Langtang North')).toMatchObject({ kind: 'lga_only', lga: 'Langtang North' });
    expect(resolvePlateauLocation('I am calling about Langtang Town, Langtang North')).toMatchObject({ kind: 'unique', match: { lga: 'Langtang North', ward: 'Keller' } });
  });
  it('one with nothing of that kind is said, not left out', () => {
    const r = searchTrackedProjects('water projects of 2026 in Jos East and Mangu')!;
    expect(r.summary).toMatch(/list no such project in Jos East LGA/);
    expect(r.summary).toMatch(/in Mangu LGA/);
  });
  it('a road between two of them is one road, and one local government is searched as before', () => {
    expect(searchTrackedProjects('the road from Mangu to Bokkos')!.summary.match(/Found \d+ tracked/g)).toHaveLength(1);
    expect(searchTrackedProjects('projects in Mangu')!.summary.match(/Found \d+ tracked/g)).toHaveLength(1);
  });
});

describe('"Interventions" asks for projects when it says of what kind', () => {
  // 22 Dec 2026: "What interventions have been completed in agriculture?" was told there was no information.
  it('finds the agriculture projects', () => {
    const r = searchTrackedProjects('What interventions have been completed in the area of agriculture?')!;
    expect(r.top.length).toBeGreaterThan(0);
    expect(r.top.every((p) => p.sector === 'Agriculture' && /completed/i.test(p.status))).toBe(true);
  });
  it('leaves what the project records do not cover to the documents', () => {
    expect(searchTrackedProjects('civil service reform interventions by the state government')).toBeNull();
  });
});
