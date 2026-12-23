/**
 * Callback promises: the reference a citizen is quoted, and the time the
 * promise actually falls due.
 *
 * Lives here rather than in either engine because BOTH use it — the
 * orchestrator writes the record and reads the reference back to the citizen,
 * and the API's dispatcher reads the same reference onto the console and
 * recomputes the due time on every retry. Two copies of "when did we say" is
 * how a promise and the thing that keeps it drift apart.
 */
import { randomInt } from 'crypto';
import { DEFAULT_SERVICE_HOURS, isWithinServiceHours, type ServiceHours } from './availability';

/**
 * What the record says the citizen was told. Owner, 22 Dec 2026: they are called back within 48 hours, on the phone and
 * on WhatsApp; the time that suits them is `preferredTime`. A later day they chose themselves is kept.
 */
export const WITHIN_48_HOURS = 'Within 48 hours';
export const AT_TIME_ASKED = 'At the time they asked for';
/** Bookings from before that rule, and emergencies, which a person must ring: never dialled automatically. */
export const NO_TIME_PROMISED = 'No time promised';
/** The promises the assistant keeps by itself. */
export const CALL_PROMISES: string[] = [WITHIN_48_HOURS, AT_TIME_ASKED];
export const CALLBACK_PROMISE_MINUTES = 48 * 60;

/** The promise that goes with the time a citizen asked for, in minutes from now. */
export function callbackPromise(askedMinutes?: number): string {
  return askedMinutes && askedMinutes > CALLBACK_PROMISE_MINUTES ? AT_TIME_ASKED : WITHIN_48_HOURS;
}

/** Statuses that mean "somebody still owes this citizen a call". */
export const OPEN_CALLBACK_STATUSES = ['PENDING', 'DUE', 'IN_PROGRESS'] as const;

/**
 * Run `fn` holding a lock on one citizen's callbacks, inside a transaction it
 * is given (`tx`), so "is there an open callback? if not, create one" is one
 * step. It was two: on 2 Dec 2026 two citizens in production held two open
 * callbacks each, and two officers would ring one person. A transaction-scoped
 * advisory lock serialises only calls for the SAME citizen, needs no schema
 * change, and is released when the transaction ends, so it cannot be left
 * stale. Clients without transactions (the orchestrator suites' stand-ins) run
 * `fn` directly.
 */
