import { Injectable, OnModuleDestroy, OnModuleInit, Optional } from '@nestjs/common';
import { ModuleRef } from '@nestjs/core';
import {
  prisma,
  MAX_NETWORK_FAILURES,
  nextAttemptAt,
  nextNetworkRetryAt,
  nextServiceTime,
  outboundContactHoursFrom,
  mayContactNow,
  callbackReference,
  isPlaceholderContactName,
  callbackDueAt,
  CALL_PROMISES,
  WITHIN_48_HOURS,
  normalizePhoneNumber,
  phoneNumberVariants,
} from '@ace/database';
import { callbackOpening, callbackWords, QUEUE_CALLBACK_REASON } from './callback-opening';
import { ALREADY_TOLD, findCallbackAnswer, type CallbackAnswer } from './callback-answer';
import { outgoingCalls, type OutgoingWords } from './outgoing-calls';
import { timeOfDayGreeting } from '../agent-tools/agent-tool-catalog';
import { AceLogger } from '../config/logger';
import { TelephonyService } from './telephony.service';
import { WorkflowTriggerService } from '../workflows/workflow-trigger.service';

const log = new AceLogger('CallbackDispatcherService');

/** A trial: only these numbers are rung automatically (comma separated). Empty: everyone promised a call. */
function trialNumbers(): string[] {
  return (process.env.CALLBACK_AUTO_DIAL_ONLY ?? '').split(',').map((n) => n.trim()).filter(Boolean).map((n) => normalizePhoneNumber(n));
}

/** Whether citizens are rung automatically, for the System Health page. */
export function autoDialMode(): 'off' | 'trial' | 'on' {
  if (process.env.CALLBACK_AUTO_DIAL !== '1') return 'off';
  return trialNumbers().length ? 'trial' : 'on';
}

/**
 * Whether the assistant rings this one by itself when its time comes, else staff must (owner, 22 Dec 2026): somebody
 * promised a call, or with an update to tell them. Bookings from before the rule stay with staff.
 */
export function ringsItself(row: { promisedText: string; updateNote: string | null; phoneNumber: string }): boolean {
  if (autoDialMode() === 'off') return false;
  if (!CALL_PROMISES.includes(row.promisedText) && !row.updateNote) return false;
  const only = trialNumbers();
  return !only.length || only.includes(normalizePhoneNumber(row.phoneNumber));
}

/** A network or voicemail announcement, not the citizen. */
const ANNOUNCEMENT = /switched off|not reachable|cannot be reached|not available at the moment|currently unavailable|leave (?:a|your) message|after the (?:tone|beep)|voice ?mail/i;

/** Whether a person spoke on the call: ringing out, silence and announcements are not the citizen being told. */
export function citizenAnswered(transcript: string | null): boolean {
  const said = (transcript ?? '').split('\n').filter((l) => /^(?:Customer|Caller): *\S/.test(l));
  return said.some((l) => !ANNOUNCEMENT.test(l));
}

/**
 * Keeps the promise to ring a citizen back.
 *
 * ── Why the claim comes before the dial ─────────────────────────────────────
 *
 * Exactly the same reason AppointmentReminderService claims before it sends.
 * Two pods polling the same minute both see the same DUE row; without a claim
 * both dial, and the citizen's phone rings twice about one request while the
 * second officer has no idea the first call already happened. So an atomic
 * `updateMany` flips the row out of DUE and only the caller whose count is 1
 * places the call.
 *
 * A crash between claim and dial loses that one attempt, which is the safer
 * failure: the row is left IN_PROGRESS and surfaces on the console as a
 * promise nobody kept, rather than silently ringing someone twice.
 *
 * ── Why a failure is recorded rather than retried forever ───────────────────
 *
 * `maxAttempts` is on the row. When it is used up the record goes FAILED with
 * the carrier's own reason attached, because the officer who picks it up has
 * to tell the citizen why nobody reached them — "we tried" is not an answer,
 * and an infinitely retried row is one nobody ever looks at.
 *
 * ── Why it refuses rather than pretending ───────────────────────────────────
 *
 * With no telephony configured, `initiateOutboundCall` throws with a reason
 * naming the settings page. That reason is stored and the row is left for a
 * human instead of being marked COMPLETED. A callback marked done that never
 * rang is the exact failure the no-fabrication invariant exists to prevent.
 */
