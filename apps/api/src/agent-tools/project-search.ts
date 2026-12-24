import * as fs from 'fs';
import * as path from 'path';
import { ASKS_TEACHERS_RE, recordedTotal } from './recorded-totals';
import { MAIN_ONES, PROJECTS_FIRST } from './full-answers';
import { loadPlateauLocations, normalizePlace, normalizePlateauSearchQuery, resolvePlateauLocation, splitByLga } from './plateau-locations';

export interface TrackedProject {
  code: string;
  year: number | null;
  title: string;
  sector: string;
  lgas: string[];
  isStatewide: boolean;
  ward: string;
  agency: string;
  status: string;
  contractSum?: string;
  details: string;
}

const SECTOR_FILES: Array<{ file: string; sector: string; keywords: RegExp }> = [
  { file: '01-Projects-public-works-development.md', sector: 'Public Works & Roads', keywords: /\b(road|roads|bridge|bridges|highway|asphalt|pothole|public works|infrastructure|construction)\b/i },
  { file: '02-Projects-administration.md', sector: 'Administration', keywords: /\b(secretariat|civil service|governance|palace|government house|administrative block)\b/i },
  { file: '03-Projects-health.md', sector: 'Health', keywords: /\b(health|hospital|clinic|phc|medical|plaschema|diagnostic|ambulance)\b/i },
  { file: '04-Projects-economic.md', sector: 'Economic', keywords: /\b(economic|market|commerce|trade|tourism|business|investment|revenue)\b/i },
  { file: '05-Projects-education.md', sector: 'Education', keywords: /\b(education|school|schools|classroom|university|polytechnic|college|bursary|psubeb|student)\b/i },
  { file: '06-Projects-general-programs.md', sector: 'General Programs', keywords: /\b(general program|empowerment|youth|women)\b/i },
  { file: '07-Projects-social-development.md', sector: 'Social Development', keywords: /\b(social|welfare|vulnerable|humanitarian|idp|relief)\b/i },
  { file: '08-Projects-water.md', sector: 'Water', keywords: /\b(water|borehole|boreholes|wash|sanitation|dam|treatment plant|toilet)\b/i },
  { file: '09-Projects-agriculture.md', sector: 'Agriculture', keywords: /\b(agriculture|farm|farmer|fertilizer|tractor|livestock|crop|astc)\b/i },
  { file: '10-Projects-environment.md', sector: 'Environment', keywords: /\b(environment|tree|waste|erosion|acress?al|wildlife|mining|climate)\b/i },
  { file: '11-Projects-energy.md', sector: 'Energy', keywords: /\b(energy|solar|electricity|power|transformer|mini-?grid|electrification|street\s*light)\b/i },
  { file: '12-Projects-sports.md', sector: 'Sports', keywords: /\b(sport|sports|stadium|football|pitch)\b/i },
  { file: '13-Projects-law-and-justice.md', sector: 'Law & Justice', keywords: /\b(law|justice|court|judicial|judiciary|legal|magistrate)\b/i },
  { file: '14-Projects-transport.md', sector: 'Transport', keywords: /\b(transport|bus|buses|metro|train|rail|airport|flight|riders)\b/i },
  { file: '15-Projects-ict.md', sector: 'ICT', keywords: /\b(ict|technology|digital|internet|fiber|fibre|pictda|innovation)\b/i },
];

function findHubDir(): string | null {
  const candidates = [
    path.resolve(process.cwd(), 'data/mda-knowledge/accountability-hub'),
    path.resolve(process.cwd(), '../../data/mda-knowledge/accountability-hub'),
    path.resolve(__dirname, '../../../../data/mda-knowledge/accountability-hub'),
    path.resolve(__dirname, '../../../../../data/mda-knowledge/accountability-hub'),
  ];
  return candidates.find((p) => fs.existsSync(p)) ?? null;
}

