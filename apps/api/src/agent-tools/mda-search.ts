import * as fs from 'fs';
import * as path from 'path';
import { normalizePlateauSearchQuery } from './plateau-locations';

export interface PlateauMdaProfile {
  acronym: string;
  name: string;
  aliases: string[];
  leadership: string[];
  mandate: string;
  services: string[];
  officeLocation?: string;
  phone?: string;
  email?: string;
  website?: string;
}

const NON_MDA_QUERY_RE =
  /\b(december|tourism\s+month|festival|carnival|concert|event|events|calendar|lineup|speaker|house\s+of\s+assembly|senator|budget\s+for|appropriation|deputy\s+governor|governor\s+mutfwang|chairman\s+of|councillor|my\s+road\s+is|our\s+road\s+is|borehole\s+is|burst\s+pipe|no\s+water|is\s+broken|are\s+broken|attacked|kidnap|fire\s+in|report\s+a)\b/i;

/**
 * Common citizen phrases / short forms that map unambiguously to one MDA acronym.
 * Every answer is still read exclusively from the verified markdown profile in data/mda-knowledge/.
 */
const EXTRA_ALIASES: Record<string, string[]> = {
  MOH: ['commissioner for health', 'commissioner of health', 'ministry of health'],
  MOIC: ['commissioner for information', 'commissioner of information', 'ministry of information'],
  MOW: ['commissioner for works', 'commissioner of works', 'ministry of works'],
  MoE: ['commissioner for education', 'commissioner of education', 'ministry of education'],
  MOJ: ['commissioner for justice', 'commissioner of justice', 'attorney general', 'ministry of justice'],
  MOF: ['commissioner for finance', 'commissioner of finance', 'ministry of finance'],
  MARD: ['commissioner for agriculture', 'commissioner of agriculture', 'ministry of agriculture'],
  MLSTP: ['commissioner for lands', 'commissioner of lands', 'ministry of lands', 'town planning'],
  MOT: ['commissioner for transport', 'commissioner of transport', 'ministry of transport'],
  'MTC&H': ['commissioner for tourism', 'commissioner of tourism', 'ministry of tourism'],
  MECCMD: ['commissioner for environment', 'commissioner of environment', 'ministry of environment'],
  MWASD: ['commissioner for women affairs', 'commissioner of women affairs', 'ministry of women affairs'],
  MYSD: ['commissioner for youth', 'commissioner for sports', 'ministry of youth', 'ministry of sports'],
  MWRED: ['commissioner for water resources', 'commissioner for water', 'commissioner for energy', 'ministry of water resources'],
  MHUD: ['commissioner for housing', 'commissioner of housing', 'ministry of housing'],
  MOCI: ['commissioner for commerce', 'commissioner of commerce', 'ministry of commerce'],
  MOSTI: ['commissioner for science', 'commissioner of science', 'ministry of science', 'ministry of technology'],
  MoBEP: ['commissioner for budget', 'commissioner for economic planning', 'ministry of budget'],
  MHAPA: ['commissioner for humanitarian', 'ministry of humanitarian'],
  MLGCA: ['commissioner for local government', 'ministry for local government', 'chieftaincy affairs'],
  MLDVSF: ['commissioner for livestock', 'ministry of livestock', 'veterinary services'],
  OHCS: ['head of service', 'head of civil service', 'hos'],
  OSGS: ['ssg', 'secretary to the state government', 'secretary to the government of the state'],
  OAG: ['accountant general', 'office of the accountant general'],
  SAI: ['auditor general', 'state auditor general'],
  PLASCHEMA: ['plaschema', 'health insurance', 'contributory health', 'contributory healthcare'],
  PICTDA: ['pictda', 'code plateau', 'ict agency', 'technology development agency'],
  PSWB: ['water board', 'plateau state water board', 'pswb'],
  PSIRS: ['psirs', 'internal revenue', 'internal revenue service', 'state tax', 'tax office', 'tin'],
  JMDB: ['jmdb', 'jos metropolitan development board', 'building permit'],
  PLASEMA: ['plasema', 'sema', 'emergency management agency'],
  PSUBEB: ['psubeb', 'subeb', 'universal basic education'],
  PEPSA: ['pepsa', 'environmental protection', 'sanitation agency'],
  PLARAMA: ['plarama', 'road maintenance agency', 'roads maintenance agency'],
  PLASMEDA: ['plasmeda', 'small and medium enterprises', 'msme'],
  PSSB: ['pssb', 'scholarship board', 'bursary'],
  PSSH: ['pssh', 'plateau specialist hospital', 'specialist hospital'],
  PSPHCB: ['psphcb', 'primary health care board', 'primary healthcare board'],
  PRTVC: ['prtvc', 'plateau radio television'],
  PSTC: ['pstc', 'tourism corporation'],
  'Operation-Rainbow': ['operation rainbow'],
  PESGL: ['pesgl', 'plateau express', 'tin city metro'],
};