@Injectable()
export class CallbackDispatcherService implements OnModuleInit, OnModuleDestroy {
  private pollTimer: ReturnType<typeof setInterval> | null = null;

  /** How often the queue is swept. Callback windows are coarse (an hour at
   *  the finest), so a minute of granularity is far inside the promise. */
  private static readonly POLL_MS = 60_000;

  /**
   * How many DUE rows one sweep reads, and how many it will dial.
   *
   * They are different numbers on purpose: a held row costs nothing but used
   * to consume one of the 25 slots the sweep read, so one agency's overnight
   * backlog starved every other agency's queue. See `sweep`.
   */
  private static readonly SCAN_LIMIT = 500;
  private static readonly DIAL_LIMIT = 5;

  /**
   * How long a dialled promise may wait for the carrier to say what happened
   * before it goes back in the queue. Longer than any call plus its status
   * callback, short enough that a lost callback does not look like a promise
   * nobody kept for the rest of the day.
   */
  private static readonly DIAL_GRACE_MS = 15 * 60_000;

  constructor(
    private readonly telephony: TelephonyService,
    private readonly workflows: WorkflowTriggerService,
    @Optional() private readonly modules?: ModuleRef,
  ) {}

  /** What a call under way is giving the citizen from the records, by booking: kept once they have answered. */
  private readonly telling = new Map<string, { update: string; missing: string | null; reason: string }>();

  /** What the records say now about a question we could not answer on the call (owner, 23 Dec 2026). */
  lookUp: (organizationId: string, reason: string) => Promise<CallbackAnswer | null> = async (organizationId, reason) => {
    if (!this.modules) return null;
    // Loaded here: the agent-tools and voice modules import this one.
    const [{ AgentToolsService }, { streamChat }] = await Promise.all([import('../agent-tools/agent-tools.service'), import('../voice-local/llm')]);
    const tools = this.modules.get(AgentToolsService, { strict: false });
    return findCallbackAnswer({
      reason,
      search: async (question) => {
        const r = await tools.searchKnowledge(organizationId, question);
        return r.ok && (r.data as any)?.source !== 'none' ? r.speak : null;
      },
      ask: async (prompt) => {
        let text = '';
        for await (const ev of streamChat([{ role: 'user', content: prompt }], [], AbortSignal.timeout(30_000))) {
          if (ev.type === 'text') text += ev.delta;
        }
        return text;
      },
    });
  };

  onModuleInit() {
    this.sweep().catch((err) => log.error('Initial callback sweep failed', err));
    this.pollTimer = setInterval(
      () => this.sweep().catch((err) => log.error('Callback sweep failed', err)),
      CallbackDispatcherService.POLL_MS,
    );
  }

  onModuleDestroy() {
    if (this.pollTimer) clearInterval(this.pollTimer);
    this.pollTimer = null;
  }