function parseMarkdownProjects(md: string, sector: string): TrackedProject[] {
  const out: TrackedProject[] = [];
  const blocks = md.split(/\n###\s+/).slice(1);
  for (const block of blocks) {
    const lines = block.split('\n').map((l) => l.trim()).filter(Boolean);
    const title = lines[0]?.trim();
    if (!title) continue;
    const metaLine = lines.find((l) => l.startsWith('- Code:')) ?? '';
    const detailsLine = lines.find((l) => l.startsWith('- Details:')) ?? '';
    const code = /Code:\s*([^|]+)/i.exec(metaLine)?.[1]?.trim() ?? '';
    const yearMatch = /\b(202[3-9])\b/.exec(code) ?? /\b(202[3-9])\b/.exec(detailsLine);
    const year = yearMatch ? Number(yearMatch[1]) : null;
    const lgaRaw = /LGA:\s*([^|]+)/i.exec(metaLine)?.[1]?.trim() ?? '';
    const lgas = lgaRaw
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
    const isStatewide = lgas.length >= 10 || /statewide|all 17/i.test(lgaRaw);
    const ward = /Ward:\s*([^|]+)/i.exec(metaLine)?.[1]?.trim() ?? '';
    const agency = /Agency:\s*([^|]+)/i.exec(metaLine)?.[1]?.trim() ?? '';
    // "(0%)" stands beside 308 of the 380 completed projects: a box nobody filled in. Told, it made a caller doubt a finished school.
    const status = (/Status:\s*([^|]+)/i.exec(metaLine)?.[1]?.trim() ?? '').replace(/\s*\(0%\)/, '');
    const contractSum = /Contract Sum:\s*([^|]+)/i.exec(metaLine)?.[1]?.trim();
    const details = detailsLine.replace(/^- Details:\s*/i, '').trim();
    out.push({ code, year, title, sector, lgas, isStatewide, ward, agency, status, contractSum, details });
  }
  return out;
}

const ROAD_TITLE_RE = /\b(roads?|highway|bridge|asphalt|flyover|interchange|culvert|junction|bypass|expressway|corridor)\b/i;
/**
 * What a contract is worth, in naira, from "₦5.54 billion". One not listed counts as an ordinary ₦10 million, so a
 * hospital's records system is told before the repair of a fence for ₦16,500.
 */
function contractValue(p: TrackedProject): number {
  const m = /([\d,.]+)\s*(trillion|billion|million|thousand)?/i.exec(p.contractSum ?? '');
  const unit = { trillion: 1e12, billion: 1e9, million: 1e6, thousand: 1e3 }[(m?.[2] ?? '').toLowerCase()] ?? 1;
  return m ? Number(m[1].replace(/,/g, '')) * unit || 0 : 1e7;
}

/** Every match is described up to this many; above it the main ones are, and the others named. */
const ALL_DESCRIBED = 15;
const OTHERS_NAMED = 40;
const WATER_TITLE_RE = /\b(water|borehole|boreholes|hand\s*pumps?|pipe|pipes|pipeline|dam|dams|tank|reservoir|well|wells|wash|treatment)\b/i;
const ENERGY_TITLE_RE = /\b(electricity|electrification|electric|transformers?|power\s+supply|energy|solar|street\s*lights?|mini-?grid)\b/i;

let cachedProjects: TrackedProject[] | null = null;
export function loadTrackedProjects(): TrackedProject[] {
  if (!cachedProjects) {
    const dir = findHubDir();
    if (!dir) {
      cachedProjects = [];
      return cachedProjects;
    }
    const all: TrackedProject[] = [];
    for (const s of SECTOR_FILES) {
      const full = path.join(dir, s.file);
      if (!fs.existsSync(full)) continue;
      all.push(...parseMarkdownProjects(fs.readFileSync(full, 'utf8'), s.sector));
    }
    // The Ministry of Water Resources (and Energy) files its electricity works
    // under Water: a caller asking for water projects was read transformers and
    // an electricity extension first (recorded live call, 11 Dec 2026). A project
    // whose title is about power and not about water is an Energy project.
    for (const p of all) {
      if (p.sector === 'Water' && ENERGY_TITLE_RE.test(p.title) && !WATER_TITLE_RE.test(p.title)) p.sector = 'Energy';
    }
    cachedProjects = all;
  }
  return cachedProjects;
}

/**
 * The agency a question asks about, as projects file it ("Ministry of Works" is Ministry of Works and Transport), and the
 * question without its name, whose words must not pick a sector or a title. 22 Dec 2026: "projects by Ministry of Works" found
 * the Ministry of Justice's new office, and the caller was told there was no information; the records list 40.
 */
const AGENCY_SHORT_NAMES: Record<string, string> = {
  RAAMP: 'Rural Access and Agricultural Marketing Project',
  PLARAMA: 'Plateau State Roads Maintenance Agency',
  JMDB: 'Jos Metropolitan Development Board',
  PICTDA: 'Plateau Information Communication and Technology Development Agency',
  PEPSA: 'Plateau Environmental Protection and Sanitation Agency',
};
const AGENCY_ITSELF_RE = /\b(who\s+(?:is|heads?|runs?|leads?)|commissioner|general\s+manager|director|permanent\s+secretary|head\s+of|where\s+is|office|address)\b/i;
function namedAgency(q: string): { agency: string; rest: string } | null {
  let best: { agency: string; name: RegExp; length: number } | null = null;
  const consider = (agency: string, pattern: string, length: number) => {
    const name = new RegExp(`\\b(?:the\\s+)?${pattern}\\b`, 'i');
    if (length > (best?.length ?? 0) && name.test(q)) best = { agency, name, length };
  };
  for (const [short, agency] of Object.entries(AGENCY_SHORT_NAMES)) consider(agency, short, short.length);
  for (const agency of new Set(loadTrackedProjects().map((p) => p.agency))) {
    if (!agency) continue;
    const esc = (t: string) => t.trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/['’]/g, "['’]?").replace(/\s+/g, '\\s+');
    const ministry = /^(Ministry of )([^,]+?)(?:(?:,| and ).*)?$/.exec(agency);
    if (ministry) {
      // "Ministry of Works", with or without the rest of its name.
      const all = agency.slice(ministry[1].length + ministry[2].length);
      consider(agency, `ministry\\s+(?:of|for)\\s+${esc(ministry[2])}(?:${esc(all)})?`, `${ministry[1]}${ministry[2]}`.length + (ministry[2] === agency.slice(12) ? 1 : 0));
      continue;
    }
    const core = agency.replace(/\s*\([^)]*\)/g, '').replace(/^Plateau(?: State)?\s+/, '');
    if (core.split(/\s+/).length < 2) continue;
    consider(agency, `(?:plateau\\s+(?:state\\s+)?)?${esc(core).replace(/^Roads/, 'Roads?').replace(/^Rural\\s\+Access.*$/, `Rural\\s+Access(?:${esc(core).slice('Rural\\s+Access'.length)})?`)}`, core.length);
  }
  if (!best) return null;
  const { agency, name } = best as { agency: string; name: RegExp };
  return { agency, rest: q.replace(name, ' ').replace(/\s+/g, ' ').trim() };
}

