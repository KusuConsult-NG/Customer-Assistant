import {
  ConversationContext,
  OrchestrationResult,
  HandoffReason,
  ChannelType,
} from '@ace/shared-types';
import { createSelfieRequest, prisma, selfieUploadUrl, withWhatsAppCredentials, normalizePhoneNumber, phoneNumberVariants, createTicketWithUniqueNumber, upsertEnrollee, Prisma, isOverlapViolation as isSlotTakenError, withDeadlockRetry, findAvailableSlots, serviceHoursFrom, callbackReference, bookingReference, newReference, nextServiceTime, outboundContactHoursFrom, ensureContactForPhone, loadServiceCatalogue, seedCatalogue, canRegister, formatLagos, BUSY_BOOKING_STATUSES, recordAgencyAuditBestEffort, isPlaceholderContactName, classifyComplaint, wantsAnonymity, looksLikeComplaint, PLATEAU_LGAS, recordKnowledgeGap, bestFaqMatch, combineFaqAndKnowledge, stitchChunks, callbackPromise, withCitizenCallbackLock } from '@ace/database';
import {
  detectLanguage, asLanguage, t, LANGUAGE_NAMES, SPEAKABLE_LANGUAGES,
  explicitLanguageRequest, wantsLanguageMenu, parseLanguageChoice, LANGUAGE_MENU_MARKER,
  type Language,
} from './languages';
export {
  detectLanguage, asLanguage, t, LANGUAGE_NAMES, SUPPORTED_LANGUAGES, SPEAKABLE_LANGUAGES,
  explicitLanguageRequest, wantsLanguageMenu, parseLanguageChoice, LANGUAGE_MENU_MARKER,
} from './languages';
export type { Language } from './languages';
import {
  advanceFlow, asFlowState, beginFlow, isStale, describeFlowState,
  type FlowDefinition, type FlowState, type FlowSnapshot,
} from './flows';
export * from './flows';
import { ENROLLMENT_FLOW, ENROLLMENT_FLOW_NAME } from './enrollment-flow';
export {
  ENROLLMENT_FLOW, ENROLLMENT_FLOW_NAME,
  ENROLLMENT_FIELDS, MANDATORY_ENROLLMENT_FIELDS, type EnrollmentField,
} from './enrollment-flow';
import {
  RESCHEDULE_FLOW, RESCHEDULE_FLOW_NAME, OPTIONS_KEY, chosenOption,
  type RescheduleOption,
} from './reschedule-flow';
export * from './reschedule-flow';
import { CANCEL_FLOW, CANCEL_FLOW_NAME } from './cancel-flow';
import { CALLBACK_FLOW, CALLBACK_FLOW_NAME, chosenWindow } from './callback-flow';
export { CANCEL_FLOW, CANCEL_FLOW_NAME } from './cancel-flow';
export { CALLBACK_FLOW, CALLBACK_FLOW_NAME, CALLBACK_WINDOWS } from './callback-flow';
import {
  BOOKING_FLOW, BOOKING_FLOW_NAME, SLOTS_KEY, SERVICE_KEY,
  chosenSlot, serviceOf, type BookableSlot,
} from './booking-flow';
export * from './booking-flow';
import {
  RESERVATION_FLOW, RESERVATION_FLOW_NAME, TABLE_SLOTS_KEY,
  chosenTableSlot, partySizeOf,
} from './reservation-flow';
export * from './reservation-flow';
import { TARGETS_KEY, chosenTarget, type AppointmentTarget } from './appointment-targets';
export * from './appointment-targets';
import { WhatsAppCloudClient } from '@ace/whatsapp-sdk';
import { chatCompletionsUrl, embeddingsUrl, llmConfig } from './llm';

export * from './llm';
import { detectEmergency, emergencyReply } from './emergency';
import { answerBudgetQuestion, answerProjectQuestion, looksLikeProjectQuestion, type StructuredAnswer } from './budget-answers';
import {
  asksAboutExistingCase, asksForAnAppointment, asksToRegister, caseReferencesIn,
  isInformationQuestion, isOnlyGreeting, reportedPart, wantsAPerson,
} from './message-shape';

/**
 * What a citizen is told when their report becomes a case. Promises exactly
 * what is true: a reference, that it is recorded and will be assigned, and
 * whether their name is withheld. It does NOT promise a fix or a date — the
 * service deadline is an internal target, not something the State has
 * committed to this citizen.
 */
function caseOpenedReply(r: { ticketNumber: string; category: string; anonymous: boolean; lga: string | null; sensitive: boolean }): string {
  const what = r.category === 'other' ? 'your report' : `your ${r.category.replace(/_/g, ' ')} report`;
  const parts = [
    `I've recorded ${what}${r.lga ? ` in ${r.lga}` : ''}. Your case reference is *${r.ticketNumber}* — please keep it.`,
    `An officer will review it and assign it to the responsible office. You can quote the reference to ask for an update.`,
  ];
  if (r.anonymous) parts.push(`As you asked, your name will not be shared with the office handling it.`);
  if (r.sensitive) parts.push(`Because of what it concerns, it will be handled confidentially.`);
  if (!r.lga) parts.push(`If you can, tell me the LGA and community where this is, so it reaches the right office.`);
  return parts.join(' ');
}
/** What a citizen is told about each stage. No officer, office or date. */
const CASE_STAGE_TEXT = {
  RECEIVED: 'case_stage_received',
  CLASSIFIED: 'case_stage_received',
  ASSIGNED: 'case_stage_assigned',
  UNDER_REVIEW: 'case_stage_review',
  ACTION_IN_PROGRESS: 'case_stage_action',
  RESOLVED: 'case_stage_resolved',
  CLOSED: 'case_stage_closed',
  REOPENED: 'case_stage_reopened',
} as const;
/** How many cases are listed when no reference was given. */
const CASES_LISTED = 5;

export * from './budget-answers';
export * from './emergency';

// ─── Types ───────────────────────────────────────────────────────────────────

export interface QdrantSearchResult {
  chunkId: string;
  documentId: string;
  content: string;
  score: number;
  /**
   * The document this chunk came from, when the search knows it.
   *
   * It is shown to the model alongside the chunk, and that is not cosmetic.
   * Chunking is blind to structure — 1800 characters with a 10% overlap — so a
   * chunk taken from the middle of an agency's description frequently contains
   * none of its names. Handing the model "Office: Joseph Gomwalk Secretariat,
   * Jos. Email: ..." with nothing saying whose office it is invites it to
   * attach those details to whichever agency the citizen asked about, which is
   * how a citizen gets sent to the wrong ministry with a straight face.
   *
   * Optional because the Qdrant path does not currently carry it in its
   * payload; absent, the context is exactly what it was before.
   */
  title?: string;
}

// ─── Constants ───────────────────────────────────────────────────────────────

/**
 * Maximum characters we pass as a RAG query to the vector store.
 * Prevents excessive embedding token cost and latency on long messages.
 * At ~4 chars/token, 500 chars ≈ 125 tokens — sufficient for semantic search.
 */
const RAG_QUERY_MAX_CHARS = 500;

/**
 * Maximum number of chunks to retrieve per query.
 *
 * Was 3, "to prevent context bloat" — and the answers were incomplete because
 * of it: a question whose answer spans a document (a whole events lineup, every
 * commissioner) got a third of it, and the model answered from the third. The
 * context is bounded by RAG_CONTEXT_MAX_CHARS instead.
 */
const RAG_TOP_K = 6;

/**
 * A document this short is given to the model WHOLE when any part of it
 * matched, so a list is never answered from its first chunk. Chunks are about
 * 1,800 characters, so eight is roughly a 14,000-character document.
 */
const RAG_WHOLE_DOCUMENT_MAX_CHUNKS = 12;

/** Upper bound on the knowledge text placed in one prompt. */
const RAG_CONTEXT_MAX_CHARS = 24_000;

/**
 * Reply budget for a TEXT channel. 400 tokens (~300 words) cut a complete
 * answer off mid-list. Voice keeps the short budget: it is spoken.
 */
const TEXT_REPLY_MAX_TOKENS = 1_600;
const VOICE_REPLY_MAX_TOKENS = 400;

/**
 * Embedding model and its output dimensionality.
 *
 * These MUST match what document.worker.ts writes, or query vectors will not be
 * comparable with stored ones (Qdrant rejects a dimension mismatch outright).
 */
// Read through llmConfig() so a free OpenAI-compatible provider can be used
// without editing code (see llm.ts). Read per call, not captured at import:
// tests and scripts set these after this module is loaded.
/**
 * Whether `kw` starts a word in `text`: 'word' when it is the whole word,
 * 'prefix' when a longer word begins with it ("fest" in "festival"), null
 * when it only appears inside another word ("fest" in "manifest").
 */
function wordHit(text: string, kw: string): 'word' | 'prefix' | null {
  const at = new RegExp(`(^|[^a-z0-9])${kw.replace(/[^a-z0-9]/g, '')}([a-z0-9]?)`, 'g');
  let found: 'word' | 'prefix' | null = null;
  for (const m of text.matchAll(at)) {
    if (!m[2]) return 'word';
    found = 'prefix';
  }
  return found;
}

/**
 * A keyword found in more than this share of an agency's knowledge chunks is
 * too common to choose between documents ("plateau", "state"). See
 * postgresFullTextFallback.
 */
const COMMON_KEYWORD_SHARE = 0.2;

const EMBEDDING_MODEL = () => llmConfig().embeddingModel;
const EMBEDDING_DIMENSIONS = () => llmConfig().embeddingDimensions;

/**
 * Appointment duration in minutes. Should come from organization config in a
 * future iteration — currently a platform-wide default.
 */
const DEFAULT_APPOINTMENT_DURATION_MINUTES = 30;

/**
 * How long a caller's search may wait on the vector path, embedding and Qdrant
 * together, before the PostgreSQL search answers instead. A provider that
 * accepts the request and stalls raises no error, so without this the phone
 * line waited in silence for as long as it stalled.
 */
const VECTOR_SEARCH_TIMEOUT_MS = 3_000;
/** Indexing documents in batches: nobody is waiting on the line. */
const BATCH_EMBEDDING_TIMEOUT_MS = 60_000;

/**
 * How many free slots a reschedule offers, and how many appointments it lists.
 *
 * Small on purpose. This is read on a phone, often as one WhatsApp message, and
 * a list nobody finishes reading is a list nobody chooses from.
 */
const RESCHEDULE_OPTIONS_OFFERED = 5;

/** A table is held for longer than a consultation. */
const RESERVATION_DURATION_MINUTES = 90;

/**
 * What is already taken, for this engine.
 *
 * The only thing either engine supplies to the shared availability search —
 * everything that decides what "free" means lives in `@ace/database`, so the
 * agent and the orchestrator cannot offer different times for the same diary.
 */
const busyIn = (organizationId: string) => (from: Date, to: Date) =>
  prisma.booking.findMany({
    where: {
      organizationId,
      status: { in: BUSY_BOOKING_STATUSES as unknown as string[] } as any,
      startTime: { gte: from, lte: to },
    },
    select: { startTime: true, endTime: true },
  });
const RESCHEDULE_TARGETS_LISTED = 5;

/** Prior turns handed to the LLM as conversational context. */
const MAX_HISTORY_TURNS = 12;

// ─── Time helpers ────────────────────────────────────────────────────────────

/**
 * West Africa Time is UTC+1 year-round (no daylight saving), so the offset is a
 * constant. This matters because the previous code used `Date#setHours`, which
 * applies the *server's* local timezone — on a UTC host (every container in
 * render.yaml) "10:00 AM Lagos time" was actually written as 10:00 UTC, i.e. 11:00
 * in Lagos, and then re-rendered with `toLocaleString('en-NG', { timeZone })` so the
 * customer was quoted an hour later than the slot that was reserved.
 */
// ─── Message parsing helpers ─────────────────────────────────────────────────

/**
 * True when the customer is asking whether they are talking to a machine.
 *
 * Answering honestly is not optional: disclosure on request is required in several
 * of the markets this platform targets (California B.O.T. Act §17941, EU AI Act
 * Art. 50), and this code used to actively deny it.
 */
/**
 * "Are you a bot?", however it is phrased.
 *
 * ── Why this is not a phrase list any more ──────────────────────────────────
 *
 * It was, and the list had `am i talking to a machine`, `am i talking to a
 * robot` and `am i talking to a bot` — but not `am i talking to a real
 * person`, which is how people actually ask it on a PHONE CALL. That phrasing
 * missed, fell through to the model, and when the model was unreachable the
 * caller was handed to a queue having never been told they were speaking to an
 * AI. Admitting to being an AI when asked is a regulatory requirement, so a
 * matcher that depends on guessing the exact wording is the wrong shape.
 *
 * So it is a frame plus a noun: an interrogative about the thing they are
 * talking to ("are you…", "is this…", "am i speaking to…") combined with
 * anything that names a person or a machine.
 *
 * ── Why the frame is required ───────────────────────────────────────────────
 *
 * "I want to speak to a human" and "put me through to a real person" contain
 * the same nouns and are the OPPOSITE request — they are escalations, and
 * answering them with a disclosure would strand somebody who asked for help.
 * The difference is grammatical: `am i speaking to a human` is a question
 * about the assistant, `can i speak to a human` is a request for a person. The
 * `am i` frame matches only the first.
 */
function isAiDisclosureQuestion(lowerInput: string): boolean {
  const NOUN = String.raw`(?:an?\s+)?(?:a\.?i\.?|ai|bot|robot|machine|computer|software|program(?:me)?|human(?:\s+being)?|real\s+(?:person|human)|live\s+(?:person|human|agent)|person)`;

  const FRAMES = [
    // "are you a bot", "are you human", "r u a robot"
    String.raw`\b(?:are|r)\s+(?:you|u)\s+(?:really\s+)?${NOUN}\b`,
    // "is this a bot", "is that a real person", "is this an automated system"
    String.raw`\bis\s+(?:this|that|it)\s+(?:really\s+)?${NOUN}\b`,
    // "am i talking to a real person", "am i speaking with a human"
    String.raw`\bam\s+i\s+(?:talking|speaking|chatting|dealing)\s+(?:to|with)\s+${NOUN}\b`,
    // "who am i speaking to" / "who am i talking to"
    String.raw`\bwho\s+am\s+i\s+(?:talking|speaking)\s+(?:to|with)\b`,
    // "is this automated", "are you automated", "is this a recording"
    String.raw`\b(?:is\s+(?:this|that|it)|are\s+you)\s+(?:an?\s+)?(?:automated|auto|recorded|recording|pre-?recorded)\b`,
  ];

  return FRAMES.some((f) => new RegExp(f).test(lowerInput));
}

/** "table for 6", "party of four", "6 people" → 6 */
function extractPartySize(text: string): number | null {
  const WORDS: Record<string, number> = {
    one: 1, two: 2, three: 3, four: 4, five: 5, six: 6,
    seven: 7, eight: 8, nine: 9, ten: 10, twelve: 12,
  };

  const numeric = text.match(/\b(?:for|of|party of|table for)\s+(\d{1,2})\b/i)
    ?? text.match(/\b(\d{1,2})\s*(?:people|persons|guests|pax)\b/i);
  if (numeric) {
    const n = parseInt(numeric[1], 10);
    if (n >= 1 && n <= 50) return n;
  }

  const worded = text.match(/\b(?:for|of|party of|table for)\s+(one|two|three|four|five|six|seven|eight|nine|ten|twelve)\b/i);
  if (worded) return WORDS[worded[1].toLowerCase()] ?? null;

  return null;
}

/**
 * Phrases that mean "do something to the booking I already have".
 *
 * ── Why these are module constants and not inline ────────────────────────────
 *
 * They were declared inside their own branches, several sections below the
 * branch that CREATES a booking — and that branch triggered on the bare word
 * "appointment". So it matched first, every time:
 *
 *     "cancel my appointment"      → created a second appointment
 *     "when is my appointment"     → created an appointment
 *     "reschedule my appointment"  → created an appointment
 *
 * A customer trying to cancel was told "I've put you down for..." and left with
 * two bookings and nothing cancelled. Hoisting them here is what lets the
 * create branches ask "is this actually about an existing booking?" before
 * acting, which is the only ordering that cannot silently break again when
 * somebody adds a phrase.
 */
export const CHECK_BOOKING_PHRASES = [
  'my booking', 'my appointment', 'my reservation', 'check my booking',
  'when is my appointment', 'booking status', 'reservation status', 'view my booking',
];

export const CANCEL_BOOKING_PHRASES = [
  'cancel my booking', 'cancel my appointment', 'cancel appointment',
  'cancel my reservation', 'cancel reservation', 'i want to cancel',
  'please cancel', 'cancel booking',
];

/**
 * Asking to be rung back.
 *
 * Checked BEFORE the booking phrases, because "call me back about my
 * appointment" contains "my appointment" and would otherwise be answered with
 * a booking lookup — the same class of collision the note below describes for
 * cancel-vs-status.
 */
export const CALLBACK_PHRASES = [
  'call me back', 'call back', 'callback', 'ring me back', 'ring me',
  'call me later', 'can someone call me', 'someone call me', 'please call me',
  'have someone call', 'return my call', 'phone me back',
];

export const wantsCallback = (lowerInput: string): boolean =>
  CALLBACK_PHRASES.some((p) => lowerInput.includes(p));

export const RESCHEDULE_PHRASES = [
  'reschedule', 'change my appointment', 'move my booking', 'postpone',
  'change my booking', 'change my reservation', 'move my reservation',
  'different time', 'another time', 'change the date',
];

/**
 * NEXT_UPCOMING — how every "my booking" lookup in this file is scoped.
 *
 * Two rules, applied together at each site:
 *
 *   `<time>: { gte: new Date() }` + `orderBy: <time> asc`
 *       The NEXT one, not the latest. These ordered descending with no lower
 *       bound, so a customer with an appointment this Friday and another next
 *       month was told about next month — and "cancel my appointment" cancelled
 *       next month while Friday silently stayed. Past bookings were in scope
 *       too, offered as though they were still to come, while the empty-result
 *       wording said "I can't find an upcoming appointment".
 *
 *   `contact: { phoneNumber: { in: phoneNumberVariants(phone) } }`
 *       Every stored shape, not an exact match. The same person arrives as
 *       "+234…" on a call and "234…" on WhatsApp, so an exact match made a
 *       booking taken on one channel invisible from the other. That is the bug
 *       phoneNumberVariants exists to remove; these sites filter through the
 *       relation rather than the contact, which is why the original sweep
 *       missed them.
 *
 * The refund lookup deliberately does NOT follow this: it wants the most recent
 * PAST booking to refund, so it keeps `desc` and no lower bound.
 */

/** True when the customer is talking about a booking they already have. */
export function isAboutExistingBooking(lowerInput: string): boolean {
  return [...CHECK_BOOKING_PHRASES, ...CANCEL_BOOKING_PHRASES, ...RESCHEDULE_PHRASES].some((p) =>
    lowerInput.includes(p)
  );
}

export const wantsToCancel = (lowerInput: string): boolean =>
  CANCEL_BOOKING_PHRASES.some((p) => lowerInput.includes(p));

export const wantsToReschedule = (lowerInput: string): boolean =>
  RESCHEDULE_PHRASES.some((p) => lowerInput.includes(p));

/**
 * Precedence, most specific first: cancel and reschedule beat "check", and all
 * three beat "book".
 *
 * Without this, guarding only the create branches moved the bug instead of
 * fixing it — "cancel my appointment" contains "my appointment", so the status
 * branch answered with the booking's details and cancelled nothing. Less
 * destructive than creating a second appointment, and still the wrong answer to
 * the question asked.
 */
export const wantsStatusOnly = (lowerInput: string): boolean =>
  CHECK_BOOKING_PHRASES.some((p) => lowerInput.includes(p)) &&
  !wantsToCancel(lowerInput) &&
  !wantsToReschedule(lowerInput);

/**
 * Words that are never a service, however they are arranged.
 *
 * A denylist rather than a language model because the cost of a wrong answer is
 * asymmetric: filing a booking under a filler word puts nonsense in a real
 * calendar and reads it back to the customer as if the business offered it,
 * while falling back to the default merely loses a detail a human can add.
 */
const SERVICE_NAME_FILLER = new Set([
  // Articles, pronouns, prepositions.
  'a', 'an', 'the', 'me', 'us', 'my', 'our', 'myself', 'ourselves',
  'it', 'him', 'her', 'them', 'you', 'your', 'some', 'any',
  'to', 'for', 'of', 'and', 'please', 'now', 'today', 'tomorrow', 'new',
  // The trigger verbs themselves. The pattern anchors on the FIRST of them, so
  // "i want to book an appointment" captures "to book an" — the second verb
  // included — and filed the service as "Book". A verb is never a service, and
  // sacrificing the vanishingly rare "book binding" is worth not putting the
  // word "Book" in every calendar.
  'book', 'schedule', 'arrange', 'need', 'want', 'make', 'get', 'have',
  'take', 'set', 'up', 'like', 'would',
]);

/**
 * The generic word for a booking, standing alone.
 *
 * "I want an appointment" names no service — it says the customer wants one.
 * Filing that as a service called "Appointment" reads, in a calendar, exactly
 * like a service the business offers. The default says the same thing and is
 * honest about being a default.
 *
 * Only when the phrase is nothing BUT this word: "dental consultation" keeps
 * every word of what the customer actually asked for.
 */
const GENERIC_BOOKING_WORDS = new Set([
  'appointment', 'appointments', 'consultation', 'session', 'booking', 'slot',
]);