  /**
   * One pass: promote what has fallen due, then place what is due.
   *
   * Promotion is separate from placement so the console can show PENDING and
   * DUE differently — "promised for later" and "we owe this person a call
   * right now" are different things to an officer triaging a queue.
   */
  async sweep(
    now: Date = new Date()
  ): Promise<{
    promoted: number;
    placed: number;
    failed: number;
    held: number;
    reopened: number;
  }> {
    const promoted = await prisma.callbackRequest.updateMany({
      where: { status: 'PENDING', dueAt: { lte: now } },
      data: { status: 'DUE' },
    });

    await this.settleFromCallLogs(now);
    const reopened = await this.reopenAbandoned(now);

    // ── Why this reads far more rows than it will dial ─────────────────────
    //
    // A held row stays DUE, and the queue is ordered by `dueAt`. With a fixed
    // `take: 25`, one agency holding a nightful of promises outside its own
    // contact window filled every single sweep — and an agency whose window
    // WAS open never got looked at, its citizens waiting on a queue busy
    // skipping somebody else's. So the page is wide enough to see past one
    // agency's held rows, and the DIALS are what is budgeted, not the read.
    const due = await prisma.callbackRequest.findMany({
      where: { status: 'DUE', dueAt: { lte: now } },
      orderBy: { dueAt: 'asc' },
      take: CallbackDispatcherService.SCAN_LIMIT,
      include: { contact: true },
    });

    let placed = 0;
    let failed = 0;
    let held = 0;

    // Outbound hours are per agency, and a sweep spans several — so they are
    // resolved once each rather than per row.
    const hoursByOrg = new Map<string, Awaited<ReturnType<typeof outboundContactHoursFrom>>>();

    for (const row of due) {
      let hours = hoursByOrg.get(row.organizationId);
      if (!hours) {
        hours = await outboundContactHoursFrom(prisma, row.organizationId);
        hoursByOrg.set(row.organizationId, hours);
      }

      // A promise that fell due at 03:00 waits until the agency may ring.
      // Held rather than rescheduled: the citizen was told a window and the
      // record keeps it, so an officer sees a promise that is late and why,
      // instead of one whose deadline quietly moved to suit us.
      if (!mayContactNow(hours, now)) {
        held++;
        continue;
      }

      // ── Who is rung automatically (owner, 22 Dec 2026) ─────────────────────
      //
      // CALLBACK_AUTO_DIAL=1 keeps the promise of a call within 48 hours: with
      // the officer's update when there is one, else an apology and another
      // call within 48 hours. Only citizens who were promised that, or whose
      // booking has an update: bookings from before the rule stay with staff,
      // or switching this on would ring the whole backlog in one evening.
      if (!ringsItself(row)) continue;

      // Our own line rings one citizen at a time: this one is rung on a later sweep, with no attempt used up.
      if (outgoingCalls.busy()) continue;
      // Nor while the phone bridge is not asking for calls (a restart, an update): a promise must not run
      // out of attempts on a phone that never rang.
      if (outgoingCalls.enabled() && !outgoingCalls.ready()) continue;

      // The budget is on dials, so holding costs nothing. Without the break a
      // backlog would dial hundreds of citizens inside one minute's sweep.
      if (placed + failed >= CallbackDispatcherService.DIAL_LIMIT) continue;

      const outcome = await this.placeOne(row.id);
      if (outcome === 'placed') placed++;
      else if (outcome === 'failed') failed++;
    }

    if (held) {
      log.info('callback_held_outside_contact_hours', { held });
    }

    if (promoted.count || placed || failed || held || reopened) {
      log.info('callback_sweep', { promoted: promoted.count, placed, failed, held, reopened });
    }
    return { promoted: promoted.count, placed, failed, held, reopened };
  }

  /**
   * Settle calls placed on the SIP trunk from their call record. ElevenLabs reports no per-call status, only the
   * finished conversation (webhook or sync), filed under its own id: without this an answered call looked abandoned
   * and the citizen was rung again a quarter of an hour later. Matched on the number and on starting after the dial.
   */
  private async settleFromCallLogs(now: Date): Promise<void> {
    const dialling = await prisma.callbackRequest.findMany({
      where: { status: 'IN_PROGRESS', callSid: { not: null }, lastAttemptAt: { not: null } },
      take: CallbackDispatcherService.SCAN_LIMIT,
    });
    for (const row of dialling) {
      const call = await prisma.callLog.findFirst({
        where: {
          organizationId: row.organizationId,
          direction: 'OUTBOUND',
          // A call placed on our own line is recorded under the id it was dialled with: that call and no other.
          ...(row.callSid!.startsWith('local-')
            ? { callSid: row.callSid! }
            : {
                toNumber: { in: phoneNumberVariants(row.phoneNumber) },
                startedAt: { gte: new Date(row.lastAttemptAt!.getTime() - 60_000) },
              }),
          endedAt: { not: null },
          status: { in: ['COMPLETED', 'FAILED', 'NO_ANSWER', 'BUSY'] },
        },
        orderBy: { startedAt: 'desc' },
      });
      if (!call) continue;
      const status = call.status === 'COMPLETED' && !citizenAnswered(call.transcript) ? 'NO_ANSWER' : call.status;
      if (call.networkFailure) await this.notConnected(row, call.networkFailure, now);
      else await this.settle(row, status, call.durationSeconds, now);
    }
  }