/** Words that ask about government building or spending, whatever else is said. */
const PROJECT_WORD_RE =
  /\b(projects?|public works|road works?|water schemes?|achievements?|done in|built|construct\w*|rehabilitat\w*|renovat\w*|refurbish\w*|upgrad\w*|contracts?|completion|percentage|accountability|electrification)\b/i;
/** "What interventions have been completed in agriculture?" is about projects; of the civil service, or of nothing named, it may be a policy. */
const asksInterventions = (q: string) => /\binterventions?\b/i.test(q) && SECTOR_FILES.some((s) => s.sector !== 'Administration' && s.keywords.test(q));
/**
 * A place people use, named without any of those words, is usually about using
 * it: "free medical care at the hospital", "school resumption date". Those go to
 * the FAQ and the documents first, and to the projects only if nothing else
 * answers and a place is named (`lastResort`).
 */
const FACILITY_RE = /\b(schools?|classrooms?|hospitals?|phcs?)\b/i;
const WORKS_NOUN_RE = /\b(roads?|streets?|bridges?|boreholes?|solar|transformers?|fertilizers?|tractors?|raamp|rural\s+access)\b/i;
const ROAD_USE_RE = /\broad\s+(?:tax|worthiness|safety|licen[cs]e|users?)\b|\b(?:road|vehicle)\s+(?:permit|papers)\b/i;
const BOTH_LANGTANGS_RE = /\blangtang\b(?![\s-]+(?:north|south))/i;

const GOVERNOR_DID_RE =
  /\bwhat\s+(?:has|have|did)\s+(?:the\s+)?(?:(?:governor|gov\.?)\s+)?(?:caleb\s+)?(?:manasseh\s+)?(?:mutfwang|governor|plateau\s+state\s+government|state\s+government|government|administration)\s+(?:done|achieved|accomplished|delivered|built)\b/i;

const PROJECT_QUERY_RE =
  /\b(project|projects|public works|road works?|road|roads|street|bridge|borehole|water scheme|school|classroom|hospital|phc|solar|transformer|electrification|fertilizer|tractor|achievement|achievements|done in|built in|constructed|rehabilitat|contract|completion|percentage|accountability)\b|\bwhat\s+(?:has|have|did)\s+(?:the\s+)?(?:(?:governor|gov\.?)\s+)?(?:caleb\s+)?(?:manasseh\s+)?(?:mutfwang|governor|plateau\s+state\s+government|state\s+government|government|administration)\s+(?:done|achieved|accomplished|delivered|built)\b/i;

// "What about the Kugiya market in Bukuru?" names a market the state built, but
// "market" alone is no project word: prices, trading and opening times are not
// project questions. A market question is a project question only when it names
// a market that a tracked project's title or site is about.
const MARKET_RE = /\bmarkets?\b/i;
const MARKET_TITLE_RE = /\b(markets?|agro-?logistics?)\b/i;
const MARKET_TRADE_RE =
  /\b(price|prices|sell|sells|selling|sold|buy|buying|cost|how\s+much|open|opens|opening|close|closes|closing|market\s+days?|what\s+time|trader\s+registration|levy|levies|tax|ticket|shop\s+rent|rent)\b/i;
