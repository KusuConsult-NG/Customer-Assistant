/**
 * Who is calling, as far as our records know — ONE definition.
 *
 * Two places answer that question: `lookup-customer`, which the agent calls
 * mid-conversation, and the conversation-start webhook, which ElevenLabs calls
 * as the call connects. If they disagreed about what makes a caller "new" or
 * "returning", the agent would greet somebody by name and then ask for it, or
 * welcome a stranger back. So the rule lives here and both read it.
 *
 * ── What is asked, and why only this ────────────────────────────────────────
 *
 * The Contact Centre's standard operating script (Phases 1–2) identifies a
 * caller by their name, the Local Government Area, ward and community they
 * are calling from, and the number to reach them on. Nothing else is asked:
 * the script says non-essential personal information is never compulsory.
 * Occupation, preferred language and a home address are still SAVED when a
 * caller volunteers them (`update-caller-profile` accepts them), and are
 * never asked and never make a profile incomplete.
 *
 * The NAME is asked but optional — a caller may decline and is still served.
 * A record is only as good as the name on it: a contact whose name is one of
 * our placeholders (`Caller (···1234)`) is a NEW caller, however many calls it
 * has, and is asked again (politely, and again free to decline).
 */
import { FILLER_INPUT, heardPlace, nameLooksWrong } from './plateau-vocabulary';
import { isAgencyOwnNumber, isPlaceholderContactName, normalizePhoneNumber } from '@ace/database';

/**
 * Whether the number a call arrived from is the CITIZEN's: the number we call
 * them back on (owner, 20 Dec 2026: never asked, never read out), and the one
 * their record is kept under.
 *
 * It is not available in two ways that look different and mean the same:
 * - withheld: carriers send nothing, "anonymous", "unknown" and the like;
 * - forwarded: a local toll-free number forwarded without the caller's line
 *   identity arrives as one of the AGENCY's own numbers.
 * The second is the dangerous one. Treated as a caller, every citizen on the
 * forwarded line is the same "person": one record, one name read out to the
 * next caller as "welcome back", everybody's reports filed under it.
 */
export function callerNumberShown(phone: string | null | undefined, agencyNumbers: Array<string | null | undefined>): boolean {
  // Normalised first, so a SIP address is judged by its user part:
  // `sip:anonymous@anonymous.invalid` is a withheld number, not a caller. Read
  // as written it counted as "shown", and every withheld caller was saved
  // against that one address — one shared "person".
  const p = normalizePhoneNumber((phone ?? '').trim());
  if (!p || /^(unknown|anonymous|private|restricted|withheld)$/i.test(p)) return false;
  return !isAgencyOwnNumber(p, agencyNumbers);
}

/** The caller details the script collects, in the order it asks them. */
export const PROFILE_FIELDS = ['fullName', 'lga', 'ward', 'community'] as const;
export type ProfileField = (typeof PROFILE_FIELDS)[number];

/** Where the caller is — what a returning caller is asked to confirm. */
export const LOCATION_FIELDS: readonly ProfileField[] = ['lga', 'ward', 'community'];

/** How each field is said to the agent, and to the caller. */
export const FIELD_LABELS: Record<ProfileField, string> = {
  fullName: 'full name',
  lga: 'LGA',
  ward: 'ward',
  community: 'community',
};

/** "ward and community" — the given fields that are missing, as words. */
export function missingPhrase(profile: CallerProfile, among: readonly ProfileField[] = PROFILE_FIELDS): string {
  const words = profile.missing.filter((f) => among.includes(f) && f !== 'fullName').map((f) => FIELD_LABELS[f]);
  return words.length < 2 ? words.join('') : `${words.slice(0, -1).join(', ')} and ${words[words.length - 1]}`;
}

/**
 * - `returning`: a real name and the whole profile — greet by name, confirm
 *   the location in one question, ask nothing else.
 * - `partial`: a real name, part of the profile missing — greet by name, ask
 *   only for what is missing.
 * - `new`: no record, or only a placeholder name — the script from Phase 1.
 * - `unknown`: the records could not be read in time. NOT the same as new: the
 *   agent falls back to its lookup tool rather than starting over with
 *   somebody who may have given their details last week.
 */