/** What every office's name shares: never the name of one. */
const SHARED_NAMES = new Set(['plateau', 'plateau state', 'plateau state government', 'jos', 'state', 'government', 'ministry', 'agency', 'board']);

function findMdaDir(): string | null {
  const candidates = [
    path.resolve(process.cwd(), 'data/mda-knowledge'),
    path.resolve(process.cwd(), '../../data/mda-knowledge'),
    path.resolve(__dirname, '../../../../data/mda-knowledge'),
    path.resolve(__dirname, '../../../../../data/mda-knowledge'),
  ];
  return candidates.find((p) => fs.existsSync(p)) ?? null;
}

function cleanLine(s: string): string {
  return s.replace(/\*\*/g, '').replace(/\s+/g, ' ').trim();
}

function sectionBody(md: string, heading: string): string {
  const sections = md.split(/^##\s+/m).slice(1);
  const target = heading.toLowerCase();
  for (const sec of sections) {
    const nl = sec.indexOf('\n');
    if (nl < 0) continue;
    const title = sec.slice(0, nl).trim().toLowerCase();
    if (title === target) {
      return sec
        .slice(nl + 1)
        .split(/^---\s*$/m)[0]
        .trim();
    }
  }
  return '';
}

function parseMdaMarkdown(md: string): PlateauMdaProfile | null {
  // The acronym may itself contain a hyphen ("SDGs-PSU"): split on the spaced dash.
  const titleMatch = /^#\s+(.+?)\s+[—–-]\s+(.+)$/m.exec(md);
  if (!titleMatch) return null;
  const acronym = titleMatch[1].trim();
  const name = titleMatch[2].trim();

  const leadershipRaw = sectionBody(md, 'Current Leadership');
  const mandateRaw = sectionBody(md, 'Mandate and Core Functions');
  if (!leadershipRaw && !mandateRaw) return null;

  const leadership = leadershipRaw
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l.startsWith('-'))
    .map((l) => cleanLine(l.replace(/^-\s*/, '')));

  const mandate = cleanLine(
    mandateRaw
      .split('\n')
      .map((l) => l.trim())
      .find((l) => l && !l.startsWith('**Vision') && !l.startsWith('**Mission')) ?? '',
  );

  const servicesRaw = sectionBody(md, 'Public Services and Citizen Assistance');
  const services = servicesRaw
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l.startsWith('-'))
    .map((l) => cleanLine(l.replace(/^-\s*/, '')));

  const reachRaw = sectionBody(md, 'How to Reach It');
  const extractReach = (label: string) => {
    const m = new RegExp(`^-\\s*\\*\\*${label}\\*\\*:\\s*(.+)$`, 'im').exec(reachRaw);
    return m ? cleanLine(m[1]) : undefined;
  };

  const akaMatch = /^Also known as:\s*(.+)$/im.exec(md);
  const akaList = akaMatch
    ? akaMatch[1]
        .split(',')
        .map((s) => s.replace(/\([^)]*\)/g, '').trim().toLowerCase())
        // "Ministry of Justice, Plateau State (MOJ)" is one name: split at its comma, "plateau state" became a name of that
        // ministry, and every question that mentioned Plateau State was answered with it (22 Dec 2026).
        .filter((s) => s.length >= 3 && !SHARED_NAMES.has(s))
    : [];

  const extras = EXTRA_ALIASES[acronym] ?? [];
  const aliases = Array.from(
    new Set([acronym.toLowerCase(), name.toLowerCase(), ...akaList, ...extras.map((e) => e.toLowerCase())]),
  );

  return {
    acronym,
    name,
    aliases,
    leadership,
    mandate,
    services,
    officeLocation: extractReach('Office Location'),
    phone: extractReach('Phone'),
    email: extractReach('Email'),
    website: extractReach('Website'),
  };
}