const MARKET_GENERIC_WORDS = new Set(['market', 'markets', 'main', 'satellite', 'about', 'what', 'tell', 'there', 'that', 'this', 'with', 'state', 'plateau', 'new', 'the', 'and']);
let marketNames: Set<string> | null = null;
function namedTrackedMarket(q: string): boolean {
  if (!MARKET_RE.test(q) || MARKET_TRADE_RE.test(q)) return false;
  if (!marketNames) {
    marketNames = new Set();
    for (const p of loadTrackedProjects()) {
      for (const text of [p.title, p.ward]) {
        if (!MARKET_RE.test(text)) continue;
        for (const w of text.toLowerCase().replace(/[^a-z0-9\s]+/g, ' ').split(/\s+/)) {
          if (w.length >= 4 && !MARKET_GENERIC_WORDS.has(w)) marketNames.add(w);
        }
      }
    }
  }
  return q
    .toLowerCase()
    .replace(/[^a-z0-9\s]+/g, ' ')
    .split(/\s+/)
    .some((w) => w.length >= 4 && !MARKET_GENERIC_WORDS.has(w) && marketNames!.has(w));
}

/** Service/FAQ questions and citizen defect reports should NOT be hijacked by tracked project search unless the caller explicitly asks for projects/contracts. */
const NON_PROJECT_SERVICE_RE =
  /\b(how do i|how does|how can i|how to (?:register|enrol|enroll|apply|pay|renew|get|contact)|opening hours|working hours|office hours|work on saturdays?|phone number|hotline|contact number|email|website|where is|fee|fees|cost to|is bad|are bad|is broken|are broken|is spoilt|is damaged|not working|burst pipe|no water|collapsed|report a|complain)\b/i;

/**
 * State-wide totals the records state themselves, for a question that asks for one. 23 Dec 2026: "how many kilometres of
 * road?" was answered "I don't have that information", while the Ministry of Works' own entry gives the lengths, under a
 * title ("35 ongoing projects with 3 substantially completed…") that no question matches. Read from the records, never copied here.
 */
const ASKS_LENGTH_RE = /\b(km|kms|kilomet(?:er|re)s?|total\s+length|how\s+long)\b/i;
const ASKS_COUNT_RE = /\b(how\s+many|number\s+of|total|count)\b/i;
function recordedTotals(q: string): string {
  let totals = '';
  if (ASKS_LENGTH_RE.test(q) && /\b(roads?|highways?|construction)\b/i.test(q)) {
    const p = loadTrackedProjects().find((x) => /total length of roads/i.test(x.details));
    const [report, done] = p?.details.split(/\s*Delivered:\s*/) ?? [];
    if (p) totals += `State-wide road totals, as the ${p.agency} recorded them (the date of its report is not given): ${report}${done ? ` Delivered: ${done}` : ''} `;
  }
  // "How many teachers for secondary schools" is about teachers alone.
  const asksTeachers = ASKS_TEACHERS_RE.test(q);
  const asksSchools = /\bclassrooms?\b|\bschools?\b[^.?!]*\b(?:built|build|construct\w*|renovat\w*|rehabilitat\w*|new|completed)\b|\b(?:built|build|construct\w*|renovat\w*|rehabilitat\w*|new|completed)\b[^.?!]*\bschools?\b/i.test(q);
  // "What has been done in secondary school education?" is asked of both.
  const both = /\b(done|achiev\w*|accomplish\w*)\b/i.test(q) && /\bsecondary (?:school )?education\b|\bsecondary schools?\b/i.test(q);
  if (both || (ASKS_COUNT_RE.test(q) && /\b(schools?|classrooms?)\b/i.test(q) && (asksSchools || !asksTeachers))) totals += `${recordedTotal('schools')} `;
  if (both || asksTeachers) totals += `${recordedTotal('teachers')} `;
  return totals;
}

export interface ProjectSearchResult {
  totalMatches: number;
  localMatches: number;
  lga?: string;
  ward?: string;
  sector?: string;
  year?: number;
  top: TrackedProject[];
  summary: string;
}

/**
 * Smart structured search over Plateau State's 545+ tracked government projects
 * (2023 to date). Prioritises exact community/ward & single-LGA projects over
 * 17-LGA statewide entries, and formats a crisp top-3 spoken summary.
 */
