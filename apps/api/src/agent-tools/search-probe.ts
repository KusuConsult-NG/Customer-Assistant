/**
 * What the phone line's knowledge search (search-knowledge) answers for a set
 * of questions, against THIS server's index. Read-only: it searches and
 * prints, nothing is written. Made to reproduce a search miss before fixing it
 * (audit finding V4, call 95994c45: "projects in Kwan Pan" was declined, though
 * the index holds the State's projects by LGA).
 *
 *   node apps/api/dist/agent-tools/search-probe.js SLUG                 # the Qua'an Pan spellings
 *   node apps/api/dist/agent-tools/search-probe.js SLUG "question" ...  # your own questions
 *
 * Prints, per question: whether the search found anything, where the answer
 * came from (faq / knowledge), how long it is, whether it names the place
 * asked about, and its first few hundred characters. Costs one embedding per
 * question.
 */
import { prisma } from '@ace/database';
import { AgentToolsService } from './agent-tools.service';
import { KnowledgeService } from '../knowledge/knowledge.service';

export const QUAAN_PAN_QUESTIONS = [
  "What projects are in Qua'an Pan?",
  'What projects are in Quaan Pan?',
  'What projects are in Kwan Pan?',
  'What projects are in Quan Pan?',
  'What projects are in Kwanpan?',
  'Projects in Kwan Pan local government',
  'What projects are in Shendam?',
];

/** The place a question asks about, as the index spells it, for the "names the place" column. */
export function placeAskedAbout(question: string): RegExp | null {
  if (/k?w?u?a'?a?n\s?pan|quan\s?pan|kwan\s?pan/i.test(question)) return /qua'?an\s?pan/i;
  const m = /\bin ([A-Z][a-z]+(?: [A-Z][a-z]+)?)/.exec(question);
  return m ? new RegExp(m[1], 'i') : null;
}

async function main() {
  const [slug, ...asked] = process.argv.slice(2);
  if (!slug) throw new Error('usage: search-probe.js SLUG ["question" ...]');
  const org = await prisma.organization.findUnique({ where: { slug }, select: { id: true } });
  if (!org) throw new Error(`no agency with slug "${slug}"`);
  const questions = asked.length ? asked : QUAAN_PAN_QUESTIONS;
  // Only the knowledge search is used; the other services this class needs are for other tools.
  const tools = new AgentToolsService(null as any, null as any, new KnowledgeService(), null as any, null as any, null as any);
  for (const q of questions) {
    const started = Date.now();
    const r: any = await tools.searchKnowledge(org.id, q);
    const speak = String(r?.speak ?? '');
    const place = placeAskedAbout(q);
    const names = place ? (place.test(speak) ? 'yes' : 'NO') : '-';
    console.log(`\n== ${q}`);
    console.log(`   ok=${r?.ok} source=${r?.data?.source ?? 'none'} chars=${speak.length} names_place=${names} ms=${Date.now() - started}`);
    console.log(`   ${speak.replace(/\s+/g, ' ').slice(0, 400)}${speak.length > 400 ? '…' : ''}`);
  }
  await prisma.$disconnect();
}

if (require.main === module) {
  main().catch((e) => {
    console.error(`search-probe failed: ${e?.message ?? e}`);
    process.exit(1);
  });
}