export async function withCitizenCallbackLock<T>(
  client: any,
  organizationId: string,
  contactId: string,
  fn: (tx: any) => Promise<T>,
): Promise<T> {
  if (typeof client?.$transaction !== 'function' || typeof client?.$executeRaw !== 'function') return fn(client);
  const key = `callback:${organizationId}:${contactId}`;
  return client.$transaction(
    async (tx: any) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${key}))`;
      return fn(tx);
    },
    { timeout: 15_000, maxWait: 15_000 },
  );
}

/**
 * The reference a citizen is given, derived from the row's own id.
 *
 * Derived rather than stored and generated: a separate counter column is
 * another thing to collide on (the ticket numbering did exactly that — a
 * six-digit clock value that repeated every 16.7 minutes across every tenant),
 * and a uuid is already unique. Upper case because it gets read aloud on a
 * phone call and dictated back at a desk.
 */
export function callbackReference(row: string | { id: string; reference?: string | null }): string {
  if (typeof row !== 'string' && row.reference) return row.reference;
  const id = typeof row === 'string' ? row : row.id;
  return `CB-${id.replace(/-/g, '').slice(0, 8).toUpperCase()}`;
}

/**
 * A new citizen reference: five digits ("48213"), not used by this agency yet.
 *
 * "CB-3F2B91CD" and "AP-3F2B91CD" were derived from row ids and could not be
 * remembered by a caller; a complaint reference had already become five
 * digits (ticket-number.ts), and these follow it. Stored on the row, because a
 * five-digit number cannot be derived from a uuid without colliding.
 *
 * Uniqueness is per agency and checked here (`taken`) rather than by a unique
 * constraint — adding one to an existing table makes `db push` demand
 * --accept-data-loss. Every lookup by reference is also scoped to the caller's
 * OWN records, so even a duplicate born of two simultaneous writes could not
 * send one citizen to another's appointment. Six digits after twelve misses,
 * never a failure to book.
 */
export async function allocateReference(taken: (reference: string) => Promise<boolean>): Promise<string> {
  for (const [digits, tries] of [[5, 12], [6, 8], [7, 8]] as const) {
    for (let i = 0; i < tries; i++) {
      const candidate = String(randomInt(10 ** (digits - 1), 10 ** digits));
      if (!(await taken(candidate))) return candidate;
    }
  }
  // Seven-digit space exhausted for one agency: unreachable in practice, but a
  // booking is never refused over a reference.
  return String(randomInt(10_000_000, 99_999_999));
}

const HOUR = 60 * 60 * 1000;
const WAT_OFFSET_HOURS = 1;

function watDay(date: Date): number {
  return new Date(date.getTime() + WAT_OFFSET_HOURS * HOUR).getUTCDay();
}

/**
 * The first moment at or after `from` that the agency is actually open.
 *
 * A citizen who asks at 17:50 for a call "within the hour" would otherwise be
 * promised 18:50, after the office has shut — a promise broken at the moment
 * it was made. This moves it to the next opening hour instead, so the record
 * is due when somebody is there to act on it.
 *
 * Returns `from` unchanged when it is already inside serving hours, and gives
 * up after a fortnight of searching rather than looping forever on hours that
 * can never be satisfied (`assertUsableServiceHours` rejects those at the
 * settings endpoint, but this runs inside a live conversation and must not
 * hang on a row that predates that check).
 */
export function nextServiceTime(
  from: Date,
  hours: ServiceHours = DEFAULT_SERVICE_HOURS
): Date {
  if (!hours.days.length || hours.closeHour <= hours.openHour) return from;
  if (isWithinServiceHours(from, hours)) return from;

  // Step to the top of the next hour and walk forward. Hour granularity is
  // enough: these windows are "within the hour" and "tomorrow", not a minute.
  const cursor = new Date(from.getTime());
  cursor.setUTCMinutes(0, 0, 0);
  for (let i = 0; i < 24 * 15; i++) {
    cursor.setTime(cursor.getTime() + HOUR);
    if (isWithinServiceHours(cursor, hours)) return cursor;
  }
  return from;
}

/**
 * When a promised call falls due: the time the citizen asked for, else the last contact hour that still leaves two hours
 * of the 48 for another try, which gives staff the longest time to add an update. When the agency may not ring at all in
 * that time (a long weekend), the first moment it may.
 */
export function callbackDueAt(hours: ServiceHours = DEFAULT_SERVICE_HOURS, now: Date = new Date(), askedMinutes?: number): Date {
  if (askedMinutes && askedMinutes > 0) return nextServiceTime(new Date(now.getTime() + askedMinutes * 60_000), hours);
  for (let h = 46; h >= 1; h--) {
    const at = new Date(now.getTime() + h * HOUR);
    if (isWithinServiceHours(at, hours)) return at;
  }
  return nextServiceTime(new Date(now.getTime() + 48 * HOUR), hours);
}

/**
 * Whether a callback that failed should be tried again, and when.
 *
 * Backs off so a citizen whose phone is engaged is not rung three times in a
 * minute, and keeps every retry inside serving hours for the same reason the
 * first attempt is.
 */
export function nextAttemptAt(
  attempts: number,
  hours: ServiceHours = DEFAULT_SERVICE_HOURS,
  now: Date = new Date()
): Date {
  const backoffMinutes = [10, 30, 60][Math.min(attempts, 2)];
  return nextServiceTime(new Date(now.getTime() + backoffMinutes * 60_000), hours);
}

/** Calls in a row the phone network may fail to connect before the booking goes to staff. */
export const MAX_NETWORK_FAILURES = 6;

/**
 * When to ring again after the phone network did not connect the call. Its
 * congestion clears in minutes, so sooner than for a citizen who did not
 * answer; `failures` counts this one.
 */
export function nextNetworkRetryAt(failures: number, hours: ServiceHours = DEFAULT_SERVICE_HOURS, now: Date = new Date()): Date {
  const minutes = [5, 10, 20, 40, 60][Math.min(Math.max(failures, 1), 5) - 1];
  return nextServiceTime(new Date(now.getTime() + minutes * 60_000), hours);
}

/** True when the promise has been missed — used to flag it on the console. */
export function isOverdue(dueAt: Date, now: Date = new Date()): boolean {
  return dueAt.getTime() < now.getTime();
}

/**
 * The reference a citizen is given for an appointment.
 *
 * ── Why it is here and not in each engine ───────────────────────────────────
 *
 * It was in both, differently. The orchestrator quoted
 * `booking.id.slice(-8).toUpperCase()` on WhatsApp and the agent's tools quoted
 * `booking.id.slice(0, 8)` on a phone call — the LAST eight characters in upper
 * case, and the FIRST eight in lower. One booking, two references, neither
 * matching the other, so a citizen who booked by phone and quoted their
 * reference on WhatsApp was answered about a booking nobody could find.
 *
 * `Booking` has no reference column, so this derives one — prefixed, like a
 * callback's, because these get read aloud and dictated at a desk, and
 * "AP-3F2B91CD" survives that where a bare hex string does not.
 */
export function bookingReference(row: string | { id: string; reference?: string | null }): string {
  if (typeof row !== 'string' && row.reference) return row.reference;
  const id = typeof row === 'string' ? row : row.id;
  return `AP-${id.replace(/-/g, '').slice(0, 8).toUpperCase()}`;
}

/**
 * A fresh reference for a booking or callback in this agency. `model` is the
 * delegate the row will be written through (`prisma.booking`,
 * `tx.callbackRequest`), so a transaction checks inside itself. A lookup that
 * fails counts as "not taken": a reference is never a reason to refuse a
 * booking, and the scoped lookups make a rare duplicate harmless.
 */
export function newReference(
  model: { findFirst: (args: any) => Promise<unknown> } | undefined,
  organizationId: string
): Promise<string> {
  return allocateReference(async (reference) => {
    if (!model || typeof model.findFirst !== 'function') return false;
    try {
      return Boolean(await model.findFirst({ where: { organizationId, reference }, select: { id: true } }));
    } catch {
      return false;
    }
  });
}