  /**
   * Promises left dialling by something that never came back.
   *
   * ── Why this is needed at all ───────────────────────────────────────────
   *
   * `placeOne` leaves a row IN_PROGRESS once the carrier accepts the dial,
   * because a carrier accepting one is not the citizen answering. The outcome
   * normally arrives as a call-status callback and `reconcileFromCall` settles
   * it. Three things stop that arriving: the callback is lost or refused, the
   * SIP-trunk path reports no per-call outcome at all, and a crash between the
   * claim and the dial leaves exactly the same row.
   *
   * Every one of those used to sit IN_PROGRESS indefinitely — which on the
   * console is indistinguishable from a promise nobody kept, and which counted
   * as an attempt already used. So after a grace period the row goes back in
   * the queue, or fails with the silence named as the reason. It never becomes
   * COMPLETED: nothing here knows the citizen was reached.
   */
  private async reopenAbandoned(now: Date): Promise<number> {
    const cutoff = new Date(now.getTime() - CallbackDispatcherService.DIAL_GRACE_MS);
    const stale = await prisma.callbackRequest.findMany({
      where: {
        status: 'IN_PROGRESS',
        OR: [
          { lastAttemptAt: { lte: cutoff } },
          { lastAttemptAt: null },
        ],
      },
      take: CallbackDispatcherService.SCAN_LIMIT,
      select: { id: true, reference: true, organizationId: true, attempts: true, maxAttempts: true, callSid: true },
    });

    let reopened = 0;
    for (const row of stale) {
      // A long wait for a line or a long conversation is not a lost call.
      if (outgoingCalls.holds(row.callSid)) continue;
      const reason =
        'The carrier never reported what happened to this call, so whether the citizen was ' +
        'reached is unknown.';
      const exhausted = row.attempts >= row.maxAttempts;
      const hours = exhausted ? null : await outboundContactHoursFrom(prisma, row.organizationId);

      // Conditional, like the claim: a status callback arriving while this runs
      // must win rather than be overwritten by it.
      const { count } = await prisma.callbackRequest.updateMany({
        where: { id: row.id, status: 'IN_PROGRESS' },
        data: exhausted
          ? { status: 'FAILED', failureReason: reason }
          : {
              status: 'PENDING',
              failureReason: reason,
              // Dialled, so they may have answered: not rung again within minutes.
              dueAt: row.callSid ? callbackDueAt(hours!, now) : nextAttemptAt(row.attempts, hours!, now),
            },
      });
      if (count === 1) {
        reopened++;
        log.warn('callback_dial_outcome_never_reported', {
          organizationId: row.organizationId,
          reference: callbackReference(row),
          attempts: row.attempts,
          resolved: exhausted ? 'FAILED' : 'requeued',
        });
      }
    }
    return reopened;
  }

  /**
   * Settle a promise from what the carrier says actually happened to the call.
   *
   * Called from `TelephonyService.updateCallStatus`, which is where every
   * provider's call-status callback lands. `organizationId` is passed when the
   * caller knows it, and a mismatch is refused rather than resolved: the SID
   * comes from an external callback, and one agency must not be able to close
   * another's promise by quoting a SID.
   *
   * Returns whether a callback row was settled, so the caller can log it.
   */
  async reconcileFromCall(
    callSid: string,
    status: string,
    durationSeconds?: number,
    organizationId?: string
  ): Promise<boolean> {
    if (!callSid) return false;
    const row = await prisma.callbackRequest.findFirst({
      where: { callSid, status: { in: ['IN_PROGRESS', 'DUE', 'PENDING'] } },
    });
    if (!row) return false;
    if (organizationId && row.organizationId !== organizationId) {
      log.warn('callback_reconcile_wrong_tenant', {
        reference: callbackReference(row),
        organizationId,
      });
      return false;
    }
    return this.settle(row, status, durationSeconds);
  }

