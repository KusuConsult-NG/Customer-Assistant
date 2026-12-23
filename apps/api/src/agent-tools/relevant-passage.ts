/**
 * The part of the retrieved knowledge that answers THIS question.
 *
 * search-knowledge used to return the first 500 characters of the single top
 * result. For a long document that is its title and first entry, whatever was
 * asked: a live call asked for the Speaker of the House of Assembly and three
 * commissioners, the tool returned the same Agriculture paragraph three
 * times, and the model filled in every other name itself — on a State
 * Government line, which is the fabrication invariant 1 forbids.
 *
 * So: score every line of the top results by how many query words it holds,
 * keep the matching lines (with the line before each, which is usually the
 * heading that says what the line is about), in document order, up to a
 * budget. When nothing matches, say so by returning null — the caller then
 * tells the citizen it does not have the detail, rather than reading out an
 * unrelated paragraph that the model will treat as an answer.
 */
const STOP = new Set([
  'what', 'who', 'whom', 'which', 'when', 'where', 'how', 'the', 'and', 'for', 'are', 'was', 'were', 'is',
  'current', 'currently', 'please', 'kindly', 'tell', 'about', 'with', 'from', 'that', 'this', 'these', 'those',
  'state', 'plateau', 'name', 'names', 'there', 'their', 'they', 'them', 'have', 'has', 'had', 'does', 'did',
  'doing', 'done', 'want', 'know', 'need', 'give', 'list', 'show', 'find', 'hear', 'share', 'check', 'look',
  'many', 'much', 'some', 'more', 'most', 'all', 'also', 'only', 'just', 'very', 'really', 'serving', 'government',
  'administration', 'alongside', 'details', 'information', 'question', 'answer', 'help', 'assist', 'people', 'person',
  'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine', 'ten', 'into', 'onto', 'over', 'under',
  'been', 'being', 'make', 'made', 'called', 'calling',
  // Question words that are also inside common words or names: "What CAN I do in Jos this Christmas?"
  // matched "(CAN)", the Christian Association of Nigeria, and that one line could push out the lineup.
  'can', 'could', 'will', 'would', 'should', 'you', 'your', 'any', 'get',
]);

/** Lightweight singularization so "commissioners" matches "commissioner" and "ministries" matches "ministry". */
export function stemWord(word: string): string {
  if (word.length >= 6 && word.endsWith('ies')) return `${word.slice(0, -3)}y`;
  if (word.length >= 5 && word.endsWith('es') && /(ches|shes|xes|zes|sses)$/.test(word)) return word.slice(0, -2);
  if (word.length >= 5 && word.endsWith('s') && !word.endsWith('ss')) return word.slice(0, -1);
  return word;
}

export function queryTerms(query: string): string[] {
  return [...new Set(
    query
      .toLowerCase()
      .split(/[^a-z0-9]+/)
      .filter((w) => w.length > 2 && !STOP.has(w))
      .map(stemWord)
      .filter((w) => w.length > 2 && !STOP.has(w)),
  )];
}

