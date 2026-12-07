import {
  loadPlateauLgaLeadership,
  loadPlateauLocations,
  lookupLgaLeadership,
  normalizePlateauSearchQuery,
  resolvePlateauLocation,
} from '../src/agent-tools/plateau-locations';
import { loadTrackedProjects, searchTrackedProjects } from '../src/agent-tools/project-search';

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

  it('filters by LGA (including ASR spellings), prioritises local projects, and returns concise top-3 summary', () => {
    const waterJosNorth = searchTrackedProjects('What water projects has the government done in Jos North?');
    expect(waterJosNorth).not.toBeNull();
    expect(waterJosNorth!.lga).toBe('Jos North');
    expect(waterJosNorth!.localMatches).toBeGreaterThan(0);
    expect(waterJosNorth!.top.length).toBeLessThanOrEqual(3);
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

    // Broad overview query returns a crisp 15-second highlight + guided LGA/sector menu.
    const overview = searchTrackedProjects("What projects has Governor Mutfwang done in Plateau State?");
    expect(overview).not.toBeNull();
    expect(overview!.totalMatches).toBeGreaterThanOrEqual(500);
    expect(overview!.summary).toContain('Would you like to hear projects in a specific Local Government Area, or by sector');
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
    expect(res!.summary).toMatch(/roads, health, water, education, or agriculture/i);
  });

  it('normalizes phone-ASR "root project" to "road project" and ranks real roads first (live call 7 Dec 2026)', () => {
    const res = searchTrackedProjects('I want to know the root project that the governor has done in');
    expect(res).not.toBeNull();
    expect(res!.sector).toBe('Public Works & Roads');
    expect(res!.top.length).toBe(3);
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
});