/**
 * Best-effort service name from the customer's own words, so a booking is not
 * always filed as "General Consultation" regardless of what was asked for.
 *
 * ── Why the filtering, and not just the regex ────────────────────────────────
 *
 * "book me an appointment" used to produce the service name "Me an".
 *
 * The capture group sits between the verb and the word "appointment", and the
 * article group only consumes "a"/"an" — so with "me" in the way it consumed
 * nothing and the lazy capture swallowed "me an" instead. The old guard was a
 * denylist of SINGLE words (`^(a|an|the|me|us|it)$`), so "me" alone would have
 * been caught and "me an" sailed through.
 *
 * The customer was then told "I've put you down for *Me an*", and a staff member
 * opened the calendar to a booking for a service that does not exist. Nothing
 * failed; it just wrote nonsense into a real appointment and read it back as
 * fact — which is invariant 1, in the engine that serves every customer today.
 *
 * So filler is now stripped word by word and what remains has to be substantive.
 * A phrase made entirely of filler falls back to the default, which is honest:
 * it says a service was not identified rather than inventing one.
 *
 * (The TIME is a separate matter and deliberately not read from the message —
 * the caller is offered the next free slot and told plainly which one, with an
 * invitation to change it. That is a design decision, not this bug.)
 */
function extractServiceName(text: string): string {
  const match = text.match(/\b(?:book|schedule|arrange|need|want)\s+(?:an?\s+)?([a-z][a-z\s-]{2,40}?)\s*(?:appointment|consultation|session|for|on|at|tomorrow|today|next|please|$)/i);
  const candidate = match?.[1]?.trim();

  if (candidate) {
    // Filter on the lowercased word but keep the customer's own casing: a
    // business that calls it "MRI Scan" should see "MRI Scan" in the calendar.
    const words = candidate
      .split(/\s+/)
      .filter((w) => w && !SERVICE_NAME_FILLER.has(w.toLowerCase()));
    const cleaned = words.join(' ');
    const saysNothing = words.length === 1 && GENERIC_BOOKING_WORDS.has(words[0].toLowerCase());
    if (cleaned.length >= 3 && !saysNothing) {
      return cleaned.replace(/^./, (c) => c.toUpperCase());
    }
  }

  return 'General Consultation';
}

// ─── RAG Service ─────────────────────────────────────────────────────────────

/**
 * QdrantRAGService
 *
 * Production path: Generates an OpenAI embedding for the query text, then
 * performs a vector similarity search against the organization's Qdrant collection.
 *
 * The Qdrant collection name is namespaced per organization (org_{organizationId})
 * to enforce multi-tenant isolation at the vector database layer.
 *
 * Fallback: If the OPENAI_API_KEY is not set, or if Qdrant is unreachable,
 * we fall back to a PostgreSQL full-text ILIKE search. This is NOT equivalent
 * in quality but prevents a complete blackout of the RAG pipeline during outages.
 * The fallback is clearly logged so operators can detect it.
 *
 * Assumption: The Qdrant collection is pre-populated by the KnowledgeService
 * document ingestion pipeline (chunking → embedding → upsert).
 */
export class QdrantRAGService {
  private readonly qdrantUrl: string;
  private readonly apiKey: string | undefined;
  private readonly openAiKey: string | undefined;

  constructor() {
    this.qdrantUrl = process.env.QDRANT_URL || 'http://localhost:6333';
    this.apiKey = process.env.QDRANT_API_KEY;
    this.openAiKey = process.env.OPENAI_API_KEY;
  }

  async searchKnowledgeBase(
    organizationId: string,
    query: string,
    topK: number = RAG_TOP_K
  ): Promise<QdrantSearchResult[]> {
    // Clamp query length to prevent token abuse
    const clampedQuery = query.slice(0, RAG_QUERY_MAX_CHARS);
    const collectionName = `org_${organizationId}`;

    if (this.openAiKey) {
      try {
        const found = await this.onlyPublished(organizationId, await this.vectorSearch(collectionName, clampedQuery, topK));
        // Nothing in the vector index is not "nothing in the knowledge base":
        // documents written by the scripts/ loaders have no vectors until
        // Knowledge -> Reindex is run, and a missing or empty collection
        // answered every question about them with silence. The text search
        // reads the same approved rows.
        if (found.length > 0) return found;
      } catch (vectorErr: any) {
        console.error(JSON.stringify({
          level: 'warn',
          service: 'QdrantRAGService',
          event: 'qdrant_vector_search_failed_using_pg_fallback',
          error: vectorErr.message,
          organizationId,
        }));
      }
    }

    // PostgreSQL full-text fallback
    return this.onlyPublished(organizationId, await this.postgresFullTextFallback(organizationId, clampedQuery, topK));
  }

  /**
   * Drop excerpts from documents that are not APPROVED (PRD §12). A draft, or a
   * withdrawn document, must never answer a citizen — and Qdrant still holds
   * its vectors until they are deleted, so the check is made here, on every
   * search, against the database.
   *
   * Fails CLOSED: if publication status cannot be read, nothing is returned
   * and the citizen gets the honest "I can't answer that" path rather than
   * text nobody can vouch for. The `typeof` guard exists only for the
   * orchestrator unit suites, which mock `@ace/database` without this model.
   */
  private async onlyPublished(organizationId: string, results: QdrantSearchResult[]): Promise<QdrantSearchResult[]> {
    const ids = [...new Set(results.map((r) => r.documentId).filter(Boolean))];
    if (!ids.length) return results;
    const model = (prisma as any).knowledgeDocument;
    if (typeof model?.findMany !== 'function') return results;
    try {
      const published = await model.findMany({
        where: { id: { in: ids }, organizationId, publicationStatus: 'APPROVED' },
        select: { id: true },
      });
      const ok = new Set(published.map((d: { id: string }) => d.id));
      return results.filter((r) => !r.documentId || ok.has(r.documentId));
    } catch {
      return [];
    }
  }

  /**
   * Generate an embedding vector on the configured provider, then query Qdrant.
   */
  private async vectorSearch(collectionName: string, query: string, topK: number): Promise<QdrantSearchResult[]> {
    const signal = AbortSignal.timeout(VECTOR_SEARCH_TIMEOUT_MS);

    // Step 1: Generate embedding
    const embeddingResponse = await fetch(embeddingsUrl(), {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${this.openAiKey}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        model: EMBEDDING_MODEL(),
        input: query,
        dimensions: EMBEDDING_DIMENSIONS(),
      }),
      signal,
    });

    if (!embeddingResponse.ok) {
      const errText = await embeddingResponse.text();
      throw new Error(`OpenAI Embeddings API error: ${embeddingResponse.status} ${errText}`);
    }

    const embeddingData: any = await embeddingResponse.json();
    const queryVector: number[] = embeddingData.data?.[0]?.embedding;

    if (!queryVector || queryVector.length === 0) {
      throw new Error('OpenAI returned an empty embedding vector');
    }

    // Step 2: Qdrant vector search
    const qdrantHeaders: Record<string, string> = { 'Content-Type': 'application/json' };
    if (this.apiKey) qdrantHeaders['api-key'] = this.apiKey;

    const searchResponse = await fetch(`${this.qdrantUrl}/collections/${collectionName}/points/search`, {
      method: 'POST',
      headers: qdrantHeaders,
      body: JSON.stringify({
        vector: queryVector,
        limit: topK,
        with_payload: true,
      }),
      signal,
    });

    if (!searchResponse.ok) {
      const errText = await searchResponse.text();
      throw new Error(`Qdrant search error: ${searchResponse.status} ${errText}`);
    }

    const searchData: any = await searchResponse.json();
    const results: any[] = searchData.result ?? [];

    return results.map((r) => ({
      chunkId: r.payload?.chunkId ?? r.id,
      documentId: r.payload?.documentId ?? '',
      content: r.payload?.content ?? '',
      score: r.score ?? 0,
    }));
  }

  /**
   * Embeds and upserts document chunks into the organization's Qdrant collection,
   * creating the collection if it does not exist.
   *
   * Both inline ingestion paths in KnowledgeService (the Redis-unavailable fallback
   * and website crawling) wrote chunk rows to PostgreSQL and marked the document
   * INDEXED without ever producing a vector, so `searchKnowledgeBase` could not
   * retrieve any of it semantically.
   */
  async upsertChunks(
    organizationId: string,
    chunks: Array<{ chunkId: string; documentId: string; chunkIndex: number; content: string }>
  ): Promise<void> {
    if (chunks.length === 0) return;
    if (!this.openAiKey) {
      throw new Error('OPENAI_API_KEY is not set — embeddings cannot be generated.');
    }

    const collectionName = `org_${organizationId}`;
    await this.ensureCollection(collectionName);

    // Embed in batches: the OpenAI embeddings endpoint accepts an array of inputs,
    // so one request per chunk would be needlessly slow and rate-limit-prone.
    const BATCH = 64;
    for (let i = 0; i < chunks.length; i += BATCH) {
      const batch = chunks.slice(i, i + BATCH);
      const vectors = await this.embedBatch(batch.map((c) => c.content.slice(0, 8000)));

      const points = batch.map((c, idx) => ({
        id: c.chunkId,
        vector: vectors[idx],
        payload: {
          chunkId: c.chunkId,
          documentId: c.documentId,
          organizationId,
          chunkIndex: c.chunkIndex,
          content: c.content,
        },
      }));

      const res = await fetch(`${this.qdrantUrl}/collections/${collectionName}/points?wait=true`, {
        method: 'PUT',
        headers: this.qdrantHeaders(),
        body: JSON.stringify({ points }),
      });

      if (!res.ok) {
        throw new Error(`Qdrant upsert failed (${res.status}): ${(await res.text()).slice(0, 300)}`);
      }
    }
  }

  /**
   * Removes a document's vectors from Qdrant.
   *
   * KnowledgeService.deleteDocument deleted the file and the PostgreSQL rows but left
   * the vectors in place, with a comment claiming the worker would clean them up on
   * re-index — it does not. The stale vectors kept surfacing as RAG context, so the
   * assistant went on quoting documents the operator had deliberately deleted.
   */
  async deleteDocumentVectors(organizationId: string, documentId: string): Promise<void> {
    const res = await fetch(
      `${this.qdrantUrl}/collections/org_${organizationId}/points/delete?wait=true`,
      {
        method: 'POST',
        headers: this.qdrantHeaders(),
        body: JSON.stringify({
          filter: { must: [{ key: 'documentId', match: { value: documentId } }] },
        }),
      }
    );

    // 404 means the collection was never created — nothing to remove.
    if (!res.ok && res.status !== 404) {
      throw new Error(`Qdrant delete failed (${res.status}): ${(await res.text()).slice(0, 300)}`);
    }
  }

  private qdrantHeaders(): Record<string, string> {
    const headers: Record<string, string> = { 'Content-Type': 'application/json' };
    if (this.apiKey) headers['api-key'] = this.apiKey;
    return headers;
  }

  /** Creates the per-tenant collection if absent. Vector size matches the model. */
  private async ensureCollection(collectionName: string): Promise<void> {
    const check = await fetch(`${this.qdrantUrl}/collections/${collectionName}`, {
      headers: this.qdrantHeaders(),
    });
    if (check.ok) return;

    const create = await fetch(`${this.qdrantUrl}/collections/${collectionName}`, {
      method: 'PUT',
      headers: this.qdrantHeaders(),
      body: JSON.stringify({ vectors: { size: EMBEDDING_DIMENSIONS(), distance: 'Cosine' } }),
    });
    if (!create.ok) {
      throw new Error(
        `Failed to create Qdrant collection ${collectionName}: ${(await create.text()).slice(0, 300)}`
      );
    }
  }

  private async embedBatch(inputs: string[]): Promise<number[][]> {
    const res = await fetch(embeddingsUrl(), {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${this.openAiKey}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ model: EMBEDDING_MODEL(), input: inputs, dimensions: EMBEDDING_DIMENSIONS() }),
      signal: AbortSignal.timeout(BATCH_EMBEDDING_TIMEOUT_MS),
    });

    if (!res.ok) {
      throw new Error(`Embeddings API error ${res.status}: ${(await res.text()).slice(0, 300)}`);
    }

    const data: any = await res.json();
    // Responses are not guaranteed to preserve input order; sort by index.
    return (data.data ?? [])
      .slice()
      .sort((a: any, b: any) => a.index - b.index)
      .map((d: any) => d.embedding);
  }

  /**
   * PostgreSQL ILIKE fallback when Qdrant is unavailable.
   * Clearly inferior to vector search — treats this as a degraded-mode signal.
   * Returns empty results if the database is also unreachable (unit test mode).
   */
  private async postgresFullTextFallback(
    organizationId: string,
    query: string,
    topK: number
  ): Promise<QdrantSearchResult[]> {
    try {
      // First try exact phrase match. The document TITLE is searched as well as
      // the chunk body, because an agency's ACRONYM usually lives only in the
      // title.
      //
      // This is the citizen's question from the live line: "I would like to know
      // what JMDB's activities are" found nothing, while "what does the Jos
      // Metropolitan Development Board do" found the same chunk immediately —
      // the body spells the name out and never contains "JMDB". Keyword search
      // cannot connect the two, so a citizen using the agency's own short name
      // got zero context and was asked to rephrase a question they had already
      // asked correctly. Titling a document "JMDB — Jos Metropolitan Development
      // Board" now makes both forms reach it.
      //
      // SKIPPED for a very short query, because `contains` is a substring
      // match with no word boundary. "MOH" returned the Internal Revenue
      // Service, on the strength of `Murtala Mohammed Way` in somebody's
      // address — the three letters really were in that chunk. Three or four
      // characters are exactly the length of an agency's acronym, so the
      // keyword pass below, which ranks a title match above a body match,
      // is the right one to answer them.
      let docChunks =
        query.trim().length < 5
          ? []
          : await prisma.documentChunk.findMany({
              where: {
                organizationId,
                OR: [
                  { content: { contains: query, mode: 'insensitive' } },
                  { document: { title: { contains: query, mode: 'insensitive' } } },
                ],
              },
              take: topK,
              orderBy: { chunkIndex: 'asc' },
              // The title names the source in the excerpt the model is given
              // ("From …"); this pass dropped it, so a word-for-word match
              // reached the model unattributed.
              include: { document: { select: { title: true } } },
            });

      // Fallback: if no exact phrase match, search for meaningful keywords (≥4 chars)
      // using OR — any chunk containing at least one keyword is a candidate.
      if (docChunks.length === 0) {
        // Which words in the citizen's message are AGENCY SHORT NAMES.
        //
        // Somebody typing "JMDB" or "PSIRS" is naming a body, and that is the
        // most specific thing they can say — but it is four letters, so the
        // length-based specificity rule below rejected it and "what does JMDB
        // do" retrieved nothing. Two or more capitals in one token is the
        // signal: it catches JMDB, PSIRS, PLASCHEMA and the mixed-case "MoE",
        // while "Ministry" has one capital and is judged on length as before.
        //
        // Case only carries meaning when the writer used both, so a message
        // typed ENTIRELY IN CAPITALS yields no acronyms rather than treating
        // every word as one — which would make the specificity rule vacuous
        // for anyone who writes in caps, and WhatsApp has plenty of them. Such
        // a message falls back to the length rule, so it may retrieve nothing
        // and get asked a narrowing question. That is the honest outcome.
        // A message that is nothing BUT an acronym has no mixed case to read,
        // and needs none: "MOH" cannot be confused with a sentence shouted in
        // capitals. The guard below therefore only applies to multi-word
        // messages, which is the only place the ambiguity exists.
        const wordCount = (query.match(/[A-Za-z0-9&]{2,}/g) ?? []).length;
        const caseIsMeaningful =
          (/[a-z]/.test(query) && /[A-Z]/.test(query)) || (wordCount === 1 && /[A-Z]/.test(query));
        // A RUN of capitalised words is a name written in capitals, not a
        // row of acronyms: "What is ONE PLATEAU FEST?" made ONE, PLATEAU and
        // FEST three agency names, so "one" (in everything) survived the
        // length rule and "plateau" escaped the common-word rule, and the
        // events lineup lost to a health board.
        const capsRun = new Set<string>();
        for (const run of query.match(/\b[A-Z0-9&]{2,}(?:\s+[A-Z0-9&]{2,})+\b/g) ?? []) {
          for (const w of run.split(/\s+/)) capsRun.add(w);
        }
        const acronyms = new Set<string>(
          caseIsMeaningful
            ? (query.match(/[A-Za-z0-9&]{2,10}/g) ?? [])
                .filter((tok) => !capsRun.has(tok))
                .filter((tok) => (tok.match(/[A-Z]/g) ?? []).length >= 2)
                .map((tok) => tok.toLowerCase().replace(/[^a-z0-9]/g, ''))
                .filter(Boolean)
            : []
        );

        // Conversational filler is not a keyword.
        //
        // "I would like to know what JMDB's activities are" yielded `would`,
        // `like`, `know`, `jmdb` and `activities`, and the first three say
        // nothing about which agency is wanted — they are how a person asks
        // politely. Left in, they contribute to the ranking exactly as much as
        // the agency's own name does, so an entry matching three pleasantries
        // can outrank the entry the citizen named.
        //
        // (Worth recording, because it nearly sent me after a bug that did not
        // exist: the verbose JMDB question APPEARED to return the Local
        // Government Service Commission, which was my diagnostic reading the
        // first heading in a chunk. Chunks cut every 1800 characters without
        // regard to structure, so that chunk began inside JMDB's entry —
        // "Through its activities, JMDB has played a key role in revenue
        // generation" — and only reached LGSC's heading later. The retrieval
        // was correct. This list stands on its own merits, not on that.)
        const stopWords = new Set([
          'what', 'does', 'how', 'much', 'the', 'for', 'and', 'that', 'this', 'with', 'have',
          'will', 'are', 'can', 'from', 'your', 'which', 'about', 'into', 'than', 'more', 'also',
          'would', 'like', 'know', 'want', 'need', 'tell', 'please', 'could', 'should', 'kindly',
          'where', 'when', 'there', 'here', 'been', 'just', 'give', 'show', 'make', 'they', 'them',
        ]);
        const keywords = query
          .toLowerCase()
          // Punctuation becomes a SPACE, not nothing. Deleting it welded words
          // together: the citizen's own sentence, "I would like to know what
          // JMDB's activities are", became the keyword `jmdbs`, which matches
          // neither the acronym in a title nor the name in a body, so a
          // correctly-asked question retrieved nothing at all. Splitting gives
          // `jmdb` + `s`, and the length filter below drops the `s`. Hyphens
          // gain the same way: `e-passport` was `epassport` and is now
          // `passport`.
          .replace(/[^a-z0-9\s]/g, ' ')
          .split(/\s+/)
          // An ACRONYM survives the length filter. "MoE", "MOH" and "TSC" are
          // three letters, so the >= 4 rule dropped them before anything could
          // match them, and a citizen naming an agency by its short name
          // retrieved nothing at all.
          .filter((w) => (w.length >= 4 || acronyms.has(w)) && !stopWords.has(w));

        // Words nearly every document holds say nothing about WHICH one is
        // wanted. "Plateau" is in the title of almost every agency, so "When
        // is the Plateau Cultural Carnival?" ranked the Agricultural
        // Development Programme first on a title hit for "plateau", and "Tell
        // me about Urban Fest" returned Housing and URBAN Development — while
        // the December events lineup, which holds every word of both
        // questions, came fourth or not at all. The JMDB note above predicted
        // it: length is a proxy for specificity, and rarity is the real thing.
        //
        // So count, per keyword, how many of this agency's chunks contain it.
        // A word in more than a fifth of them is COMMON: it neither selects
        // candidates (with 60 candidates and "plateau" in all of them, the
        // right chunk need not be fetched at all) nor earns title weight. It
        // still adds a little to the rank, so it breaks ties. When EVERY
        // keyword is common, none is dropped — the question is just vague.
        const common = new Set<string>();
        const countChunks = (prisma as any).documentChunk?.count;
        if (keywords.length > 1 && typeof countChunks === 'function') {
          try {
            const total: number = await countChunks.call((prisma as any).documentChunk, { where: { organizationId } });
            if (total >= 10) {
              const freq: number[] = await Promise.all(
                keywords.map((kw) =>
                  countChunks.call((prisma as any).documentChunk, {
                    where: {
                      organizationId,
                      OR: [
                        { content: { contains: kw, mode: 'insensitive' } },
                        { document: { title: { contains: kw, mode: 'insensitive' } } },
                      ],
                    },
                  })
                )
              );
              keywords.forEach((kw, i) => {
                if (freq[i] / total > COMMON_KEYWORD_SHARE && !acronyms.has(kw)) common.add(kw);
              });
              if (common.size === keywords.length) common.clear();
            }
          } catch {
            // Ranking without rarity is the old behaviour, not a failure.
            common.clear();
          }
        }
        const selective = keywords.filter((kw) => !common.has(kw));
        // Adjacent word pairs of the question, stop words dropped but short
        // words kept ("one plateau fest" -> "one plateau", "plateau fest").
        const queryWords = query
          .toLowerCase()
          .replace(/[^a-z0-9\s]/g, ' ')
          .split(/\s+/)
          .filter((w) => w.length >= 2 && !stopWords.has(w) && w !== 'is' && w !== 'the');
        const bigrams = queryWords.slice(1).map((w, i) => `${queryWords[i]} ${w}`);

        if (keywords.length > 0) {
          // RANKED, not just matched.
          //
          // This was an OR across keywords with `take: topK` ordered by
          // chunkIndex — so it returned ANY chunk containing ANY keyword, in
          // essentially arbitrary order, and called the first one the best
          // match. With one document loaded that is invisible. With the
          // State's 41 MDAs loaded it is wrong most of the time: "I would
          // like to know what JMDB's activities are" returned the Office of
          // the Secretary to the Government, because its long description
          // happens to contain "activities"; "how do I reach the Ministry of
          // Education" returned the same office; "where is the internal
          // revenue service" returned Education.
          //
          // Feeding the model another agency's text is worse than feeding it
          // nothing. It does not decline — it answers confidently about the
          // wrong agency, which is the failure mode this whole path exists to
          // avoid.
          //
          // So: over-fetch candidates, then rank by how MANY distinct keywords
          // each chunk matches, counting a TITLE match for more because that
          // is where an agency's name and acronym live.
          const candidates = await prisma.documentChunk.findMany({
            where: {
              organizationId,
              OR: selective.flatMap((kw) => [
                { content: { contains: kw, mode: 'insensitive' } },
                { document: { title: { contains: kw, mode: 'insensitive' } } },
              ]),
            },
            take: Math.max(topK * 10, 60),
            orderBy: { chunkIndex: 'asc' },
            include: { document: { select: { title: true } } },
          });

          const scored = candidates.map((chunk: any) => {
            const title = String(chunk.document?.title ?? '').toLowerCase();
            const body = String(chunk.content ?? '').toLowerCase();
            let titleHits = 0;
            let bodyHits = 0;
            let longestMatch = 0;
            let acronymHit = false;
            let commonHits = 0;
            let partialHits = 0;
            for (const kw of keywords) {
              // At the START of a word, not anywhere inside one: "fest" is in
              // "manifest", and that matched an express-services company for
              // "Tell me about Urban Fest". The SQL candidate query is still a
              // substring match; this is where a match is decided.
              const inTitle = wordHit(title, kw);
              const inBody = inTitle ? null : wordHit(body, kw);
              const kind = inTitle ?? inBody;
              if (!kind) continue;
              if (common.has(kw)) { commonHits++; continue; }
              if (inTitle) titleHits++;
              else bodyHits++;
              // "fest" as a word outranks "fest" as the start of "festival".
              if (kind === 'prefix') partialHits++;
              longestMatch = Math.max(longestMatch, kw.length);
              if (acronyms.has(kw)) acronymHit = true;
            }
            // Two of the question's words side by side, in its order, are the
            // strongest sign a chunk is about the thing asked: "ONE PLATEAU
            // FEST" is a name, and only the lineup holds "plateau fest".
            const phraseHits = bigrams.filter((bg) => body.includes(bg) || title.includes(bg)).length;
            return {
              chunk,
              titleHits,
              longestMatch,
              acronymHit,
              matched: titleHits + bodyHits,
              phraseHits,
              // An acronym outranks an ordinary body word: naming the agency is
              // a stronger signal than mentioning one of its topics. A common
              // word only breaks ties.
              rank:
                titleHits * 3 + bodyHits - partialHits * 0.5 + (acronymHit ? 2 : 0) +
                commonHits * 0.25 + phraseHits * 2,
            };
          });

          // One incidental keyword in a long description is not a match — it is
          // how an energy corporation came back for "how much does a passport
          // cost", on the strength of "cost". But a single SPECIFIC word often
          // is the whole question: "I want to report a broken drainage" matches
          // the drainage systems in the Jos Metropolitan Development Board's
          // remit on "drainage" alone, and rejecting that loses a correct
          // answer. A first version of this threshold did exactly that.
          //
          // So accept a chunk when the citizen named the agency (a title hit),
          // or two distinct keywords match, or a single matched keyword is long
          // enough to be specific. Length is a PROXY for specificity, not a
          // measure of it — the honest version is how rare the word is across
          // this agency's corpus, which costs another query per search. Worth
          // revisiting if the proxy starts admitting junk; at 7 it keeps
          // "drainage" and "revenue" and drops "cost", "want" and "report".
          //
          // Returning nothing remains honest: the caller handles an empty
          // result by asking one narrowing question rather than guessing.
          docChunks = scored
            .filter(
              (s) =>
                s.titleHits > 0 || s.matched >= 2 || s.longestMatch >= 7 || s.acronymHit ||
                // The question's own words, together, in the question's order.
                (s.matched >= 1 && s.phraseHits > 0)
            )
            // COVERAGE first: a chunk holding more of the question's distinct
            // (uncommon) words outranks one with a single heavily-weighted
            // title hit. "Tell me about Urban Fest" matched Housing and URBAN
            // Development on its title (3) above the events lineup, which
            // holds both words in its body (2).
            .sort(
              (a, b) =>
                b.matched - a.matched || b.rank - a.rank || a.chunk.chunkIndex - b.chunk.chunkIndex
            )
            .slice(0, topK)
            .map((s) => s.chunk);
        }
      }

      return docChunks.map((chunk: any, idx: number) => ({
        chunkId: chunk.id,
        title: chunk.document?.title ?? undefined,
        documentId: chunk.documentId,
        content: chunk.content,
        score: 0.6 - idx * 0.05, // Degraded score to signal fallback mode
      }));
    } catch (dbErr: any) {
      // Database is also unavailable — return empty results
      // The orchestrator will produce a generic "I'll have someone follow up" reply
      console.error(JSON.stringify({
        level: 'warn',
        service: 'QdrantRAGService',
        event: 'postgres_fallback_also_failed',
        error: dbErr.message,
        organizationId,
        action: 'returning_empty_rag_results',
      }));
      return [];
    }
  }
}

