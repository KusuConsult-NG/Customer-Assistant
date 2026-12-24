import * as fs from 'fs';
import * as path from 'path';

export interface PlateauWardEntry {
  name: string;
  postalCode: string;
  communities: string[];
  pollingUnits: string[];
  aliases: string[];
}

export interface PlateauLgaEntry {
  name: string;
  postalCodePrefix: string;
  aliases: string[];
  wards: PlateauWardEntry[];
}

export interface PlateauLocationsData {
  version: string;
  state: string;
  nipostZone: number;
  lgas: PlateauLgaEntry[];
}

export interface PlateauLocationMatch {
  lga: string;
  ward: string;
  community?: string;
  postalCode: string;
  matchedOn: 'postal_code' | 'community' | 'polling_unit' | 'ward' | 'alias';
}

export type PlateauLocationResolution =
  | { kind: 'unique'; match: PlateauLocationMatch }
  | { kind: 'ambiguous'; matches: PlateauLocationMatch[] }
  | { kind: 'lga_only'; lga: string; postalCodePrefix: string }
  | { kind: 'unknown' };

export interface LgaLeadershipEntry {
  lga: string;
  chairman: { title: string; name: string; since?: string } | null;
  deputyChairman?: { title: string; name: string; since?: string } | null;
  wards: Array<{ ward: string; councillor: { title: string; name: string; since?: string } | null }>;
}

export interface PlateauLgaLeadershipData {
  asOf: string;
  electionDate: string;
  source: string;
  lgas: LgaLeadershipEntry[];
}

function findDataFile(filename: string): string | null {
  const candidates = [
    path.resolve(process.cwd(), 'data', filename),
    path.resolve(process.cwd(), '../../data', filename),
    path.resolve(__dirname, '../../../../data', filename),
    path.resolve(__dirname, '../../../../../data', filename),
  ];
  return candidates.find((p) => fs.existsSync(p)) ?? null;
}

let cachedLocations: PlateauLocationsData | null = null;
export function loadPlateauLocations(): PlateauLocationsData {
  if (!cachedLocations) {
    const file = findDataFile('plateau-locations.json');
    cachedLocations = file
      ? (JSON.parse(fs.readFileSync(file, 'utf8')) as PlateauLocationsData)
      : { version: 'empty', state: 'Plateau', nipostZone: 9, lgas: [] };
  }
  return cachedLocations;
}

let cachedLeadership: PlateauLgaLeadershipData | null = null;
export function loadPlateauLgaLeadership(): PlateauLgaLeadershipData {
  if (!cachedLeadership) {
    const file = findDataFile('plateau-lga-leadership.json');
    cachedLeadership = file
      ? (JSON.parse(fs.readFileSync(file, 'utf8')) as PlateauLgaLeadershipData)
      : { asOf: '2026', electionDate: '', source: '', lgas: [] };
  }
  return cachedLeadership;
}