export type ProfileStatus = 'returning' | 'partial' | 'new' | 'unknown';

export interface ContactProfileFields {
  fullName: string | null;
  city: string | null;
  address?: string | null;
  preferredLanguage?: string | null;
  metadata: unknown;
}

export interface CallerProfile {
  status: Exclude<ProfileStatus, 'unknown'>;
  /** The caller's real name, never a placeholder. */
  name: string | null;
  missing: ProfileField[];
  values: Record<ProfileField, string | null>;
  /**
   * Where to reach them: another number they gave, or else the number they are
   * calling from (`calling number`), which is used unless they said not to
   * (owner, 20 Dec 2026: it is never asked). Null only when they said not to.
   */
  followUp: string | null;
  /**
   * The saved name looks wrong (a place, a single word) and no staff member has
   * checked it yet in the call review: it is not said to the caller.
   */
  nameUnchecked: boolean;
}

const present = (v: unknown): string | null => (typeof v === 'string' && v.trim() ? v.trim() : null);
const meta = (contact: ContactProfileFields | null) =>
  ((contact?.metadata as Record<string, unknown> | null) ?? {}) as Record<string, unknown>;

export function profileOf(contact: ContactProfileFields | null): CallerProfile {
  const name = contact && present(contact.fullName) && !isPlaceholderContactName(contact.fullName!)
    ? contact.fullName!.trim()
    : null;
  const m = meta(contact);
  const values: Record<ProfileField, string | null> = {
    fullName: name,
    // LGA lives in `city`, as it always has: every screen that shows a
    // citizen's area reads that column.
    lga: present(contact?.city),
    ward: present(m.ward),
    community: heardPlace(present(m.community) ?? '') || null,
  };
  const followUp = present(m.alternativePhone) ?? (m.phoneConfirmedForFollowUp === false ? null : 'calling number');
  // Only two things are asked (owner, 20 Dec 2026): the name, and where they are calling from, as one
  // answer. Any part of a location on file is a location: a missing ward or LGA is never asked for.
  const missing: ProfileField[] = [];
  if (!name) missing.push('fullName');
  if (!values.community && !values.ward && !values.lga) missing.push('community');
  const nameUnchecked = !!name && m.nameNeedsCheck === true;

  // Without a name the caller is still NEW (asked for it again, free to
  // decline), but what is missing is only what is missing: a caller who
  // declined their name and gave their location is not asked for it twice.
  if (!name) return { status: 'new', name: null, missing, values, followUp, nameUnchecked };
  return { status: missing.length === 0 ? 'returning' : 'partial', name, missing, values, followUp, nameUnchecked };
}

/** From the record of a finished call: a name or LGA still missing from the caller's record. Never replaces one that is there. */
export function missingDetails(
  contact: { fullName?: string | null; city?: string | null },
  said: { fullName?: string; lga?: string },
): { fullName?: string; city?: string; nameNeedsCheck?: boolean } {
  const name = said.fullName?.trim() ?? '';
  const lga = heardPlace(said.lga?.trim() ?? '');
  const real = (v: string) => !!v && !FILLER_INPUT.test(v);
  return {
    ...(real(name) && !isPlaceholderContactName(name) && isPlaceholderContactName(contact.fullName) ? { fullName: name, nameNeedsCheck: nameLooksWrong(name) } : {}),
    ...(real(lga) && !contact.city?.trim() ? { city: lga } : {}),
  };
}

/** Whether any part of where they are calling from is on file. */
export function hasLocation(profile: CallerProfile): boolean {
  return !!(profile.values.community || profile.values.ward || profile.values.lga);
}

/** The place on file as the caller would say it: what they named (the community), else the ward or LGA worked out. */
export function placeOnFile(profile: CallerProfile): string | null {
  return profile.values.community ?? (profile.values.ward ? `${profile.values.ward} ward` : null) ?? profile.values.lga;
}