// ─── Orchestrator ─────────────────────────────────────────────────────────────

/**
 * ConversationOrchestrator
 *
 * Channel-agnostic AI conversation state machine.
 *
 * Assumptions made explicit:
 *   1. The organization already has a row in the `organizations` table.
 *   2. context.customerPhoneNumber is a valid E.164 phone number string.
 *      If it's undefined (e.g. webchat), contacts are created without a phone.
 *   3. The AI reply text is safe to send directly over WhatsApp/SMS —
 *      no markdown-to-plain-text conversion is applied here. Format appropriately
 *      for the channel in the channel adapter layer.
 *   4. Booking conflict detection uses a database read before write. At very high
 *      concurrency (>100 req/sec per org) this is not sufficient — a PostgreSQL
 *      advisory lock or serializable transaction would be needed. For Nigerian SME
 *      scale (< 500 bookings/day), the read-before-write pattern is acceptable.
 *
 * Breaking point at scale:
 *   - Intent matching is keyword-based. At 10+ distinct intent categories, a
 *     proper NLU model (fine-tuned GPT-4o function calling) is required.
 *   - The orchestrator instantiates a new QdrantRAGService per class instance.
 *     At high call rates, this does NOT cause connection pool issues (Qdrant is
 *     stateless HTTP), but the OpenAI embedding API calls add ~150-300ms latency.
 *     For voice calls (target: < 500ms response), RAG must be pre-warmed or cached.
 */
/** Every multi-turn flow the live engine can run, by name. */
const FLOWS: Record<string, FlowDefinition> = {
  [ENROLLMENT_FLOW_NAME]: ENROLLMENT_FLOW,
  [RESCHEDULE_FLOW_NAME]: RESCHEDULE_FLOW,
  [CANCEL_FLOW_NAME]: CANCEL_FLOW,
  [CALLBACK_FLOW_NAME]: CALLBACK_FLOW,
  [BOOKING_FLOW_NAME]: BOOKING_FLOW,
  [RESERVATION_FLOW_NAME]: RESERVATION_FLOW,
};

/**
 * Describe a conversation's stored flow state for staff.
 *
 * The registry lives here rather than in `flows.ts` — the engine is pure and
 * knows nothing about which flows exist — so this is the one place that can
 * turn `Conversation.flowState` into something an operator can read. Returns
 * null for a conversation with no flow, or a flow this build no longer has:
 * a snapshot naming a form nobody can describe is worse than no panel, because
 * it shows a customer half-way through something and cannot say through what.
 */
export function describeConversationFlow(
  flowState: unknown,
  now = Date.now()
): FlowSnapshot | null {
  const state = asFlowState(flowState);
  if (!state) return null;
  return describeFlowState(state, FLOWS[state.flow] ?? null, now);
}

/**
 * The system prompt for RAG synthesis, assembled per conversation.
 *
 * Extracted so the language rule can be stated for the CHANNEL and tested
 * directly. It used to be built inline and said, on every channel, "reply in
 * the language the customer is writing in" plus "this customer has been
 * speaking <language>".
 *
 * On a phone call that is a promise the voice cannot keep. Three of the five
 * supported languages have no speakable voice — an explicit "switch to Yoruba"
 * was already refused honestly, but a caller who simply SPEAKS Yoruba never
 * makes that request: detection set the language, the model answered in it,
 * and the caller heard sounds nobody could follow. The hosted-agent prompt has
 * drawn this distinction since it was written; the live engine did not.
 *
 * The guardrails stay last, after the tenant's own persona, so a persona that
 * instructs the opposite loses the conflict.
 */
/**
 * Answer in FULL on a text channel.
 *
 * Citizens asking on WhatsApp were given part of what the records hold: a few
 * events "and more", two commissioners of fourteen. The shared persona was
 * written for the phone ("Never read long lists out loud", "short, natural
 * sentences") and the model obeyed it in writing too. A written reply has no
 * such limit, so on a text channel this rule wins.
 */
function completeAnswerRule(hasKnowledge?: boolean): string {
  if (!hasKnowledge) return '';
  return (
    `- GIVE THE COMPLETE ANSWER. Include every detail in the information above that answers the question: ` +
    `every item of a list, and for each its date, time, venue, organiser, name and title, fee, requirement, ` +
    `office address and phone number where given. Never shorten a list, never write "and more", "among ` +
    `others" or "etc." in place of items you have, and never leave details out to be brief. Use a numbered ` +
    `list for several items. Where a detail is marked "to be announced" or "to be confirmed", say exactly that. ` +
    `This overrides any instruction above to keep replies short or to avoid lists — those are for phone calls.\n`
  );
}

export function buildSynthesisSystemPrompt(input: {
  basePrompt: string;
  lang: Language;
  channel?: ChannelType | string;
  /**
   * Did the knowledge base return anything for this message?
   *
   * When it did not, the model is holding nothing but the citizen's sentence
   * and whatever it happens to remember about Plateau State — and what it
   * remembers is not this agency's record. The rule below turns that case from
   * "answer anyway" into "ask one question", which is the difference between a
   * confident wrong answer and a conversation.
   */
  hasKnowledge?: boolean;
}): string {
  const { basePrompt, lang } = input;
  const onACall = input.channel === ChannelType.VOICE;
  const speakable = SPEAKABLE_LANGUAGES.includes(lang);

  const languageRule =
    onACall && !speakable
      ? `- The customer is speaking ${LANGUAGE_NAMES[lang]} and this is a PHONE CALL. You understand ` +
        `them, but you cannot speak ${LANGUAGE_NAMES[lang]} aloud — the voice you are given does not ` +
        `produce it, and attempting it makes sounds they cannot follow. Keep helping them, answer in ` +
        `the simplest English you can, say plainly that you cannot speak their language on this call, ` +
        `and offer the two things that really exist: a human colleague who speaks it, or continuing ` +
        `on WhatsApp where it can be written. Never pretend to switch.`
      : onACall
        ? `- Reply in the language the customer is speaking. On a call you can speak English and ` +
          `Nigerian Pidgin.`
        : `- Reply in the language the customer is writing in. You support English, Nigerian Pidgin, ` +
          `Hausa, Igbo and Yoruba; if the customer mixes languages, follow their most recent message.` +
          (lang !== 'en' ? ` This customer has been writing in ${LANGUAGE_NAMES[lang]}.` : '');

  // Nothing came back from the knowledge base for this message.
  //
  // A citizen asked what an agency's activities were and was answered from a
  // menu. Routing that question here instead only helps if what happens next
  // is honest: with no retrieved context the model must NOT fill the gap from
  // training data — it does not know this State's offices, fees, documents or
  // opening hours, and a confident invention about government is worse than
  // any admission. ASKING is the useful move, because the usual reason a
  // question misses the knowledge base is that it is broader than anything
  // filed: "JMDB" matches nothing, "what does the Jos Metropolitan
  // Development Board do about land applications" matches plenty.
  const unknownRule = input.hasKnowledge
    ? ''
    : `- NOTHING in our records matched this message, so you do not have the answer. Do NOT answer it ` +
      `from your own knowledge: you do not know this agency's services, fees, offices, documents or ` +
      `hours, and a confident wrong answer about government costs the citizen a wasted journey. ` +
      `Instead, say briefly that you want to make sure you give them the right information, and ask ` +
      `ONE specific question that would narrow it down — which service, which office or town, or what ` +
      `they are trying to get done. If they have already been asked once and it still does not match, ` +
      `stop asking and offer to pass them to a colleague.\n`;

  return (
    `${basePrompt}\n\n` +
    `Non-negotiable rules:\n` +
    `- If asked whether you are an AI, a bot, or a human, say plainly that you are an AI assistant. Never claim to be a person.\n` +
    `- Never invent prices, availability, bank account numbers, USSD codes or payment links. If you do not have a fact, say so and offer a human colleague.\n` +
    `- Only state something as confirmed when the information above shows it was actually done.\n` +
    (onACall ? '' : completeAnswerRule(input.hasKnowledge)) +
    unknownRule +
    languageRule
  );
}

/**
 * What starts an enrollment. Deliberately narrow: these are people saying they
 * want to JOIN, not people asking what the scheme is. A question about the
 * plans should be answered, not turned into a form.
 */
const ENROLLMENT_ENTRY = [
  /\b(register|registration|enrol|enroll|enrolment|enrollment)\b/i,
  /\bsign (me )?up\b/i,
  /\bi want to join\b/i,
  /\bhow (do|can) i (register|join|enrol|enroll)\b/i,
  /\bina so in yi rijista/i,          // Hausa: I want to register
  /\bachọrọ m ịdebanye/i,             // Igbo
  /\bmo f[eẹ] forúkọsílẹ̀/i,          // Yoruba
  /\bi wan register\b/i,              // Pidgin
];

export class ConversationOrchestrator {
  private ragService: QdrantRAGService;

  constructor() {
    this.ragService = new QdrantRAGService();
  }

  /**
   * Uniform failure path for every DB-backed tool intent. Any tool can throw
   * (database down, FK violation, missing contact); an uncaught throw bubbles
   * to the channel's catch-all and the customer receives NO reply at all.
   * Every tool branch routes failures here: log the real error, reply
   * honestly, hand off to a human.
   */
  /**
   * Confident match of the visitor's question against the org's curated FAQ
   * entries. Deliberately conservative: it answers ONLY when most of an FAQ
   * question's content words appear in the visitor's message — a weak match
   * falls through to RAG/LLM rather than risk answering the wrong question
   * with high confidence. Never throws; any failure just means "no match".
   */
  private async tryFaqMatch(
    organizationId: string,
    input: string
  ): Promise<{ answer: string; score: number } | null> {
    try {
      const [faqs, org] = await Promise.all([
        prisma.faqEntry.findMany({
          where: { organizationId, isActive: true },
          select: { question: true, answer: true, sortOrder: true },
          orderBy: { sortOrder: 'asc' },
          take: 300,
        }),
        prisma.organization.findUnique({
          where: { id: organizationId },
          select: { name: true },
        }),
      ]);
      // The ONE rule, shared with the phone agent's search-knowledge
      // (faq-match.ts) — the phone's own looser copy read callers an unrelated
      // FAQ instead of searching the knowledge base.
      return bestFaqMatch(faqs ?? [], input, org?.name);
    } catch {
      // FAQ lookup is an optimization, never a failure mode — fall through to RAG.
      return null;
    }
  }

  private toolFailureReply(intent: string, err: any, lang: Language = 'en'): OrchestrationResult {
    console.error(JSON.stringify({
      level: 'error',
      service: 'ConversationOrchestrator',
      event: 'tool_execution_failed',
      intent,
      error: err?.message ?? String(err),
    }));
    return {
      replyText: t(lang, 'tool_failure'),
      intentDetected: intent,
      confidenceScore: 0.9,
      shouldHandoff: true,
      handoffReason: HandoffReason.TOOL_FAILURE,
    };
  }

  /**
   * Give the model the WHOLE of any short document that matched, in order.
   *
   * Retrieval returns chunks, and a chunk is a cut every ~1,800 characters, not
   * a unit of meaning: the December events lineup is three chunks, and a
   * question about "the events" retrieved one of them, so the citizen was told
   * a third of the lineup as if it were all of it. A document short enough is
   * now included whole; a long one keeps only its matching chunks. Everything
   * stays within RAG_CONTEXT_MAX_CHARS, matched documents first. Any failure
   * returns the original results — this widens an answer, it never blocks one.
   */
  private async wholeShortDocuments(results: QdrantSearchResult[]): Promise<QdrantSearchResult[]> {
    if (results.length === 0) return results;
    try {
      const docIds = [...new Set(results.map((r) => r.documentId).filter(Boolean))];
      if (docIds.length === 0) return results;
      // One bounded read per document (at most RAG_TOP_K of them): taking one
      // more chunk than the limit is how a long document is recognised without
      // reading all of it, and a shared `take` would let one long document
      // crowd the others out.
      const byDoc = new Map<string, any[]>();
      await Promise.all(
        docIds.map(async (documentId) => {
          const rows: any[] = await (prisma as any).documentChunk.findMany({
            where: { documentId },
            orderBy: { chunkIndex: 'asc' },
            take: RAG_WHOLE_DOCUMENT_MAX_CHUNKS + 1,
            include: { document: { select: { title: true } } },
          });
          if (Array.isArray(rows)) {
            byDoc.set(documentId, rows.filter((row) => row?.documentId === documentId));
          }
        })
      );
      const out: QdrantSearchResult[] = [];
      const seen = new Set<string>();
      let used = 0;
      const add = (r: QdrantSearchResult) => {
        if (seen.has(r.chunkId) || used + r.content.length > RAG_CONTEXT_MAX_CHARS) return;
        seen.add(r.chunkId);
        used += r.content.length;
        out.push(r);
      };
      // Matched documents in the order retrieval ranked them.
      for (const r of results) {
        const whole = r.documentId ? byDoc.get(r.documentId) : undefined;
        if (whole && whole.length > 0 && whole.length <= RAG_WHOLE_DOCUMENT_MAX_CHUNKS) {
          // ONE excerpt, stitched where the chunks overlap: given chunk by
          // chunk, the ~180 characters each shares with the next were read
          // twice, and a repeated event line is listed as two events.
          const ordered = whole.sort((a, b) => a.chunkIndex - b.chunkIndex);
          const docKey = `doc:${r.documentId}`;
          if (seen.has(docKey)) continue;
          const before = out.length;
          add({
            chunkId: docKey,
            documentId: r.documentId,
            title: ordered[0]?.document?.title ?? r.title,
            content: stitchChunks(ordered.map((c) => String(c.content ?? ''))),
            score: r.score,
          });
          // Too long for what is left of the budget: keep the matched chunk.
          if (out.length === before) add(r);
        } else {
          add(r);
        }
      }
      return out.length ? out : results;
    } catch {
      return results;
    }
  }