let cachedMdas: PlateauMdaProfile[] | null = null;
export function loadPlateauMdas(): PlateauMdaProfile[] {
  if (!cachedMdas) {
    const dir = findMdaDir();
    if (!dir) {
      cachedMdas = [];
      return cachedMdas;
    }
    const entries = fs.readdirSync(dir).filter((f) => f.endsWith('.md')).sort();
    const out: PlateauMdaProfile[] = [];
    for (const file of entries) {
      const full = path.join(dir, file);
      if (!fs.statSync(full).isFile()) continue;
      const parsed = parseMdaMarkdown(fs.readFileSync(full, 'utf8'));
      if (parsed) out.push(parsed);
    }
    cachedMdas = out;
  }
  return cachedMdas;
}

export interface MdaSearchResult {
  mda: PlateauMdaProfile;
  summary: string;
}

function escapeRe(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

const CABINET_LIST_RE =
  /\b(?:(?:list|names?|give\s+me|tell\s+me|how\s+many|who\s+are|all|serving|current|female|women|\d+|five|ten)\b[^.?!]{0,45}\b(commissioners?|political\s+appointees?|cabinet\s+members?|executive\s+council)\b|\bcommissioners?\b[^.?!]{0,30}\b(ministries|ministry|serving|names?|list)\b)/i;

const FEMALE_COMMISSIONER_RE = /\b(mrs\.?|hajiya|joyce\s+lohya\s+ramnap|gloria\s+samuel\s+karuri|kachollom\s+pyam\s+gang|caroline\s+panglang\s+dafur|grace\s+dongkum\s+shwarta)\b/i;

function lookupServingCommissioners(query: string, mdas: PlateauMdaProfile[]): MdaSearchResult | null {
  if (!CABINET_LIST_RE.test(query)) return null;
  // Don't intercept a question about one specific ministry's commissioner (e.g. "Who is the current Commissioner for Health?")
  if (/\bcommissioner\s+(?:for|of)\s+[a-z]/i.test(query) && !/\b(commissioners|ministries|female|women|five|ten|\d+)\b/i.test(query)) {
    return null;
  }

  const seenNames = new Set<string>();
  const entries: Array<{ line: string; female: boolean }> = [];
  for (const mda of mdas) {
    const commLine = mda.leadership.find((l) => /commissioner/i.test(l) && !/former/i.test(l));
    if (!commLine) continue;
    // One entry per person: Joyce Ramnap holds Information and also oversees
    // Tourism (MOIC and MTC&H), and must not be counted twice.
    const person = commLine.slice(commLine.indexOf(':') + 1).trim().toLowerCase();
    if (seenNames.has(person)) continue;
    seenNames.add(person);
    entries.push({ line: commLine, female: FEMALE_COMMISSIONER_RE.test(commLine) });
  }
  if (!entries.length) return null;

  const wantsFemale = /\b(female|women|woman)\b/i.test(query);
  const selected = wantsFemale ? entries.filter((e) => e.female) : entries;
  if (!selected.length) return null;

  const heading = wantsFemale
    ? `Plateau State has ${selected.length} verified female serving Commissioners in Governor Caleb Mutfwang's Executive Council (as at December 2026):`
    : `Plateau State has ${selected.length} verified serving Commissioners in Governor Caleb Mutfwang's Executive Council (as at December 2026):`;

  const stripAsOf = (s: string) => s.replace(/\s*\(as (?:of|at) [^)]+\)/gi, '').trim();
  const summary =
    `${heading} ` +
    selected.map((e, i) => `${i + 1}. ${stripAsOf(e.line)}`).join('; ') +
    '.';

  return {
    mda: {
      acronym: 'EXCO',
      name: wantsFemale ? 'Plateau State Female Commissioners' : 'Plateau State Serving Commissioners',
      aliases: [],
      leadership: selected.map((e) => e.line),
      mandate: '',
      services: [],
    },
    summary,
  };
}

/**
 * Deterministic ~5ms fast-path over Plateau State's 58 verified MDA profiles
 * (leadership, mandate, citizen services, and contact details).
 */