export function normalizePlace(raw: string): string {
  return raw
    .toLowerCase()
    .replace(/['’`]/g, '')
    .replace(/[^a-z0-9\s/-]+/g, ' ')
    .replace(/\b(local government area|local government|lga|ward|community|village|town|area|axis|plateau state|plateau|state)\b/g, ' ')
    .replace(/[/\-]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function matchLgaName(raw: string, data: PlateauLocationsData): PlateauLgaEntry | null {
  const norm = normalizePlace(raw);
  if (!norm) return null;
  for (const lga of data.lgas) {
    if (normalizePlace(lga.name) === norm) return lga;
    if (lga.aliases.some((a) => normalizePlace(a) === norm)) return lga;
  }
  return null;
}

function extractEmbeddedLga(raw: string, data: PlateauLocationsData): PlateauLgaEntry | null {
  const low = raw.toLowerCase().replace(/['’`]/g, '');
  // Sort longest first so "Jos South" matches before "Jos", "Langtang North" before "Langtang"
  const pairs: Array<{ term: string; lga: PlateauLgaEntry }> = [];
  for (const lga of data.lgas) {
    pairs.push({ term: lga.name.toLowerCase().replace(/['’`]/g, ''), lga });
    for (const a of lga.aliases) pairs.push({ term: a.toLowerCase().replace(/['’`]/g, ''), lga });
  }
  pairs.sort((a, b) => b.term.length - a.term.length);
  for (const { term, lga } of pairs) {
    if (term.length < 4) continue;
    const re = new RegExp(`\\b${term.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`, 'i');
    if (re.test(low)) return lga;
  }
  return null;
}

/**
 * Every local government named in a question, in the order said, each with the question asked of it alone: the others' names
 * are taken out. "Jos North and South" is two. One road "from Mangu to Bokkos" is one question, so it is not split.
 */
export function splitByLga(query: string): Array<{ lga: string; query: string }> {
  const full = (t: string) => t.replace(/\b(jos|langtang)([\s-]+)(north|south|east)((?:\s*,\s*|\s+)(?:and\s+)?)(north|south|east)\b/gi, '$1 $3$4$1 $5');
  const q = full(full(query));
  const names = loadPlateauLocations()
    .lgas.flatMap((l) => [l.name, ...l.aliases].map((n) => ({ lga: l.name, n })))
    // "Langtang" alone is both of them, searched together.
    .concat({ lga: 'Langtang North and Langtang South', n: 'Langtang' })
    .filter((x) => x.n.length >= 4)
    .sort((a, b) => b.n.length - a.n.length);
  const re = new RegExp(`\\b(?:${names.map((x) => x.n.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/['’]/g, "['’]?")).join('|')})\\b`, 'gi');
  const plain = (t: string) => t.toLowerCase().replace(/['’]/g, '');
  const lgaOf = (said: string) => names.find((x) => plain(x.n) === plain(said))?.lga;
  const lgas = [...new Set([...q.matchAll(re)].map((m) => lgaOf(m[0])).filter((l): l is string => !!l))];
  const oneRoad = /\b(?:from|between)\b.*\b(?:to|and)\b/i.test(q) && /\b(?:roads?|highway)\b/i.test(q);
  if (lgas.length < 2 || oneRoad) return [];
  return lgas.map((lga) => ({ lga, query: q.replace(re, (m) => (lgaOf(m) === lga ? m : ' ')).replace(/\s+/g, ' ').trim() }));
}

/**
 * Resolve any Plateau State community, polling unit, ward, ASR alias, or 6-digit
 * NIPOST postal code into its canonical Ward + LGA.
 */
export function resolvePlateauLocation(spoken: string, hintLga?: string | null): PlateauLocationResolution {
  const trimmed = (spoken ?? '').trim();
  if (!trimmed) return { kind: 'unknown' };

  const data = loadPlateauLocations();
  const scopedLga =
    (hintLga ? matchLgaName(hintLga, data) : null) ??
    extractEmbeddedLga(trimmed, data);

  // 1. Direct 6-digit Plateau NIPOST postal code (930001 - 942108)
  const postalMatch = /\b(93\d{4}|94\d{4})\b/.exec(trimmed);
  if (postalMatch) {
    const code = postalMatch[1];
    const hits: PlateauLocationMatch[] = [];
    for (const lga of data.lgas) {
      for (const ward of lga.wards) {
        if (ward.postalCode === code || ward.aliases.includes(code)) {
          hits.push({ lga: lga.name, ward: ward.name, postalCode: ward.postalCode, matchedOn: 'postal_code' });
        }
      }
    }
    if (hits.length === 1) return { kind: 'unique', match: hits[0] };
    if (hits.length > 1) return { kind: 'ambiguous', matches: hits.slice(0, 5) };
  }

  const normFull = normalizePlace(trimmed);
  const directLga = matchLgaName(trimmed, data);

  // Split multi-part inputs like "Rantya, Jos South" or "Gyel B in Jos South"
  const parts = trimmed
    .split(/[,;]+|\bin\b|\bfrom\b|\bat\b/i)
    .map((p) => normalizePlace(p))
    .filter((p) => p.length >= 2);
  const candidates = [...new Set([normFull, ...parts].filter(Boolean))];

  const lgasToSearch = scopedLga ? [scopedLga] : data.lgas;
  const exactHits: PlateauLocationMatch[] = [];
  const seenKey = new Set<string>();

  const pushHit = (hit: PlateauLocationMatch) => {
    const key = `${hit.lga}|${hit.ward}`;
    if (seenKey.has(key)) return;
    seenKey.add(key);
    exactHits.push(hit);
  };

  for (const cand of candidates) {
    // Skip matching an LGA name as a ward unless it's not a pure LGA-only query
    if (directLga && cand === normalizePlace(directLga.name) && candidates.length === 1) continue;
    for (const lga of lgasToSearch) {
      for (const ward of lga.wards) {
        for (const comm of ward.communities) {
          if (normalizePlace(comm) === cand) {
            pushHit({ lga: lga.name, ward: ward.name, community: comm, postalCode: ward.postalCode, matchedOn: 'community' });
          }
        }
        for (const pu of ward.pollingUnits) {
          if (normalizePlace(pu) === cand) {
            pushHit({ lga: lga.name, ward: ward.name, community: pu, postalCode: ward.postalCode, matchedOn: 'polling_unit' });
          }
        }
        if (ward.aliases.some((a) => normalizePlace(a) === cand)) {
          pushHit({ lga: lga.name, ward: ward.name, community: ward.communities[0], postalCode: ward.postalCode, matchedOn: 'alias' });
        }
        if (normalizePlace(ward.name) === cand) {
          pushHit({ lga: lga.name, ward: ward.name, postalCode: ward.postalCode, matchedOn: 'ward' });
        }
      }
    }
  }

  // Substring containment inside spoken sentence (e.g. "I am calling from Rantya near State Lowcost")
  if (exactHits.length === 0 && normFull.length >= 4) {
    for (const lga of lgasToSearch) {
      const own = normalizePlace(lga.name);
      // "Langtang North" names the local government, not its town Langtang: a place inside that name has to be said apart from it.
      const says = (place: string) =>
        ` ${place !== own && ` ${own} `.includes(` ${place} `) ? normFull.split(own).join(' ') : normFull} `.includes(` ${place} `);
      for (const ward of lga.wards) {
        for (const comm of ward.communities) {
          const nc = normalizePlace(comm);
          if (nc.length >= 4 && says(nc)) {
            pushHit({ lga: lga.name, ward: ward.name, community: comm, postalCode: ward.postalCode, matchedOn: 'community' });
          }
        }
        for (const alias of ward.aliases) {
          const na = normalizePlace(alias);
          if (na.length >= 4 && says(na)) {
            pushHit({ lga: lga.name, ward: ward.name, community: ward.communities[0], postalCode: ward.postalCode, matchedOn: 'alias' });
          }
        }
        const nw = normalizePlace(ward.name);
        if (nw.length >= 4 && says(nw) && nw !== normalizePlace(lga.name)) {
          pushHit({ lga: lga.name, ward: ward.name, postalCode: ward.postalCode, matchedOn: 'ward' });
        }
      }
    }
  }

  if (exactHits.length === 1) return { kind: 'unique', match: exactHits[0] };
  if (exactHits.length > 1) return { kind: 'ambiguous', matches: exactHits.slice(0, 5) };

  if (directLga) return { kind: 'lga_only', lga: directLga.name, postalCodePrefix: directLga.postalCodePrefix };
  if (scopedLga) return { kind: 'lga_only', lga: scopedLga.name, postalCodePrefix: scopedLga.postalCodePrefix };

  return { kind: 'unknown' };
}

/**
 * Look up verified LGA Executive Chairman (and Ward Councillor when present) from
 * `data/plateau-lga-leadership.json`. Never invents missing names.
 */
export function lookupLgaLeadership(query: string, callerLga?: string | null, callerWard?: string | null): string | null {
  const low = (query ?? '').toLowerCase();
  const asksChairman = /\b(chairman|chairmen|lga\s+head|council\s+chair)\b/i.test(low);
  const asksCouncillor = /\b(councill?or|councill?ors|ward\s+rep)\b/i.test(low);
  if (!asksChairman && !asksCouncillor) return null;

  const locData = loadPlateauLocations();
  const leadData = loadPlateauLgaLeadership();
  const embeddedLga = extractEmbeddedLga(query, locData);

  if (asksChairman && !embeddedLga) {
    if (/\bjos\b(?!\s+(?:north|south|east))/i.test(low)) {
      const order = ['Jos North', 'Jos South', 'Jos East'];
      const josList = order
        .map((name) => leadData.lgas.find((l) => l.lga === name))
        .filter((l): l is NonNullable<typeof l> => Boolean(l?.chairman))
        .map((l) => `${l.lga}: ${l.chairman!.title} ${l.chairman!.name}`)
        .join('; ');
      if (josList) {
        return `There is no single Jos Local Government Area — Jos is divided into Jos North, Jos South, and Jos East (Chairmen sworn in October 2024): ${josList}.`;
      }
    }
    if (/\blangtang\b(?!\s+(?:north|south))/i.test(low)) {
      const order = ['Langtang North', 'Langtang South'];
      const langtangList = order
        .map((name) => leadData.lgas.find((l) => l.lga === name))
        .filter((l): l is NonNullable<typeof l> => Boolean(l?.chairman))
        .map((l) => `${l.lga}: ${l.chairman!.title} ${l.chairman!.name}`)
        .join('; ');
      if (langtangList) {
        return `There is no single Langtang Local Government Area — Langtang is divided into Langtang North and Langtang South (Chairmen sworn in October 2024): ${langtangList}.`;
      }
    }
  }

  const resolved = resolvePlateauLocation(query, callerLga);
  const targetLga =
    resolved.kind === 'unique'
      ? resolved.match.lga
      : resolved.kind === 'lga_only'
        ? resolved.lga
        : embeddedLga?.name ?? callerLga ?? null;

  if (!targetLga) {
    if (asksChairman && /\b(all|list|17|chairmen)\b/i.test(low)) {
      const list = leadData.lgas
        .filter((l) => l.chairman)
        .map((l) => `${l.lga}: ${l.chairman!.title} ${l.chairman!.name}`)
        .join('; ');
      return list ? `Verified Plateau State Local Government Chairmen (as of ${leadData.asOf}): ${list}.` : null;
    }
    return null;
  }

  const entry = leadData.lgas.find((l) => normalizePlace(l.lga) === normalizePlace(targetLga));
  if (!entry) return null;

  if (asksCouncillor) {
    const targetWard = resolved.kind === 'unique' ? resolved.match.ward : callerWard ?? null;
    if (targetWard) {
      const w = entry.wards.find((x) => normalizePlace(x.ward) === normalizePlace(targetWard));
      if (w?.councillor) {
        return `The Councillor representing ${w.ward} ward in ${entry.lga} Local Government Area is ${w.councillor.title} ${w.councillor.name}${w.councillor.since ? ` (since ${w.councillor.since})` : ''}.`;
      }
    }
    // No verified councillor name on file — return null so the assistant honestly declines & offers a callback.
    return null;
  }

  if (asksChairman && entry.chairman) {
    return `The Executive Chairman of ${entry.lga} Local Government Area is ${entry.chairman.title} ${entry.chairman.name}${entry.chairman.since ? ` (sworn in ${entry.chairman.since})` : ''}.`;
  }
  return null;
}

/**
 * Normalize frequent 8 kHz phone-ASR mishearings of Plateau State acronyms,
 * names, and LGAs before running knowledge/FAQ/project search so callers get
 * real grounded answers instead of "no information" declines.
 */
export function normalizePlateauSearchQuery(query: string): string {
  return (query ?? '')
    .replace(/\b(?:pigda|pigga|picda|pikda)\b/gi, 'PICTDA')
    .replace(/\b(dg|director[\s-]+general)\s+of\s+(?:pidgin|pigeon|victor)\b/gi, '$1 of PICTDA')
    .replace(/\b(?:datang|that\s+tongue)\b/gi, 'Datong')
    .replace(/\b(?:kwan\s*pan|quan\s*pan|kwampang?|pampa)\b/gi, "Qua'an Pan")
    .replace(/\bbo[ck]+[ou]s\b/gi, 'Bokkos')
    // "Jos East" as "just east", "Jaws East", "this? East local government" (22 Dec 2026: one caller was told there was
    // no information, and another got the six projects minutes later). Not "just south of Mangu".
    .replace(/\b(?:just|jaws|joss|joes|joe['’]s)\s+(north|south|east)\b(?!\s+of\b)/gi, (_m, side: string) => `Jos ${side[0].toUpperCase()}${side.slice(1).toLowerCase()}`)
    // Jos East is the only Local Government with "East" in its name.
    .replace(/(?<!\bjos\s)\beast\s+(local\s+government|lga)\b/gi, 'Jos East $1')
    .replace(/\b(?:jaws|joss)\b/gi, 'Jos')
    .replace(/\bshanda[mn]\b/gi, 'Shendam')
    .replace(/\bmanguru\b/gi, 'Mangu')
    // "Mango" is Mangu only where a place is meant, never the fruit.
    .replace(/\bmango(?=\s+(?:roads?|projects?|local\s+government|lga)\b)/gi, 'Mangu')
    .replace(/\b(projects?|roads?)\b([^.?!]*?)\bin\s+mango\b/gi, '$1$2in Mangu')
    .replace(/\br[\s.]*a[\s.]*(?:a[\s.]*)?m[\s.]*p\b(?=\s+(?:projects?|roads?)\b)|\bR[\s.]*A[\s.]*A[\s.]*M[\s.]*P\b|\bRAMP\b/g, 'RAAMP')
    // "Projects executed by Ram" (23 Dec 2026: one caller was told there was no information). Never the animal.
    .replace(/\b(projects?|roads?)\b([^.?!]*?)\bby\s+(?:the\s+)?ram(?:p|ps|s)?\b/gi, '$1$2by RAAMP')
    .replace(/\bwhat\s+(has|did|is)\s+(?:the\s+)?ram(?:p|ps)?\s+(done|do|doing|achieved|built)\b/gi, 'what $1 RAAMP $2')
    .replace(/\b(?:root|rude|rode|rote)\s+(project|projects|work|works|construction|rehabilitation|repair|repairs)\b/gi, 'road $1')
    .replace(/\b(project|projects)\s+(?:on|for)\s+(?:root|rude|rode|rote)s?\b/gi, '$1 on roads')
    .replace(/\b(?:anamo|anamu)\b/gi, 'Namu')
    .replace(/\b(?:governor|gov\.?)\s+langtang\b/gi, 'Governor Lalong')
    .replace(/\bbokkno\s+lalong\b/gi, 'Governor Lalong')
    .trim();
}

/**
 * How many Local Governments there are, and which: the 17 in data/plateau-locations.json. Null for any other question.
 * 22 Dec 2026: a caller who asked was told "I don't have that information".
 */
export function plateauLgaFact(query: string): string | null {
  const q = query.toLowerCase().replace(/[^a-z0-9' ]+/g, ' ').replace(/\s+/g, ' ');
  const lga = '(?:local governments?(?: areas?| councils?)?|lgas?)';
  if (/\b(chair\w*|council+ors?|wards?|projects?|offices?|ministry|commissioner|elections?|budget|allocations?)\b/.test(q)) return null;
  const count = new RegExp(`\\b(?:how many|number of|total) (?:${lga})\\b`).test(q);
  const list = new RegExp(`\\b(?:list|names?|mention|what are|which are|tell me)\\b.*\\b(?:the|all)?\\s*${lga}\\b.*\\bplateau\\b`).test(q);
  if (!count && !list) return null;
  const names = loadPlateauLocations().lgas.map((l) => l.name);
  if (!names.length) return null;
  return `Plateau State has ${names.length} Local Government Areas: ${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}.`;
}