  async processIncomingMessage(
    context: ConversationContext,
    userMessageText: string
  ): Promise<OrchestrationResult> {
    const cleanInput = (userMessageText ?? '').trim();
    if (!cleanInput) {
      return {
        replyText: 'I received your message but it appears empty. Could you please try again?',
        intentDetected: 'EMPTY_MESSAGE',
        confidenceScore: 1.0,
        shouldHandoff: false,
      };
    }

    const lowerInput = cleanInput.toLowerCase();

    // ── 0b. The customer's language ──────────────────────────────────────────
    //
    // Detected conservatively from this message (null means "no signal", never
    // "English"), remembered on the contact so the NEXT conversation opens in
    // it, and resolved contact → organization default → English. The
    // consequential replies below are rendered in it; free-form answers mirror
    // it through the LLM tier's instruction.
    const lang = await this.resolveReplyLanguage(context, cleanInput);

    // ── 1. Active human handoff check ────────────────────────────────────────
    if (context.isHumanHandoffActive) {
      return {
        // Nothing is said: a person is handling this thread and the AI talking
        // over them is the point of handing off in the first place.
        replyText: '',
        // Labelled, so "messages that arrived while a customer waited for a
        // human" is answerable. Unlabelled it was logged as GENERAL_INQUIRY,
        // which it is not.
        intentDetected: 'HUMAN_HANDOFF_ACTIVE',
        confidenceScore: 1.0,
        shouldHandoff: true,
        // NO handoffReason, deliberately. This branch does not know why the
        // conversation was escalated — it only knows that it was. It used to
        // assert CUSTOMER_REQUEST, and WhatsappService writes the reason back on
        // every message, so a conversation escalated because a booking tool
        // failed was relabelled "the customer asked" the moment they typed
        // again. That is the one field telling staff why a thread needs a
        // person. Omitting it leaves the original intact: Prisma treats an
        // undefined field as "not provided" rather than as null.
      };
    }

    // ── 1b. An emergency (PRD §11) ──────────────────────────────────────────
    //
    // Above the disclosure, language, escalation and flow branches: somebody
    // reporting a fire must not be asked question four of a registration form
    // or answered from the knowledge base. Below the handoff check only
    // because a person already holds that thread and sees the message; the AI
    // talking over them is the thing handoff exists to prevent.
    //
    // The reply gives 112 and the agency's own approved contacts, and says an
    // officer has been ALERTED — never that responders were dispatched, which
    // nothing here can do. See emergency.ts.
    const emergency = detectEmergency(cleanInput);
    if (emergency) {
      return {
        replyText: emergencyReply(lang, await this.getEmergencyContacts(context.organizationId)),
        intentDetected: 'EMERGENCY',
        confidenceScore: 1.0,
        shouldHandoff: true,
        handoffReason: HandoffReason.URGENT_ESCALATION,
        emergencyKind: emergency,
      };
    }

    // ── 2. Explicit escalation request ───────────────────────────────────────
    // ── 2a. "Are you a bot?" ────────────────────────────────────────────────
    //
    // Checked BEFORE escalation. 'real person' is an escalation trigger, so
    // "is this a real person?" — a question about the assistant — used to be read as
    // "put me through to a real person" and silently handed the customer to a queue
    // instead of answering them.
    if (isAiDisclosureQuestion(lowerInput)) {
      const discloseOrgName = await this.getOrganizationName(context.organizationId);
      return {
        // Translated: the disclosure is a regulatory requirement, and it only
        // counts if the customer can read it.
        replyText: t(lang, 'ai_disclosure', { org: discloseOrgName }),
        intentDetected: 'AI_DISCLOSURE',
        confidenceScore: 1.0,
        shouldHandoff: false,
      };
    }

    // ── 2a-bis. Choosing a language ─────────────────────────────────────────
    //
    // Detection alone switches SILENTLY, which is right for someone who simply
    // writes in Hausa mid-conversation — confirming would interrupt what they
    // came for. But a customer who ASKS ("hausa please", "change language") is
    // making a request, and a request that produces no acknowledgement reads as
    // having been ignored. This branch is the difference: it confirms, in the
    // language chosen, and remembers it.
    //
    // Sits above the tool branches because a language request must never be
    // consumed by one, and above escalation because "do you speak Hausa?" is a
    // question about the assistant, not a demand for a human.
    const lastAssistantLine = (context.history ?? [])
      .filter((m) => m.sender !== 'CUSTOMER')
      .slice(-1)[0]?.content ?? '';
    const menuJustShown = lastAssistantLine.includes(LANGUAGE_MENU_MARKER);

    // A bare "3" only means a language directly after we offered the menu;
    // anywhere else it is an answer to something entirely different.
    const chosenLanguage =
      explicitLanguageRequest(cleanInput) ??
      (menuJustShown ? parseLanguageChoice(cleanInput) : null);

    if (chosenLanguage) {
      // On a call, three of the five cannot be spoken at all. Confirming a
      // switch we cannot perform would be a promise the next sentence breaks,
      // so say what is true and offer the two routes that actually exist.
      if (context.channel === ChannelType.VOICE && !SPEAKABLE_LANGUAGES.includes(chosenLanguage)) {
        return {
          replyText: t('en', 'language_voice_unavailable', {
            language: LANGUAGE_NAMES[chosenLanguage],
          }),
          intentDetected: 'SET_LANGUAGE_UNAVAILABLE',
          confidenceScore: 1.0,
          shouldHandoff: false,
        };
      }

      await this.persistPreferredLanguage(context, chosenLanguage);
      // Switching language must not strand somebody mid-form. This branch sits
      // above the flow engine so the request is honoured rather than eaten as
      // an answer — which means the pending question has to be repeated here,
      // or the customer is left holding a confirmation and no question.
      const pending = await this.pendingFlowQuestion(context, chosenLanguage);
      return {
        replyText: pending
          ? `${t(chosenLanguage, 'language_set')}\n\n${pending}`
          : t(chosenLanguage, 'language_set'),
        intentDetected: 'SET_LANGUAGE',
        confidenceScore: 1.0,
        shouldHandoff: false,
      };
    }

    if (wantsLanguageMenu(cleanInput)) {
      return {
        // Offered in whatever language we are already using, so the menu is
        // readable by the person who asked for it.
        replyText: t(lang, 'language_menu'),
        intentDetected: 'LANGUAGE_MENU',
        confidenceScore: 1.0,
        shouldHandoff: false,
      };
    }

    // ── 2b. Explicit escalation request ─────────────────────────────────────
    // Includes "speak to an agent", which our own messages tell citizens to
    // type. The bare word "representative" is not enough: "who is our
    // representative in the House?" is a question.
    if (wantsAPerson(cleanInput)) {
      return {
        replyText: t(lang, 'escalation_connecting'),
        // A customer asking for a person is the single most useful signal a
        // business has about where the agent is failing them. Unlabelled, every
        // one of these was recorded as GENERAL_INQUIRY and the question "how
        // often do customers give up on the AI?" had no answer in the data.
        intentDetected: 'HUMAN_HANDOFF',
        confidenceScore: 1.0,
        shouldHandoff: true,
        handoffReason: HandoffReason.CUSTOMER_REQUEST,
      };
    }

    // ── 2c. A multi-turn flow already in progress ───────────────────────────
    //
    // Placed BELOW escalation and the language branches and ABOVE every intent
    // branch, and the ordering is the whole point:
    //
    //   - asking for a human wins even mid-form. A half-filled registration is
    //     not a reason to keep somebody talking to software they have given up
    //     on. (This sat the other way round once: the flow ate the message and
    //     replied with question four.)
    //   - so does asking to switch language, which is why that is above too —
    //     a request answered with the next form question reads as ignored.
    //   - but a tool branch must NOT grab it. Someone part-way through
    //     registering who types "appointment" is answering the question we
    //     asked, and the booking branch matches almost anything.
    const resumed = await this.resumeFlow(context, cleanInput, lang);
    if (resumed) return resumed;

    // ── 2c-bis. A case they have already reported ───────────────────────────
    //
    // Above every branch that could open another one. "What is the update on my
    // complaint 48213?" contains "complaint", and used to file a second case.
    if (asksAboutExistingCase(cleanInput)) {
      try {
        return await this.caseStatusReply(context, caseReferencesIn(cleanInput), lang);
      } catch (err) {
        return this.toolFailureReply('CASE_STATUS', err, lang);
      }
    }

    // ── 2c-ter. A question is looked up before a keyword may act on it ──────
    //
    // Asked at most once each, and only by a branch about to act on a question;
    // the FAQ and knowledge steps below reuse the same results.
    const isQuestion = isInformationQuestion(cleanInput);
    let faqLookup: ReturnType<typeof this.tryFaqMatch> | null = null;
    let knowledgeLookup: Promise<QdrantSearchResult[]> | null = null;
    const matchFaq = () => (faqLookup ??= this.tryFaqMatch(context.organizationId, cleanInput));
    const searchKnowledge = () =>
      (knowledgeLookup ??= this.ragService.searchKnowledgeBase(context.organizationId, cleanInput, RAG_TOP_K));
    const answeredByRecords = async () =>
      isQuestion && (Boolean(await matchFaq()) || (await searchKnowledge()).some((r) => r.score >= 0.5));

    // ── 2d. Starting one ────────────────────────────────────────────────────
    if (
      ENROLLMENT_ENTRY.some((r) => r.test(cleanInput)) &&
      (!isQuestion || (asksToRegister(cleanInput) && !(await answeredByRecords())))
    ) {
      const started = await this.startFlow(context, ENROLLMENT_FLOW, lang);
      if (started) return started;
    }

    // ── 3. Tool: Appointment Booking ─────────────────────────────────────────
    //
    // Offers the free slots and books the one the customer picks. It used to
    // take the next free slot and write it, saying which — honest, and
    // reversible, but still a time nobody chose. Before that it wrote
    // "tomorrow at 10:00" for a "General Consultation" regardless of what was
    // asked for, whether the business was open, or whether the slot was taken.
    //
    // The bare word "appointment" is in here, so this branch matches almost any
    // sentence about one. It sits ABOVE check, cancel and reschedule, so before
    // the guard "cancel my appointment" created a second appointment and
    // cancelled nothing — the customer was told "I've put you down for...".
    const APPOINTMENT_PHRASES = ['appointment', 'schedule consultation', 'book a doctor', 'reserve slot', 'book an appointment', 'book appointment'];
    if (
      APPOINTMENT_PHRASES.some((p) => lowerInput.includes(p)) &&
      !isAboutExistingBooking(lowerInput) &&
      asksForAnAppointment(cleanInput)
    ) {
      try {
        return await this.startBookingFlow(context, cleanInput, lang);
      } catch (err) {
        return this.toolFailureReply('BOOK_APPOINTMENT', err, lang);
      }
    }

    // ── 4. Tool: Reservation ─────────────────────────────────────────────────
    // Same shape, same guard: "cancel my reservation" contains "reservation".
    const RESERVATION_PHRASES = ['reservation', 'book room', 'book table', 'book a room', 'book a table', 'reserve a table', 'make a reservation'];
    if (RESERVATION_PHRASES.some((p) => lowerInput.includes(p)) && !isAboutExistingBooking(lowerInput)) {
      try {
        return await this.startReservationFlow(context, cleanInput, lang);
      } catch (err) {
        return this.toolFailureReply('MANAGE_RESERVATION', err, lang);
      }
    }

    // ── 5. Tool: Check Booking / Reservation Status ──────────────────────────
    if (wantsStatusOnly(lowerInput)) {
      try {
        const result = await this.executeCheckBookingStatus(context, lang);
        return {
          replyText: result.message,
          intentDetected: 'CHECK_BOOKING_STATUS',
          confidenceScore: 0.95,
          shouldHandoff: false,
          toolCallsExecuted: [{ toolName: 'check_booking_status', result }],
        };
      } catch (err) {
        return this.toolFailureReply('CHECK_BOOKING_STATUS', err, lang);
      }
    }

    // ── 5b. Tool: Request a callback ──────────────────────────────────────────
    //
    // Ahead of the booking branches on purpose: "call me back about my
    // appointment" matches CHECK_BOOKING_PHRASES too, and answering it with an
    // appointment time is not what was asked for.
    if (wantsCallback(lowerInput)) {
      try {
        return await this.startCallbackFlow(context, lang);
      } catch (err) {
        return this.toolFailureReply('REQUEST_CALLBACK', err, lang);
      }
    }

    // ── 6. Tool: Cancel Booking / Reservation ─────────────────────────────────
    if (CANCEL_BOOKING_PHRASES.some((p) => lowerInput.includes(p))) {
      try {
        return await this.startCancelFlow(context, lang);
      } catch (err) {
        return this.toolFailureReply('CANCEL_BOOKING', err, lang);
      }
    }

    // ── 7. Tool: Reschedule Booking / Reservation ─────────────────────────────
    if (RESCHEDULE_PHRASES.some((p) => lowerInput.includes(p))) {
      try {
        return await this.startRescheduleFlow(context, lang);
      } catch (err) {
        return this.toolFailureReply('RESCHEDULE_BOOKING', err, lang);
      }
    }

    // ── 8. Tool: Request Refund ───────────────────────────────────────────────
    const REFUND_PHRASES = [
      'refund', 'money back', 'want my money back', 'give me my money',
      'request refund', 'i need a refund', 'charge back', 'chargeback',
      'return my money', 'reimburse', 'reimbursement',
    ];
    if (REFUND_PHRASES.some((p) => lowerInput.includes(p))) {
      try {
        const result = await this.executeRequestRefund(context, cleanInput);
        return {
          replyText: result.message,
          intentDetected: 'REQUEST_REFUND',
          confidenceScore: 0.97,
          shouldHandoff: false,
          toolCallsExecuted: [{ toolName: 'request_refund', result }],
        };
      } catch (err) {
        return this.toolFailureReply('REQUEST_REFUND', err, lang);
      }
    }

    // Not "cost of": what a government document costs is in the knowledge base,
    // and a quote would be built from past deals or handed to a queue.
    const QUOTATION_PHRASES = ['quotation', 'price quote', 'how much for', 'billing breakdown', 'a quote', 'pricing'];
    if (QUOTATION_PHRASES.some((p) => lowerInput.includes(p)) && !(await answeredByRecords())) {
      try {
        const quoteResult = await this.executeGenerateQuotation(context, cleanInput);
        return {
          replyText: quoteResult.summaryText,
          intentDetected: 'REQUEST_QUOTATION',
          confidenceScore: 0.9,
          shouldHandoff: quoteResult.shouldHandoff,
          ...(quoteResult.shouldHandoff ? { handoffReason: HandoffReason.TOOL_FAILURE } : {}),
          toolCallsExecuted: [{ toolName: 'request_quotation', result: quoteResult }],
        };
      } catch (err) {
        return this.toolFailureReply('REQUEST_QUOTATION', err, lang);
      }
    }

    // ── 9b. Budget and project questions (PRD §03, §04) ─────────────────────
    //
    // Answered from the structured register, never from the model: the figure
    // and its source are read off approved rows and the sentence is assembled
    // from them. Above the ticket branch so "the road project in Bokkos was
    // abandoned" is recorded against the project, not as a generic complaint.
    // Returns null — and changes nothing — for an agency with no budget data.
    try {
      const structured: StructuredAnswer | null =
        (looksLikeProjectQuestion(cleanInput)
          ? await answerProjectQuestion(prisma, context.organizationId, cleanInput, await this.existingContactId(context), context.channel)
          : null) ??
        (await answerBudgetQuestion(prisma, context.organizationId, cleanInput));
      if (structured) {
        return {
          replyText: structured.replyText,
          intentDetected: structured.intent,
          confidenceScore: 1.0,
          shouldHandoff: structured.needsHuman,
          ...(structured.needsHuman ? { handoffReason: HandoffReason.COMPLEX_QUERY } : {}),
          toolCallsExecuted: [{ toolName: 'budget_project_register', result: structured.toolResult ?? null }],
        };
      }
    } catch (err) {
      // PRD §20 "knowledge or API failure: do not guess". A figure question
      // that could not be checked is told so, never sent to the model to answer.
      return this.toolFailureReply('BUDGET_ANSWER', err, lang);
    }

    // ── 10. Tool: Support Ticket ───────────────────────────────────────────────
    const TICKET_PHRASES = ['file a complaint', 'open ticket', 'issue with service', 'report problem', 'complaint', 'not working', 'broken'];
    // A report of a damaged road, a water shortage, misconduct… becomes a
    // classified CASE (PRD §10), not a generic ticket. `looksLikeComplaint`
    // widens what is caught beyond the literal word "complaint".
    // Only what the citizen REPORTS counts: "How do I file a complaint?" and
    // "Where is the water board office in my area?" report nothing.
    const reported = reportedPart(cleanInput);
    if (TICKET_PHRASES.some((p) => reported.toLowerCase().includes(p)) || looksLikeComplaint(reported)) {
      try {
        const known = await this.ownCaseMentioned(context, cleanInput, lang);
        if (known) return known;
        const ticketResult = await this.executeCreateTicket(context, cleanInput);
        return {
          replyText: caseOpenedReply(ticketResult),
          intentDetected: 'CREATE_TICKET',
          confidenceScore: 0.95,
          shouldHandoff: false,
          toolCallsExecuted: [{ toolName: 'create_support_ticket', result: ticketResult }],
        };
      } catch (err) {
        return this.toolFailureReply('CREATE_TICKET', err, lang);
      }
    }

    // ── 11. Tool: AI Service Payment Guidance & Account Details ────────────────
    const PAYMENT_GUIDANCE_PHRASES = [
      'how to pay', 'how do i pay', 'account number', 'bank details', 'payment options',
      'payment link', 'pay for booking', 'ussd code', 'i want to pay', 'payment method',
      'transfer details', 'pay now', 'make payment', 'send payment details', 'how much to pay'
    ];
    if (PAYMENT_GUIDANCE_PHRASES.some((p) => lowerInput.includes(p))) {
      try {
        const guidanceResult = await this.executeProvidePaymentGuidance(context, lang);
        return {
          replyText: guidanceResult.replyText,
          intentDetected: 'PROVIDE_PAYMENT_GUIDANCE',
          confidenceScore: 0.98,
          shouldHandoff: guidanceResult.shouldHandoff,
          ...(guidanceResult.shouldHandoff ? { handoffReason: HandoffReason.TOOL_FAILURE } : {}),
          toolCallsExecuted: [{ toolName: 'provide_payment_guidance', result: guidanceResult }],
        };
      } catch (err) {
        return this.toolFailureReply('PROVIDE_PAYMENT_GUIDANCE', err, lang);
      }
    }

    // ── 12. Tool: Onboarding selfie ────────────────────────────────────────────
    //
    // Two situations, one tool:
    //   - the customer is ready to send their photo and needs a link;
    //   - the customer is on a voice call, where no photo can be sent at all, and the
    //     only honest answer is "I have texted you a link".
    //
    // Note what this deliberately does NOT do: claim the photo verifies anyone. It is
    // captured and passed to a human; nothing here checks liveness or identity.
    const SELFIE_PHRASES = [
      'selfie', 'send my photo', 'send you my photo', 'upload my photo', 'upload a photo',
      'take a picture of myself', 'photo of myself', 'picture of myself', 'where do i send my picture',
      'how do i send my photo', 'verify my identity', 'identity photo', 'id photo',
    ];
    if (SELFIE_PHRASES.some((p) => lowerInput.includes(p))) {
      try {
        const selfieResult = await this.executeRequestSelfie(context);
        return {
          replyText: selfieResult.replyText,
          intentDetected: 'REQUEST_SELFIE',
          confidenceScore: 0.9,
          shouldHandoff: selfieResult.shouldHandoff,
          ...(selfieResult.shouldHandoff ? { handoffReason: HandoffReason.TOOL_FAILURE } : {}),
          toolCallsExecuted: [{ toolName: 'request_onboarding_selfie', result: selfieResult }],
        };
      } catch (err) {
        return this.toolFailureReply('REQUEST_SELFIE', err, lang);
      }
    }

    // ── 12.5 "What can you do?" ──────────────────────────────────────────────
    // Placed AFTER every tool branch on purpose: "what can you do about my
    // broken product" must reach the ticket tool, not a menu. Only a message
    // that matched nothing else and asks about the assistant itself lands here.
    const CAPABILITY_PHRASES = [
      'what can you do', 'what do you do', 'what can you help', 'how can you help',
      'what are you able to do', 'what services do you offer', 'what do you offer',
      'what else can you do', 'show me the menu', 'list of services',
    ];
    if (CAPABILITY_PHRASES.some((p) => lowerInput.includes(p))) {
      const capOrgName = await this.getOrganizationName(context.organizationId);
      return {
        replyText: t(lang, 'capabilities', { org: capOrgName }),
        intentDetected: 'CAPABILITIES',
        confidenceScore: 0.95,
        shouldHandoff: false,
      };
    }

    // ── 10.5 FAQ direct match ────────────────────────────────────────────────
    // The dashboard's curated FAQ entries were previously dead knowledge: the
    // RAG path only searches document chunks, so nothing the operator typed
    // into the FAQ manager ever reached a customer. A confident keyword-overlap
    // match on a curated Q→A pair beats LLM synthesis anyway — it is the
    // operator's own wording, deterministic, free, and works with no OpenAI
    // key configured (the exact state of a fresh demo tenant).
    //
    // The FAQ no longer ENDS the turn: the knowledge base is searched as well,
    // and when it holds detail behind the FAQ the citizen gets both — the
    // agency's wording first, then the rest (combineFaqAndKnowledge). With
    // nothing more in the knowledge base the FAQ answer is returned as before.
    const faqMatch = await matchFaq();

    // ── 12.6 LLM intent routing — the second chance the keywords never had ───
    //
    // Everything above matches English keywords. A customer writing "ina so in
    // yi rijista" (Hausa: I want to register) or "I'd like to see the doctor on
    // Friday" matched nothing and fell through to RAG synthesis — which can
    // only TALK about booking, never actually book. This pass asks the LLM one
    // narrow question — which of the EXISTING intents is this, if any? — and
    // dispatches to the SAME deterministic executors the keyword branches use.
    //
    // The classifier's authority stops at naming an intent. It never writes a
    // reply, never supplies a phone number, and its output is whitelist-checked;
    // state-changing intents need higher confidence than read-only ones. On any
    // failure — no key, timeout, junk JSON, low confidence — the message falls
    // through to the RAG path exactly as before, so the feature degrades to
    // the status quo, never below it.
    // An FAQ match means the citizen asked for information; it is not routed
    // to an action.
    const classified = faqMatch ? null : await this.classifyIntentWithLlm(cleanInput);
    if (classified) {
      const routed = await this.dispatchClassifiedIntent(classified, context, cleanInput, lang);
      if (routed) return routed;
    }

    // ── 11. RAG Knowledge Search ──────────────────────────────────────────────
    const searchResults = await searchKnowledge();

    // Keep reasonably-confident results. The threshold is `>=` because the Postgres
    // ILIKE fallback assigns descending scores 0.6 / 0.55 / 0.5 — a strict `>` threw
    // away its third hit every time, for no reason.
    const kbContextText = (await this.wholeShortDocuments(searchResults.filter((r) => r.score >= 0.5)))
      // Name the SOURCE of each excerpt. Chunking cuts at 1800 characters
      // regardless of structure, so an excerpt from the middle of an entry
      // often names nobody — and an unattributed paragraph of offices and
      // phone numbers is one the model will cheerfully attach to whichever
      // agency was asked about.
      .map((r) => (r.title ? `From "${r.title}":\n${r.content}` : r.content))
      .join('\n---\n');

    // The FAQ answered it and the knowledge base has nothing to add.
    if (faqMatch && !kbContextText) {
      return {
        replyText: faqMatch.answer,
        intentDetected: 'FAQ_MATCH',
        confidenceScore: faqMatch.score,
        shouldHandoff: false,
      };
    }

    // What the model is given: the agency's FAQ answer FIRST, marked as its
    // own wording, then the knowledge base excerpts.
    const modelContext = faqMatch
      ? `The agency's own approved answer to this question — give it FIRST, in these words, then add every further detail below that answers the question:\n${faqMatch.answer}\n---\n${kbContextText}`
      : kbContextText;

    // Nothing approved answered it: count it as a knowledge gap so an officer
    // can find the answer and publish it (PRD §12). Not awaited for the reply.
    if (!kbContextText) {
      void recordKnowledgeGap(prisma as any, context.organizationId, cleanInput, String(context.channel));
    }

    // ── 12. Persona & GPT-4o response synthesis ──────────────────────────────
    let org: any = null;
    try {
      org = await prisma.organization.findUnique({
        where: { id: context.organizationId },
        select: { name: true, timezone: true, aiPersonaPrompt: true, welcomeMessage: true },
      });
    } catch (dbErr: any) {
      console.error(JSON.stringify({
        level: 'error',
        service: 'ConversationOrchestrator',
        event: 'org_fetch_failed',
        organizationId: context.organizationId,
        error: dbErr.message,
      }));
    }

    if (!org) {
      console.error(JSON.stringify({
        level: 'error',
        service: 'ConversationOrchestrator',
        event: 'organization_not_found',
        organizationId: context.organizationId,
        action: 'returning_generic_response',
      }));
    }

    const orgName = org?.name ?? 'our service';

    // ── GPT-4o synthesis — uses the org's configured persona prompt ───────────
    const openAiKey = process.env.OPENAI_API_KEY;

    // If it's a greeting AND no knowledge base context, render the welcome message for text chat.
    // Nothing BUT a greeting: "Hello, who is the governor?" wants the governor.
    if (isOnlyGreeting(cleanInput)) {
      let synthesizedReply = org?.welcomeMessage ??
        `Hello! Welcome to ${orgName}. How can I help you today?`;
      if (org?.welcomeMessage) {
        let hour = (new Date().getUTCHours() + 1) % 24;
        try {
          hour = Number(
            new Intl.DateTimeFormat('en-GB', { hour: 'numeric', hourCycle: 'h23', timeZone: org.timezone || 'Africa/Lagos' }).format(new Date())
          );
        } catch { /* fallback to WAT */ }
        const tod = hour >= 5 && hour < 12 ? 'Good morning' : hour >= 12 && hour < 17 ? 'Good afternoon' : 'Good evening';
        synthesizedReply = synthesizedReply
          .replace(/\{greeting\}/g, tod)
          .replace(/\{name\}/g, 'Nanpan')
          .replace(/<break\s+[^>]*\/>/gi, ' ')
          .replace(/<\/?governor>/gi, ' ')
          .replace(/Our virtual assistant,\s*[^.,]+,\s*will help you now\.\s*/gi, '')
          .replace(/\bthis call is being recorded\b/gi, 'this conversation is being recorded')
          .replace(/\s+/g, ' ')
          .trim();
      }
      return {
        replyText: synthesizedReply,
        intentDetected: 'GREETING',
        confidenceScore: 1.0,
        shouldHandoff: false,
      };
    }

    if (openAiKey) {
      try {
        const basePrompt = org?.aiPersonaPrompt
          ? org.aiPersonaPrompt
          : `You are a professional customer support assistant for ${orgName}. ` +
            `Be helpful, concise, and friendly. Respond in plain text without markdown unless formatting helps clarity. ` +
            `If you cannot answer something, offer to connect the customer with a human agent.`;

        // Guardrails appended after the tenant's own persona prompt so a
        // well-meaning (or careless) persona cannot instruct the model to claim it is
        // human, or to invent prices, availability or bank details — the exact
        // failure modes this file used to hardcode.
        const systemPrompt = buildSynthesisSystemPrompt({
          basePrompt,
          lang,
          channel: context.channel,
          hasKnowledge: Boolean(modelContext),
        });

        const userContent = modelContext
          ? `The following information from our knowledge base may be relevant:\n\n${modelContext}\n\n---\n\nCustomer message: ${cleanInput}`
          : cleanInput;

        // Feed prior turns to the model.
        //
        // ConversationContext.history was populated by every caller
        // (WhatsappService, WidgetService, TwilioMediaStreamHandler) but never read
        // here: only the current message was sent. The assistant therefore had no
        // memory at all — a customer who answered a question it had just asked got a
        // reply that ignored the entire exchange. The final entry is skipped when it
        // is the message we are already sending as `userContent`.
        const priorTurns = (context.history ?? [])
          .filter((m) => m.content?.trim())
          .slice(-MAX_HISTORY_TURNS)
          .filter((m, i, arr) => !(i === arr.length - 1 && m.content.trim() === cleanInput))
          .map((m) => ({
            role: m.sender === 'CUSTOMER' ? ('user' as const) : ('assistant' as const),
            content: m.content,
          }));

        const gptResponse = await fetch(chatCompletionsUrl(), {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${openAiKey}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            model: llmConfig().chatModel,
            max_tokens: context.channel === ChannelType.VOICE ? VOICE_REPLY_MAX_TOKENS : TEXT_REPLY_MAX_TOKENS,
            temperature: 0.6,
            messages: [
              { role: 'system', content: systemPrompt },
              ...priorTurns,
              { role: 'user', content: userContent },
            ],
          }),
          signal: AbortSignal.timeout(20_000),
        });

        if (gptResponse.ok) {
          const gptData: any = await gptResponse.json();
          const aiReply = gptData.choices?.[0]?.message?.content?.trim();
          if (aiReply) {
            return {
              replyText: aiReply,
              intentDetected: faqMatch ? 'FAQ_KB_ANSWER' : kbContextText ? 'KB_ANSWER' : 'GENERAL_INQUIRY',
              confidenceScore: kbContextText ? 0.92 : 0.78,
              shouldHandoff: false,
            };
          }
        } else {
          const errText = await gptResponse.text();
          console.error(JSON.stringify({
            level: 'warn',
            service: 'ConversationOrchestrator',
            event: 'gpt4o_call_failed',
            status: gptResponse.status,
            error: errText.slice(0, 200),
            organizationId: context.organizationId,
          }));
        }
      } catch (gptErr: any) {
        console.error(JSON.stringify({
          level: 'warn',
          service: 'ConversationOrchestrator',
          event: 'gpt4o_exception',
          error: gptErr.message,
          organizationId: context.organizationId,
        }));
      }
    }

    // ── Degraded mode ────────────────────────────────────────────────────────
    //
    // We reach here when the LLM was unavailable (missing key, quota exhausted,
    // network failure) or returned nothing.
    //
    // If the knowledge base answered the question we can still serve the customer.
    // If it did not, the honest outcome is a HANDOFF, not a dead end: the previous
    // behaviour returned "a member of our team will follow up with you shortly" with
    // shouldHandoff:false, so the conversation stayed assigned to an AI that was not
    // working, no agent was ever notified, and nobody followed up. A model outage
    // would have silently swallowed every inbound customer message.
    if (kbContextText) {
      return {
        replyText: `${faqMatch ? combineFaqAndKnowledge(faqMatch.answer, kbContextText) : kbContextText}\n\nIs there anything else I can help you with?`,
        intentDetected: 'KB_ANSWER_DEGRADED',
        confidenceScore: 0.6,
        shouldHandoff: false,
      };
    }

    return {
      replyText:
        `Thanks for getting in touch with ${orgName}. I'm not able to answer that one myself, ` +
        `so I'm passing you to a colleague who can help.`,
      intentDetected: 'AI_UNAVAILABLE',
      confidenceScore: 0,
      shouldHandoff: true,
      handoffReason: HandoffReason.TOOL_FAILURE,
    };
  }

  // ─── Booking Management Tool Implementations ────────────────────────────────

  /**
   * Check the customer's most recent active booking or reservation.
   */
  private async executeCheckBookingStatus(context: ConversationContext, lang: Language = 'en') {
    const phone = context.customerPhoneNumber;
    if (!phone) {
      return { message: 'I was unable to locate your booking — please provide your phone number.' };
    }

    // Check bookings first, then reservations
    const booking = await prisma.booking.findFirst({
      where: {
        organizationId: context.organizationId,
        contact: { phoneNumber: { in: phoneNumberVariants(phone) } },  // every stored shape — see NEXT_UPCOMING
        status: { in: ['CONFIRMED', 'RESCHEDULED'] },
        startTime: { gte: new Date() },
      },
      include: { contact: true },
      orderBy: { startTime: 'asc' },  // NEXT_UPCOMING
    });

    if (booking) {
      const timeStr = booking.startTime.toLocaleString('en-NG', { timeZone: 'Africa/Lagos' });
      return {
        bookingId: booking.id,
        type: 'BOOKING',
        message:
          `📅 *Your Booking Details*\n\n` +
          `• Service: ${booking.serviceName}\n` +
          `• Date & Time: ${timeStr}\n` +
          `• Staff: ${booking.staffName ?? 'Any available'}\n` +
          `• Status: ${booking.status}\n` +
          `• Reference: ${bookingReference(booking)}\n\n` +
          `To *cancel* or *reschedule*, just say so and I'll handle it for you.`,
      };
    }

    const reservation = await prisma.reservation.findFirst({
      where: {
        organizationId: context.organizationId,
        contact: { phoneNumber: { in: phoneNumberVariants(phone) } },  // every stored shape — see NEXT_UPCOMING
        status: { in: ['CONFIRMED', 'RESCHEDULED'] },
        reservationTime: { gte: new Date() },
      },
      include: { contact: true },
      orderBy: { reservationTime: 'asc' },  // NEXT_UPCOMING
    });

    if (reservation) {
      const timeStr = reservation.reservationTime.toLocaleString('en-NG', { timeZone: 'Africa/Lagos' });
      return {
        reservationId: reservation.id,
        type: 'RESERVATION',
        message:
          `🍽️ *Your Reservation Details*\n\n` +
          `• Party Size: ${reservation.partySize} guest(s)\n` +
          `• Date & Time: ${timeStr}\n` +
          `• Table/Room: ${reservation.tableOrRoomNumber ?? 'To be assigned'}\n` +
          `• Special Requests: ${reservation.specialRequests ?? 'None'}\n` +
          `• Status: ${reservation.status}\n` +
          `• Reference: #${reservation.id.slice(-8).toUpperCase()}\n\n` +
          `To *cancel* or *reschedule*, just say so and I'll handle it for you.`,
      };
    }

    return {
      message:
        lang === 'en'
          ? `I couldn't find an active booking or reservation linked to your number. ` +
            `If you believe this is an error, please say *"speak to an agent"* and a team member will assist you.`
          : t(lang, 'no_upcoming_booking'),
    };
  }

  /**
   * Cancel the customer's most recent active booking or reservation.
   */
  /**
   * Start the conversation that cancels an appointment.
   *
   * This used to cancel one without a conversation: "cancel my appointment"
   * took the soonest, wrote CANCELLED, and replied that it had been
   * "successfully cancelled". One message in, one irreversible write out.
   *
   * Booking, rescheduling and enrolling all read back before they write. The
   * only one that did not was the one that cannot be undone — and a customer
   * with two appointments lost the one they did not mean, discovering it by
   * turning up for an appointment that no longer existed.
   *
   * Nothing here writes.
   */
  private async startCancelFlow(
    context: ConversationContext,
    lang: Language = 'en'
  ): Promise<OrchestrationResult> {
    const phone = context.customerPhoneNumber;
    if (!phone) {
      return {
        replyText:
          'I need the number your appointment is under before I can cancel it. ' +
          'Let me bring in a colleague who can look it up for you.',
        intentDetected: 'CANCEL_BOOKING',
        confidenceScore: 0.9,
        shouldHandoff: true,
        handoffReason: HandoffReason.TOOL_FAILURE,
      };
    }

    const targets = await this.upcomingAppointments(context.organizationId, phone);
    if (targets.length === 0) {
      return {
        replyText:
          lang === 'en'
            ? `I couldn't find an active booking or reservation to cancel under your number. ` +
              `If you need help, say *"speak to an agent"* and someone will assist you.`
            : t(lang, 'no_upcoming_booking'),
        intentDetected: 'CANCEL_BOOKING',
        confidenceScore: 0.97,
        shouldHandoff: false,
      };
    }

    const conversationId = await this.ensureConversation(context);
    if (!conversationId) {
      // No thread means no memory, so the "yes" would never come back to us.
      // Naming what we can see is more use than a bare apology.
      return {
        replyText:
          `I can see ${targets[0].label} on ${targets[0].startLabel}. I can't take you through ` +
          `cancelling it here, so let me bring in a colleague who can do it for you.`,
        intentDetected: 'CANCEL_BOOKING',
        confidenceScore: 0.9,
        shouldHandoff: true,
        handoffReason: HandoffReason.TOOL_FAILURE,
      };
    }

    const state = beginFlow(CANCEL_FLOW);
    state.collected[TARGETS_KEY] = JSON.stringify(targets);

    return this.runFlow(context, conversationId, CANCEL_FLOW, state, '', lang);
  }

  /**
   * Cancel the appointment the customer just confirmed — then say what happened.
   *
   * Re-read first, for the same reason rescheduling does: an hour can pass
   * between the read-back and the "yes", and an appointment that is already
   * gone must be reported as already gone rather than as newly cancelled.
   */
  private async completeCancellation(
    context: ConversationContext,
    collected: Record<string, string>,
    lang: Language
  ): Promise<OrchestrationResult> {
    const target = chosenTarget(collected);
    if (!target) {
      return this.toolFailureReply(
        'CANCEL_BOOKING',
        new Error('confirmed a cancellation with no appointment selected'),
        lang
      );
    }

    const stillActive = { in: ['CONFIRMED', 'RESCHEDULED'] } as any;

    if (target.kind === 'BOOKING') {
      const booking = await prisma.booking.findFirst({
        where: { id: target.id, organizationId: context.organizationId, status: stillActive },
      });
      if (!booking) return this.cancellationTargetGone(target);

      await prisma.booking.update({
        where: { id: booking.id },
        data: {
          status: 'CANCELLED',
          // APPENDED, not replaced. The original notes say how the booking came
          // to exist — overwriting them destroys the only record of that at the
          // exact moment somebody is most likely to ask what happened.
          notes: [booking.notes, 'Cancelled by customer via AI assistant'].filter(Boolean).join(' | '),
          updatedAt: new Date(),
        },
      });

      // Best-effort, deliberately. This runs mid-conversation, and the
      // contract here is that nothing throws to the caller — an uncaught
      // error means the citizen receives no reply at all. Losing an audit row
      // is worse than nothing but far better than refusing to cancel an
      // appointment because the audit table was briefly unreachable.
      await recordAgencyAuditBestEffort('system:orchestrator', context.organizationId, {
        action: 'agency.booking.cancelled',
        targetType: 'Booking',
        targetId: booking.id,
        previousValue: { status: booking.status, startTime: booking.startTime },
        newValue: { status: 'CANCELLED', via: 'assistant' },
      });

      return {
        replyText: t(lang, 'booking_cancelled', {
          service: booking.serviceName,
          ref: bookingReference(booking),
        }),
        intentDetected: 'CANCEL_BOOKING',
        confidenceScore: 1.0,
        shouldHandoff: false,
        toolCallsExecuted: [{ toolName: 'cancel_booking', result: { bookingId: booking.id } }],
      };
    }

    const reservation = await prisma.reservation.findFirst({
      where: { id: target.id, organizationId: context.organizationId, status: stillActive },
    });
    if (!reservation) return this.cancellationTargetGone(target);

    await prisma.reservation.update({
      where: { id: reservation.id },
      data: {
        status: 'CANCELLED',
        // Same reasoning as the booking notes — and worse here, because
        // specialRequests holds what the CUSTOMER asked for, not our own audit
        // line. Overwriting it threw away an allergy or an access need.
        specialRequests: [reservation.specialRequests, 'Cancelled by customer via AI assistant']
          .filter(Boolean)
          .join(' | '),
        updatedAt: new Date(),
      },
    });

    return {
      replyText:
        `✅ Your reservation for *${reservation.partySize} guest(s)* has been cancelled.\n\n` +
        `Reference: #${reservation.id.slice(-8).toUpperCase()}\n\n` +
        `If you paid a deposit and would like a refund, please say *"I need a refund"*.`,
      intentDetected: 'CANCEL_BOOKING',
      confidenceScore: 1.0,
      shouldHandoff: false,
      toolCallsExecuted: [{ toolName: 'cancel_booking', result: { reservationId: reservation.id } }],
    };
  }

  /** It stopped being cancellable while we were confirming it. */
  private cancellationTargetGone(target: AppointmentTarget): OrchestrationResult {
    return {
      replyText:
        `${target.label} is no longer active — it looks like it was already cancelled or changed. ` +
        `Nothing has been altered. Say *"speak to an agent"* if you would like someone to check it with you.`,
      intentDetected: 'CANCEL_BOOKING',
      confidenceScore: 0.9,
      shouldHandoff: false,
    };
  }

  /**
   * Start the conversation that moves an appointment.
   *
   * This used to move it without one. It relocated the customer's next booking
   * to TOMORROW AT 10:00, wrote that to the database, and replied that it "has
   * been rescheduled" — then invited them to call back if they wanted a
   * specific time. The comment beside it said why: there was no multi-turn
   * state, so it could not ask. It can now.
   *
   * Nothing here writes. It gathers what the customer needs in order to choose
   * — which appointment, and which times are genuinely free — and hands over to
   * the flow engine, which reads the choice back before anything changes.
   */
  private async startRescheduleFlow(
    context: ConversationContext,
    lang: Language = 'en'
  ): Promise<OrchestrationResult> {
    const phone = context.customerPhoneNumber;
    if (!phone) {
      return {
        replyText:
          'I need the number your appointment is under before I can move it. ' +
          'Let me bring in a colleague who can look it up for you.',
        intentDetected: 'RESCHEDULE_BOOKING',
        confidenceScore: 0.9,
        shouldHandoff: true,
        handoffReason: HandoffReason.TOOL_FAILURE,
      };
    }

    const targets = await this.upcomingAppointments(context.organizationId, phone);
    if (targets.length === 0) {
      return {
        replyText:
          lang === 'en'
            ? `I couldn't find an active booking or reservation to reschedule under your number. ` +
              `Please say *"speak to an agent"* for help.`
            : t(lang, 'no_upcoming_booking'),
        intentDetected: 'RESCHEDULE_BOOKING',
        confidenceScore: 0.96,
        shouldHandoff: false,
      };
    }

    const slots = await findAvailableSlots(
      busyIn(context.organizationId),
      DEFAULT_APPOINTMENT_DURATION_MINUTES,
      RESCHEDULE_OPTIONS_OFFERED,
      await serviceHoursFrom(prisma, context.organizationId)
    );
    if (slots.length === 0) {
      // Offering nothing is not an option list. Say so and pass it on, rather
      // than asking the customer to pick from an empty set.
      return {
        replyText:
          `I can see ${targets[0].label} on ${targets[0].startLabel}, but there is nothing free ` +
          `in the next two weeks to move it to. Let me pass you to a colleague who can find ` +
          `something for you.`,
        intentDetected: 'RESCHEDULE_BOOKING',
        confidenceScore: 0.9,
        shouldHandoff: true,
        handoffReason: HandoffReason.TOOL_FAILURE,
      };
    }

    const conversationId = await this.ensureConversation(context);
    if (!conversationId) {
      // No thread means no memory, and a question we cannot receive the answer
      // to is worse than not asking. Notably this is every VOICE call today:
      // the media-stream handler passes the callSid as the conversation id and
      // creates no row. Say what we can see and hand over.
      return {
        replyText:
          `I can see ${targets[0].label} on ${targets[0].startLabel}. I can't take you through ` +
          `changing it here, so let me bring in a colleague who can move it to a time that suits you.`,
        intentDetected: 'RESCHEDULE_BOOKING',
        confidenceScore: 0.9,
        shouldHandoff: true,
        handoffReason: HandoffReason.TOOL_FAILURE,
      };
    }

    const options: RescheduleOption[] = slots.map((s) => ({
      startIso: s.start.toISOString(),
      endIso: s.end.toISOString(),
      label: formatLagos(s.start),
    }));

    const state = beginFlow(RESCHEDULE_FLOW);
    state.collected[TARGETS_KEY] = JSON.stringify(targets);
    state.collected[OPTIONS_KEY] = JSON.stringify(options);

    return this.runFlow(context, conversationId, RESCHEDULE_FLOW, state, '', lang);
  }

  /**
   * Everything of the customer's that is still ahead of them, soonest first.
   *
   * Both kinds, because "move my appointment" does not tell you which table it
   * lives in — and because the old code checked bookings first and silently
   * ignored a reservation whenever a booking existed.
   */
  private async upcomingAppointments(
    organizationId: string,
    phone: string
  ): Promise<AppointmentTarget[]> {
    const variants = phoneNumberVariants(phone);
    const active = { in: ['CONFIRMED', 'RESCHEDULED'] };

    const [bookings, reservations] = await Promise.all([
      prisma.booking.findMany({
        where: {
          organizationId,
          contact: { phoneNumber: { in: variants } },
          status: active as any,
          startTime: { gte: new Date() },
        },
        orderBy: { startTime: 'asc' },
        take: RESCHEDULE_TARGETS_LISTED,
      }),
      prisma.reservation.findMany({
        where: {
          organizationId,
          contact: { phoneNumber: { in: variants } },
          status: active as any,
          reservationTime: { gte: new Date() },
        },
        orderBy: { reservationTime: 'asc' },
        take: RESCHEDULE_TARGETS_LISTED,
      }),
    ]);

    const targets: AppointmentTarget[] = [
      ...bookings.map((b) => ({
        id: b.id,
        kind: 'BOOKING' as const,
        label: `your ${b.serviceName} appointment`,
        startIso: b.startTime.toISOString(),
        startLabel: formatLagos(b.startTime),
      })),
      ...reservations.map((r) => ({
        id: r.id,
        kind: 'RESERVATION' as const,
        label: `your reservation for ${r.partySize} guest(s)`,
        startIso: r.reservationTime.toISOString(),
        startLabel: formatLagos(r.reservationTime),
      })),
    ];

    return targets
      .sort((a, b) => a.startIso.localeCompare(b.startIso))
      .slice(0, RESCHEDULE_TARGETS_LISTED);
  }

  /**
   * Request a refund — creates a HIGH-priority REF-* ticket visible in admin queue.
   * Works for both bookings and reservations.
   */
  private async executeRequestRefund(context: ConversationContext, messageText: string) {
    const phone = context.customerPhoneNumber;
    if (!phone) {
      return {
        message:
          'To process a refund, I need to locate your booking. ' +
          'Please ensure your phone number is registered with us or say *"speak to an agent"*.',
      };
    }

    const contact = await prisma.contact.findFirst({
      where: {
        organizationId: context.organizationId,
        phoneNumber: { in: phoneNumberVariants(phone) },
      },
    });

    if (!contact) {
      return {
        message:
          `I couldn't find an account linked to this number. ` +
          `Please say *"speak to an agent"* and a team member will process your refund manually.`,
      };
    }

    // Look for most recent completed or cancelled booking/reservation to refund
    const booking = await prisma.booking.findFirst({
      where: {
        organizationId: context.organizationId,
        contactId: contact.id,
        status: { in: ['CONFIRMED', 'RESCHEDULED', 'CANCELLED', 'COMPLETED'] },
      },
      orderBy: { startTime: 'desc' },
    });

    // Same generator, same reason — and the prefix is kept because staff use it
    // to tell a refund request from a support ticket at a glance.
    const refundPrefix = `REF-${booking ? 'BK' : 'RS'}`;
    const subject = booking
      ? `Refund Request — ${booking.serviceName} on ${booking.startTime.toLocaleDateString('en-NG')}`
      : `Refund Request — Reservation (${contact.fullName})`;

    const description =
      `Customer requested a refund via AI assistant.\n\n` +
      `Contact: ${contact.fullName} (${phone})\n` +
      (booking ? `Booking: ${booking.serviceName} — ${booking.startTime.toLocaleString('en-NG', { timeZone: 'Africa/Lagos' })}\n` : '') +
      `\nCustomer message: "${messageText.slice(0, 300)}"`;

    const ticket = await createTicketWithUniqueNumber(
      (ticketNumber) =>
        prisma.ticket.create({
          data: {
            organizationId: context.organizationId,
            contactId: contact.id,
            ticketNumber,
            subject,
            description,
            status: 'OPEN',
            priority: 'HIGH',
            updatedAt: new Date(),
          },
        }),
      refundPrefix
    );
    const ticketNumber = ticket.ticketNumber;

    return {
      ticketId: ticket.id,
      ticketNumber,
      message:
        `💰 *Refund Request Submitted*\n\n` +
        `Your refund request has been raised with our admin team.\n\n` +
        `• Ticket Number: *${ticketNumber}*\n` +
        `• Priority: HIGH\n` +
        `• Expected Response: Within 24–48 business hours\n\n` +
        `Our team will review your request and contact you on this number once approved. ` +
        `Is there anything else I can help you with?`,
    };
  }


  /**
   * Offer the free slots, and book the one the customer picks.
   *
   * Booking used to take the next free slot and write it, then say which slot
   * it had taken. Honest and reversible, but still a time nobody chose — and
   * the cost lands on the people least able to absorb it. A citizen
   * travels to a facility; "we have put you down for Tuesday 11:00" to somebody
   * who can only come after work is an appointment they will miss and a slot
   * the clinic holds empty.
   *
   * Nothing here writes.
   */
  private async startBookingFlow(
    context: ConversationContext,
    messageText: string,
    lang: Language = 'en',
    // From the LLM intent classifier: the requested service in English, when
    // the message itself is in a language the regex extractor cannot read.
    serviceNameHint?: string
  ): Promise<OrchestrationResult> {
    // Resolved before anything is offered: a customer we cannot file a booking
    // against should not be asked to pick a time for one.
    try {
      await this.getOrCreateContact(context);
    } catch {
      return {
        replyText:
          `Happy to book that in — I just need a phone number on file first. ` +
          `Let me bring in a colleague who can take your details.`,
        intentDetected: 'BOOK_APPOINTMENT',
        confidenceScore: 0.9,
        shouldHandoff: true,
        handoffReason: HandoffReason.TOOL_FAILURE,
      };
    }

    const free = await findAvailableSlots(
      busyIn(context.organizationId),
      DEFAULT_APPOINTMENT_DURATION_MINUTES,
      RESCHEDULE_OPTIONS_OFFERED,
      await serviceHoursFrom(prisma, context.organizationId)
    );
    if (free.length === 0) {
      return {
        replyText:
          `We're fully booked for the next couple of weeks, so I don't want to guess at a ` +
          `time. I'm passing you to a colleague who can find something that works for you.`,
        intentDetected: 'BOOK_APPOINTMENT',
        confidenceScore: 0.9,
        shouldHandoff: true,
        handoffReason: HandoffReason.TOOL_FAILURE,
      };
    }

    const conversationId = await this.ensureConversation(context);
    if (!conversationId) {
      // No thread means the customer's choice would never reach us. Offering a
      // numbered list we cannot read the answer to is worse than not offering.
      return {
        replyText:
          `I can get you booked in, but I can't take you through picking a time here — ` +
          `let me bring in a colleague who can do it with you.`,
        intentDetected: 'BOOK_APPOINTMENT',
        confidenceScore: 0.9,
        shouldHandoff: true,
        handoffReason: HandoffReason.TOOL_FAILURE,
      };
    }

    const state = beginFlow(BOOKING_FLOW);
    state.collected[SLOTS_KEY] = JSON.stringify(
      free.map((s) => ({
        startIso: s.start.toISOString(),
        endIso: s.end.toISOString(),
        label: formatLagos(s.start),
      }))
    );
    state.collected[SERVICE_KEY] = serviceNameHint?.trim() || extractServiceName(messageText);

    return this.runFlow(context, conversationId, BOOKING_FLOW, state, '', lang);
  }

  /**
   * Write the booking for the slot the customer picked.
   *
   * The slot was free when it was offered, which is not the same as free now —
   * so the database settles it. On a genuine clash the customer is told, and
   * offered a fresh list rather than an apology.
   */
  private async completeBooking(
    context: ConversationContext,
    collected: Record<string, string>,
    lang: Language
  ): Promise<OrchestrationResult> {
    const slot = chosenSlot(collected);
    if (!slot) {
      return this.toolFailureReply(
        'BOOK_APPOINTMENT',
        new Error('confirmed a booking with no slot selected'),
        lang
      );
    }

    const contact = await this.getOrCreateContact(context);
    const serviceName = serviceOf(collected);

    let booking;
    const reference = await newReference((prisma as any).booking, context.organizationId);
    try {
      booking = await withDeadlockRetry(() =>
        prisma.booking.create({
          data: {
            organizationId: context.organizationId,
            reference,
            contactId: contact.id,
            serviceName,
            startTime: new Date(slot.startIso),
            endTime: new Date(slot.endIso),
            status: 'CONFIRMED',
            notes: `Booked by AI assistant; time chosen by the customer from offered slots`,
          },
        })
      );
    } catch (err) {
      if (isSlotTakenError(err)) return this.bookingSlotTaken(context, slot, lang, serviceName);
      throw err;
    }

    // An appointment the AI made on a citizen's behalf. Without this the
    // trail would show staff bookings only, implying the assistant never
    // wrote one — while it is the path serving every channel today.
    await recordAgencyAuditBestEffort('system:orchestrator', context.organizationId, {
      action: 'agency.booking.created',
      targetType: 'Booking',
      targetId: booking.id,
      newValue: {
        serviceName,
        startTime: booking.startTime,
        status: booking.status,
        via: 'assistant',
      },
    });

    return {
      replyText: t(lang, 'booking_confirmed', {
        service: serviceName,
        when: slot.label,
        ref: bookingReference(booking),
      }),
      intentDetected: 'BOOK_APPOINTMENT',
      confidenceScore: 1.0,
      shouldHandoff: false,
      toolCallsExecuted: [
        {
          toolName: 'book_appointment',
          result: { booked: true, bookingId: booking.id, serviceName, startTime: slot.startIso },
        },
      ],
    };
  }

  /** Somebody took that slot between the offer and the reply. */
  private async bookingSlotTaken(
    context: ConversationContext,
    slot: BookableSlot,
    lang: Language,
    serviceName: string
  ): Promise<OrchestrationResult> {
    const retry = await this.startBookingFlow(context, '', lang, serviceName);
    return {
      ...retry,
      replyText:
        `Someone took ${slot.label} while we were talking, so I have not booked you in ` +
        `there.\n\n${retry.replyText}`,
    };
  }

  /**
   * Offer the free tables, and reserve the one the customer picks.
   *
   * Two defects sat here, and the party size was the worse one:
   *
   *     const partySize = extractPartySize(messageText) ?? 2;
   *
   * A message that did not name a number silently became a table for TWO. A
   * group of eight asking "can I book a table for Friday?" got a reservation
   * for two, were told a table was reserved, and the restaurant set two covers.
   * Nothing failed and nothing was logged. A number the customer never said was
   * written into the one field a restaurant plans around, and read back as
   * though they had said it.
   *
   * A party size found in the message is used; one that is absent is ASKED FOR.
   *
   * Nothing here writes.
   */
  private async startReservationFlow(
    context: ConversationContext,
    messageText: string,
    lang: Language = 'en'
  ): Promise<OrchestrationResult> {
    try {
      await this.getOrCreateContact(context);
    } catch {
      return {
        replyText:
          `Happy to arrange that — I just need a phone number for the reservation. ` +
          `Let me bring in a colleague who can take your details.`,
        intentDetected: 'MANAGE_RESERVATION',
        confidenceScore: 0.9,
        shouldHandoff: true,
        handoffReason: HandoffReason.TOOL_FAILURE,
      };
    }

    const free = await findAvailableSlots(
      busyIn(context.organizationId),
      RESERVATION_DURATION_MINUTES,
      RESCHEDULE_OPTIONS_OFFERED,
      await serviceHoursFrom(prisma, context.organizationId)
    );
    if (free.length === 0) {
      return {
        replyText:
          `We're fully booked over the next couple of weeks. I'm passing you to a colleague ` +
          `who can look for a table for you.`,
        intentDetected: 'MANAGE_RESERVATION',
        confidenceScore: 0.9,
        shouldHandoff: true,
        handoffReason: HandoffReason.TOOL_FAILURE,
      };
    }

    const conversationId = await this.ensureConversation(context);
    if (!conversationId) {
      return {
        replyText:
          `I can get a table held for you, but I can't take you through the details here — ` +
          `let me bring in a colleague who can do it with you.`,
        intentDetected: 'MANAGE_RESERVATION',
        confidenceScore: 0.9,
        shouldHandoff: true,
        handoffReason: HandoffReason.TOOL_FAILURE,
      };
    }

    const state = beginFlow(RESERVATION_FLOW);
    state.collected[TABLE_SLOTS_KEY] = JSON.stringify(
      free.map((s) => ({
        startIso: s.start.toISOString(),
        endIso: s.end.toISOString(),
        label: formatLagos(s.start),
      }))
    );

    // Pre-filled ONLY when the customer actually named a number. Absent, the
    // flow asks — it does not assume a table for two.
    const stated = extractPartySize(messageText);
    if (stated !== null) state.collected.partySize = String(stated);

    return this.runFlow(context, conversationId, RESERVATION_FLOW, state, '', lang);
  }

  /** Write the reservation the customer set up. */
  private async completeReservation(
    context: ConversationContext,
    collected: Record<string, string>,
    lang: Language
  ): Promise<OrchestrationResult> {
    const slot = chosenTableSlot(collected);
    const partySize = partySizeOf(collected);
    if (!slot || partySize === null) {
      return this.toolFailureReply(
        'MANAGE_RESERVATION',
        new Error('confirmed a reservation with no table time or no party size'),
        lang
      );
    }

    const contact = await this.getOrCreateContact(context);

    const reservation = await prisma.reservation.create({
      data: {
        organizationId: context.organizationId,
        contactId: contact.id,
        partySize,
        reservationTime: new Date(slot.startIso),
        status: 'CONFIRMED',
        // Deliberately left unset. This used to hold
        // `Requested via AI assistant: "<the raw message>"` — a log line in the
        // one field staff read as the customer's REQUIREMENTS. An empty
        // special-requests field means there are none, which is true; a
        // transcript of "can i book a table" in it means a kitchen reads a
        // requirement that was never made.
      },
    });

    return {
      replyText:
        `I've reserved a table for *${partySize} guest${partySize === 1 ? '' : 's'}* on ` +
        `*${slot.label}* (West Africa Time).\n\n` +
        `Reference: #${reservation.id.slice(-8).toUpperCase()}\n\n` +
        `Say *"reschedule"* if you'd prefer a different time.`,
      intentDetected: 'MANAGE_RESERVATION',
      confidenceScore: 1.0,
      shouldHandoff: false,
      toolCallsExecuted: [
        {
          toolName: 'manage_reservation',
          result: { booked: true, reservationId: reservation.id, partySize, startTime: slot.startIso },
        },
      ],
    };
  }

  /**
   * Finds the earliest free slot within the organization's operating hours
   * (Mon–Fri, 08:00–18:00 West Africa Time), skipping anything already booked.
   */
  /**
   * Quotes a price from the organization's own deal history.
   *
   * The previous implementation returned a flat "₦35,000 — General Consultation &
   * Diagnostics" for every business in every industry, labelled it an "Official Price
   * Quotation", and attached a link to `/api/documents/quotation/<n>.pdf`, a route
   * that has never existed — so the customer got a 404 for their "official" quote.
   * We do not invent prices: unless the organization has closed comparable deals we
   * hand the request to a human.
   */
  private async executeGenerateQuotation(context: ConversationContext, promptText: string) {
    const recentDeals = await prisma.deal.findMany({
      where: { organizationId: context.organizationId, stage: 'CLOSED_WON' },
      orderBy: { createdAt: 'desc' },
      take: 20,
      select: { title: true, amount: true, currency: true },
    });

    if (recentDeals.length === 0) {
      return {
        quoted: false,
        shouldHandoff: true,
        summaryText:
          `I'd rather get you an accurate price than guess at one. Let me pass you to a ` +
          `colleague who can put a proper quote together for you.`,
      };
    }

    const amounts = recentDeals.map((d) => d.amount).filter((a) => a > 0).sort((a, b) => a - b);
    const low = amounts[0] ?? 0;
    const high = amounts[amounts.length - 1] ?? 0;
    const currency = recentDeals[0].currency === 'NGN' ? '₦' : recentDeals[0].currency + ' ';

    return {
      quoted: true,
      shouldHandoff: false,
      indicativeLow: low,
      indicativeHigh: high,
      summaryText:
        `Comparable work we've done recently has ranged from *${currency}${low.toLocaleString('en-NG')}* ` +
        `to *${currency}${high.toLocaleString('en-NG')}*, depending on scope.\n\n` +
        `That's indicative, not a formal quote — tell me a bit more about what you need and ` +
        `I'll have a colleague send you an exact figure.`,
    };
  }

  /**
   * Issues a one-time selfie upload link for the current contact.
   *
   * On WhatsApp the customer can simply reply with a photo, so the link is offered as
   * an alternative. On a voice call it is the only route — a phone call carries no
   * image — so the reply says the link has been sent rather than asking the caller to
   * do something the channel cannot do.
   */
  private async executeRequestSelfie(context: ConversationContext) {
    try {
      const contact = await this.getOrCreateContact(context);
      const onVoice = context.channel === ChannelType.VOICE;

      const request = await createSelfieRequest({
        organizationId: context.organizationId,
        contactId: contact.id,
        channel: onVoice ? 'VOICE' : 'WHATSAPP',
        purpose: 'account onboarding',
        conversationId: context.conversationId,
      });

      const url = selfieUploadUrl(request.token);

      if (!onVoice) {
        return {
          replyText:
            `Sure — you can reply here with a photo of yourself, or use this secure link:\n${url}\n\n` +
            'It works once and expires in a day. We will never ask you for your PIN or password.',
          selfieRequestId: request.id,
          delivered: true,
          shouldHandoff: false,
        };
      }

      // Voice. Reading a 43-character token aloud is useless, and it would put the
      // credential into the call recording. The link has to be delivered out of band —
      // and the reply may only say it was sent if it actually was.
      const sent = await this.sendSelfieLinkOverWhatsApp(context.organizationId, contact.phoneNumber, url);

      return sent
        ? {
            replyText:
              "No problem — I've sent a secure upload link to your WhatsApp. Open it and take the photo there; " +
              'it works once and expires in a day. Nobody will ever ask you for your PIN or password.',
            selfieRequestId: request.id,
            delivered: true,
            shouldHandoff: false,
          }
        : {
            replyText:
              "I've started that for you, but I couldn't get the upload link to your phone automatically. " +
              "I'm passing you to a colleague who will send it to you directly.",
            selfieRequestId: request.id,
            delivered: false,
            shouldHandoff: true,
          };
    } catch (err: any) {
      // A failure here means the customer is stuck mid-onboarding. Hand to a human
      // rather than telling them a link is on the way when it is not.
      return {
        replyText:
          "I wasn't able to set up the photo upload just now. I'm passing you to a colleague who can help you finish this.",
        error: err?.message ?? 'unknown error',
        shouldHandoff: true,
      };
    }
  }

  /**
   * Sends the upload link over WhatsApp. Returns whether it genuinely went out —
   * the caller's wording depends on the answer, so a silent failure here would turn
   * into a false statement to a customer.
   */
  private async sendSelfieLinkOverWhatsApp(organizationId: string, phoneNumber: string, url: string): Promise<boolean> {
    try {
      const config = withWhatsAppCredentials(
        await prisma.whatsAppConfig.findFirst({ where: { organizationId, isActive: true } })
      );
      if (!config?.phoneNumberId || !config?.accessToken) return false;

      const client = new WhatsAppCloudClient({
        phoneNumberId: config.phoneNumberId,
        accessToken: config.accessToken,
        verifyToken: config.webhookVerifyToken ?? '',
      });
      await client.sendTextMessage(
        phoneNumber,
        `Here is your secure photo upload link:\n${url}\n\n` +
          'It works once and expires in a day. We will never ask you for your PIN or password.'
      );
      return true;
    } catch {
      return false;
    }
  }

  /**
   * Start the callback form.
   *
   * Refuses without a number rather than collecting a reason and a time it can
   * never act on: the whole value of this record is that somebody can be rung.
   *
   * An open callback is not duplicated. A citizen who asks twice is told the
   * reference and the window they already have — booking a second one would
   * have two officers ring the same person about the same thing, and the
   * second caller would have no idea the first had already happened.
   */
  private async startCallbackFlow(
    context: ConversationContext,
    lang: Language = 'en'
  ): Promise<OrchestrationResult> {
    const phone = context.customerPhoneNumber;
    if (!phone) {
      return {
        replyText:
          'I need a phone number before I can arrange a call back. ' +
          'Let me bring in a colleague who can take it from you.',
        intentDetected: 'REQUEST_CALLBACK',
        confidenceScore: 0.9,
        shouldHandoff: true,
        handoffReason: HandoffReason.TOOL_FAILURE,
      };
    }

    const existing = await prisma.callbackRequest.findFirst({
      where: {
        organizationId: context.organizationId,
        phoneNumber: { in: phoneNumberVariants(phone) },
        status: { in: ['PENDING', 'DUE', 'IN_PROGRESS'] },
      },
      orderBy: { dueAt: 'asc' },
    });
    if (existing) {
      return {
        replyText: t(lang, 'callback_already_open', {
          ref: callbackReference(existing),
        }),
        intentDetected: 'REQUEST_CALLBACK',
        confidenceScore: 0.95,
        shouldHandoff: false,
      };
    }

    const conversationId = await this.ensureConversation(context);
    if (!conversationId) {
      // A flow with no thread to hang state on cannot be resumed, so it hands
      // over rather than asking a question it will forget the answer to.
      return {
        replyText:
          'I can arrange for someone to call you back, but I cannot take the ' +
          'details here. Let me bring in a colleague who can.',
        intentDetected: 'REQUEST_CALLBACK',
        confidenceScore: 0.9,
        shouldHandoff: true,
        handoffReason: HandoffReason.TOOL_FAILURE,
      };
    }

    const state = beginFlow(CALLBACK_FLOW);
    return this.runFlow(context, conversationId, CALLBACK_FLOW, state, '', lang);
  }

  /**
   * Write the callback the citizen just confirmed.
   *
   * `dueAt` is pulled forward into the agency's serving hours rather than set
   * to "now + N" blindly: a citizen who asks at 17:50 for a call "within the
   * hour" would otherwise fall due at 18:50, when the office is shut. The time
   * they asked for is kept in `preferredTime`; none is promised.
   */
  private async completeCallback(
    context: ConversationContext,
    collected: Record<string, string>,
    lang: Language
  ): Promise<OrchestrationResult> {
    const phone = context.customerPhoneNumber;
    if (!phone) {
      return this.toolFailureReply(
        'REQUEST_CALLBACK',
        new Error('no phone number on the conversation to call back'),
        lang
      );
    }

    const window = chosenWindow(collected);
    if (!window) {
      return this.toolFailureReply(
        'REQUEST_CALLBACK',
        new Error('no callback window was stored'),
        lang
      );
    }

    const contact = await this.getOrCreateContact(context);
    // The hours a phone may RING, not the hours an appointment may be
    // offered. An agency answering 24/7 still does not want a citizen woken
    // at 03:00, and until this was separate the clamp went inert the moment
    // serving hours were set to 0-24.
    const hours = await outboundContactHoursFrom(prisma, context.organizationId);
    const dueAt = nextServiceTime(new Date(Date.now() + window.minutes * 60_000), hours);

    // ── The details go on the CUSTOMER RECORD, not only the callback ──────
    //
    // A callback carrying a reason and a time is enough to make the call. It
    // is not enough to be a customer-care record: "somebody rang about a land
    // title" cannot be acted on later, and a government helpline is expected
    // to be able to say who it served.
    //
    // They go on the CONTACT because that is the record an officer opens, and
    // because `CallbackRequest` has no columns for them — adding some would
    // mean a schema change pushed to production ahead of the code, to store
    // on one request what belongs to the person.
    //
    // The NAME only ever upgrades a placeholder. `Caller (···8679)` is one of
    // ours and should be replaced the moment the citizen says who they are;
    // a name an officer typed should not be overwritten by whatever speech
    // recognition heard. `isPlaceholderContactName` knows every placeholder
    // shape in live data, not just the current one.
    const givenName = (collected.fullName ?? '').trim();
    const givenAddress = (collected.address ?? '').trim();
    if (givenName || givenAddress) {
      const data: Record<string, string> = {};
      if (givenName && isPlaceholderContactName(contact.fullName)) data.fullName = givenName;
      // An address is only ever absent or stale, never "ours", so a freshly
      // given one wins.
      if (givenAddress) data.address = givenAddress.slice(0, 500);
      if (Object.keys(data).length > 0) {
        // Never throws into the call. The citizen has been promised a
        // callback and the callback itself is what must be written; losing
        // the CRM detail is worse than nothing but far better than losing the
        // promise.
        await prisma.contact.update({ where: { id: contact.id }, data }).catch(() => undefined);
      }
    }

    // Check again and create as ONE step for this citizen. The flow checked at
    // its start, several messages ago; a callback made since (on a phone call,
    // or a second thread) would otherwise become a second open promise
    // (2 Dec 2026: two citizens held two open callbacks each).
    return withCitizenCallbackLock(prisma, context.organizationId, contact.id, async (tx: any): Promise<OrchestrationResult> => {
      const open = await tx.callbackRequest.findFirst({
        where: {
          organizationId: context.organizationId,
          phoneNumber: { in: phoneNumberVariants(phone) },
          status: { in: ['PENDING', 'DUE', 'IN_PROGRESS'] },
        },
        orderBy: { dueAt: 'asc' },
      });
      if (open) {
        return {
          replyText: t(lang, 'callback_already_open', { ref: callbackReference(open) }),
          intentDetected: 'REQUEST_CALLBACK',
          confidenceScore: 0.95,
          shouldHandoff: false,
        };
      }
      const record = await tx.callbackRequest.create({
        data: {
          organizationId: context.organizationId,
          reference: await newReference(tx.callbackRequest, context.organizationId),
          contactId: contact.id,
          phoneNumber: normalizePhoneNumber(phone),
          // The reason an officer reads, with who and where alongside it — the
          // callback row is what the queue screen shows, so the name must be
          // legible there too and not only on the contact.
          reason: [
            givenName ? `${givenName}` : '',
            givenAddress ? `(${givenAddress})` : '',
            (collected.reason ?? '').trim(),
          ]
            .filter(Boolean)
            .join(' — ')
            .slice(0, 1000),
          promisedText: callbackPromise(window.minutes),
          // In English: staff read it, and the phone line says it back to them.
          preferredTime: t('en', window.key as any).toLowerCase(),
          dueAt,
          conversationId: context.conversationId ?? null,
        },
      });

      return {
        replyText: t(lang, 'callback_confirmed', {
          ref: callbackReference(record),
          number: normalizePhoneNumber(phone),
          when: t(lang, window.key as any).toLowerCase(),
        }),
        intentDetected: 'REQUEST_CALLBACK',
        confidenceScore: 0.95,
        shouldHandoff: false,
      };
    });
  }

  /**
   * The citizen's OWN cases: this organisation, and a contact with this phone
   * number. Only the reference and stage are read, so nothing about an officer
   * or an anonymous report can reach a reply. `references` empty = the latest.
   */
  private async ownCases(
    context: ConversationContext,
    references: string[]
  ): Promise<Array<{ ticketNumber: string; caseStage: keyof typeof CASE_STAGE_TEXT }>> {
    if (!context.customerPhoneNumber) return [];
    return (await prisma.ticket.findMany({
      where: {
        organizationId: context.organizationId,
        contact: { phoneNumber: { in: phoneNumberVariants(context.customerPhoneNumber) } },
        ...(references.length ? { ticketNumber: { in: references } } : {}),
      },
      orderBy: { createdAt: 'desc' },
      take: CASES_LISTED,
      select: { ticketNumber: true, caseStage: true },
    })) as Array<{ ticketNumber: string; caseStage: keyof typeof CASE_STAGE_TEXT }>;
  }

  /** The stage of a case already reported. Never opens one. */
  private async caseStatusReply(
    context: ConversationContext,
    references: string[],
    lang: Language
  ): Promise<OrchestrationResult> {
    const cases = await this.ownCases(context, references);
    const stageOf = (c: { caseStage: keyof typeof CASE_STAGE_TEXT }) => t(lang, CASE_STAGE_TEXT[c.caseStage]);
    const replyText =
      cases.length === 1
        ? t(lang, 'case_status', { ref: cases[0].ticketNumber, status: stageOf(cases[0]) })
        : cases.length > 1
          ? t(lang, 'case_status_many', { list: cases.map((c) => `• *${c.ticketNumber}*: ${stageOf(c)}`).join('\n') })
          // The same words whether it is somebody else's or does not exist.
          : references.length
            ? t(lang, 'case_not_found', { ref: references.join(', ') })
            : t(lang, 'case_none_open');
    return {
      replyText,
      intentDetected: 'CASE_STATUS',
      confidenceScore: 0.95,
      shouldHandoff: false,
      toolCallsExecuted: [{ toolName: 'case_status', result: { found: cases.length } }],
    };
  }

  /** Before opening a case: does the message already name one of theirs? */
  private async ownCaseMentioned(
    context: ConversationContext,
    text: string,
    lang: Language
  ): Promise<OrchestrationResult | null> {
    const references = caseReferencesIn(text);
    if (!references.length || !(await this.ownCases(context, references)).length) return null;
    return this.caseStatusReply(context, references, lang);
  }

  /** The citizen's record if they have one. Never creates it. */
  private async existingContactId(context: ConversationContext): Promise<string | null> {
    if (!context.customerPhoneNumber) return null;
    const contact = await prisma.contact.findFirst({
      where: {
        organizationId: context.organizationId,
        phoneNumber: { in: phoneNumberVariants(context.customerPhoneNumber) },
      },
      select: { id: true },
    });
    return contact?.id ?? null;
  }

  private async executeCreateTicket(context: ConversationContext, subjectText: string) {
    const contact = await this.getOrCreateContact(context);
    const cls = classifyComplaint(subjectText);
    const anonymous = wantsAnonymity(subjectText);
    const lga = PLATEAU_LGAS.slice().sort((a, b) => b.length - a.length)
      .find((l) => subjectText.toLowerCase().includes(l.toLowerCase())) ?? null;
    const dueAt = new Date(Date.now() + cls.serviceDays * 86_400_000);
    const stage = cls.category === 'other' ? 'RECEIVED' : 'CLASSIFIED';

    // The number was `TCK-<last 6 digits of Date.now()>`: a million values,
    // repeating every 16.7 minutes, unique across the WHOLE table and therefore
    // shared with every other tenant, with no retry. A collision raised P2002,
    // the tool reported a failure, and a customer who had just described a fault
    // was told "I ran into a technical problem" with nothing recorded.
    const ticket = await createTicketWithUniqueNumber((ticketNumber) =>
      prisma.ticket.create({
        data: {
          organizationId: context.organizationId,
          contactId: contact.id,
          ticketNumber,
          subject: subjectText.slice(0, 100),
          // The citizen's own words, unedited (PRD §10 "original description").
          description: subjectText,
          status: 'OPEN',
          priority: cls.priority,
          caseStage: stage,
          category: cls.category,
          isSensitive: cls.sensitive,
          isAnonymous: anonymous,
          lga,
          dueAt,
          channel: String(context.channel),
          events: {
            create: {
              organizationId: context.organizationId,
              type: 'CREATED',
              toStage: stage,
              actorLabel: 'system:assistant',
              body: `Opened from a ${String(context.channel).toLowerCase()} conversation; classified as ${cls.category}.`,
            },
          },
        },
      })
    );

    return {
      ticketId: ticket.id,
      ticketNumber: ticket.ticketNumber,
      category: cls.category,
      sensitive: cls.sensitive,
      anonymous,
      lga,
      dueAt: dueAt.toISOString(),
    };
  }

  /**
   * Tells the customer how to pay, using ONLY the organization's own configured
   * payment details.
   *
   * This method previously read out a hardcoded "Providus Bank / 9928374102" account
   * with the tenant's name spliced in, three invented USSD strings, and a checkout
   * link to `/api/billing/pay-service` — a route that does not exist. Every one of
   * those would have sent a paying customer's money somewhere the business does not
   * control, and the "our AI assistant will automatically confirm your payment"
   * promise had nothing behind it either. If the details are not configured we say
   * so and hand over to a human.
   */
  private async executeProvidePaymentGuidance(context: ConversationContext, lang: Language = 'en') {
    const org = await prisma.organization.findUnique({
      where: { id: context.organizationId },
      select: {
        name: true,
        payoutBankName: true,
        payoutAccountName: true,
        payoutAccountNumber: true,
        payoutUssdCode: true,
      },
    });

    const orgName = org?.name ?? 'our team';
    const reference = `PAY-${context.conversationId.slice(-6).toUpperCase()}`;

    const channels: string[] = [];

    if (org?.payoutBankName && org?.payoutAccountNumber) {
      channels.push(
        `*Bank transfer*\n` +
        `• Bank: *${org.payoutBankName}*\n` +
        `• Account Name: *${org.payoutAccountName ?? orgName}*\n` +
        `• Account Number: \`${org.payoutAccountNumber}\`\n` +
        `• Reference: \`${reference}\``
      );
    }

    if (org?.payoutUssdCode) {
      channels.push(`*USSD*: dial \`${org.payoutUssdCode}\``);
    }

    if (channels.length === 0) {
      return {
        reference,
        configured: false,
        shouldHandoff: true,
        // Invariant 3, in the customer's language: unset details defer to a
        // human — in every language, never an invented account.
        replyText: t(lang, 'payment_unconfigured', { org: orgName }),
      };
    }

    const numbered = channels.map((c, i) => `${i + 1}️⃣ ${c}`).join('\n\n');

    return {
      reference,
      configured: true,
      shouldHandoff: false,
      bankName: org?.payoutBankName ?? null,
      accountNumber: org?.payoutAccountNumber ?? null,
      // English keeps the rich multi-channel card. Other languages get the
      // translated single-sentence rendering — the FIGURES pass through
      // verbatim in both (invariant 3: only the configured payout fields, and
      // a bank account number is never something to paraphrase).
      replyText:
        lang === 'en'
          ? `💳 *How to pay ${orgName}*\n\n${numbered}\n\n` +
            `📌 Once you've paid, reply here with your receipt and a member of our team will confirm it.`
          : t(lang, 'payment_details', {
              account: org?.payoutAccountName ?? orgName,
              bank: org?.payoutBankName ?? '',
              number: org?.payoutAccountNumber ?? '',
            }) +
            (org?.payoutUssdCode
              ? t(lang, 'payment_details_ussd_suffix', { ussd: org.payoutUssdCode })
              : ''),
    };
  }

  /**
   * Find or create a Contact for the conversation.
   *
   * If customerPhoneNumber is missing (e.g. anonymous webchat), we do NOT
   * create a contact — that would pollute the CRM with garbage records.
   * Instead we throw a descriptive error that the caller can handle.
   *
   * This replaces the previous fallback to '+2348000000000' which would have
   * created a single phantom contact absorbing all anonymous sessions.
   */
  /**
   * Which language to answer in: this message's own signal, else what we
   * remembered about this customer, else the organization's default, else
   * English. A fresh detection is persisted fire-and-forget — the reply must
   * not wait on a CRM write, and losing one learn is harmless (the customer
   * will say "sannu" again).
   */
  private async resolveReplyLanguage(
    context: ConversationContext,
    messageText: string
  ): Promise<Language> {
    const detected = detectLanguage(messageText);
    try {
      const phone = context.customerPhoneNumber;
      const contact = phone
        ? await prisma.contact.findFirst({
            where: {
              organizationId: context.organizationId,
              phoneNumber: { in: phoneNumberVariants(phone) },
            },
            select: { id: true, preferredLanguage: true },
          })
        : null;

      if (detected && contact && asLanguage(contact.preferredLanguage) !== detected) {
        prisma.contact
          .update({ where: { id: contact.id }, data: { preferredLanguage: detected } })
          .catch(() => {});
      }
      if (detected) return detected;

      const stored = asLanguage(contact?.preferredLanguage);
      if (stored) return stored;

      const org = await prisma.organization.findUnique({
        where: { id: context.organizationId },
        select: { defaultLanguage: true },
      });
      return asLanguage(org?.defaultLanguage) ?? 'en';
    } catch {
      return detected ?? 'en';
    }
  }

  /**
   * The intents the classifier may name, and the confidence each one needs.
   *
   * Writes need more certainty than reads, because the costs are asymmetric: a
   * wrong CHECK shows a customer their own booking; a wrong CANCEL destroys
   * it. Anything not in this table — whatever the model returns — is treated
   * as NONE. The table is the whitelist.
   */
  private static readonly CLASSIFIABLE_INTENTS: Record<string, number> = {
    BOOK_APPOINTMENT: 0.75,
    MANAGE_RESERVATION: 0.75,
    CANCEL_BOOKING: 0.8,
    RESCHEDULE_BOOKING: 0.8,
    REQUEST_REFUND: 0.75,
    REQUEST_QUOTATION: 0.75,
    CREATE_TICKET: 0.75,
    REQUEST_SELFIE: 0.75,
    CHECK_BOOKING_STATUS: 0.6,
    PROVIDE_PAYMENT_GUIDANCE: 0.6,
    HUMAN_HANDOFF: 0.6,
    AI_DISCLOSURE: 0.6,
    CAPABILITIES: 0.6,
  };

  /**
   * Ask the LLM which EXISTING intent a message is — in any of the five
   * supported languages — or null when it is none of them, the model is
   * unsure, no key is configured, or anything at all goes wrong. Null always
   * means "fall through to the RAG path", so this can only add routing, never
   * take any away.
   */
  private async classifyIntentWithLlm(
    messageText: string
  ): Promise<{ intent: string; confidence: number; serviceName: string | null } | null> {
    const key = process.env.OPENAI_API_KEY;
    if (!key) return null;

    const systemPrompt =
      `You classify ONE customer message for a customer-service system. The message may be in ` +
      `English, Nigerian Pidgin, Hausa, Igbo or Yoruba.\n` +
      `Reply with ONLY a JSON object: {"intent": string, "confidence": number 0-1, "serviceName": string|null}\n` +
      `intent must be exactly one of:\n` +
      `BOOK_APPOINTMENT - wants a NEW appointment, consultation, registration or enrollment\n` +

      `CHECK_BOOKING_STATUS - asks about an EXISTING booking or reservation\n` +
      `RESCHEDULE_BOOKING - wants to MOVE an existing booking\n` +
      `CANCEL_BOOKING - wants to CANCEL an existing booking\n` +
      `PROVIDE_PAYMENT_GUIDANCE - asks how or where to pay\n` +
      `REQUEST_REFUND - wants money back\n` +

      `CREATE_TICKET - complains or reports a problem\n` +
      // MANAGE_RESERVATION and REQUEST_QUOTATION are deliberately NOT offered
      // either, for the same reason as CAPABILITIES above. This platform is a
      // State information hub: no agency takes table or room reservations, and
      // "what does a birth certificate cost?" is a question whose answer lives
      // in the knowledge base — routing it to REQUEST_QUOTATION builds a quote
      // out of CRM `Deal` rows at stage CLOSED_WON, which is sales history and
      // not a government fee. Both keep their keyword triggers, so an explicit
      // request still works where an agency genuinely offers it; only the
      // model's guessing is removed.

      `REQUEST_SELFIE - asks about sending their photo or identity picture\n` +
      `HUMAN_HANDOFF - wants to talk to a human being\n` +
      `AI_DISCLOSURE - asks whether they are talking to an AI, robot or human\n` +
      // CAPABILITIES is deliberately NOT offered to the classifier.
      //
      // A citizen asked "I would like to know what JMDB's activities are" and
      // got the capability menu: the model read "activities" as "what do you
      // do", and a real question about a government agency was answered with a
      // list of things the assistant can do. Anything phrased as a question
      // about the organisation has to reach RAG, which is what NONE routes to.
      //
      // The explicit phrasings ("what can you do", "show me the menu") are
      // matched by keyword before this classifier ever runs, so nothing is
      // lost by removing it here — only the guessing.
      `NONE - anything else: greetings, questions about the agency, its services, its ` +
      `activities or the State, and general conversation\n` +
      `serviceName: the specific service they want, translated to English — or null.\n` +
      `Use NONE whenever you are not sure. Confidence reflects the MESSAGE's clarity, not your optimism.`;

    try {
      const response = await fetch(chatCompletionsUrl(), {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${key}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          model: llmConfig().chatModel,
          max_tokens: 120,
          temperature: 0,
          messages: [
            { role: 'system', content: systemPrompt },
            // Truncated: intent lives in the first sentence or two, and the
            // classifier must never become the expensive call on the path.
            { role: 'user', content: messageText.slice(0, 600) },
          ],
        }),
        signal: AbortSignal.timeout(10_000),
      });
      if (!response.ok) return null;

      const data: any = await response.json();
      const raw = data.choices?.[0]?.message?.content?.trim() ?? '';
      const jsonText = raw.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '');
      const parsed = JSON.parse(jsonText);

      const intent = typeof parsed.intent === 'string' ? parsed.intent.toUpperCase().trim() : '';
      const threshold = ConversationOrchestrator.CLASSIFIABLE_INTENTS[intent];
      if (threshold === undefined) return null; // NONE, or something invented

      const confidence = typeof parsed.confidence === 'number' ? parsed.confidence : 0;
      if (!(confidence >= threshold && confidence <= 1)) return null;

      const serviceName =
        typeof parsed.serviceName === 'string' && parsed.serviceName.trim().length >= 3
          ? parsed.serviceName.trim().slice(0, 80)
          : null;

      return { intent, confidence, serviceName };
    } catch {
      return null; // no JSON, timeout, network — all mean "keywords only today"
    }
  }

  /**
   * Route a classified intent to the SAME executor its keyword branch uses.
   * The return shapes deliberately mirror those branches one for one, so a
   * message routed here is indistinguishable downstream (analytics included)
   * from one that matched a keyword — except by its confidence score.
   */
  private async dispatchClassifiedIntent(
    classified: { intent: string; confidence: number; serviceName: string | null },
    context: ConversationContext,
    cleanInput: string,
    lang: Language
  ) {
    const { intent, confidence, serviceName } = classified;
    try {
      switch (intent) {
        case 'HUMAN_HANDOFF':
          return {
            replyText: t(lang, 'escalation_connecting'),
            intentDetected: 'HUMAN_HANDOFF',
            confidenceScore: confidence,
            shouldHandoff: true,
            handoffReason: HandoffReason.CUSTOMER_REQUEST,
          };
        case 'AI_DISCLOSURE':
          return {
            replyText: t(lang, 'ai_disclosure', {
              org: await this.getOrganizationName(context.organizationId),
            }),
            intentDetected: 'AI_DISCLOSURE',
            confidenceScore: confidence,
            shouldHandoff: false,
          };
        case 'BOOK_APPOINTMENT':
          // The classifier's English rendering of the service is passed through
          // — a Hausa sentence must not be scraped by an English regex — but its
          // confidence is discarded, because what comes back is a list of times
          // to choose from rather than a booking.
          return await this.startBookingFlow(context, cleanInput, lang, serviceName ?? undefined);
        case 'MANAGE_RESERVATION':
          // A question, not a reservation — so the classifier's confidence in
          // having read the message is not confidence about a table.
          return await this.startReservationFlow(context, cleanInput, lang);
        case 'CHECK_BOOKING_STATUS': {
          const result = await this.executeCheckBookingStatus(context, lang);
          return {
            replyText: result.message,
            intentDetected: 'CHECK_BOOKING_STATUS',
            confidenceScore: confidence,
            shouldHandoff: false,
            toolCallsExecuted: [{ toolName: 'check_booking_status', result }],
          };
        }
        case 'CANCEL_BOOKING':
          // The classifier's confidence is discarded here on purpose: this
          // returns a question, not a cancellation, and a model that misread
          // the message costs the customer one "no" rather than an appointment.
          return await this.startCancelFlow(context, lang);
        case 'RESCHEDULE_BOOKING':
          // The classifier's own confidence is discarded here on purpose: what
          // this returns is a question, not an assertion about the booking, and
          // the customer confirms before anything moves.
          return await this.startRescheduleFlow(context, lang);
        case 'REQUEST_REFUND': {
          const result = await this.executeRequestRefund(context, cleanInput);
          return {
            replyText: result.message,
            intentDetected: 'REQUEST_REFUND',
            confidenceScore: confidence,
            shouldHandoff: false,
            toolCallsExecuted: [{ toolName: 'request_refund', result }],
          };
        }
        case 'REQUEST_QUOTATION': {
          const result = await this.executeGenerateQuotation(context, cleanInput);
          return {
            replyText: result.summaryText,
            intentDetected: 'REQUEST_QUOTATION',
            confidenceScore: confidence,
            shouldHandoff: result.shouldHandoff,
            ...(result.shouldHandoff ? { handoffReason: HandoffReason.TOOL_FAILURE } : {}),
            toolCallsExecuted: [{ toolName: 'request_quotation', result }],
          };
        }
        case 'CREATE_TICKET': {
          // "How do I file a complaint?" reports nothing to put in a case.
          if (!reportedPart(cleanInput)) return null;
          const known = await this.ownCaseMentioned(context, cleanInput, lang);
          if (known) return known;
          const result = await this.executeCreateTicket(context, cleanInput);
          return {
            replyText: `I've opened support ticket *#${result.ticketNumber}* for your inquiry. Our team has been notified and will follow up with you shortly.`,
            intentDetected: 'CREATE_TICKET',
            confidenceScore: confidence,
            shouldHandoff: false,
            toolCallsExecuted: [{ toolName: 'create_support_ticket', result }],
          };
        }
        case 'PROVIDE_PAYMENT_GUIDANCE': {
          const result = await this.executeProvidePaymentGuidance(context, lang);
          return {
            replyText: result.replyText,
            intentDetected: 'PROVIDE_PAYMENT_GUIDANCE',
            confidenceScore: confidence,
            shouldHandoff: result.shouldHandoff,
            ...(result.shouldHandoff ? { handoffReason: HandoffReason.TOOL_FAILURE } : {}),
            toolCallsExecuted: [{ toolName: 'provide_payment_guidance', result }],
          };
        }
        case 'REQUEST_SELFIE': {
          const result = await this.executeRequestSelfie(context);
          return {
            replyText: result.replyText,
            intentDetected: 'REQUEST_SELFIE',
            confidenceScore: confidence,
            shouldHandoff: result.shouldHandoff,
            ...(result.shouldHandoff ? { handoffReason: HandoffReason.TOOL_FAILURE } : {}),
            toolCallsExecuted: [{ toolName: 'request_onboarding_selfie', result }],
          };
        }
        default:
          return null;
      }
    } catch (err) {
      // Same contract as every keyword branch: a tool failure is an honest
      // reply plus a handoff, never a throw the customer experiences as silence.
      return this.toolFailureReply(intent, err, lang);
    }
  }

  /**
   * Record a language the customer explicitly chose.
   *
   * Awaited, unlike the fire-and-forget write in `resolveReplyLanguage`: this
   * one backs a sentence that says "from now on", and the reply should not go
   * out before the write it describes has been attempted. A failure is logged
   * rather than escalated — the customer still gets the language they asked for
   * in this conversation, and a preference that has to be re-stated next time
   * is a smaller harm than derailing them into a handoff over it.
   */
  private async persistPreferredLanguage(
    context: ConversationContext,
    language: Language
  ): Promise<void> {
    const phone = context.customerPhoneNumber;
    if (!phone) return;
    try {
      const contact = await prisma.contact.findFirst({
        where: {
          organizationId: context.organizationId,
          phoneNumber: { in: phoneNumberVariants(phone) },
        },
        select: { id: true },
      });
      if (!contact) return;
      await prisma.contact.update({
        where: { id: contact.id },
        data: { preferredLanguage: language },
      });
    } catch (err: any) {
      console.error(JSON.stringify({
        level: 'warn',
        service: 'ConversationOrchestrator',
        event: 'preferred_language_persist_failed',
        organizationId: context.organizationId,
        language,
        error: err?.message,
      }));
    }
  }

  // ─── Multi-turn flows ──────────────────────────────────────────────────────

  /**
   * Continue a flow the customer is part-way through, if there is one.
   *
   * Returns null when there is nothing to resume, which lets the ordinary
   * intent branches run. Every database touch is guarded: a flow that cannot be
   * loaded is a flow that does not exist, and the customer still gets answered.
   */
  private async resumeFlow(
    context: ConversationContext,
    text: string,
    lang: Language
  ): Promise<OrchestrationResult | null> {
    const conversation = await this.loadConversation(context);
    const state = asFlowState(conversation?.flowState);
    if (!conversation || !state) return null;

    const flow = FLOWS[state.flow];
    if (!flow) {
      await this.clearFlow(conversation.id);
      return null;
    }

    // Somebody who answered two questions and put their phone down does not
    // want question three next Tuesday.
    if (isStale(state)) {
      await this.clearFlow(conversation.id);
      return null;
    }

    return this.runFlow(context, conversation.id, flow, state, text, lang);
  }

  /**
   * The question a live flow is currently waiting on, or null.
   *
   * Read-only and side-effect free: it re-asks, it does not advance. Used by
   * the branches that legitimately interrupt a flow (a language switch) so the
   * interruption is answered AND the form carries on.
   */
  private async pendingFlowQuestion(
    context: ConversationContext,
    lang: Language = 'en'
  ): Promise<string | null> {
    try {
      const conversation = await this.loadConversation(context);
      const state = asFlowState(conversation?.flowState);
      if (!state || isStale(state)) return null;
      const flow = FLOWS[state.flow];
      if (!flow) return null;
      // A flow with no read-back never sits in `confirming`, so the guard is
      // about the type rather than a case that can happen.
      if (state.confirming) return flow.summarise?.(state.collected, lang) ?? null;
      const slot = flow.slots.find((s) => s.name === state.awaiting);
      return slot ? slot.prompt(state.collected, lang) : null;
    } catch {
      return null;
    }
  }

  /** Begin a flow, asking its first question. */
  private async startFlow(
    context: ConversationContext,
    flow: FlowDefinition,
    lang: Language
  ): Promise<OrchestrationResult | null> {
    const conversationId = await this.ensureConversation(context);
    if (!conversationId) {
      // Falling through would be worse than failing: the message that reaches
      // the next branch is "I want to register", and the booking branch matches
      // almost anything — so a citizen asking to join got an appointment
      // booked. A form we cannot remember the answers to is a person's job.
      return {
        replyText:
          `I can help you register, but I can't take you through the questions here — ` +
          `let me bring in a colleague who can sign you up properly.`,
        intentDetected: 'FLOW_UNAVAILABLE',
        confidenceScore: 0.9,
        shouldHandoff: true,
        handoffReason: HandoffReason.TOOL_FAILURE,
      };
    }
    let state = beginFlow(flow);

    // Registration asks which service and which location, and both belong to
    // the AGENCY rather than the platform. They are loaded ONCE here and seeded
    // into the flow state, because the slots that read them are synchronous —
    // the flow engine is deliberately free of database access, the same reason
    // `_targets` is seeded for the appointment flows.
    if (flow.name === ENROLLMENT_FLOW_NAME) {
      const catalogue = await loadServiceCatalogue(prisma, context.organizationId);
      if (!canRegister(catalogue)) {
        // Nothing to register for. Asking a citizen to choose from an empty
        // list and refusing every answer is worse than saying so.
        return {
          replyText:
            `I can't take you through registration here — let me bring in a colleague ` +
            `who can help you sign up.`,
          intentDetected: 'FLOW_UNAVAILABLE',
          confidenceScore: 0.9,
          shouldHandoff: true,
          handoffReason: HandoffReason.TOOL_FAILURE,
        };
      }
      state = { ...state, collected: seedCatalogue(state.collected, catalogue) };
    }

    // Every flow prompt, validation error and read-back now exists in all five
    // languages, so a flow no longer switches the conversation into English and
    // the notice that used to apologise for it has gone with the reason for it.
    return this.runFlow(context, conversationId, flow, state, '', lang);
  }

  /**
   * One step of a flow: decide, persist, reply — and execute when confirmed.
   *
   * The decision itself is pure (`advanceFlow`); everything database-shaped
   * lives here, so there is one place that knows when state is written and when
   * it is cleared.
   */
  private async runFlow(
    context: ConversationContext,
    conversationId: string,
    flow: FlowDefinition,
    state: FlowState,
    text: string,
    lang: Language
  ): Promise<OrchestrationResult> {
    const step = advanceFlow(flow, state, text, lang);

    if (step.kind === 'abandon') {
      await this.clearFlow(conversationId);
      return {
        replyText: step.reply,
        intentDetected: 'FLOW_ABANDONED',
        confidenceScore: 1.0,
        shouldHandoff: false,
      };
    }

    if (step.kind === 'ask' || step.kind === 'confirm') {
      await this.saveFlow(conversationId, step.state);
      return {
        replyText: step.reply,
        intentDetected: step.kind === 'confirm' ? 'FLOW_CONFIRM' : 'FLOW_COLLECTING',
        confidenceScore: 1.0,
        shouldHandoff: false,
      };
    }

    if (step.kind !== 'execute') {
      // 'not-mine' is not produced by advanceFlow today; treating it as "no
      // flow ran" keeps this exhaustive rather than assuming.
      return {
        replyText: t(lang, 'tool_failure'),
        intentDetected: 'FLOW_UNHANDLED',
        confidenceScore: 0.5,
        shouldHandoff: true,
        handoffReason: HandoffReason.TOOL_FAILURE,
      };
    }

    // The customer has read it back and said yes.
    // Clear FIRST: if the write fails we must not leave them trapped in a
    // confirmed flow that re-fires on their next message.
    await this.clearFlow(conversationId);

    if (flow.name === RESCHEDULE_FLOW_NAME) {
      try {
        return await this.completeReschedule(context, step.state.collected, lang);
      } catch (err) {
        return this.toolFailureReply('RESCHEDULE_BOOKING', err, lang);
      }
    }

    if (flow.name === CANCEL_FLOW_NAME) {
      try {
        return await this.completeCancellation(context, step.state.collected, lang);
      } catch (err) {
        return this.toolFailureReply('CANCEL_BOOKING', err, lang);
      }
    }

    if (flow.name === CALLBACK_FLOW_NAME) {
      try {
        return await this.completeCallback(context, step.state.collected, lang);
      } catch (err) {
        return this.toolFailureReply('REQUEST_CALLBACK', err, lang);
      }
    }

    if (flow.name === BOOKING_FLOW_NAME) {
      try {
        return await this.completeBooking(context, step.state.collected, lang);
      } catch (err) {
        return this.toolFailureReply('BOOK_APPOINTMENT', err, lang);
      }
    }

    if (flow.name === RESERVATION_FLOW_NAME) {
      try {
        return await this.completeReservation(context, step.state.collected, lang);
      } catch (err) {
        return this.toolFailureReply('MANAGE_RESERVATION', err, lang);
      }
    }

    try {
      return await this.completeEnrollment(context, step.state.collected, lang);
    } catch (err) {
      return this.toolFailureReply('REGISTER_ENROLLEE', err, lang);
    }
  }

  /**
   * Write the enrollment the customer just confirmed.
   *
   * Uses the SAME shared core the agent tool uses, so a citizen who registers
   * on WhatsApp and one who registers by phone end up as the same shape of
   * record. A second implementation here would drift, and the drift would be in
   * somebody's healthcare entitlement.
   */
  private async completeEnrollment(
    context: ConversationContext,
    collected: Record<string, string>,
    lang: Language
  ): Promise<OrchestrationResult> {
    const phone = context.customerPhoneNumber;
    if (!phone) {
      // Never invent one — see the note on EnrolleeInput.phoneNumber.
      return this.toolFailureReply(
        'REGISTER_ENROLLEE',
        new Error('no phone number on the conversation to enroll against'),
        lang
      );
    }

    const result = await upsertEnrollee(context.organizationId, {
      phoneNumber: phone,
      fullName: collected.fullName,
      ageOrDob: collected.ageOrDob,
      residentialAddress: collected.residentialAddress,
      lga: collected.lga,
      planType: collected.planType,
      preferredHospital: collected.preferredHospital,
      nin: collected.nin || undefined,
    });

    const firstName = (collected.fullName ?? '').trim().split(/\s+/)[0] || 'there';
    const payment = result.isEquity
      ? 'Because you qualify for the free programme, there is no payment at all.'
      : 'Our team will confirm your contribution and how to pay it.';

    return {
      // Only facts the write actually produced: the reference is the row's own
      // id, and the facility is what was recorded, which may differ from what
      // was asked for. Nothing here promises a link or a date that no code
      // sends — the photo step is described as something the team arranges,
      // because on this channel nothing dispatches it yet.
      replyText:
        `You are registered, ${firstName}. ✅\n\n` +
        `• Reference: *${result.refId}* — please keep this\n` +
        `• Plan: ${result.planType}\n` +
        `• Primary facility: ${result.facility}\n\n` +
        `${payment} Our team will be in touch about the photo step to complete your profile.`,
      intentDetected: 'REGISTER_ENROLLEE',
      confidenceScore: 1.0,
      shouldHandoff: false,
      toolCallsExecuted: [{ toolName: 'register_enrollee', result }],
    };
  }

  /**
   * Move the appointment the customer just confirmed — then say what happened.
   *
   * `execute` from the flow engine is permission to TRY, never a promise that
   * it worked, because up to an hour can pass between the option being offered
   * and the customer replying "yes". Two things can have changed underneath:
   * the appointment may have been cancelled, and the slot may have been taken.
   * Both are reported as what they are. Announcing the move first and writing
   * afterwards is how somebody ends up holding a confirmation for an
   * appointment that does not exist.
   */
  private async completeReschedule(
    context: ConversationContext,
    collected: Record<string, string>,
    lang: Language
  ): Promise<OrchestrationResult> {
    const target = chosenTarget(collected);
    const option = chosenOption(collected);
    if (!target || !option) {
      return this.toolFailureReply(
        'RESCHEDULE_BOOKING',
        new Error('confirmed a reschedule with no appointment or no slot selected'),
        lang
      );
    }

    const start = new Date(option.startIso);
    const end = new Date(option.endIso);
    const stillActive = { in: ['CONFIRMED', 'RESCHEDULED'] } as any;

    if (target.kind === 'BOOKING') {
      const booking = await prisma.booking.findFirst({
        where: { id: target.id, organizationId: context.organizationId, status: stillActive },
      });
      if (!booking) return this.rescheduleTargetGone(target, lang);

      try {
        // Retry only the deadlock case, exactly as the API's booking writes do:
        // a deadlock means CONTENDED and rolled back, not taken, and re-running
        // is what discovers which of the two it actually was.
        await withDeadlockRetry(() =>
          prisma.booking.update({
            where: { id: booking.id },
            data: {
              status: 'RESCHEDULED', startTime: start, endTime: end, updatedAt: new Date(),
              // The reminders already sent were for the old time; the new one gets its own.
              notes: booking.notes?.replace(/\s*\[REMINDED_\w+\]/g, '').trim() || null,
            },
          })
        );
      } catch (err) {
        // The database is what settles the race — an application-level check
        // before the write is a read-then-write with a gap in the middle.
        if (isSlotTakenError(err)) return this.rescheduleSlotTaken(context, option, lang);
        throw err;
      }

      // After the write, never before: a slot lost to the exclusion
      // constraint is not a reschedule, and a row for one would describe a
      // move that never happened.
      await recordAgencyAuditBestEffort('system:orchestrator', context.organizationId, {
        action: 'agency.booking.rescheduled',
        targetType: 'Booking',
        targetId: booking.id,
        previousValue: { startTime: booking.startTime, status: booking.status },
        newValue: { startTime: start, status: 'RESCHEDULED', via: 'assistant' },
      });

      return {
        replyText:
          `Done — ${target.label} has moved.\n\n` +
          `• Was: ${target.startLabel}\n` +
          `• Now: ${option.label}\n\n` +
          `Reference: ${bookingReference(booking)}`,
        intentDetected: 'RESCHEDULE_BOOKING',
        confidenceScore: 1.0,
        shouldHandoff: false,
        toolCallsExecuted: [
          { toolName: 'reschedule_booking', result: { bookingId: booking.id, newTime: option.startIso } },
        ],
      };
    }

    const reservation = await prisma.reservation.findFirst({
      where: { id: target.id, organizationId: context.organizationId, status: stillActive },
    });
    if (!reservation) return this.rescheduleTargetGone(target, lang);

    await prisma.reservation.update({
      where: { id: reservation.id },
      data: { status: 'RESCHEDULED', reservationTime: start, updatedAt: new Date() },
    });

    return {
      replyText:
        `Done — ${target.label} has moved.\n\n` +
        `• Was: ${target.startLabel}\n` +
        `• Now: ${option.label}\n\n` +
        `Reference: #${reservation.id.slice(-8).toUpperCase()}`,
      intentDetected: 'RESCHEDULE_BOOKING',
      confidenceScore: 1.0,
      shouldHandoff: false,
      toolCallsExecuted: [
        { toolName: 'reschedule_booking', result: { reservationId: reservation.id, newTime: option.startIso } },
      ],
    };
  }

  /** The appointment stopped being movable while we were talking about it. */
  private rescheduleTargetGone(target: AppointmentTarget, lang: Language): OrchestrationResult {
    return {
      replyText:
        `${target.label} is no longer active, so there was nothing for me to move — it may have ` +
        `been cancelled or already changed. Let me bring in a colleague who can check it with you.`,
      intentDetected: 'RESCHEDULE_BOOKING',
      confidenceScore: 0.9,
      shouldHandoff: true,
      handoffReason: HandoffReason.TOOL_FAILURE,
    };
  }

  /**
   * Somebody else took that slot first. Re-offer from a fresh read rather than
   * apologising into a dead end — the appointment has not moved, and the
   * customer still wants it moved.
   */
  private async rescheduleSlotTaken(
    context: ConversationContext,
    option: RescheduleOption,
    lang: Language
  ): Promise<OrchestrationResult> {
    const retry = await this.startRescheduleFlow(context, lang);
    return {
      ...retry,
      replyText:
        `Someone booked ${option.label} while we were talking, so I have left your appointment ` +
        `where it is.\n\n${retry.replyText}`,
    };
  }

  /**
   * The conversation row this context belongs to, creating one if there is none.
   *
   * A flow needs somewhere to keep its state, and `Conversation.flowState` is
   * that place. WhatsApp always has a row by the time the orchestrator is
   * called; VOICE has none at all — the media-stream handler passes the callSid
   * as the conversation id and creates nothing — so without this a flow on a
   * call would fall silently through into whichever tool branch matched next.
   *
   * Returns null rather than throwing: a customer who cannot be given a form is
   * given a person, which the callers handle.
   */
  private async ensureConversation(context: ConversationContext): Promise<string | null> {
    const existing = await this.loadConversation(context);
    if (existing) return existing.id;

    try {
      const contact = await this.getOrCreateContact(context);
      const row = await prisma.conversation.upsert({
        where: {
          organizationId_contactId_channel: {
            organizationId: context.organizationId,
            contactId: contact.id,
            channel: context.channel as any,
          },
        },
        create: {
          organizationId: context.organizationId,
          contactId: contact.id,
          channel: context.channel as any,
        },
        update: {},
        select: { id: true },
      });
      return row.id;
    } catch {
      return null;
    }
  }

  /** The conversation row this context belongs to, or null if it has none yet. */
  private async loadConversation(context: ConversationContext) {
    try {
      if (context.conversationId) {
        const byId = await prisma.conversation.findUnique({
          where: { id: context.conversationId },
          select: { id: true, flowState: true },
        });
        if (byId) return byId;
      }
      const phone = context.customerPhoneNumber;
      if (!phone) return null;
      return await prisma.conversation.findFirst({
        where: {
          organizationId: context.organizationId,
          channel: context.channel as any,
          contact: { phoneNumber: { in: phoneNumberVariants(phone) } },
        },
        select: { id: true, flowState: true },
        orderBy: { lastMessageAt: 'desc' },
      });
    } catch {
      return null;
    }
  }

  private async saveFlow(conversationId: string, state: FlowState): Promise<void> {
    await prisma.conversation
      .update({ where: { id: conversationId }, data: { flowState: state as any } })
      .catch(() => {});
  }

  private async clearFlow(conversationId: string): Promise<void> {
    await prisma.conversation
      .update({ where: { id: conversationId }, data: { flowState: Prisma.DbNull } })
      .catch(() => {});
  }

  /** Organization display name, with a neutral fallback if the row is unreachable. */
  /** The agency's approved emergency contacts, or null. Never throws: an emergency reply must go out. */
  private async getEmergencyContacts(organizationId: string): Promise<string | null> {
    try {
      const org = await prisma.organization.findUnique({
        where: { id: organizationId },
        select: { emergencyContacts: true },
      });
      return (org as any)?.emergencyContacts ?? null;
    } catch {
      return null;
    }
  }

  private async getOrganizationName(organizationId: string): Promise<string> {
    try {
      const org = await prisma.organization.findUnique({
        where: { id: organizationId },
        select: { name: true },
      });
      return org?.name ?? 'our team';
    } catch {
      return 'our team';
    }
  }

  private async getOrCreateContact(context: ConversationContext) {
    const phone = context.customerPhoneNumber;
    if (!phone) {
      throw new Error(
        `Cannot create Contact: customerPhoneNumber is missing in ConversationContext. ` +
        `conversationId=${context.conversationId}, channel=${context.channel}`
      );
    }

    // ONE implementation, shared with the inbound call handler, which creates
    // the record the moment a call is answered. Two definitions of "a new
    // citizen" would drift, and the drift would be in who exists in the CRM.
    const contact = await ensureContactForPhone(prisma, context.organizationId, phone);
    if (!contact) {
      throw new Error(
        `Cannot create Contact: "${phone}" is not a number that can be stored ` +
        `(withheld or anonymous caller ID).`
      );
    }
    return contact as any;
  }
}