/** Whether a line looks like a section heading (markdown `# ...` or short title line without a trailing period/colon). */
function isSectionHeading(line: string, nextLine?: string): boolean {
  if (/^#{1,4}\s+\S/.test(line)) return true;
  if (!nextLine) return false;
  if (line.length > 90 || /[.?!:;]$/.test(line)) return false;
  // A heading typically has no ": " key-value pair inside it and precedes a list item or longer body line
  if (line.includes(': ')) return false;
  return /^[-*•\d]/.test(nextLine) || nextLine.includes(': ') || nextLine.length > line.length + 15;
}

export function relevantPassage(contents: string[], query: string, budget = 1200): string | null {
  const terms = queryTerms(query);
  if (terms.length === 0) return null;

  const hitsIn = (line: string) => {
    const lower = line.toLowerCase();
    return terms.filter((t) => lower.includes(t)).length;
  };
  // A line must carry most of the question's distinctive words, not one stray word —
  // and when some line carries EVERY one, prefer that precision. Cap threshold at 3
  // so long natural-language questions (6+ words) don't discard valid multi-line answers.
  const exactFullMatch = contents.some((c) => c.split('\n').some((l) => hitsIn(l) === terms.length));
  const threshold = exactFullMatch
    ? terms.length
    : Math.min(3, Math.max(1, Math.ceil(terms.length / 2)));

  // A document the question names by its title is read before excerpts from
  // others: it is what was asked for, and in rank order the budget could be
  // spent on stray matching lines elsewhere before reaching it.
  const titleMatches = (c: string) => {
    const [first, second] = c.split('\n').map((l) => l.trim()).filter(Boolean);
    if (!first) return false;
    return hitsIn(/^also known as\b/i.test(second ?? '') ? `${first} ${second}` : first) >= threshold;
  };
  const ordered = [...contents.filter(titleMatches), ...contents.filter((c) => !titleMatches(c))];

  const picked: string[] = [];
  let used = 0;
  for (const content of ordered) {
    const lines = content.split('\n').map((l) => l.trim()).filter(Boolean);
    const keep = new Set<number>();
    // A question about the DOCUMENT as a whole — its title carries the
    // question's words — is answered with the whole document.
    const heading = /^also known as\b/i.test(lines[1] ?? '') ? `${lines[0]} ${lines[1]}` : lines[0] ?? '';
    if (lines.length > 0 && hitsIn(heading) >= threshold) {
      lines.forEach((_, i) => keep.add(i));
    }
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      if (hitsIn(line) >= threshold) {
        if (i > 0) keep.add(i - 1);
        keep.add(i);
        // Section-aware expansion: when a section heading matches (e.g.
        // "Current State Commissioners (Executive Council)"), keep the entire
        // section underneath it until the next section heading so bullet lists
        // are never dropped.
        if (i > 0 && isSectionHeading(line, lines[i + 1])) {
          for (let j = i + 1; j < lines.length; j++) {
            if (isSectionHeading(lines[j], lines[j + 1])) break;
            keep.add(j);
          }
        }
      }
    }
    for (const i of [...keep].sort((a, b) => a - b)) {
      if (used + lines[i].length + 1 > budget) return picked.length ? picked.join('\n') : null;
      picked.push(lines[i]);
      used += lines[i].length + 1;
    }
  }
  return picked.length ? picked.join('\n') : null;
}

export interface SearchHitLike {
  documentId?: string;
  content?: string;
  score?: number;
}

/**
 * Reciprocal Rank Fusion (RRF) across Qdrant vector hits and Postgres keyword
 * rescue hits. Documents/chunks found by BOTH retrieval paths rise to the top,
 * while exact-name/acronym matches missed by pure embeddings are preserved.
 */
export function mergeHybridResults<T extends SearchHitLike>(
  vectorResults: T[],
  keywordResults: T[],
  maxItems = 8,
): T[] {
  const k = 60;
  const byKey = new Map<string, { item: T; rrf: number }>();
  const keyOf = (r: T, idx: number, prefix: string) =>
    // The passage, not only its document: a long document's other passage, found by its words, is a result of its own.
    r.documentId ? `doc:${r.documentId}:${String(r.content ?? '')}` : `txt:${prefix}:${idx}:${String(r.content ?? '').slice(0, 80)}`;

  vectorResults.forEach((item, idx) => {
    const key = keyOf(item, idx, 'v');
    const cur = byKey.get(key);
    const add = 1 / (k + idx + 1);
    if (cur) cur.rrf += add;
    else byKey.set(key, { item, rrf: add });
  });

  keywordResults.forEach((item, idx) => {
    const key = keyOf(item, idx, 'k');
    const cur = byKey.get(key);
    const add = 1 / (k + idx + 1);
    if (cur) cur.rrf += add;
    else byKey.set(key, { item, rrf: add });
  });

  return [...byKey.values()]
    .sort((a, b) => b.rrf - a.rrf)
    .slice(0, maxItems)
    .map((x) => x.item);
}
