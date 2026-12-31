import { BadRequestException, ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import { prisma, isPlaceholderContactName, normalizePhoneNumber, recordAudit } from '@ace/database';
import { callWithholding, isCallWithheld, type Viewer } from '../common/case-visibility';
import { genderFrom } from '../voice-local/voice-gender';
import { recordingPlayable } from '../common/call-recording';
import { nameInCall, turnsOf } from '../agent-tools/caller-name';

/**
 * Staff review of every call (owner's rule, 20 Dec 2026).
 *
 * The voice agent saves a caller's name, where they are calling from and any
 * other number exactly as the phone line heard them, and never reads them
 * back. A person checks each call here instead: listens, corrects the
 * transcript (the original is kept), corrects the caller's details (which is
 * what the agent greets them with next time) and marks the call reviewed.
 * Every change is written to the audit log with its old and new value.
 */
export type ReviewFilter = 'unreviewed' | 'reviewed' | 'all' | 'missed-names';

/** How far back the missed names are looked for. */
const MISSED_NAME_DAYS = 90;

export interface CallerCorrection {
  fullName?: string | null;
  community?: string | null;
  ward?: string | null;
  lga?: string | null;
  /** Another number to call them back on; empty clears it (the calling number is used). */
  callbackNumber?: string | null;
  /** How to address them: 'male' (sir) or 'female' (ma); empty clears it, and each call's voice decides. */
  gender?: string | null;
}

const clean = (v: unknown, max = 120): string | null => {
  if (typeof v !== 'string') return null;
  const t = v.replace(/\s+/g, ' ').trim();
  return t ? t.slice(0, max) : null;
};

function callerDetails(contact: { id: string; fullName: string | null; phoneNumber: string; city: string | null; metadata: unknown } | null) {
  if (!contact) return null;
  const m = (contact.metadata && typeof contact.metadata === 'object' ? contact.metadata : {}) as Record<string, any>;
  return {
    id: contact.id,
    phoneNumber: contact.phoneNumber,
    fullName: contact.fullName,
    community: m.community ?? null,
    ward: m.ward ?? null,
    lga: contact.city ?? null,
    callbackNumber: m.alternativePhone ?? null,
    previousLocation: m.previousLocation ?? null,
    gender: genderFrom(m.gender),
    genderSource: m.genderSource ?? null,
    nameNeedsCheck: m.nameNeedsCheck === true,
    nameSource: m.nameSource ?? null,
    nameCheckedAt: m.nameCheckedAt ?? null,
  };
}

/** What the caller said their name is, on a call whose record has none; null when they gave none. Staff listen before it is used. */
function saidName(contact: { fullName: string | null } | null, transcript: string | null): string | null {
  return contact && isPlaceholderContactName(contact.fullName) ? nameInCall(turnsOf(transcript))?.name ?? null : null;
}

@Injectable()
export class CallReviewService {
  /**
   * Calls not reviewed yet in which the caller gave a name their record does not hold, newest first and one for each
   * caller. Nothing is saved from here: a person listens and saves it (31 Dec 2026).
   */
  private async missedNames(base: object): Promise<string[]> {
    const rows = await prisma.callLog.findMany({
      where: {
        ...base,
        reviewedAt: null,
        transcript: { not: null },
        startedAt: { gte: new Date(Date.now() - MISSED_NAME_DAYS * 86_400_000) },
        // Every placeholder begins with one of these (contact-identity.ts); isPlaceholderContactName decides.
        contact: { is: { OR: ['caller', 'whatsapp contact', 'unknown', 'anonymous', 'withheld', 'private', 'restricted', 'valued customer', 'new ', 'customer', 'contact', 'citizen'].map((startsWith) => ({ fullName: { startsWith, mode: 'insensitive' as const } })) } },
      },
      orderBy: { startedAt: 'desc' },
      select: { id: true, contactId: true, transcript: true, transcriptCorrected: true, contact: { select: { fullName: true } } },
    });
    const seen = new Set<string>();
    return rows
      .filter((r) => {
        if (seen.has(r.contactId!) || !saidName(r.contact, r.transcriptCorrected ?? r.transcript)) return false;
        seen.add(r.contactId!);
        return true;
      })
      .map((r) => r.id);
  }

  /** The calls this viewer may review; a liaison or a confidential report's call is never listed. */
  async list(viewer: Viewer, filter: ReviewFilter = 'unreviewed', page = 1, limit = 25) {
    const w = await callWithholding(viewer);
    if (w.all) return { data: [], total: 0, page, limit, totalPages: 0, unreviewed: 0, missedNames: 0 };
    const hidden = [...w.callLogIds];
    const base = { organizationId: viewer.organizationId, ...(hidden.length ? { id: { notIn: hidden } } : {}) };
    const missed = await this.missedNames(base);
    const where =
      filter === 'all' ? base : filter === 'missed-names' ? { ...base, id: { in: missed } } : { ...base, reviewedAt: filter === 'reviewed' ? { not: null } : null };
    const take = Math.min(Math.max(limit, 1), 100);
    const [rows, total, unreviewed, agent] = await Promise.all([
      prisma.callLog.findMany({
        where,
        orderBy: { startedAt: 'desc' },
        take,
        skip: (Math.max(page, 1) - 1) * take,
        select: {
          id: true,
          startedAt: true,
          fromNumber: true,
          toNumber: true,
          direction: true,
          status: true,
          durationSeconds: true,
          summary: true,
          recordingUrl: true,
          reviewedAt: true,
          transcriptCorrectedAt: true,
          transcript: true,
          transcriptCorrected: true,
          contact: { select: { id: true, fullName: true, phoneNumber: true, city: true, metadata: true } },
        },
      }),
      prisma.callLog.count({ where }),
      prisma.callLog.count({ where: { ...base, reviewedAt: null } }),
      prisma.hostedAgentConfig.findUnique({ where: { organizationId: viewer.organizationId }, select: { agentId: true } }),
    ]);
    const data = rows.map(({ recordingUrl, contact, transcript, transcriptCorrected, ...r }) => ({
      ...r,
      citizenNumber: r.direction === 'OUTBOUND' ? r.toNumber : r.fromNumber,
      recordingPlayable: recordingPlayable({ recordingUrl, fromNumber: r.fromNumber, status: r.status, durationSeconds: r.durationSeconds }, !!agent?.agentId),
      caller: callerDetails(contact),
      saidName: saidName(contact, transcriptCorrected ?? transcript),
    }));
    return { data, total, page, limit: take, totalPages: Math.ceil(total / take), unreviewed, missedNames: missed.length };
  }

  /** One call: what the line heard, any correction, the caller's details and the trail of changes. */
  async get(viewer: Viewer, id: string) {
    const call = await this.reviewable(viewer, id);
    const agent = await prisma.hostedAgentConfig.findUnique({ where: { organizationId: viewer.organizationId }, select: { agentId: true } });
    const trail = await prisma.auditLog.findMany({
      where: {
        organizationId: viewer.organizationId,
        OR: [{ targetType: 'CallLog', targetId: call.id }, ...(call.contactId ? [{ targetType: 'Contact', targetId: call.contactId, action: { startsWith: 'call_review.' } }] : [])],
      },
      orderBy: { createdAt: 'desc' },
      take: 50,
    });
    const actors = [...new Set(trail.map((t) => t.actor).concat(call.reviewedById ?? [], call.transcriptCorrectedById ?? []))];
    const users = actors.length ? await prisma.user.findMany({ where: { id: { in: actors } }, select: { id: true, fullName: true } }) : [];
    const nameOf = (uid: string | null) => (uid ? users.find((u) => u.id === uid)?.fullName ?? uid : null);
    return {
      id: call.id,
      startedAt: call.startedAt,
      endedAt: call.endedAt,
      fromNumber: call.fromNumber,
      citizenNumber: call.direction === 'OUTBOUND' ? call.toNumber : call.fromNumber,
      direction: call.direction,
      status: call.status,
      durationSeconds: call.durationSeconds,
      summary: call.summary,
      recordingPlayable: recordingPlayable(call, !!agent?.agentId),
      transcript: call.transcript,
      transcriptCorrected: call.transcriptCorrected,
      transcriptCorrectedAt: call.transcriptCorrectedAt,
      transcriptCorrectedBy: nameOf(call.transcriptCorrectedById),
      reviewedAt: call.reviewedAt,
      reviewedBy: nameOf(call.reviewedById),
      caller: callerDetails(call.contact),
      saidName: saidName(call.contact, call.transcriptCorrected ?? call.transcript),
      history: trail.map((t) => ({ at: t.createdAt, by: nameOf(t.actor), action: t.action, previousValue: t.previousValue, newValue: t.newValue })),
    };
  }

  /** Saves the corrected transcript beside the original, which is never changed. */
  async correctTranscript(viewer: Viewer, id: string, text: unknown) {
    this.mayEdit(viewer);
    const call = await this.reviewable(viewer, id);
    if (typeof text !== 'string') throw new BadRequestException('transcript must be text');
    const corrected = text.trim() ? text.replace(/\r\n/g, '\n').slice(0, 200_000) : null;
    // Saving the original back unchanged is no correction.
    const value = corrected && corrected !== (call.transcript ?? '').trim() ? corrected : null;
    const at = new Date();
    await prisma.callLog.update({
      where: { id: call.id },
      data: { transcriptCorrected: value, transcriptCorrectedAt: value ? at : null, transcriptCorrectedById: value ? viewer.userId : null },
    });
    await recordAudit({
      organizationId: viewer.organizationId,
      actor: viewer.userId,
      action: 'call_review.transcript_corrected',
      targetType: 'CallLog',
      targetId: call.id,
      previousValue: { transcriptCorrected: call.transcriptCorrected },
      newValue: { transcriptCorrected: value },
    });
    return this.get(viewer, id);
  }

  /**
   * Corrects the caller's details on their record: what the agent greets them
   * with on their next call. A name a staff member has checked is said again.
   */
  async correctCaller(viewer: Viewer, id: string, body: CallerCorrection) {
    this.mayEdit(viewer);
    const call = await this.reviewable(viewer, id);
    if (!call.contact) throw new BadRequestException('This call is not linked to a caller record.');
    const before = callerDetails(call.contact)!;
    const meta = { ...((call.contact.metadata as Record<string, any>) ?? {}) };
    const data: { fullName?: string; city?: string | null } = {};
    const has = (k: keyof CallerCorrection) => Object.prototype.hasOwnProperty.call(body ?? {}, k);
    if (has('fullName')) {
      const name = clean(body.fullName);
      if (!name) throw new BadRequestException('A name cannot be empty; leave it unchanged instead.');
      data.fullName = name;
      meta.nameNeedsCheck = false;
      meta.nameSource = 'staff';
      meta.nameCheckedAt = new Date().toISOString();
      meta.nameCheckedBy = viewer.userId;
    }
    if (has('community')) meta.community = clean(body.community);
    if (has('ward')) meta.ward = clean(body.ward);
    if (has('lga')) data.city = clean(body.lga);
    if (has('callbackNumber')) {
      const raw = clean(body.callbackNumber, 40);
      if (raw) {
        const n = normalizePhoneNumber(raw);
        if (!n || n.replace(/\D/g, '').length < 10) throw new BadRequestException('That call-back number is not a phone number.');
        meta.alternativePhone = n;
        meta.phoneConfirmedForFollowUp = false;
      } else {
        meta.alternativePhone = null;
        meta.phoneConfirmedForFollowUp = true;
      }
    }
    if (has('gender')) {
      const raw = clean(body.gender, 20);
      const gender = genderFrom(raw);
      if (raw && !gender) throw new BadRequestException('Choose Sir or Ma, or leave it to the line.');
      meta.gender = gender;
      meta.genderSource = gender ? 'staff' : null;
    }
    if (!Object.keys(data).length && !['community', 'ward', 'callbackNumber', 'fullName', 'gender'].some((k) => has(k as keyof CallerCorrection))) {
      throw new BadRequestException('Nothing to change.');
    }
    const updated = await prisma.contact.update({
      where: { id: call.contact.id },
      data: { ...data, metadata: meta },
      select: { id: true, fullName: true, phoneNumber: true, city: true, metadata: true },
    });
    await recordAudit({
      organizationId: viewer.organizationId,
      actor: viewer.userId,
      action: 'call_review.caller_corrected',
      targetType: 'Contact',
      targetId: call.contact.id,
      previousValue: { callLogId: call.id, ...before },
      newValue: { callLogId: call.id, ...callerDetails(updated) },
    });
    return this.get(viewer, id);
  }

  async markReviewed(viewer: Viewer, id: string, reviewed = true) {
    this.mayEdit(viewer);
    const call = await this.reviewable(viewer, id);
    await prisma.callLog.update({
      where: { id: call.id },
      data: reviewed ? { reviewedAt: new Date(), reviewedById: viewer.userId } : { reviewedAt: null, reviewedById: null },
    });
    await recordAudit({
      organizationId: viewer.organizationId,
      actor: viewer.userId,
      action: reviewed ? 'call_review.reviewed' : 'call_review.reopened',
      targetType: 'CallLog',
      targetId: call.id,
      previousValue: { reviewedAt: call.reviewedAt, reviewedById: call.reviewedById },
      newValue: reviewed ? { reviewedById: viewer.userId } : { reviewedAt: null },
    });
    return this.get(viewer, id);
  }

  private mayEdit(viewer: Viewer) {
    if (viewer.role === 'VIEWER' || viewer.mdaName) throw new ForbiddenException('Your role can read calls but not correct them.');
  }

  private async reviewable(viewer: Viewer, id: string) {
    const call = await prisma.callLog.findFirst({
      where: { id, organizationId: viewer.organizationId },
      include: { contact: { select: { id: true, fullName: true, phoneNumber: true, city: true, metadata: true } } },
    });
    if (!call) throw new NotFoundException('Call not found');
    const w = await callWithholding(viewer);
    if (isCallWithheld(w, call.id)) throw new ForbiddenException('This call is part of a confidential report.');
    return call;
  }
}