export function searchTrackedProjects(
  query: string,
  opts: { callerLga?: string | null; callerWard?: string | null; limit?: number; othersNamed?: number; anyAgency?: boolean; lastResort?: boolean } = {},
): ProjectSearchResult | null {
  const whole = normalizePlateauSearchQuery(query);
  // Several local governments named: each is answered (22 Dec 2026: only one was, and nothing said the others were left out).
  const each = splitByLga(whole);
  if (each.length) {
    const found = each.map((x) => searchTrackedProjects(x.query, { ...opts, limit: Math.max(PROJECTS_FIRST, Math.floor(ALL_DESCRIBED / each.length)), othersNamed: Math.floor(OTHERS_NAMED / each.length) }));
    const hits = found.filter((r): r is ProjectSearchResult => !!r);
    if (!hits.length) return null;
    return {
      totalMatches: hits.reduce((n, r) => n + r.totalMatches, 0),
      localMatches: hits.reduce((n, r) => n + r.localMatches, 0),
      lga: each.map((x) => x.lga).join(', '),
      sector: hits[0].sector,
      year: hits[0].year,
      top: hits.flatMap((r) => r.top),
      summary: found.map((r, i) => r?.summary ?? `The records list no such project in ${each[i].lga} LGA.`).join('\n\n'),
    };
  }
  // RAAMP is itself a project, so its name alone asks about one.
  if (!whole || !(PROJECT_QUERY_RE.test(whole) || ASKS_TEACHERS_RE.test(whole) || /\bRAAMP\b|\brural\s+access\b/i.test(whole) || namedTrackedMarket(whole) || PROJECT_WORD_RE.test(whole) || FACILITY_RE.test(whole) || asksInterventions(whole))) return null;
  const named = opts.anyAgency ? null : namedAgency(whole);
  // Who runs an agency, or where it is: the directory of offices answers that.
  if (named && AGENCY_ITSELF_RE.test(whole) && !/\b(projects?|contracts?)\b/i.test(whole)) return null;
  const q = opts.anyAgency ? namedAgency(whole)?.rest ?? whole : named?.rest ?? whole;
  if (NON_PROJECT_SERVICE_RE.test(q) && !/\b(project|projects|contract|accountability)\b/i.test(q)) return null;

  const asksForProjects = PROJECT_WORD_RE.test(whole) || GOVERNOR_DID_RE.test(whole);
  if (ROAD_USE_RE.test(q) && !asksForProjects) return null;
  const facilityOnly = FACILITY_RE.test(q) && !ASKS_TEACHERS_RE.test(whole) && !WORKS_NOUN_RE.test(q) && !asksForProjects && !named && !namedTrackedMarket(whole);
  if (facilityOnly && !opts.lastResort) return null;

  const projects = loadTrackedProjects();
  if (!projects.length) return null;

  const resolved = resolvePlateauLocation(q, opts.callerLga);
  const locData = loadPlateauLocations();
  // "Langtang" alone is two local governments: both are searched, and named, rather than one picked.
  const bothLangtangs = BOTH_LANGTANGS_RE.test(q) && !/\blangtang[\s-]+(?:north|south)\b/i.test(q);
  const explicitLga = bothLangtangs ? null :
    resolved.kind === 'unique'
      ? resolved.match.lga
      : resolved.kind === 'lga_only'
        ? resolved.lga
        : null;
  const asksMyArea = /\b(my area|my lga|my ward|my community|our area|our lga|here)\b/i.test(q);
  const targetLga = bothLangtangs ? 'Langtang North and Langtang South' : explicitLga ?? (asksMyArea ? opts.callerLga ?? null : null);
  const targetWard =
    bothLangtangs
      ? null
      : resolved.kind === 'unique'
      ? resolved.match.ward
      : asksMyArea
        ? opts.callerWard ?? null
        : null;
  const targetCommunity = !bothLangtangs && resolved.kind === 'unique' ? resolved.match.community : undefined;

  // A named market (Kugiya, Terminus, Kabong Satellite) was built under Public
  // Works, General Programs or Agriculture: "market" must not narrow the search
  // to the Economic sector, which would drop every one of them.
  const asksForMarket = namedTrackedMarket(q);
  const sectorQ = asksForMarket ? q.replace(/\bmarkets?\b/gi, ' ') : q;
  const matchedSectors = SECTOR_FILES.filter((s) => s.keywords.test(sectorQ)).map((s) => s.sector);
  // One year named is that year. Several, or an open span, is every year: "from 2023 to present" gave 2023 alone, and a
  // caller was told that was all there was (24 Dec 2026).
  const yearsNamed = new Set(q.match(/\b202[3-6]\b/g) ?? []);
  const openSpan =
    /\b(?:since|from|exclud\w+|except|after|before)\s+202[3-6]\b|\b202[3-6]\s*(?:-|–|—|to|till|until|through)\s*(?:the\s+)?(?:present|date|now|today|current)\b|\b202[3-6]\s+(?:onwards?|upwards?)\b/i.test(q);
  const targetYear = yearsNamed.size === 1 && !openSpan ? Number([...yearsNamed][0]) : null;
  const saysCompleted = /\b(completed|finished|delivered)\b/i.test(q);
  const saysOngoing = /\b(ongoing|in progress|current|under construction)\b/i.test(q);
  // Both asked for: neither is left out.
  const wantCompleted = saysCompleted && !saysOngoing;
  const wantOngoing = saysOngoing && !saysCompleted;

  // Need at least one concrete filter (LGA, sector, year, status, or specific keyword) to beat Qdrant
  if (facilityOnly && !targetLga) return null;
  const normLga = targetLga ? normalizePlace(targetLga) : null;
  const wantedLgas = bothLangtangs ? ['Langtang North', 'Langtang South'].map(normalizePlace) : [normLga];
  const normWard = targetWard ? normalizePlace(targetWard) : null;
  const normComm = targetCommunity ? normalizePlace(targetCommunity) : null;

  // Check if query mentions a specific town/keyword not in our location list
  const stopWords = new Set([
    'what', 'which', 'where', 'when', 'whose', 'whom', 'are', 'the', 'in', 'for', 'of', 'to', 'from', 'since', 'date',
    'plateau', 'state', 'government', 'governor', 'mutfwang', 'caleb', 'manasseh', 'administration', 'projects', 'project',
    'achievement', 'achievements', 'overview', 'summary', 'done', 'has', 'have', 'did', 'does', 'doing', 'achieved',
    'accomplished', 'delivered', 'built', 'made', 'make', 'intervention', 'interventions', 'local', 'area', 'lga', 'ward', 'tell', 'me', 'about', 'list',
    'all', 'give', 'details', 'any', 'there', 'is', 'want', 'know', 'that', 'this', 'they', 'them', 'their', 'with',
    'been', 'were', 'will', 'would', 'could', 'should', 'please', 'kindly', 'hear', 'find', 'show', 'some', 'more',
    'many', 'much', 'most', 'very', 'just', 'also', 'only', 'into', 'onto', 'over', 'under', 'road', 'roads', 'water',
    'health', 'school', 'schools', 'education', 'agriculture', 'power', 'energy', 'work', 'works', 'street', 'cost',
    'value', 'worth', 'price', 'amount', 'contract', 'percentage', 'percent', 'completion', 'status', 'agency', 'budget',
  ]);
  // The words of the area asked about ("Langtang", "north") say where, not which project.
  const areaWords = explicitLga ? explicitLga.toLowerCase().replace(/[^a-z0-9\s]+/g, ' ').split(/\s+/) : [];
  const queryTerms = q
    .toLowerCase()
    .replace(/[^a-z0-9\s]+/g, ' ')
    .split(/\s+/)
    .filter((w) => w.length >= 4 && !stopWords.has(w) && !(bothLangtangs && w === 'langtang') && !locData.lgas.some((l) => normalizePlace(l.name) === w) && !areaWords.includes(w));
  const asksSpecificallyForRoads = /\b(road|roads|highway|bridge|asphalt|flyover|interchange)\b/i.test(q) && !/\b(solar|grid|street\s*light)\b/i.test(q);

  if (!named && !normLga && matchedSectors.length === 0 && !targetYear && !wantCompleted && !wantOngoing && queryTerms.length === 0) {
    // Broad overview query (e.g. "What has Governor Mutfwang done?", "Plateau State government projects"):
    // the total, three of the newest, and which local government (owner, 23 Dec 2026). The largest of the newest road,
    // health and education projects: the largest of all were staff recruitment and pilgrimages.
    const newest = ['Public Works & Roads', 'Health', 'Education']
      .map((sector) => projects.filter((p) => p.sector === sector && p.year).sort((a, b) => b.year! - a.year! || contractValue(b) - contractValue(a))[0])
      .filter(Boolean)
      .slice(0, PROJECTS_FIRST);
    const summary =
      `Since May 2023, the Plateau State Government has tracked ${projects.length} projects across all 17 LGAs. The newest include:\n` +
      newest.map((p, i) => `${i + 1}. ${p.title.replace(/\s+/g, ' ').trim()} — ${p.isStatewide ? 'statewide' : p.lgas.join(', ')}, ${p.status.trim()}, ${p.year}.`).join('\n') +
      `\nWhich local government area would you like to hear about?`;
    return {
      totalMatches: projects.length,
      localMatches: 0,
      top: newest,
      summary,
    };
  }

  const scored: Array<{ p: TrackedProject; score: number; local: boolean; atPlace: boolean; terms: string[] }> = [];
  for (const p of projects) {
    let score = 0;
    let local = false;
    let atPlace = false;

    if (named) {
      if (p.agency !== named.agency) continue;
      score += 30;
    }

    if (normLga) {
      const lgaHit = p.lgas.some((l) => wantedLgas.includes(normalizePlace(l)));
      if (!lgaHit) continue;
      if (!p.isStatewide && p.lgas.length <= 4) {
        score += 40;
        local = true;
      } else {
        score += 10;
      }
    }

    const haystack = `${p.title} ${p.ward} ${p.details}`.toLowerCase();
    if (normComm && haystack.includes(normComm)) {
      score += 50;
      local = true;
      atPlace = true;
    } else if (normWard && normWard !== normLga && haystack.includes(normWard)) {
      score += 35;
      local = true;
      atPlace = !normComm;
    }

    if (matchedSectors.length > 0) {
      if (matchedSectors.includes(p.sector)) {
        score += 30;
        if (asksSpecificallyForRoads && ROAD_TITLE_RE.test(p.title)) {
          score += 25;
        }
        // Same for water: boreholes and pipelines before toilets or office
        // renovations. Larger than the single-LGA bonus's lead (40 vs 10), so a
        // borehole programme shared with other LGAs still beats local toilets.
        if (p.sector === 'Water' && WATER_TITLE_RE.test(p.title)) score += 35;
      } else {
        continue;
      }
    }

    if (targetYear) {
      if (p.year === targetYear) score += 20;
      else continue;
    }

    if (wantCompleted) {
      if (/completed/i.test(p.status)) score += 15;
      else continue;
    } else if (wantOngoing) {
      if (/ongoing/i.test(p.status)) score += 15;
      else continue;
    }

    // RAAMP's agro-logistics centres are the Mangu, Jengre and Shendam markets.
    if (asksForMarket && MARKET_TITLE_RE.test(p.title)) score += 35;

    const titleLower = p.title.toLowerCase();
    const terms: string[] = [];
    for (const term of queryTerms) {
      const escaped = term.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const re = new RegExp(`\\b${escaped}\\b`, 'i');
      if (re.test(titleLower)) score += 30;
      else if (re.test(haystack)) score += 12;
      else continue;
      terms.push(term);
    }

    if (score > 0) scored.push({ p, score, local, atPlace, terms });
  }

  const agencyName = named && (/^(?:Plateau|Ministry|Office|Rural)/.test(named.agency) ? `the ${named.agency}` : named.agency);
  if (!scored.length && named) {
    // Nothing of that kind: said plainly, with what the records do list there.
    const others = searchTrackedProjects(query, { ...opts, anyAgency: true });
    const kind = `${wantCompleted ? 'completed ' : wantOngoing ? 'ongoing ' : ''}project`;
    const none = `The records list no ${kind} by ${agencyName}${targetLga ? ` in ${targetLga} LGA` : ''}${targetYear ? ` in ${targetYear}` : ''}.`;
    return others
      ? { ...others, summary: `${none} By every agency: ${others.summary}` }
      : { totalMatches: 0, localMatches: 0, lga: targetLga ?? undefined, top: [], summary: none };
  }
  if (!scored.length) return null;

  scored.sort((a, b) => b.score - a.score || (b.p.year ?? 0) - (a.p.year ?? 0));
  // Asked for roads, or for water: those sectors also hold toilets and offices, and every match is now read to the caller.
  const asksForWater = /\bwater\b/i.test(q) && !/\b(sanitation|toilets?|waste)\b/i.test(q);
  const only = asksSpecificallyForRoads ? ROAD_TITLE_RE : asksForWater ? WATER_TITLE_RE : null;
  if (only && scored.some((x) => only.test(x.p.title))) {
    for (let i = scored.length - 1; i >= 0; i--) if (!only.test(scored[i].p.title)) scored.splice(i, 1);
  }
  const localMatches = scored.filter((x) => x.local).length;
  // Newest first (owner, 23 Dec 2026: "start with 2026, 2025, 2024, 2023"), after the ones they asked for by name: words
  // of the question that only some of the matches carry. The ones at the place asked about come before State-wide ones;
  // in one year, the largest first.
  const best = scored[0].score;
  const telling = queryTerms.filter((t) => {
    const n = scored.filter((x) => x.terms.includes(t)).length;
    return n > 0 && n <= scored.length / 3;
  });
  const askedByName = (x: { p: TrackedProject; terms: string[] }) => x.terms.filter((t) => telling.includes(t)).length + (asksForMarket && MARKET_TITLE_RE.test(x.p.title) && !x.p.isStatewide ? 2 : 0);
  scored.sort((a, b) => askedByName(b) - askedByName(a) || Number(b.local && !b.p.isStatewide) - Number(a.local && !a.p.isStatewide) || (b.p.year ?? 0) - (a.p.year ?? 0) || contractValue(b.p) - contractValue(a.p) || b.score - a.score);

  // At the place they named, and any wider programme that answers better than all of those; the rest of the
  // wider ones cover the place too, but are counted apart, so 2 projects in Wase are not told as 90.
  const bestLocal = Math.max(...scored.filter((x) => x.local).map((x) => x.score));
  // A ward or community named: its own projects, when it has any.
  // A town named like its local government (Wase, Bokkos) means the local government.
  const wanted = targetCommunity ?? targetWard;
  const place = wanted && !(normLga && normalizePlace(wanted).startsWith(normLga)) && scored.some((x) => x.atPlace) ? wanted : undefined;
  const lead = place ? scored.filter((x) => x.atPlace) : targetLga && localMatches > 0 ? scored.filter((x) => x.local || (x.score === best && best > bestLocal)) : scored;
  const rest = scored.filter((x) => !lead.includes(x)).map((x) => x.p);
  const wider = rest.length;
  const limit = opts.limit ?? (lead.length <= ALL_DESCRIBED ? ALL_DESCRIBED : MAIN_ONES);
  const top = lead.slice(0, limit).map((x) => x.p);
  const others = lead.slice(limit, limit + (opts.othersNamed ?? OTHERS_NAMED)).map((x) => x.p);

  const scopeParts = [
    matchedSectors.length === 1 ? matchedSectors[0] : null,
    agencyName ? `by ${agencyName}` : null,
    targetLga ? `in ${place ? `${place}, ` : ''}${targetLga} LGA` : 'across Plateau State',
    targetYear ? `(${targetYear})` : '(2023 to date)',
  ].filter(Boolean);

  const raampBundle = projects.find((x) => x.code === 'PL-2023-022' && x.contractSum);
  const lines = top.map((p, i) => {
    const cleanTitle = p.title.replace(/\s+/g, ' ').trim();
    const loc = p.isStatewide ? 'Statewide (multiple LGAs)' : `${p.lgas.join(', ')}${p.ward ? ` (${p.ward.slice(0, 60)})` : ''}`;
    const statusClean = p.status.trim();
    const agencyPart = p.agency ? `, Agency: ${p.agency}` : '';
    let sum = p.contractSum ? `, Contract Sum: ${p.contractSum}` : '';
    if (!sum && raampBundle && /rural access/i.test(p.agency)) {
      const normTitle = cleanTitle.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
      const distinctive = normTitle.split(/\s+/).filter((w) => w.length >= 5 && !/^(road|with|spur|junction|market|bridge|culvert)$/.test(w));
      if (distinctive.length > 0 && distinctive.some((w) => raampBundle.ward.toLowerCase().includes(w))) {
        sum = `, Contract Sum: not listed individually (part of the ${raampBundle.contractSum} RAAMP rural roads bundle, ${raampBundle.code})`;
      }
    }
    const detailPart =
      p.details && (lead.length <= 3 || i === 0)
        ? `, Details: ${p.details.replace(/\s+/g, ' ').trim().slice(0, 140)}`
        : '';
    return `${i + 1}. ${cleanTitle} — ${p.sector}, ${loc}${agencyPart}, Status: ${statusClean}${sum}${p.year ? `, Year: ${p.year}` : ''}${detailPart}.`;
  });

  const count = (of: TrackedProject[], key: (p: TrackedProject) => string) => {
    const n = new Map<string, number>();
    for (const p of of) n.set(key(p), (n.get(key(p)) ?? 0) + 1);
    return [...n].sort((a, b) => b[1] - a[1]);
  };
  const all = lead.map((x) => x.p);
  const state = (p: TrackedProject) => /completed|ongoing/i.exec(p.status)?.[0].toLowerCase() ?? 'at another stage';
  const groups = (g: Array<[string, number]>) => g.map(([k, n]) => `${n} ${k}`).join(', ');
  const sectors = count(all, (p) => p.sector);
  const breakdown =
    lead.length > 3
      ? ` Status: ${groups(count(all, state))}.` + (sectors.length > 1 ? ` By sector: ${groups(sectors)}.` : '')
      : '';
  const brief = (p: TrackedProject, where: boolean) =>
    `${p.title.replace(/\s+/g, ' ').trim()} (${where ? `${p.isStatewide ? 'statewide' : p.lgas.join(', ')}, ` : ''}${state(p)})`;
  const unnamed = lead.length - top.length - others.length;

  const totals = targetLga || targetYear ? '' : recordedTotals(q);
  // No place named: three, then the question that narrows it. A total asked for is the answer by itself.
  const askWhere = !targetLga && !totals && lead.length > PROJECTS_FIRST;
  const summary =
    totals +
    `Found ${lead.length} tracked government project${lead.length === 1 ? '' : 's'} ${scopeParts.join(' ')}.${breakdown}` +
    (!wider
      ? ''
      : place
        ? ` Another ${wider} are elsewhere in ${targetLga} LGA or cover several local governments.`
        : ` Another ${wider} cover several local governments or the whole State, ${targetLga} included.`) +
    `\n${others.length || askWhere ? 'Newest first' : wider ? `All ${place ?? targetLga} ones` : 'All of them'}:\n` +
    (askWhere
      ? `${lines.slice(0, PROJECTS_FIRST).join('\n')}\n(Say the total and these ${PROJECTS_FIRST}, then ask which local government area they want the projects of.)\nIf they want more without naming a place, the next, newest first:\n${lines.slice(PROJECTS_FIRST).join('\n')}`
      : lines.join('\n')) +
    (others.length
      ? `\nThe others: ${others.map((p) => brief(p, !targetLga)).join('; ')}.`
      : '') +
    (wider && wider <= ALL_DESCRIBED + 5 && !place ? `\nAlso covering ${targetLga}: ${rest.map((p) => brief(p, true)).join('; ')}.` : '') +
    (unnamed ? `\n(${unnamed} more match. Ask which place, sector or year, and search again with it.)` : '');

  return {
    totalMatches: scored.length,
    localMatches,
    lga: targetLga ?? undefined,
    ward: targetWard ?? undefined,
    sector: matchedSectors[0],
    year: targetYear ?? undefined,
    top,
    summary,
  };
}