  /**
   * The phone network did not connect the call (owner, 23 Dec 2026): it uses up none of their tries and is made again
   * within minutes. After MAX_NETWORK_FAILURES in a row staff are asked to ring them.
   */
  private async notConnected(
    row: { id: string; reference: string | null; organizationId: string; contactId: string; attempts: number; networkFailures: number },
    answered: string,
    now: Date,
  ): Promise<void> {
    this.telling.delete(row.id);
    const failures = row.networkFailures + 1;
    const giveUp = failures >= MAX_NETWORK_FAILURES;
    const reason = giveUp
      ? `The phone network could not connect ${failures} calls in a row (${answered}), so their phone may not have rung. Please ring them from another phone.`
      : `The phone network could not connect the call (${answered}), so their phone may not have rung. This does not count as a try.`;
    const { count } = await prisma.callbackRequest.updateMany({
      where: { id: row.id, status: 'IN_PROGRESS' },
      data: {
        attempts: Math.max(0, row.attempts - 1),
        networkFailures: failures,
        failureReason: reason,
        ...(giveUp ? { status: 'FAILED' as const } : { status: 'PENDING' as const, dueAt: nextNetworkRetryAt(failures, await outboundContactHoursFrom(prisma, row.organizationId), now) }),
      },
    });
    if (!count) return;
    log.warn('callback_not_connected', { organizationId: row.organizationId, reference: callbackReference(row), answered, failures, givenToStaff: giveUp });
    if (giveUp) {
      await this.workflows.emitAsync(row.organizationId, 'CALLBACK_FAILED', {
        callbackId: row.id,
        reference: callbackReference(row),
        contactId: row.contactId,
        reason,
      });
    }
  }

