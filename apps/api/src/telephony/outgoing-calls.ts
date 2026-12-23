import { randomUUID } from 'crypto';
import { ServiceUnavailableException, BadRequestException } from '@nestjs/common';
import { prisma } from '@ace/database';
import { AceLogger } from '../config/logger';

/**
 * Outgoing calls on the platform's own voice line (owner, 22 Dec 2026: "calls
 * should still be on spitch not Elevenlabs").
 *
 *  1. A callback or the dashboard asks for a call: `request` queues it.
 *  2. The phone bridge asks every two seconds whether there is one (`next`,
 *     infra/sip-bridge/outgoing.sh) and Asterisk rings the citizen through the
 *     same carrier line that brings calls in.
 *  3. Answered: the call's audio is connected to the voice line and `take`
 *     hands over what it is about. Not answered: Asterisk reports why (`ended`).
 *
 * The bridge asks, the API never reaches into it: no new port, password or
 * shared folder. Held in memory like the voice line's registrations: a restart
 * of the API loses a call being rung, and the callback queue then puts the
 * promise back (reopenAbandoned).
 *
 * A module, not a provider: the telephony module asks for the call and the
 * voice line places it, and those two modules already import each other one way.
 */

const log = new AceLogger('OutgoingCalls');

/** What the citizen is told, in the two parts the voice line speaks around its language question. */
export interface OutgoingWords {
  /** Who is calling: said as they answer. */
  hello: string;
  /** Why: said once they have chosen their language. */
  message: string;
  /** Their name: never written to the speech cache. */
  personal: string[];
}

export interface OutgoingCall {
  uuid: string;
  organizationId: string;
  to: string;
  from: string;
  words: OutgoingWords | null;
  requestedAt: number;
  /** When the bridge collected it, and when the citizen answered. */
  dialledAt: number | null;
  answeredAt: number | null;
}

/** The bridge asks every 2 s: silent this long, it is down, or older than this feature. */
const BRIDGE_SILENT_MS = 20_000;
/** Rung for 45 s at most (outgoing.sh): no report after this, none is coming. */
const DIAL_LIMIT_MS = 2 * 60_000;
/** A call nobody could place for this long is reported as not placed rather than rung out of the blue later. */
const QUEUE_LIMIT_MS = 10 * 60_000;

/** Asterisk's DIALSTATUS for a call that was not answered ([outgoing] in extensions.conf). */
function statusFor(reason: string): 'NO_ANSWER' | 'BUSY' | 'FAILED' {
  if (reason === 'NOANSWER') return 'NO_ANSWER';
  if (reason === 'BUSY') return 'BUSY';
  return 'FAILED';
}

/**
 * What the phone network answered when it did not connect the call ("SIP 503"), or null when the phone itself was
 * reached: engaged, refused or rung out. Asterisk reports a 503 or a 408 as NOANSWER when the carrier adds cause 16
 * (Alphatech, 23 Dec 2026), and citizens whose phones never rang were recorded as not answering.
 */
export function networkFailure(reason: string, sip: string): string | null {
  // The citizen answered; the audio did not reach the voice line.
  if (reason === 'NOAUDIO' || reason === 'BUSY') return null;
  if (/^[1-6][0-9]{2}$/.test(sip)) {
    // 480: switched off or not picked up. 486: engaged. 487: we stopped ringing. 6xx: the person declined.
    return (sip[0] === '4' && !['480', '486', '487'].includes(sip)) || sip[0] === '5' ? `SIP ${sip}` : null;
  }
  return reason === 'CONGESTION' || reason === 'CHANUNAVAIL' ? reason : null;
}

class OutgoingCalls {
  private readonly calls = new Map<string, OutgoingCall>();
  private bridgeSeenAt = 0;

  /** Calls go out on this line whenever it answers the calls coming in. */
  enabled(): boolean {
    return process.env.LOCAL_VOICE_PIPELINE === '1';
  }

