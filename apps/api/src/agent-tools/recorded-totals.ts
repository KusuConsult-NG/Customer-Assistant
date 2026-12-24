import * as fs from 'fs';
import * as path from 'path';

/**
 * State-wide totals callers ask for, from data/recorded-totals.json. Calls of 23 Dec 2026: "how many schools have been
 * constructed, and how many new teachers recruited?" and "what has the internal revenue service generated?" were
 * answered "I don't have the exact figures", while the records held most of them under titles no question matches.
 */
type Topic = 'schools' | 'teachers' | 'revenue' | 'support';
let cached: Partial<Record<Topic, { text: string }>> | null = null;
export function recordedTotal(topic: Topic): string {
  if (!cached) {
    const file = [path.resolve(process.cwd(), 'data'), ...['../../../../data', '../../../../../data'].map((d) => path.resolve(__dirname, d)), path.resolve(process.cwd(), '../../data')]
      .map((d) => path.join(d, 'recorded-totals.json'))
      .find((f) => fs.existsSync(f));
    cached = file ? JSON.parse(fs.readFileSync(file, 'utf8')) : {};
  }
  return cached![topic]?.text ?? '';
}

const RECRUITED = '(?:recruited|employed|hired|engaged)';
/** Teachers already taken on, never a question about getting a job. */
export const ASKS_TEACHERS_RE = new RegExp(
  `\\bteachers?\\b[^.?!]*\\b${RECRUITED}\\b|\\b${RECRUITED}\\b[^.?!]*\\bteachers?\\b|\\b(?:how many|number of)\\b[^.?!]*\\bteachers\\b`,
  'i',
);

const REVENUE_RE = /\b(IGR|internally generated|internal revenue|PSIRS|(?:non[\s-]*)?PAYE|tax(?:es)? (?:revenue|collected|generated)|tax was collected)\b/i;
const AMOUNT_RE = /\b(how much|generat\w+|collect\w+|revenue|raised|realised|realized|total|figures?|target|20\d\d)\b/i;
/** A budget projects revenue: the budget record answers that. The rest are a taxpayer's own business, or the office itself. */
const NOT_TOTALS_RE = /\b(budget\w*|project(?:ed|ion)s?|how (?:do|can|to|does)|where|who|chairman|head|phone|number|contact|address|office|email|register|clearance|certificate|receipt|my tax|road tax|functions?|departments?)\b/i;

/** What the State has collected, when that is the question; null otherwise. */
export function revenueFigures(question: string): string | null {
  // The office's own name says "revenue": on its own that is not a question about money.
  const rest = question.replace(/\b(?:plateau state )?internal revenue(?: service)?\b/gi, ' ');
  if (!REVENUE_RE.test(question) || !AMOUNT_RE.test(rest) || NOT_TOTALS_RE.test(question)) return null;
  const text = recordedTotal('revenue');
  // Asked about 2026, the model gave the target and left out the 2025 total (2 real-model answers of 3).
  return text ? `${text} (Whichever year they asked about, give the latest published total and its year as well.)` : null;
}

const IN_NEED_RE = /\b(widows?|elderly|aged|older (?:people|persons?|women|men|citizens)|old (?:people|persons?|women|woman|men|man|age)|senior citizens|poor(?:est)? (?:people|households?|families)|vulnerable|social register|cash transfers?)\b/i;
const HELP_RE = /\b(help|support|assist\w*|welfare|benefits?|giv\w+|dey give|grants?|palliatives?|programmes?|programs?|empower\w*|cash transfers?|social register|eligib\w*|apply)\b/i;
const NOT_SUPPORT_RE = /\b(who (?:is|heads?|runs?)|commissioner|hospitals?|phone|number|address|budget\w*|projects?|PLASCHEMA|insurance)\b/i;

/** What the State has for widows, older people and the poorest: two practice callers were told there was no information (24 Dec 2026). */
export function supportAnswer(question: string): string | null {
  if (!IN_NEED_RE.test(question) || !HELP_RE.test(question) || NOT_SUPPORT_RE.test(question)) return null;
  return recordedTotal('support') || null;
}