  private async settle(
    row: { id: string; reference: string | null; organizationId: string; contactId: string; attempts: number; maxAttempts: number; callHadUpdate: boolean | null; dueAt: Date },
    status: string,
    durationSeconds?: number,
    now: Date = new Date(),
  ): Promise<boolean> {
    // They were told there is no update yet and that we will call again within 48 hours (owner, 22 Dec 2026): that call
    // is booked here. A time they chose during the call (request-callback moved dueAt) is kept.
    const told = this.telling.get(row.id);
    this.telling.delete(row.id);
    if (status === 'COMPLETED' && row.callHadUpdate === false) {
      const hours = await outboundContactHoursFrom(prisma, row.organizationId);
      const { count } = await prisma.callbackRequest.updateMany({
        where: { id: row.id, status: { in: ['IN_PROGRESS', 'DUE', 'PENDING'] } },
        data: {
          status: 'PENDING',
          attempts: 0,
          networkFailures: 0,
          ...(told ? {} : { noUpdateCalls: { increment: 1 } }),
          failureReason: null,
          ...(row.dueAt.getTime() > now.getTime() ? {} : { dueAt: callbackDueAt(hours, now), promisedText: WITHIN_48_HOURS }),
        },
      });
      // Only the rest is owed now, unless they added to the request on the call.
      if (told?.missing) await prisma.callbackRequest.updateMany({ where: { id: row.id, reason: told.reason }, data: { reason: [told.missing, ...told.reason.split(`\n${ALREADY_TOLD}`).slice(1), told.update].join(`\n${ALREADY_TOLD}`).slice(0, 4000) } });
      if (count) log.info('callback_no_update_will_call_again', { organizationId: row.organizationId, reference: callbackReference(row) });
      return true;
    }

    // What the carrier's own vocabulary means for a promise. Only COMPLETED is
    // "the citizen was reached" — that is what the column means, and it is the
    // one value an officer reads as a promise kept.
    if (status === 'COMPLETED') {
      await prisma.callbackRequest.update({
        where: { id: row.id },
        data: {
          status: 'COMPLETED',
          completedAt: new Date(),
          failureReason: null,
          ...(told ? { updateNote: told.update } : {}),
        },
      });
      log.info('callback_kept', {
        organizationId: row.organizationId,
        reference: callbackReference(row),
        attempts: row.attempts,
        durationSeconds: durationSeconds ?? null,
      });
      await this.workflows.emitAsync(row.organizationId, 'CALLBACK_PLACED', {
        callbackId: row.id,
        reference: callbackReference(row),
        contactId: row.contactId,
        attempts: row.attempts,
      });
      return true;
    }

    const reason =
      status === 'BUSY'
        ? 'The line was engaged (busy) when we rang.'
        : status === 'NO_ANSWER'
          ? 'The citizen did not answer when we rang.'
          : `The carrier reported the call as ${status.toLowerCase()}.`;

    const exhausted = row.attempts >= row.maxAttempts;
    if (exhausted) {
      await prisma.callbackRequest.update({
        where: { id: row.id },
        data: { status: 'FAILED', failureReason: reason, networkFailures: 0 },
      });
      log.warn('callback_failed_unreached', {
        organizationId: row.organizationId,
        reference: callbackReference(row),
        attempts: row.attempts,
        reason,
      });
      await this.workflows.emitAsync(row.organizationId, 'CALLBACK_FAILED', {
        callbackId: row.id,
        reference: callbackReference(row),
        contactId: row.contactId,
        reason,
      });
      return true;
    }

    const hours = await outboundContactHoursFrom(prisma, row.organizationId);
    await prisma.callbackRequest.update({
      where: { id: row.id },
      data: {
        status: 'PENDING',
        networkFailures: 0,
        failureReason: reason,
        dueAt: nextAttemptAt(row.attempts, hours, now),
      },
    });
    log.info('callback_unreached_will_retry', {
      organizationId: row.organizationId,
      reference: callbackReference(row),
      attempts: row.attempts,
      reason,
    });
    return true;
  }

  /**
   * The assistant's first words on a callback: who is calling, which request,
   * and the officer's update, or an apology that there is none yet.
   */
  private async openingFor(
    row: { id: string; reference?: string | null; organizationId: string; contactId: string; reason: string },
    update?: string,
    found?: CallbackAnswer | null,
  ): Promise<{ firstMessage: string; words: OutgoingWords }> {
    const [org, contact] = await Promise.all([
      prisma.organization.findUnique({ where: { id: row.organizationId }, select: { name: true, timezone: true } }),
      prisma.contact.findUnique({ where: { id: row.contactId }, select: { fullName: true, metadata: true } }),
    ]);
    // A name staff have not checked yet is never spoken (owner, 20 Dec 2026).
    const name = (contact?.metadata as any)?.nameNeedsCheck ? null : contact?.fullName?.trim();
    const input = {
      greeting: timeOfDayGreeting(org?.timezone ?? 'Africa/Lagos'),
      citizenName: name && !isPlaceholderContactName(name) ? name : null,
      agencyName: org?.name ?? 'the State Government Contact Centre',
      reference: callbackReference(row),
      reason: row.reason,
      update: update?.trim() || undefined,
      about: found?.about,
      missing: found?.update ? found.missing : null,
    };
    return { firstMessage: callbackOpening(input), words: callbackWords(input) };
  }