  request(input: { organizationId: string; to: string; from: string; words?: OutgoingWords | null }): { callId: string } {
    // It goes into a call file on the bridge: digits only.
    if (!/^\+[0-9]{10,15}$/.test(input.to)) throw new BadRequestException(`"${input.to}" is not a phone number that can be rung.`);
    if (!this.ready()) {
      throw new ServiceUnavailableException(
        'The phone bridge has not asked for calls in the last 20 seconds (it is stopped, being updated, or the voice line is not ready), so the call was NOT placed.',
      );
    }
    const uuid = randomUUID();
    this.calls.set(uuid, {
      uuid,
      organizationId: input.organizationId,
      to: input.to,
      from: input.from,
      words: input.words ?? null,
      requestedAt: Date.now(),
      dialledAt: null,
      answeredAt: null,
    });
    return { callId: `local-${uuid}` };
  }

  /** The phone bridge is asking for calls, so one requested now would be rung. */
  ready(): boolean {
    return Date.now() - this.bridgeSeenAt <= BRIDGE_SILENT_MS;
  }

  /** This call is still waiting, ringing or being spoken on here. */
  holds(callSid: string | null | undefined): boolean {
    return !!callSid?.startsWith('local-') && this.calls.has(callSid.slice('local-'.length));
  }

  /** A call is waiting to be placed or being rung, or a citizen we rang is on the line. */
  busy(): boolean {
    return this.enabled() && this.calls.size > 0;
  }

  /**
   * The bridge's question. One citizen is rung at a time, and only while at
   * least two lines are free: the last one is for somebody calling in.
   */
  next(maxCalls: number, liveCalls: number): OutgoingCall | null {
    const now = Date.now();
    this.bridgeSeenAt = now;
    for (const c of [...this.calls.values()]) {
      if (c.dialledAt && !c.answeredAt && now - c.dialledAt > DIAL_LIMIT_MS) void this.close(c.uuid, 'FAILED', 'the bridge never reported back');
      else if (!c.dialledAt && now - c.requestedAt > QUEUE_LIMIT_MS) void this.close(c.uuid, 'FAILED', 'no line was free for ten minutes');
    }
    const all = [...this.calls.values()];
    if (all.some((c) => c.dialledAt)) return null;
    if (liveCalls + 2 > maxCalls) return null;
    const call = all[0];
    if (!call) return null;
    call.dialledAt = now;
    return call;
  }

  /** The citizen answered and the audio is connected. */
  take(uuid: string): OutgoingCall | null {
    const call = this.calls.get(uuid);
    if (!call || !call.dialledAt || call.answeredAt) return null;
    call.answeredAt = Date.now();
    return call;
  }

  /** The conversation is over (the voice line writes its own record). */
  done(uuid: string): void {
    this.calls.delete(uuid);
  }

  /** Asterisk: the call ended without reaching the voice line. */
  async ended(uuid: string, reason: string, sip = ''): Promise<void> {
    const call = this.calls.get(uuid);
    // Answered calls are recorded by the voice line; an unknown one is already closed.
    if (!call || call.answeredAt) return;
    const network = networkFailure(reason, sip);
    const why = `asterisk: ${/^[A-Z]{1,20}$/.test(reason) ? reason : 'unknown'}${network ? ` (${network})` : ''}`;
    await this.close(uuid, network ? 'FAILED' : statusFor(reason), why, network, reason === 'NOAUDIO');
  }

  private async close(uuid: string, status: 'NO_ANSWER' | 'BUSY' | 'FAILED', why: string, network: string | null = null, pickedUp = false): Promise<void> {
    this.calls.delete(uuid);
    log.info('outgoing_call_not_answered', { callSid: `local-${uuid}`, status, why });
    // The callback queue reads this row (settleFromCallLogs): one more try, or staff. A length says they picked up.
    await prisma.callLog
      .updateMany({ where: { callSid: `local-${uuid}`, endedAt: null }, data: { status, endedAt: new Date(), networkFailure: network, ...(pickedUp ? { durationSeconds: 1 } : {}) } })
      .catch((err) => log.error('outgoing_call_not_recorded', err instanceof Error ? err : new Error(String(err)), { callSid: `local-${uuid}` }));
  }

  /** Tests only. */
  reset(): void {
    this.calls.clear();
    this.bridgeSeenAt = 0;
  }
}

export const outgoingCalls = new OutgoingCalls();