/** The name the agent may SAY: never one still waiting for a staff check. */
export function sayableName(profile: CallerProfile): string | null {
  return profile.nameUnchecked ? null : profile.name;
}

/** The question a new caller is asked, word for word (owner, 20 Dec 2026). */
export const WHERE_CALLING_FROM = 'Where are you calling from?';

/**
 * The prompt variables the conversation-start webhook fills.
 *
 * Every one needs a placeholder on the agent too (see `dynamicVariablesFor`):
 * a conversation that starts without the webhook — a preview, an outbound call
 * that sends its own data — would otherwise read `{{sip_callerstatus}}` literally.
 * The defaults say "unknown", which sends the agent to its lookup tool.
 */
/**
 * The last sentence of the opening for a caller nobody recognised. The stored
 * first message ends with `{{sip_welcome}}`, and this is its default so new
 * callers go straight into PHASE 2 profiling right after choosing a language.
 */
export const WELCOME_DEFAULT = 'To get started, may I kindly know your full name?';

/**
 * Why these are named `sip_…`: ElevenLabs turns every `X-` SIP header on an
 * inbound call into a dynamic variable named `sip_<header>`, lower-cased.
 * The bridge looks the caller up as the call arrives and sends
 * X-Callerstatus, X-Callername, X-Callerprofile, X-Callermissing and
 * X-Welcome, so the prompt and the FIRST MESSAGE know who is calling before
 * the model says a word. Recognition used to depend on the model choosing to
 * call lookup-customer on its first turn, and on 13 of 15 live calls it did
 * not: profiled callers who had rung 27 times were greeted as strangers.
 * The names have no `_` or `-` after `sip_` because ElevenLabs rewrites both.
 */
export const CALLER_VARIABLE_DEFAULTS = {
  sip_callerstatus: 'unknown',
  sip_callername: 'not on file',
  sip_callerprofile: 'not looked up yet',
  sip_callermissing: 'not looked up yet',
  sip_welcome: WELCOME_DEFAULT,
} as const;

export type CallerVariables = Record<keyof typeof CALLER_VARIABLE_DEFAULTS, string>;

/** The caller's location as one phrase: "Angwan Rogo, Ali Kazaure ward, Jos North". */
export function locationPhrase(profile: CallerProfile): string | null {
  const parts = [
    profile.values.community,
    profile.values.ward ? `${profile.values.ward} ward` : null,
    profile.values.lga,
  ].filter(Boolean);
  return parts.length ? parts.join(', ') : null;
}

export function callerVariablesFor(profile: CallerProfile): CallerVariables {
  const said = (f: ProfileField) => profile.values[f] ?? 'MISSING';
  return {
    sip_callerstatus: profile.status,
    sip_callername: profile.nameUnchecked ? 'on file, but never say it (waiting for a staff check)' : profile.name ?? 'not on file',
    sip_callerprofile:
      profile.status === 'new' && !locationPhrase(profile)
        ? 'none on file'
        : `LGA: ${said('lga')}; ward: ${said('ward')}; community: ${said('community')}; ` +
          `call-back number: ${profile.followUp === 'calling number' ? 'the number they are calling from' : profile.followUp ?? 'they asked not to be called back on this number'}`,
    sip_callermissing: profile.missing.length ? profile.missing.map((f) => (f === 'community' ? 'where they are calling from' : FIELD_LABELS[f])).join(', ') : 'none',
    sip_welcome: welcomeLineFor(profile),
  };
}

/**
 * The opening's last sentence, for THIS caller. A caller we know by name is
 * welcomed back and asked whether they are still calling from the place on
 * file, or where they are calling from when none is (owner, 20 Dec 2026).
 * The name is said only once it is safe to (sayableName). Anyone else hears
 * the default question.
 */
export function welcomeLineFor(profile: CallerProfile): string {
  if (!profile.name) return WELCOME_DEFAULT;
  const name = sayableName(profile);
  const opening = name ? `Welcome back, ${name}.` : 'Welcome back.';
  const place = placeOnFile(profile);
  return place ? `${opening} Are you still calling from ${place}?` : `${opening} ${WHERE_CALLING_FROM}`;
}