export function searchPlateauMda(query: string): MdaSearchResult | null {
  const q = normalizePlateauSearchQuery(query);
  if (!q || NON_MDA_QUERY_RE.test(q)) return null;

  const mdas = loadPlateauMdas();
  if (!mdas.length) return null;

  const cabinetHit = lookupServingCommissioners(q, mdas);
  if (cabinetHit) return cabinetHit;

  const qLower = q.toLowerCase().replace(/\s+/g, ' ').trim();
  let best: { mda: PlateauMdaProfile; score: number } | null = null;

  for (const mda of mdas) {
    let score = 0;
    // Exact acronym word-boundary match (skip ambiguous 2-3 letter English words like "mot" or "moe" unless uppercase or paired with ministry/agency)
    const acr = mda.acronym.toLowerCase();
    const acrRe = new RegExp(`\\b${escapeRe(acr)}\\b`, 'i');
    if (acr.length >= 4 && acrRe.test(q)) {
      score = Math.max(score, 100);
    } else if (acr.length >= 2 && new RegExp(`\\b${escapeRe(mda.acronym)}\\b`).test(q)) {
      // Case-sensitive match for short acronyms like MOH, MOW, MOJ, MOF, SSG, HOS
      score = Math.max(score, 90);
    }

    for (const alias of mda.aliases) {
      if (alias.length < 3) continue;
      if (alias.length === 3 && !/^(ssg|hos|tin|moh|mow|moj|mof|moe|mot|oag|sai|tsc|hmb|dmo)$/.test(alias)) continue;
      const re = new RegExp(`\\b${escapeRe(alias)}\\b`, 'i');
      if (re.test(qLower)) {
        // Longer, more specific phrase matches win
        score = Math.max(score, 70 + Math.min(25, alias.length));
      }
    }

    if (score > 0 && (!best || score > best.score)) {
      best = { mda, score };
    }
  }

  if (!best) return null;
  const { mda } = best;

  const asksLeadership =
    /\b(who\s+is|who\s+heads?|commissioner|director[\s-]?general|dg\b|gm\b|general\s+manager|permanent\s+secretary|head\s+of|in\s+charge|attorney\s+general|accountant\s+general|auditor\s+general|ssg|secretary\s+to\s+the)\b/i.test(q);
  const asksContact =
    /\b(where\s+is|location|address|office|phone|number|hotline|helpline|contact|email|website|reach)\b/i.test(q);
  const asksServices =
    /\b(how\s+does|how\s+do\s+i|how\s+to|how\s+much|service|services|enrol|enroll|register|mandate|what\s+does|what\s+do|fee|fees|cost|plan|scheme|benefit|help\s+with)\b/i.test(q);

  const contactBits = [
    mda.officeLocation ? `Office: ${mda.officeLocation}` : null,
    mda.phone ? `Phone: ${mda.phone}` : null,
    mda.email ? `Email: ${mda.email}` : null,
    mda.website ? `Website: ${mda.website}` : null,
  ].filter(Boolean);

  const stripAsOf = (s: string) => s.replace(/\s*\(as (?:of|at) [^)]+\)/gi, '').trim();
  const cleanLeadership = mda.leadership.map(stripAsOf);

  const parts: string[] = [`${mda.name} (${mda.acronym}).`];

  if (asksLeadership && cleanLeadership.length) {
    parts.push(`Current Leadership (as at December 2026): ${cleanLeadership.join('; ')}.`);
    if (asksContact && contactBits.length) parts.push(`${contactBits.join(' | ')}.`);
  } else if (asksContact && !asksServices && contactBits.length) {
    parts.push(`${contactBits.join(' | ')}.`);
    if (cleanLeadership.length) parts.push(`Current Leadership (as at December 2026): ${cleanLeadership[0]}.`);
  } else {
    if (cleanLeadership.length) parts.push(`Current Leadership (as at December 2026): ${cleanLeadership.join('; ')}.`);
    if (mda.mandate) parts.push(`Mandate: ${mda.mandate}`);
    if (mda.services.length) {
      parts.push(`Key Services: ${mda.services.slice(0, 4).join('; ')}.`);
    }
    if (contactBits.length) parts.push(`Contact: ${contactBits.join(' | ')}.`);
  }

  return { mda, summary: parts.join(' ') };
}