  /**
   * Claim one row and dial it. Exported for the console's "call now" button,
   * which must go through the same claim so a manual press and the sweeper
   * cannot both dial.
   */
  async placeOne(id: string, opts: { update?: string } = {}): Promise<'placed' | 'failed' | 'skipped'> {
    // THE CLAIM. Only the caller whose count is 1 proceeds.
    const claimed = await prisma.callbackRequest.updateMany({
      where: { id, status: { in: ['PENDING', 'DUE'] } },
      data: {
        status: 'IN_PROGRESS',
        lastAttemptAt: new Date(),
        // Kept for the next attempt: unanswered, the officer's news used to be lost.
        ...(opts.update?.trim() ? { updateNote: opts.update.trim() } : {}),
      },
    });
    if (claimed.count !== 1) return 'skipped';

    const row = await prisma.callbackRequest.findUnique({ where: { id } });
    if (!row) return 'skipped';

    const attempts = row.attempts + 1;
    const written = opts.update?.trim() || row.updateNote?.trim() || undefined;
    this.telling.delete(id);
    // Nothing from staff: the records may answer it now. A look-up that fails never stops the call they were promised.
    const found =
      written || row.reason === QUEUE_CALLBACK_REASON
        ? null
        : await this.lookUp(row.organizationId, row.reason).catch((err) => {
            log.warn('callback_lookup_failed', { reference: callbackReference(row), reason: String(err?.message ?? err).slice(0, 200) });
            return null;
          });
    const update = written ?? found?.update ?? undefined;

    try {
      const call = await this.telephony.initiateOutboundCall(
        row.organizationId,
        row.phoneNumber,
        undefined,
        // The promise already names the citizen, so the call history does too.
        row.contactId,
        // Why we are ringing: said first, before anything else. See callback-opening.ts.
        await this.openingFor(row, update, found),
      );

      // DIALLED, not kept.
      //
      // This used to write COMPLETED and completedAt the moment the carrier
      // accepted the request. The schema says COMPLETED means "the citizen was
      // reached", and a carrier accepting a dial is not that — the phone may be
      // engaged, switched off, or simply ring out. So the console said the
      // promise had been kept, `maxAttempts` was never touched, and nothing
      // retried: a call that never happened, recorded as one, which is the
      // exact failure the claim-before-dial was written to prevent.
      //
      // The row stays IN_PROGRESS with the SID on it. `reconcileFromCall`
      // settles it from the carrier's own status callback, and `reopenAbandoned`
      // puts it back in the queue if that never arrives.
      if (found?.update) this.telling.set(id, { update: found.update, missing: found.missing, reason: row.reason });
      await prisma.callbackRequest.update({
        where: { id },
        data: {
          attempts,
          callSid: call?.callId ?? null,
          // A caller the busy line turned away is not waiting for news: once answered, they have been helped.
          // Part of it given: the rest is still owed, so another call is booked as if there were none.
          callHadUpdate: (Boolean(update) && !found?.missing) || row.reason === QUEUE_CALLBACK_REASON,
          status: 'IN_PROGRESS',
          failureReason: null,
        },
      });

      log.info('callback_dialled', {
        organizationId: row.organizationId,
        reference: callbackReference(row),
        callSid: call?.callId ?? null,
        attempts,
      });

      return 'placed';
    } catch (err: any) {
      // The carrier's own words, not a generic apology: this is what the
      // officer reads when they have to explain the missed call.
      const reason = String(err?.message ?? err).slice(0, 500);
      const exhausted = attempts >= row.maxAttempts;

      if (exhausted) {
        await prisma.callbackRequest.update({
          where: { id },
          data: { attempts, status: 'FAILED', failureReason: reason },
        });
        log.error('callback_failed_permanently', err instanceof Error ? err : new Error(reason), {
          organizationId: row.organizationId,
          reference: callbackReference(row),
          attempts,
        });
        await this.workflows.emitAsync(row.organizationId, 'CALLBACK_FAILED', {
          callbackId: row.id,
          reference: callbackReference(row),
          contactId: row.contactId,
          reason,
        });
        return 'failed';
      }

      const hours = await outboundContactHoursFrom(prisma, row.organizationId);
      await prisma.callbackRequest.update({
        where: { id },
        data: {
          attempts,
          status: 'PENDING',
          dueAt: nextAttemptAt(attempts, hours),
          failureReason: reason,
        },
      });
      log.warn('callback_attempt_failed_will_retry', {
        organizationId: row.organizationId,
        reference: callbackReference(row),
        attempts,
        reason,
      });
      return 'failed';
    }
  }
}
