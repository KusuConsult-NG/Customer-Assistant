import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import { whatsAppDeliveryLog } from './delivery-log.service';
import { timingSafeEqual } from 'crypto';
import { prisma, withWhatsAppCredentials, normalizePhoneNumber, phoneNumberVariants, ensureContactForPhone } from '@ace/database';
import { WebhookDispatcherService } from '../webhooks/webhook-dispatcher.service';
import { WhatsAppCloudClient } from '@ace/whatsapp-sdk';
import { ConversationOrchestrator } from '@ace/orchestrator';
import { ChannelType, MessageSender, bookedAppointmentId } from '@ace/shared-types';
import { AceLogger } from '../config/logger';
import { WorkflowTriggerService } from '../workflows/workflow-trigger.service';
import { OnboardingService } from '../onboarding/onboarding.service';
import { WhatsAppCallAnswerService } from './whatsapp-call-answer.service';
import { understandMedia, mediaTextForEngine, mediaRefusalReply, MEDIA_LIMITS, type MediaKind, type MediaOutcome } from './media-understanding';
import { recordSent, recordSendFailure, applyDeliveryReceipt } from './delivery-status';

const log = new AceLogger('WhatsappService');

/**
 * Resolves the WhatsApp Cloud API client for a given phoneNumberId.
 *
 * Throws an explicit, descriptive error rather than defaulting to a placeholder.
 * This ensures that misconfiguration fails loudly at message time, not silently
 * with a fake wamid response that masks the delivery failure.
 */
function resolveWhatsAppClient(config: {
  phoneNumberId?: string | null;
  accessToken?: string | null;
  webhookVerifyToken?: string | null;
}): WhatsAppCloudClient {
  if (!config.phoneNumberId || !config.accessToken) {
    throw new Error(
      `WhatsApp Cloud API credentials are not configured for this organization. ` +
      `phoneNumberId=${config.phoneNumberId ? 'set' : 'MISSING'}, ` +
      `accessToken=${config.accessToken ? 'set' : 'MISSING'}. ` +
      `Go to Settings → WhatsApp Integration to configure your Meta Business credentials.`
    );
  }
  return new WhatsAppCloudClient({
    phoneNumberId: config.phoneNumberId,
    accessToken: config.accessToken,
    verifyToken: config.webhookVerifyToken ?? '',
  });
}

/**
 * Meta timestamps on a call event are unix SECONDS, and arrive as strings as
 * often as numbers.
 *
 * Returns null rather than an Invalid Date or an epoch date for anything
 * unparseable: `new Date(undefined)` is Invalid and Prisma rejects it, while
 * `new Date(0)` would file a call in 1970 and quietly fall outside every
 * window the dashboard asks about. The caller falls back to "now", which is
 * accurate to within the webhook's own delivery latency.
 */
function unixSecondsToDate(value: unknown): Date | null {
  const seconds = Number(value);
  if (!Number.isFinite(seconds) || seconds <= 0) return null;
  const date = new Date(seconds * 1000);
  return Number.isNaN(date.getTime()) ? null : date;
}

/**
 * Does this handshake token match anything this deployment will accept?
 *
 * ── Why the row, and not only the env var ───────────────────────────────────
 *
 * `WHATSAPP_VERIFY_TOKEN` is deployment-wide, and lines are not. Every agency
 * on this deployment shares one line of Meta configuration, so connecting a
 * second agency's number means either handing them the same secret or
 * changing an environment variable and restarting the API for everyone. The
 * `WhatsAppConfig.webhookVerifyToken` column already existed, already round
 * trips through the settings form, and was read by NOTHING on this path — so
 * an operator could set it, see it saved and masked, and still have the
 * handshake answered only by the env var.
 *
 * Both are accepted. The env var stays first and keeps working, so no
 * deployment changes behaviour; a stored token is an additional accepted
 * value, which is what makes a per-agency line possible without a restart.
 *
 * ── Why compared this way ───────────────────────────────────────────────────
 *
 * Meta sends this as a `hub.verify_token` QUERY PARAMETER, so it is in the
 * request URL and therefore in access logs. That is why it must never be a
 * credential — but it is still a shared secret, so it is compared with
 * `timingSafeEqual` over equal-length buffers rather than with `===`. Every
 * candidate is compared, with no early return on the first match, so the time
 * taken does not reveal how many lines this deployment holds.
 */
export async function handshakeTokenIsAccepted(token: string | undefined): Promise<
  { accepted: boolean; configured: boolean }
> {
  const candidates: string[] = [];

  const fromEnv = process.env.WHATSAPP_VERIFY_TOKEN?.trim();
  if (fromEnv) candidates.push(fromEnv);

  // A failure to read is NOT a reason to accept. It is also not a reason to
  // report "nothing is configured" when the env var is set, so the two are
  // tracked separately.
  const rows = await prisma.whatsAppConfig
    .findMany({ where: { isActive: true }, select: { id: true, webhookVerifyToken: true } })
    .catch((err) => {
      log.error('whatsapp_verify_token_lookup_failed', err as Error);
      return [] as Array<{ id: string; webhookVerifyToken: string | null }>;
    });
  // DECRYPT PER ROW, inside a try. `decryptSecret` THROWS when the stored
  // value is malformed, when ENCRYPTION_KEY is unset, and when neither the
  // current nor the previous key can read it — and this loop had no guard, so
  // one unreadable row threw straight out of the handler.
  //
  // Observed in production: this endpoint answered HTTP 500 with the global
  // filter's `{"statusCode":500,"error":"Internal Server Error"}` body on
  // every call, warm, in about a second. Not the handler's deliberate 500
  // below — an unhandled exception.
  //
  // That is a bad failure twice over. Meta's verification handshake is how a
  // webhook URL is registered or re-verified, so a 500 here can cost the
  // subscription that delivers every message. And one agency's broken row
  // took the handshake down for every OTHER line on the deployment, including
  // ones whose credentials are perfectly readable.
  //
  // So each row is opened on its own, failures are logged with the row id and
  // the remedy, and the readable candidates are still compared.
  let unreadable = 0;
  for (const row of rows) {
    try {
      const stored = withWhatsAppCredentials(row as any)?.webhookVerifyToken?.trim();
      if (stored) candidates.push(stored);
    } catch (err: any) {
      unreadable += 1;
      log.error('whatsapp_verify_token_unreadable', err instanceof Error ? err : new Error(String(err)), {
        configId: row.id,
        hint:
          'This line\'s stored webhookVerifyToken could not be decrypted. Either ENCRYPTION_KEY is ' +
          'unset or no longer the key that wrote it, or the row is malformed. Run ' +
          '`npm run secrets:encrypt` to report across every model. The handshake is continuing with ' +
          'the lines it CAN read.',
      });
    }
  }
  if (unreadable > 0) {
    log.warn('whatsapp_verify_tokens_partially_unreadable', { unreadable, readable: candidates.length });
  }

  if (candidates.length === 0) return { accepted: false, configured: false };
  if (!token) return { accepted: false, configured: true };

  const given = Buffer.from(token);
  let accepted = false;
  for (const candidate of candidates) {
    const expected = Buffer.from(candidate);
    // timingSafeEqual throws on a length mismatch, which would itself be a
    // length oracle, so the lengths are checked first and every candidate is
    // still visited.
    if (expected.length === given.length && timingSafeEqual(expected, given)) accepted = true;
  }
  return { accepted, configured: true };
}

@Injectable()
export class WhatsappService {
  private orchestrator = new ConversationOrchestrator();

  constructor(
    private webhookDispatcher: WebhookDispatcherService,
    private workflows: WorkflowTriggerService,
    private onboarding: OnboardingService,
    private callAnswer: WhatsAppCallAnswerService
  ) {}

  /**
   * processIncomingWebhook
   *
   * Called after HMAC signature verification passes in the controller.
   * The correlationId threads through all log lines so you can grep a single
   * request end-to-end in your log aggregator.
   *
   * Race condition mitigation for contact creation:
   *   Prisma does not expose SELECT ... FOR UPDATE in a single query. We use
   *   a two-step upsert pattern: try findFirst, on unique constraint violation
   *   (P2002) retry the findFirst. This eliminates the TOCTOU race where two
   *   concurrent webhook deliveries for the same phone number both pass the
   *   "contact not found" check and both attempt .create().
   */
  async processIncomingWebhook(body: any, correlationId: string): Promise<void> {
    // Meta may put several entries, changes and messages in one delivery, and
    // does not send again what it got a 200 for. Each is handled on its own, in
    // the order given; one that fails does not cost the citizens after it.
    const items: any[] = [];
    for (const entry of body?.entry ?? []) {
      for (const change of entry?.changes ?? []) {
        const { messages, statuses, calls, ...value } = change?.value ?? {};
        const one = (part: object) => items.push({ ...body, entry: [{ ...entry, changes: [{ ...change, value: { ...value, ...part } }] }] });
        for (const s of statuses ?? []) one({ statuses: [s] });
        for (const c of calls ?? []) one({ calls: [c] });
        for (const m of messages ?? []) {
          const sender = (value.contacts ?? []).filter((c: any) => c?.wa_id === m?.from);
          one({ messages: [m], ...(sender.length ? { contacts: sender } : {}) });
        }
      }
    }
    if (items.length <= 1) return this.processOneWebhookItem(items[0] ?? body, correlationId);
    let failure: unknown;
    for (const [i, item] of items.entries()) {
      await this.processOneWebhookItem(item, `${correlationId}-${i + 1}`).catch((err) => (failure ??= err));
    }
    if (failure) throw failure;
  }

  private async processOneWebhookItem(body: any, correlationId: string): Promise<void> {
    const timer = log.startTimer();
    try {
      const entry = body?.entry?.[0];
      const change = entry?.changes?.[0]?.value;
      const message = change?.messages?.[0];
      const statusReceipt = change?.statuses?.[0];

      if (statusReceipt) {
        log.info('whatsapp_status_receipt_received', {
          correlationId,
          status: statusReceipt.status,
          recipientId: statusReceipt.recipient_id,
          messageId: statusReceipt.id,
        });
        // Recorded on the message itself (PRD §06 "track sent, delivered, read
        // and failed"). It used to be logged and dropped, so a reply Meta
        // refused looked identical to one the citizen read.
        await applyDeliveryReceipt(statusReceipt).catch((err) =>
          log.warn('whatsapp_status_receipt_not_recorded', { correlationId, error: String(err?.message ?? err) }),
        );
        return;
      }

      // ── A citizen rang the agency from inside WhatsApp ───────────────────
      //
      // Handled BEFORE the `!message` drop below, because `calls` is a
      // different webhook field: a call event carries no `messages` array, so
      // it fell straight into that branch and was discarded as an empty
      // payload. Somebody who needed help got nothing, and the only trace was
      // one debug line saying there was no message in a payload that was never
      // supposed to contain one.
      const callEvent = change?.calls?.[0];
      if (callEvent) {
        await this.processCallEvent(change, callEvent, correlationId);
        return;
      }

      if (!message) {
        log.debug('whatsapp_no_message_in_payload', { correlationId });
        return;
      }

      const phoneNumberId: string = change.metadata?.phone_number_id;
      const fromNumber: string = message.from;
      const messageId: string = message.id;

      // ── Resolve message content & media ────────────────────────────────────
      let textContent: string;
      let mediaUrl: string | undefined;
      let mediaType: string | undefined;
      // Kept so the file can be fetched and UNDERSTOOD below (PRD §06), not
      // just recorded as "[Customer sent a voice message]".
      const mediaId: string | undefined =
        message.audio?.id ?? message.image?.id ?? message.document?.id ?? undefined;
      const mediaCaption: string | undefined = message.image?.caption ?? message.document?.caption ?? undefined;
      const mediaFileName: string | undefined = message.document?.filename ?? undefined;

      if (message.text?.body) {
        textContent = message.text.body;
      } else if (message.interactive?.button_reply?.title) {
        textContent = message.interactive.button_reply.title;
      } else if (message.interactive?.list_reply?.title) {
        textContent = message.interactive.list_reply.title;
      } else if (message.type === 'image') {
        const caption = message.image?.caption ? ` — "${message.image.caption}"` : '';
        textContent = `[Customer sent an image${caption}]`;
        mediaUrl = message.image?.id ? `https://graph.facebook.com/v22.0/${message.image.id}` : undefined;
        mediaType = 'image';
      } else if (message.type === 'audio') {
        textContent = '[Customer sent a voice message]';
        mediaUrl = message.audio?.id ? `https://graph.facebook.com/v22.0/${message.audio.id}` : undefined;
        mediaType = 'audio';
      } else if (message.type === 'video') {
        const caption = message.video?.caption ? ` — "${message.video.caption}"` : '';
        textContent = `[Customer sent a video${caption}]`;
        mediaUrl = message.video?.id ? `https://graph.facebook.com/v22.0/${message.video.id}` : undefined;
        mediaType = 'video';
      } else if (message.type === 'document') {
        const filename = message.document?.filename ? ` (${message.document.filename})` : '';
        textContent = `[Customer sent a document${filename}]`;
        mediaUrl = message.document?.id ? `https://graph.facebook.com/v22.0/${message.document.id}` : undefined;
        mediaType = 'document';
      } else if (message.type === 'sticker') {
        textContent = '[Customer sent a sticker]';
        mediaType = 'sticker';
      } else if (message.type === 'location') {
        const lat = message.location?.latitude;
        const lng = message.location?.longitude;
        const name = message.location?.name ? ` (${message.location.name})` : '';
        textContent = `[Customer shared a location${name}: lat ${lat}, lng ${lng}]`;
      } else if (message.type === 'contacts') {
        textContent = '[Customer shared a contact card]';
      } else {
        textContent = `[Customer sent a ${message.type ?? 'unknown'} message]`;
      }

      log.info('whatsapp_message_received', {
        correlationId,
        event: 'message_received',
        messageId,
        fromNumber: fromNumber.slice(0, -4) + '****', // partial mask for PII
        messageType: message.type,
        phoneNumberId,
      });


      // ── 1. Resolve Organization from phone number ID ──────────────────────────
      //
      // phoneNumberId is the only tenant identifier Meta gives us, so it must match
      // exactly. There is deliberately no "fall back to any active config" branch:
      // that routed a customer's inbound message — and the AI reply, the new contact
      // record and the transcript — into an unrelated organization whenever the
      // number id was unmapped, and answered them with that org's AI persona and
      // knowledge base.
      // withWhatsAppCredentials on every read: the access token is encrypted
      // at rest, and Meta rejects a `v1.…` ciphertext as an invalid token —
      // which reads as an expired Meta credential, not a decryption bug.
      // findMany, not findFirst, because `phoneNumberId` is indexed and
      // deliberately NOT unique — one agency holds several lines, and nothing
      // stops two DIFFERENT agencies holding the same one. A number moved
      // between agencies leaves the old row behind; a test number gets added
      // to a second agency to try something out.
      //
      // When that happens this path ANSWERS, from the first row in a fixed
      // order, and logs the contest at error level. It used to refuse and
      // return — and that refusal is a worse failure than the one it was
      // guarding against, on a live citizen line. Refusing means a citizen
      // who messages the State's number gets NOTHING: no reply, no ticket, no
      // record that they tried, and no way for them to tell a silent platform
      // from a wrong number. Answering as the wrong agency is visible, and
      // recoverable — the citizen is told something, a human can see the
      // thread and move it. Silence is neither.
      //
      // The ordering is `createdAt asc, id asc`: the agency that connected
      // the line FIRST answers, and `id` is the tiebreaker because two rows
      // written in one `createMany` can share a timestamp to the microsecond.
      // Which row wins matters far less than that the SAME row wins every
      // time. Unordered, Postgres may return a different row after any UPDATE
      // — so the same number answered as a different agency between two
      // messages, and the citizen's own thread changed hands mid-conversation.
      // The original `findFirst` had exactly that property. (`WhatsAppConfig`
      // has no `isDefault`; that column is on `TelephonyConfig` only.)
      //
      // The log line is the fix, not the refusal: it names both organizations
      // and how to resolve the contest, so whoever reads it can delete the
      // row that should not exist. This is a judgement about WHICH failure to
      // take, and it goes the other way from the ElevenLabs post-call path,
      // which does refuse. That path is reconciling a FINISHED call after the
      // fact, where nobody is waiting and dropping it costs a record. This
      // one has a citizen on the other end mid-conversation.
      const claimants = await prisma.whatsAppConfig.findMany({
        where: { phoneNumberId, isActive: true },
        orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
        take: 2,
      });
      if (claimants.length > 1) {
        whatsAppDeliveryLog.record({
          outcome: 'ambiguous_line',
          phoneNumberId,
          organizationId: claimants[0]?.organizationId,
          detail: `${claimants.length} agencies claim this line`,
        });
        log.error(
          'whatsapp_ambiguous_phone_number_id',
          new Error('More than one agency claims this phoneNumberId'),
          {
            correlationId,
            phoneNumberId,
            organizationIds: claimants.map((c) => c.organizationId),
            answeringAs: claimants[0]?.organizationId,
            hint:
              'Two agencies hold this line, so the citizen is being answered by the first of ' +
              'them and filed into its CRM. Remove the line from the agency that should not ' +
              'have it at Settings → WhatsApp.',
          }
        );
      }
      // Same unguarded decrypt as the handshake had. An undecryptable
      // credential here threw into `processIncomingWebhook`'s catch, which
      // logs it as a generic processing failure — so the citizen got no reply
      // and the log said nothing about the actual cause. There is no reply
      // possible without the token, but which of those two it is decides
      // where somebody looks.
      // Typed from the row itself. `ReturnType<typeof withWhatsAppCredentials>`
      // resolves to the generic's CONSTRAINT, which widens organizationId to
      // `string | undefined` and breaks four call sites below — the type
      // checker caught that, which is what it is for here.
      const claimant: (typeof claimants)[number] | null = claimants[0] ?? null;
      let config: (typeof claimants)[number] | null = null;
      try {
        config = withWhatsAppCredentials(claimant);
      } catch (err: any) {
        whatsAppDeliveryLog.record({
          outcome: 'credentials_unreadable',
          phoneNumberId,
          organizationId: claimant?.organizationId,
          fromSuffix: fromNumber.slice(-4),
        });
        log.error(
          'whatsapp_credentials_unreadable',
          err instanceof Error ? err : new Error(String(err)),
          {
            correlationId,
            phoneNumberId,
            configId: claimant?.id,
            organizationId: claimant?.organizationId,
            hint:
              'The stored credentials for this line could not be decrypted, so the citizen received ' +
              'NO REPLY. Either ENCRYPTION_KEY is unset or no longer the key that wrote them, or the ' +
              'row is malformed. This is a deployment configuration fault, not a Meta one — the ' +
              'message arrived correctly. Run `npm run secrets:encrypt` to report across every model.',
          }
        );
        return;
      }

      if (!config) {
        whatsAppDeliveryLog.record({
          outcome: 'no_config_found',
          phoneNumberId,
          fromSuffix: fromNumber.slice(-4),
        });
        log.warn('whatsapp_no_config_found', {
          correlationId,
          event: 'config_not_found',
          phoneNumberId,
          fromNumber: fromNumber.slice(-4),
          hint: 'Add this phoneNumberId under Settings → WhatsApp Integration for the owning organization.',
        });
        return;
      }

      const organizationId = config.organizationId;

      log.debug('whatsapp_org_resolved', { correlationId, organizationId });

      // Mark incoming message as read on WhatsApp
      try {
        const client = resolveWhatsAppClient(config);
        await client.markMessageAsRead(messageId);
      } catch (e) {
        log.warn('whatsapp_mark_read_failed', { correlationId, messageId });
      }

      // ── 2. Upsert Contact (race-safe) ────────────────────────────────────────
      // Meta sends the citizen's own WhatsApp display name alongside the
      // message, and this platform was discarding it — then showing officers a
      // CRM full of "WhatsApp Contact (···5678)" and greeting the same person
      // by that name when they rang in.
      const profileName: string | undefined = change?.contacts?.[0]?.profile?.name;
      const contact = await this.upsertContact(organizationId, fromNumber, correlationId, profileName);

      // ── 3. Upsert Conversation ────────────────────────────────────────────────
      const conversation = await this.upsertConversation(organizationId, contact.id, correlationId);

      // ── 4. Persist inbound message — and make redelivery a no-op ─────────────
      //
      // Meta's webhook delivery is AT LEAST ONCE. It retries on timeout, on network
      // error, and sometimes for no visible reason. Without a guard here a retry wrote
      // a second copy of the customer's message and then ran the whole assistant
      // pipeline again — so the customer received two replies to one question, and any
      // action the assistant took (a ticket, a booking, a payment instruction) happened
      // twice.
      //
      // The insert IS the idempotency claim. A check-then-insert would not close it:
      // two retries can be in flight simultaneously and both would pass the check. The
      // unique index on `externalId` is what actually makes this safe, and a P2002 here
      // means someone else already claimed this message — so stop, without replying.
      try {
        await prisma.message.create({
          data: {
            conversationId: conversation.id,
            sender: MessageSender.CUSTOMER,
            content: textContent,
            mediaUrl: mediaUrl ?? null,
            mediaType: mediaType ?? null,
            externalId: messageId,
            metadata: { messageId, messageType: message.type },
          },
        });
      } catch (err: any) {
        if (err?.code === 'P2002') {
          log.info('whatsapp_duplicate_delivery_ignored', {
            correlationId,
            organizationId,
            messageId,
            note: 'Meta redelivered a message already processed; not answering twice.',
          });
          return;
        }
        throw err;
      }

      await prisma.conversation.update({
        where: { id: conversation.id },
        data: { lastMessageAt: new Date() },
      });

      this.webhookDispatcher.dispatch(organizationId, 'message.received', {
        contactPhone: fromNumber,
        message: textContent,
        conversationId: conversation.id,
      }).catch(err => log.error('webhook_dispatch_failed', err, { correlationId }));

      this.workflows.emitAsync(organizationId, 'MESSAGE_RECEIVED', {
        channel: 'WHATSAPP',
        message: textContent,
        messageType: message.type,
        conversationId: conversation.id,
        contactId: contact.id,
        contactPhone: fromNumber,
        contact: { id: contact.id, fullName: contact.fullName, phoneNumber: contact.phoneNumber, email: contact.email },
      });

      // ── 4b. Onboarding selfie ────────────────────────────────────────────────
      //
      // If this contact was asked for a selfie and has just sent a photo, that photo
      // IS the answer — it must not fall through to the AI, which would reply to
      // "[Customer sent an image]" with generic small talk while the onboarding step
      // stayed open forever.
      //
      // The image bytes are downloaded here rather than stored as a Meta media id:
      // those ids expire, and a link that 404s in a week is not a record of anything.
      if (message.type === 'image' && message.image?.id) {
        const handled = await this.handleSelfieImage(
          organizationId, contact.id, config, message.image.id, fromNumber, conversation.id, correlationId
        );
        if (handled) return;
      }

      // ── 4c. Understand a voice note, photo or document (PRD §06) ───────────
      //
      // Runs BEFORE the takeover check so an officer holding the thread reads
      // the transcript too, not a placeholder. A file that cannot be used is
      // answered honestly ("couldn't make out that voice note") rather than
      // passed on as a placeholder for the model to guess at.
      if (mediaId && (mediaType === 'audio' || mediaType === 'image' || mediaType === 'document')) {
        const understood = await this.understandInboundMedia(
          config, mediaId, mediaType, mediaCaption, mediaFileName, messageId, correlationId,
        );
        if (understood.ok) {
          textContent = mediaTextForEngine(understood, mediaCaption);
        } else if (!conversation.isHumanHandoffActive) {
          await this.replyAndRecord(config, conversation.id, fromNumber, mediaRefusalReply(understood), {
            intent: 'MEDIA_UNREADABLE',
            mediaRefusal: understood.reason,
          }, correlationId);
          return;
        }
      }

      // ── 5. Human agent takeover check ─────────────────────────────────────────
      if (conversation.isHumanHandoffActive) {
        log.info('whatsapp_human_handoff_active', {
          correlationId,
          conversationId: conversation.id,
          organizationId,
          event: 'ai_bypassed',
        });
        return;
      }

      // ── 6. Fetch conversation history (last 10 messages) ─────────────────────
      //
      // Genuinely the last 10 (invariant 5). This took the FIRST 10 — asc +
      // take — so once a thread grew past ten messages the AI's context window
      // froze at the conversation's opening, permanently. Every later message
      // was answered with the customer's greeting as context and none of what
      // they actually just said. Desc takes the newest ten; the reverse keeps
      // the history chronological for the orchestrator.
      const historyMessages = (
        await prisma.message.findMany({
          where: { conversationId: conversation.id },
          take: 10,
          orderBy: { sentAt: 'desc' },
        })
      ).reverse();

      // ── 7. Orchestrate AI response ────────────────────────────────────────────
      const orchTimer = log.startTimer();
      const orchResult = await this.orchestrator.processIncomingMessage(
        {
          conversationId: conversation.id,
          organizationId,
          customerPhoneNumber: fromNumber,
          channel: ChannelType.WHATSAPP,
          history: historyMessages.map((m: any) => ({
            sender: m.sender as any,
            content: m.content,
            timestamp: m.sentAt,
          })),
          slots: {},
          isHumanHandoffActive: conversation.isHumanHandoffActive,
        },
        textContent
      );

      log.info('whatsapp_orchestration_complete', {
        correlationId,
        conversationId: conversation.id,
        organizationId,
        intentDetected: orchResult.intentDetected ?? 'GENERAL_INQUIRY',
        confidenceScore: orchResult.confidenceScore,
        shouldHandoff: orchResult.shouldHandoff,
      }, orchTimer);

      // ── 8. Update handoff state if triggered ──────────────────────────────────
      if (orchResult.shouldHandoff) {
        await prisma.conversation.update({
          where: { id: conversation.id },
          data: {
            isHumanHandoffActive: true,
            // `undefined` means "leave it alone", which is what an already-open
            // handoff wants: the orchestrator does not know why this thread was
            // escalated, only that it was, and the original reason is what
            // tells staff whether a person is needed for a failed tool or an
            // angry customer.
            handoffReason: orchResult.handoffReason,
          },
        });
        log.info('whatsapp_handoff_triggered', {
          correlationId,
          conversationId: conversation.id,
          organizationId,
          handoffReason: orchResult.handoffReason,
        });

        // The assistant deciding it cannot help is the handover that most needs
        // somebody told, and step 5 above returns early when a handoff is
        // already active — so reaching here IS the false→true transition.
        this.webhookDispatcher
          .handoverRequested(organizationId, conversation.id, 'ASSISTANT')
          .catch(() => {});
      }

      // An appointment the assistant just wrote. The orchestrator creates it
      // directly rather than through SchedulingService, so this result is the
      // only thing that says a citizen was booked in on the channel that serves
      // every citizen today.
      const bookedId = bookedAppointmentId(orchResult);
      if (bookedId) {
        this.webhookDispatcher.appointmentBooked(organizationId, bookedId).catch(() => {});
      }

      // ── 8b. The privacy notice, once per citizen (PRD §18) ──────────────────
      //
      // Prepended to the FIRST reply this citizen ever gets, and recorded with
      // the exact text, so "was this person told how their data is used?" has
      // an answer with a date on it. Never sent twice: the ConsentRecord is
      // the memory, not the conversation, so a new thread does not repeat it.
      let replyText = orchResult.replyText;
      if (replyText) {
        replyText = await this.withPrivacyNotice(organizationId, contact.id, replyText);
      }

      // ── 9. Send AI reply via WhatsApp Cloud API ───────────────────────────────
      if (replyText) {
        orchResult.replyText = replyText;
        const aiMessage = await prisma.message.create({
          data: {
            conversationId: conversation.id,
            sender: MessageSender.AI,
            content: orchResult.replyText,
            // The intent is what analytics aggregates. It used to live only in
            // a log line, so "what do customers actually ask for?" — the first
            // question any operator has — was unanswerable from the product.
            metadata: {
              intent: orchResult.intentDetected ?? 'GENERAL_INQUIRY',
              confidence: orchResult.confidenceScore ?? null,
              ...(orchResult.shouldHandoff ? { handoff: true } : {}),
            },
          },
        });

        // This will throw if credentials are missing — which is correct.
        // An unconfigured org should not silently drop messages.
        const client = resolveWhatsAppClient(config);
        const sendTimer = log.startTimer();

        try {
          const sendResult = await client.sendTextMessage(fromNumber, orchResult.replyText);
          await recordSent(aiMessage.id, sendResult?.messages?.[0]?.id);
          whatsAppDeliveryLog.record({
            outcome: 'replied',
            phoneNumberId,
            organizationId,
            fromSuffix: fromNumber.slice(-4),
          });
          log.info('whatsapp_reply_sent', {
            correlationId,
            conversationId: conversation.id,
            organizationId,
            wamid: sendResult?.messages?.[0]?.id,
            event: 'reply_delivered',
          }, sendTimer);
        } catch (sendErr: any) {
          whatsAppDeliveryLog.record({
            outcome: 'reply_send_failed',
            phoneNumberId,
            organizationId,
            fromSuffix: fromNumber.slice(-4),
            detail: String(sendErr?.message ?? sendErr).slice(0, 200),
          });
          await recordSendFailure(aiMessage.id, sendErr);
          log.error('whatsapp_reply_send_failed', sendErr, {
            correlationId,
            conversationId: conversation.id,
            organizationId,
            fromNumber: fromNumber.slice(-4),
          });
          // Do not rethrow: the message is persisted in DB, agent can resend manually
        }
      }

      log.info('whatsapp_webhook_processed', {
        correlationId,
        conversationId: conversation.id,
        organizationId,
        event: 'webhook_complete',
      }, timer);

    } catch (err: any) {
      whatsAppDeliveryLog.record({
        outcome: 'processing_failed',
        detail: String(err?.message ?? err).slice(0, 200),
      });
      log.error('whatsapp_webhook_unhandled_error', err, { correlationId });
    }
  }

  /**
   * The reply, with the agency's privacy notice in front of it if this
   * citizen has never been shown it. Never throws: a notice that could not be
   * recorded is not sent either, so the record and the conversation agree.
   */
  private async withPrivacyNotice(organizationId: string, contactId: string, reply: string): Promise<string> {
    try {
      const org = await prisma.organization.findUnique({ where: { id: organizationId }, select: { privacyNotice: true } });
      const notice = org?.privacyNotice?.trim();
      if (!notice) return reply;
      const shown = await prisma.consentRecord.findFirst({
        where: { organizationId, contactId, purpose: 'PRIVACY_NOTICE' },
        select: { id: true },
      });
      if (shown) return reply;
      await prisma.consentRecord.create({
        data: { organizationId, contactId, purpose: 'PRIVACY_NOTICE', granted: true, channel: 'WHATSAPP', evidence: notice },
      });
      return `${notice}\n\n${reply}`;
    } catch (err: any) {
      log.warn('whatsapp_privacy_notice_not_recorded', { organizationId, error: String(err?.message ?? err) });
      return reply;
    }
  }

  /**
   * Download one inbound file and turn it into text the engine can answer.
   * Never throws. On success the stored message is updated to carry the
   * transcript / description / extract, so the dashboard shows what the
   * citizen actually said rather than "[Customer sent a voice message]".
   */
  private async understandInboundMedia(
    config: { phoneNumberId: string | null; accessToken: string | null; webhookVerifyToken: string | null },
    mediaId: string,
    kind: MediaKind,
    caption: string | undefined,
    fileName: string | undefined,
    messageId: string,
    correlationId: string,
  ): Promise<MediaOutcome> {
    let outcome: MediaOutcome;
    try {
      const client = resolveWhatsAppClient(config);
      // +1 byte so an oversized file is reported as too large, not as unreadable.
      const media = await client.downloadMedia(mediaId, MEDIA_LIMITS[kind].maxBytes + 1);
      outcome = media
        ? await understandMedia(kind, media.bytes, media.mimeType, { caption, fileName })
        : { ok: false, kind, reason: 'unreadable', detail: 'download failed or exceeded the size limit' };
    } catch (err: any) {
      outcome = { ok: false, kind, reason: 'unreadable', detail: String(err?.message ?? err) };
    }

    log.info('whatsapp_media_understood', {
      correlationId,
      messageId,
      kind,
      ok: outcome.ok,
      ...(outcome.ok ? {} : { reason: outcome.reason, detail: outcome.detail }),
    });

    try {
      const existing = await prisma.message.findUnique({ where: { externalId: messageId }, select: { id: true, content: true, metadata: true } });
      if (existing) {
        await prisma.message.update({
          where: { id: existing.id },
          data: {
            ...(outcome.ok ? { content: `${existing.content}\n\n${outcome.kind === 'audio' ? 'Transcript: ' : ''}${outcome.text}` } : {}),
            metadata: {
              ...((existing.metadata as object) ?? {}),
              media: outcome.ok
                ? { kind: outcome.kind, understood: true, detail: outcome.detail ?? null }
                : { kind: outcome.kind, understood: false, reason: outcome.reason, detail: outcome.detail },
            },
          },
        });
      }
    } catch (err: any) {
      log.warn('whatsapp_media_record_failed', { correlationId, messageId, error: String(err?.message ?? err) });
    }
    return outcome;
  }

  /** Send a fixed reply, recording it and its delivery like any AI reply. Never throws. */
  private async replyAndRecord(
    config: { phoneNumberId: string | null; accessToken: string | null; webhookVerifyToken: string | null },
    conversationId: string,
    to: string,
    text: string,
    metadata: Record<string, unknown>,
    correlationId: string,
  ): Promise<void> {
    const row = await prisma.message.create({
      data: { conversationId, sender: MessageSender.AI, content: text, metadata: metadata as any },
    });
    try {
      const sent = await resolveWhatsAppClient(config).sendTextMessage(to, text);
      await recordSent(row.id, sent?.messages?.[0]?.id);
    } catch (err: any) {
      await recordSendFailure(row.id, err);
      log.error('whatsapp_fixed_reply_failed', err, { correlationId, conversationId });
    }
  }

  /**
   * A citizen rang the agency from inside WhatsApp.
   *
   * ── Why this exists at all ──────────────────────────────────────────────
   *
   * WhatsApp calling is a real capability of a business line and it is switched
   * on from this platform (Settings → WhatsApp, `setWhatsAppCalling`). What was
   * missing was the other half: Meta delivers call activity on the `calls`
   * webhook field, this handler only ever read `messages` and `statuses`, and a
   * `calls` delivery therefore fell into the "no message in payload" branch and
   * was dropped at debug level. A citizen tried to reach the agency, nothing
   * answered, and nothing anywhere recorded that it had happened.
   *
   * ── What this does NOT do ───────────────────────────────────────────────
   *
   * It does not answer the call, and it must not read as though it does.
   * Answering one means terminating WebRTC media — an SDP exchange over
   * `connect` / `pre_accept` / `accept` — which exists nowhere in this
   * codebase. So the honest outcome for an inbound WhatsApp call is that it
   * went unanswered, and the useful thing left to do is to record it where
   * staff will see it and to tell the citizen what to do instead.
   *
   * Three properties are deliberate:
   *
   *  - **The AI is NOT handed off.** Setting `isHumanHandoffActive` would stop
   *    the orchestrator answering this citizen's next WhatsApp message, so a
   *    missed call at an agency with nobody at the console would cost them the
   *    one channel that does work. The call lands in the thread and bumps it to
   *    the top of the console instead.
   *  - **The reply is attempted and its real outcome recorded.** Meta only
   *    accepts free-form text inside the 24-hour service window; outside it a
   *    business-initiated message needs an approved template, and this platform
   *    has no path to configure one (see `missedCallTemplateName`, which is
   *    settable only in the database). Rather than guess which side of the
   *    window a call falls on, the send is attempted and a refusal is written
   *    into the thread in Meta's own words — so staff reading it know whether
   *    the citizen was actually told anything.
   *  - **Redelivery and the two-event sequence are the same case.** One call
   *    produces a `connect` and then a `terminate` with the same id, and Meta
   *    retries both. The call log upsert absorbs that (and lets `terminate`
   *    refine the status from Meta's own report), while the deterministic
   *    `externalId` on the thread note is what makes the citizen receive one
   *    explanation rather than one per event.
   */
  private async processCallEvent(change: any, call: any, correlationId: string): Promise<void> {
    const phoneNumberId: string | undefined = change?.metadata?.phone_number_id;
    const callId: string | undefined = typeof call?.id === 'string' ? call.id : undefined;
    const event = String(call?.event ?? '').toLowerCase();

    if (!callId || !phoneNumberId) {
      // Nothing to key a record on, and no tenant to key it to. Log what did
      // arrive rather than a bare failure: the field names are the only thing
      // that identifies which Meta payload shape this was.
      log.warn('whatsapp_call_unusable_payload', {
        correlationId,
        hasCallId: Boolean(callId),
        hasPhoneNumberId: Boolean(phoneNumberId),
        callKeys: Object.keys(call ?? {}).join(','),
      });
      return;
    }

    // Same tenant rule as an inbound message: phoneNumberId is the only tenant
    // identifier Meta sends, it must match exactly, and there is deliberately
    // no "fall back to any active config" branch — that files one agency's
    // caller under another agency's CRM.
    // ...and that comment guarded one half of it. `findFirst` on a column
    // that is deliberately not unique does the very thing it warns about as
    // soon as TWO agencies hold the same phoneNumberId — which happens when a
    // number moves between agencies and the old row stays, or when a test
    // number is added to a second agency.
    //
    // So this takes two rows in a FIXED order and records the call against the
    // first, logging the contest at error level. It does not refuse. A refusal
    // here loses the only record that a citizen phoned the State at all: the
    // call still happened, Meta still rang, and nothing on this platform would
    // ever show it. A `CallLog` filed under the wrong agency is wrong and
    // fixable; a call that left no trace is neither visible nor recoverable.
    // The ordering matches the inbound message path, so a citizen who calls
    // and then messages reaches the same agency.
    const claimants = await prisma.whatsAppConfig.findMany({
      where: { phoneNumberId, isActive: true },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
      take: 2,
    });
    if (claimants.length > 1) {
      log.error(
        'whatsapp_call_ambiguous_phone_number_id',
        new Error('More than one agency claims this phoneNumberId'),
        {
          correlationId,
          phoneNumberId,
          event,
          organizationIds: claimants.map((c) => c.organizationId),
          recordingAgainst: claimants[0]?.organizationId,
          hint:
            'Two agencies hold this line, so the call is being recorded against the first of ' +
            'them. Remove the line from the agency that should not have it at ' +
            'Settings → WhatsApp.',
        }
      );
    }
    const config = withWhatsAppCredentials(claimants[0] ?? null);
    if (!config) {
      log.warn('whatsapp_call_no_config_found', {
        correlationId,
        phoneNumberId,
        event,
        hint: 'Add this phoneNumberId under Settings → WhatsApp Integration for the owning organization.',
      });
      return;
    }
    const organizationId = config.organizationId;

    const businessInitiated = String(call?.direction ?? '').toUpperCase() === 'BUSINESS_INITIATED';
    const citizenNumber = String((businessInitiated ? call?.to : call?.from) ?? '').trim();
    const agencyNumber =
      String((businessInitiated ? call?.from : call?.to) ?? '').trim() ||
      String(change?.metadata?.display_phone_number ?? '').trim();

    if (!citizenNumber) {
      log.warn('whatsapp_call_no_citizen_number', { correlationId, organizationId, callId, event });
      return;
    }

    // Meta sends a wa_id — E.164 with no leading plus — and the platform stores
    // the canonical form everywhere else. Unnormalised, this call log would
    // carry `2348012345678` for a citizen whose contact, bookings and tickets
    // all say `+2348012345678`, so the one screen an officer checks after a
    // missed call would show a number that matches nothing they can search for.
    // The wire keeps Meta's form: WhatsApp identifies users without the plus.
    const citizenCanonical = normalizePhoneNumber(citizenNumber);
    const agencyCanonical = agencyNumber ? normalizePhoneNumber(agencyNumber) : '';
    const citizenWaId = citizenNumber.replace(/^\+/, '');

    // Meta reports the outcome on `terminate`; a `connect` we never answered is
    // already known to be unanswered, so it is recorded as such rather than
    // left RINGING forever by a `terminate` that may not arrive. Where Meta
    // does state a status it wins — it is the authority on what happened on its
    // own network, and our assumption is the thing that could be wrong.
    const terminated = event === 'terminate';
    const reportedStatus = String(call?.status ?? '').trim().toUpperCase();

    // ── The call is over: let go of its media ────────────────────────────
    //
    // An answered call holds a Deepgram WebSocket, two Opus codecs and a peer
    // connection. Nothing released them, because nothing held them — so a
    // service answering calls all day accumulated one socket and two codecs
    // per call until it was restarted.
    //
    // Before anything else in this branch, because every path below it can
    // return: writing the CallLog must not be what decides whether the
    // resources are freed.
    if (terminated) {
      await this.callAnswer.release(callId, `Meta reported ${reportedStatus || 'terminate'}`);
    }

    // ── Try to ANSWER it, when that is switched on and possible ───────────
    //
    // Off by default, and `WhatsAppCallAnswerService` refuses to enable itself
    // without a TURN relay — an answered call with no media route consumes the
    // citizen's call and suppresses the message fallback below, which is worse
    // than not answering. `blocked` distinguishes "switched off" from "tried
    // and failed" so the thread note can say which.
    //
    // Only an inbound `connect` is answerable: a `terminate` is already over,
    // and an outbound call is one we placed.
    const answerable = !terminated && event === 'connect' && !businessInitiated;
    const answer = answerable
      ? await this.callAnswer.answer(
          {
            callId,
            phoneNumberId,
            sdp: String(call?.session?.sdp ?? ''),
            organizationId,
            citizenNumber: citizenCanonical,
          },
          config.accessToken ?? '',
          correlationId
        )
      : null;

    const status: 'COMPLETED' | 'FAILED' | 'IN_PROGRESS' | 'NO_ANSWER' =
      terminated && reportedStatus === 'COMPLETED'
        ? 'COMPLETED'
        : terminated && reportedStatus === 'FAILED'
          ? 'FAILED'
          : answer?.answered
            ? // Meta accepted the answer, so the call IS connected at the
              // carrier. Whether the caller can hear anything depends on the
              // media bridge, which no real call has proven — the summary says
              // so rather than the status overclaiming.
              'IN_PROGRESS'
            : 'NO_ANSWER';

    const startedAt = unixSecondsToDate(call?.start_time) ?? unixSecondsToDate(call?.timestamp) ?? new Date();
    const endedAt = terminated ? (unixSecondsToDate(call?.end_time) ?? new Date()) : null;
    const rawDuration = Number(call?.duration);
    const durationSeconds = Number.isFinite(rawDuration) && rawDuration > 0 ? Math.floor(rawDuration) : 0;

    const summary =
      status === 'COMPLETED'
        ? `WhatsApp call that Meta reports as COMPLETED${durationSeconds ? ` after ${durationSeconds}s` : ''}.`
        : status === 'IN_PROGRESS'
          ? 'Inbound WhatsApp call ANSWERED — Meta accepted the SDP answer. Whether the caller heard anything ' +
            'depends on the media bridge, which no real call has yet proven.'
          : `${businessInitiated ? 'Outbound' : 'Inbound'} WhatsApp call, NOT answered — ` +
            `${answer && !answer.answered && !answer.blocked ? `answering was attempted and failed: ${answer.reason} ` : 'answering this platform is not configured for. '}` +
            `The \`${event || 'call'}\` event was recorded and the call left ` +
            `unanswered.${reportedStatus ? ` Meta reported ${reportedStatus}.` : ''}`;

    const contact = await ensureContactForPhone(
      prisma,
      organizationId,
      citizenNumber,
      change?.contacts?.[0]?.profile?.name
    );

    // The call log first, and keyed on Meta's own call id: it is the record that
    // matters, so it is written before anything that can fail on a provider
    // round trip. `telephonyConfigId` stays null because no carrier was
    // involved — that is the whole point of a WhatsApp call.
    const identity = {
      contactId: contact?.id ?? null,
      fromNumber: businessInitiated ? agencyCanonical || citizenCanonical : citizenCanonical,
      toNumber: businessInitiated ? citizenCanonical : agencyCanonical || citizenCanonical,
      direction: businessInitiated ? ('OUTBOUND' as const) : ('INBOUND' as const),
    };
    const outcome = { status, durationSeconds, summary, startedAt, endedAt };

    // The record is attempted FIRST and is allowed to FAIL.
    //
    // Writing it first is deliberate: it is the durable record, so it goes in
    // before anything that depends on a provider round trip. But awaiting it
    // bare meant any failure here aborted `processCallEvent` entirely, and
    // everything below — the thread note and the message telling the citizen
    // why their call was not answered — never ran.
    //
    // That is not hypothetical. `provider: 'WHATSAPP_CLOUD'` is an enum value
    // added in 4c3bbcf and deployed ahead of the database having it; with the
    // value absent PostgreSQL rejects this upsert, and a citizen who phoned the
    // agency got complete silence from the very commit written to stop that.
    // The enum gap is closed in two other places now (a preDeployCommand and a
    // boot check), but the ORDERING was the reason one failed write cost the
    // citizen their reply, and that is worth fixing on its own: any future
    // failure here — a pool timeout, a constraint, a replica hiccup — would
    // have done the same.
    //
    // So: log it at error level with the reason, and carry on to the reply. A
    // missing CallLog row is a lost record, which is bad. A citizen who asked
    // for help and heard nothing back is worse, and it is the one thing this
    // handler exists to prevent.
    let recorded = true;
    try {
      await prisma.callLog.upsert({
      where: { callSid: callId },
      create: { callSid: callId, organizationId, provider: 'WHATSAPP_CLOUD', ...identity, ...outcome },
      // ONLY a `terminate` may write the outcome.
      //
      // One call produces two events with the same id and Meta retries both, so
      // they can arrive out of order. With the outcome written on every event, a
      // `connect` redelivered after the `terminate` put the row back to
      // NO_ANSWER with a null `endedAt` — the call history would show a call
      // still ringing, long after Meta had said how it ended. The identity
      // fields are safe to rewrite either way, and `contactId` deliberately is:
      // a retry after a failed first contact write is what finally links the
      // caller, exactly as on the carrier path.
      //
      // `organizationId` is never updated. Nothing should be able to move a
      // call log between agencies, whatever arrives carrying an id we hold.
      update: terminated ? { ...identity, ...outcome } : identity,
      });
    } catch (err: any) {
      recorded = false;
      log.error('whatsapp_call_log_write_failed', err as Error, {
        correlationId,
        organizationId,
        callId,
        event,
        note:
          'The call is NOT recorded. Continuing so the citizen still receives a reply — ' +
          'a lost record is recoverable, a citizen who heard nothing is not.',
      });
    }

    log.info('whatsapp_call_recorded', {
      recorded,
      correlationId,
      organizationId,
      callId,
      event,
      status,
      direction: identity.direction,
      citizenNumber: citizenCanonical.slice(-4),
      matchedContact: Boolean(contact),
    });

    this.webhookDispatcher
      .dispatch(organizationId, 'call.ended', {
        callSid: callId,
        channel: 'WHATSAPP',
        status,
        direction: identity.direction,
        durationSeconds,
        contactPhone: citizenCanonical,
        answered: false,
      })
      .catch((err) => log.error('webhook_dispatch_failed', err, { correlationId }));

    this.workflows.emitAsync(organizationId, 'CALL_ENDED', {
      callSid: callId,
      channel: 'WHATSAPP',
      status,
      direction: identity.direction,
      durationSeconds,
      fromNumber: identity.fromNumber,
      contactId: contact?.id ?? undefined,
      contact: { phoneNumber: citizenCanonical },
    });

    // A withheld or unusable number has no citizen to put in a thread or to
    // write back to. The call log above is still the honest record of it.
    if (!contact) return;

    const conversation = await this.upsertConversation(organizationId, contact.id, correlationId);

    const note =
      status === 'COMPLETED'
        ? `Citizen called on WhatsApp. Meta reports the call as completed${durationSeconds ? ` after ${durationSeconds}s` : ''}.`
        : status === 'IN_PROGRESS'
          ? 'Citizen called on WhatsApp and the call was ANSWERED. Audio depends on the media bridge, which no real ' +
            'call has proven — if they report hearing nothing, that is where to look.'
          : 'Citizen tried to call on WhatsApp and was not answered' +
            `${answer && !answer.answered && !answer.blocked ? ` (answering failed: ${answer.reason})` : ' — this platform is not configured to answer WhatsApp calls'}.`;

    // CLAIM, then send. The unique externalId is what makes this idempotent
    // across Meta's redelivery and across the connect/terminate pair, and it
    // has to be the claim rather than a check: two deliveries can be in flight
    // at once and both would pass a check-then-write.
    let claimed: { id: string };
    try {
      claimed = await prisma.message.create({
        data: {
          conversationId: conversation.id,
          sender: MessageSender.SYSTEM,
          content: note,
          externalId: `${callId}:whatsapp-call`,
          metadata: { whatsappCallId: callId, callEvent: event, status, answered: false },
        },
      });
    } catch (err: any) {
      if (err?.code === 'P2002') {
        log.info('whatsapp_call_duplicate_delivery_ignored', {
          correlationId,
          organizationId,
          callId,
          event,
          note: 'This call was already noted in the thread; not writing to the citizen twice.',
        });
        return;
      }
      throw err;
    }

    await prisma.conversation
      .update({ where: { id: conversation.id }, data: { lastMessageAt: new Date() } })
      .catch(() => {});

    // Nothing is promised that this platform cannot do. No phone number is
    // offered either: `voice-readiness` exists precisely because an agency's
    // carrier line can be misconfigured in four ways that all answer and go
    // nowhere, and sending a citizen to a number this handler has not verified
    // would be inventing a route out. The AI is still answering this thread,
    // which is the one thing known to work.
    const replyText =
      'Sorry — we could not take your WhatsApp call. This service cannot answer WhatsApp calls yet. ' +
      'Please send your question here as a message and we will help you.';

    // A completed call needs no apology, and an ANSWERED one must not get a
    // message saying we could not take it — the citizen is on the line.
    if (status === 'COMPLETED' || status === 'IN_PROGRESS') return;

    try {
      const client = resolveWhatsAppClient(config);
      await client.sendTextMessage(citizenWaId, replyText);
      // Written only once the send has actually succeeded, so the thread never
      // shows the citizen an explanation they did not receive.
      await prisma.message
        .create({
          data: {
            conversationId: conversation.id,
            sender: MessageSender.AI,
            content: replyText,
            externalId: `${callId}:whatsapp-call-reply`,
            metadata: { whatsappCallId: callId, reason: 'unanswered_whatsapp_call' },
          },
        })
        .catch(() => {});
      log.info('whatsapp_call_reply_sent', {
        correlationId,
        organizationId,
        callId,
        conversationId: conversation.id,
      });
    } catch (sendErr: any) {
      const reason = String(sendErr?.message ?? 'unknown error').slice(0, 300);
      // Staff must be able to tell "handled" from "nobody has contacted this
      // person". Outside Meta's 24-hour service window this is the expected
      // outcome, and the refusal is recorded in Meta's words rather than
      // paraphrased into something that reads like a platform fault.
      await prisma.message
        .update({
          where: { id: claimed.id },
          data: {
            content:
              `${note} The explanation could NOT be delivered (${reason}), so this citizen has not been ` +
              'contacted. Meta only accepts a free-form message inside the 24-hour service window; outside ' +
              'it an approved template is required.',
          },
        })
        .catch(() => {});
      log.warn('whatsapp_call_reply_failed', {
        correlationId,
        organizationId,
        callId,
        error: reason,
      });
    }
  }

  /**
   * Upsert a Contact record, handling concurrent creation race conditions.
   *
   * The @@unique([organizationId, phoneNumber]) constraint in schema.prisma
   * means the second concurrent INSERT will throw a Prisma P2002 unique violation.
   * We catch that and fall back to a findFirst — this is the correct pattern
   * for "find-or-create" without advisory locks.
   */
  /**
   * Downloads an inbound WhatsApp image and, if the contact has a pending selfie
   * request, stores it against that request.
   *
   * Returns true when the photo was consumed as a selfie (accepted OR rejected) —
   * either way the customer gets a specific reply and the AI stays out of it.
   * Returns false when there was no pending request, so the image is just an image.
   */
  private async handleSelfieImage(
    organizationId: string,
    contactId: string,
    config: { phoneNumberId: string | null; accessToken: string | null; webhookVerifyToken: string | null },
    mediaId: string,
    fromNumber: string,
    conversationId: string,
    correlationId: string
  ): Promise<boolean> {
    try {
      const client = resolveWhatsAppClient(config);
      const media = await client.downloadMedia(mediaId);
      if (!media) {
        log.warn('whatsapp_selfie_download_failed', { correlationId, organizationId, mediaId });
        return false;
      }

      const result = await this.onboarding.attachWhatsAppSelfie(organizationId, contactId, media.bytes);
      if (!result.requestId) return false; // nothing was pending — ordinary attachment

      const reply = result.accepted
        ? 'Thank you — we have received your photo and your onboarding is complete on our side.'
        : `${result.reason} Please send another photo when you can.`;

      await client.sendTextMessage(fromNumber, reply);
      await prisma.message.create({
        data: { conversationId, sender: MessageSender.SYSTEM, content: reply },
      }).catch(() => {});

      log.info('whatsapp_selfie_handled', {
        correlationId, organizationId, contactId,
        requestId: result.requestId, accepted: result.accepted,
      });
      return true;
    } catch (err: any) {
      // A selfie problem must never swallow the message. Fall through to the normal
      // pipeline so the customer still gets a response.
      log.error('whatsapp_selfie_handling_failed', err as Error, { correlationId, organizationId, contactId });
      return false;
    }
  }

  /**
   * The citizen's record for this WhatsApp number.
   *
   * The shared helper rather than a fifth copy of find-or-create. The copy
   * that was here wrote a placeholder of its own — `WhatsApp Contact (···1234)`
   * — which the voice agent then read aloud as the caller's name on their next
   * phone call, because nothing ever replaced a placeholder with a real name.
   *
   * `profileName` is what the citizen has set as their own WhatsApp name. It is
   * self-asserted, so it is only ever used to replace one of OUR placeholders,
   * never a name an officer recorded.
   */
  private async upsertContact(
    organizationId: string,
    phoneNumber: string,
    correlationId: string,
    profileName?: string
  ) {
    const contact = await ensureContactForPhone(prisma, organizationId, phoneNumber, profileName);
    if (!contact) {
      // Meta always sends a real wa_id, so this is a malformed payload rather
      // than a withheld number. Nothing is written against a shared row.
      log.warn('whatsapp_unusable_sender', { correlationId });
      throw new Error(`WhatsApp payload carried no usable sender (${phoneNumber || 'empty'})`);
    }
    return contact;
  }

  /**
   * Upsert a Conversation record for the given contact + channel.
   * Same race-safe pattern as upsertContact.
   */
  private async upsertConversation(organizationId: string, contactId: string, correlationId: string) {
    try {
      const existing = await prisma.conversation.findFirst({
        where: { organizationId, contactId, channel: ChannelType.WHATSAPP },
      });
      if (existing) return existing;

      return await prisma.conversation.create({
        data: { organizationId, contactId, channel: ChannelType.WHATSAPP },
      });
    } catch (err: any) {
      if (err.code === 'P2002') {
        log.debug('conversation_race_condition_resolved', { correlationId, contactId });
        const conv = await prisma.conversation.findFirst({
          where: { organizationId, contactId, channel: ChannelType.WHATSAPP },
        });
        if (conv) return conv;
      }
      throw err;
    }
  }

  /**
   * Sends a human agent's reply out over WhatsApp.
   *
   * `organizationId` is required and enforced. The lookup used to be a bare
   * `findUnique({ where: { id: conversationId } })`, so any authenticated user of any
   * tenant could post into another tenant's conversation just by knowing (or guessing)
   * its id — the message would be delivered to that tenant's customer over that
   * tenant's WhatsApp number, and stored in their transcript.
   */
  async sendAgentMessage(
    conversationId: string,
    content: string,
    agentUserId: string,
    organizationId: string
  ) {
    const conversation = await prisma.conversation.findFirst({
      where: { id: conversationId, organizationId },
      include: {
        contact: true,
        organization: { include: { whatsAppConfigs: { where: { isActive: true }, take: 1 } } },
      },
    });

    if (!conversation) throw new NotFoundException(`Conversation not found: ${conversationId}`);

    // Resolve client first — throws early if credentials missing before writing to DB.
    //
    // DECRYPTED, via withWhatsAppCredentials. This read used the raw row, so an
    // officer replying from the console handed Meta a `v1.…` ciphertext as the
    // access token. That does not fail loudly: Meta rejects it as a bad
    // credential, and the operator goes looking for a fault in their Meta app
    // for a message the platform never encrypted its way out of.
    const config = withWhatsAppCredentials(conversation.organization.whatsAppConfigs[0] as any);
    const client = resolveWhatsAppClient(config ?? {});

    // Attempt sending via Meta WhatsApp Cloud API
    const sent = await client.sendTextMessage(conversation.contact.phoneNumber, content);
    const wamid: string | undefined = sent?.messages?.[0]?.id;

    // Save to DB only after Meta accepted it — with Meta's id, so the
    // delivered/read/failed receipts that follow land on this row.
    const msg = await prisma.message.create({
      data: {
        conversationId,
        sender: MessageSender.HUMAN_AGENT,
        content,
        ...(wamid ? { externalId: wamid } : {}),
        metadata: { sentByAgentId: agentUserId, delivery: { status: 'sent', at: new Date().toISOString() } },
      },
    });

    const wasHandedOff = conversation.isHumanHandoffActive;

    await prisma.conversation.update({
      where: { id: conversationId },
      data: { lastMessageAt: new Date(), isHumanHandoffActive: true, assignedUserId: agentUserId },
    });

    // An officer replying IS a takeover, and this write sets the flag whether or
    // not it was already set. Only the transition is the event: otherwise their
    // fourth message to a thread they already hold delivers a fourth webhook,
    // which is what teaches a receiver to ignore the one that mattered.
    if (!wasHandedOff) {
      this.webhookDispatcher
        .handoverRequested(conversation.organizationId, conversationId, 'OFFICER')
        .catch(() => {});
    }

    return msg;
  }

  // ─── Template Management ──────────────────────────────────────────────────
  async getTemplates(organizationId: string) {
    return prisma.whatsAppTemplate.findMany({
      where: { organizationId },
      orderBy: { createdAt: 'desc' },
    });
  }

  async createTemplate(organizationId: string, data: {
    name: string;
    language?: string;
    category?: string;
    headerType?: string;
    headerContent?: string;
    bodyText: string;
    footerText?: string;
    buttons?: any;
  }) {
    return prisma.whatsAppTemplate.create({
      data: {
        organizationId,
        name: data.name.toLowerCase().trim().replace(/\s+/g, '_'),
        language: data.language || 'en_US',
        category: data.category || 'MARKETING',
        headerType: data.headerType,
        headerContent: data.headerContent,
        bodyText: data.bodyText,
        footerText: data.footerText,
        buttons: data.buttons ? data.buttons : undefined,
        // PENDING_SUBMISSION, not APPROVED.
        //
        // Creating a row here does not register anything with Meta. Only templates
        // Meta has reviewed and approved can be used in a broadcast, so marking a
        // freshly-typed local row 'APPROVED' told operators a template was ready to
        // send when every send using it would be rejected with error 132001
        // ("template name does not exist"). Submit it in WhatsApp Manager, then set
        // metaTemplateId and status here.
        status: 'PENDING_SUBMISSION',
      },
    });
  }

  async deleteTemplate(organizationId: string, id: string) {
    const template = await prisma.whatsAppTemplate.findFirst({
      where: { id, organizationId },
    });
    if (!template) throw new NotFoundException('Template not found');
    return prisma.whatsAppTemplate.delete({ where: { id } });
  }

  // ─── Broadcast Campaigns ──────────────────────────────────────────────────
  async getBroadcasts(organizationId: string) {
    return prisma.broadcastCampaign.findMany({
      where: { organizationId },
      include: { template: true },
      orderBy: { createdAt: 'desc' },
      take: 50,
    });
  }

  /**
   * How many citizens one campaign may reach in a single request.
   *
   * The send is a loop of Meta calls inside the HTTP request, so a very large
   * audience would outlive the connection: the officer would see a timeout
   * while messages kept going out, which is the worst of both answers. The
   * limit is REFUSED rather than silently truncated — truncating is the bug
   * this whole path was carrying.
   */
  private static readonly MAX_BROADCAST_RECIPIENTS = Number(
    process.env.BROADCAST_MAX_RECIPIENTS ?? 1000
  );

  /**
   * Every citizen of this agency who has a number we can message.
   *
   * Read in batches, from the database, scoped to the agency — never from a
   * list the browser supplied. Duplicates are collapsed on the canonical form,
   * so a citizen stored twice under two shapes is messaged once.
   */
  private async allContactNumbers(organizationId: string): Promise<string[]> {
    const seen = new Set<string>();
    const BATCH = 1000;
    let cursor: string | undefined;

    for (;;) {
      const page = await prisma.contact.findMany({
        where: { organizationId, phoneNumber: { not: '' } },
        select: { id: true, phoneNumber: true },
        orderBy: { id: 'asc' },
        take: BATCH,
        ...(cursor ? { skip: 1, cursor: { id: cursor } } : {}),
      });
      if (page.length === 0) break;
      for (const c of page) {
        if (c.phoneNumber) seen.add(normalizePhoneNumber(c.phoneNumber));
      }
      if (page.length < BATCH) break;
      cursor = page[page.length - 1].id;
    }

    return [...seen];
  }

  async sendBroadcast(organizationId: string, data: {
    name: string;
    templateId: string;
    recipients?: string[];
    audience?: 'ALL_CONTACTS';
    variables?: Record<string, string>;
  }) {
    const template = await prisma.whatsAppTemplate.findFirst({
      where: { id: data.templateId, organizationId },
    });

    if (!template) throw new NotFoundException('WhatsApp template not found');

    // Resolve WHO before anything is written, so the campaign row records the
    // audience that was actually addressed.
    const recipients =
      data.audience === 'ALL_CONTACTS'
        ? await this.allContactNumbers(organizationId)
        : (data.recipients ?? []);

    if (recipients.length === 0) {
      throw new BadRequestException(
        data.audience === 'ALL_CONTACTS'
          ? 'This agency has no citizen records with a phone number, so there is nobody to broadcast to.'
          : 'At least one recipient phone number is required.'
      );
    }

    const limit = WhatsappService.MAX_BROADCAST_RECIPIENTS;
    if (recipients.length > limit) {
      throw new BadRequestException(
        `That audience is ${recipients.length} citizens and this platform sends at most ${limit} ` +
        `in one campaign, so NOTHING has been sent. Split it into smaller campaigns, or raise ` +
        `BROADCAST_MAX_RECIPIENTS if this deployment's WhatsApp number can take the volume.`
      );
    }

    if (template.status !== 'APPROVED') {
      throw new BadRequestException(
        `Template "${template.name}" has not been approved by Meta yet (status: ${template.status}). ` +
        'Submit it in WhatsApp Manager and mark it approved before broadcasting.'
      );
    }

    const config = withWhatsAppCredentials(
      await prisma.whatsAppConfig.findFirst({
        where: { organizationId, isActive: true },
      })
    );

    const campaign = await prisma.broadcastCampaign.create({
      data: {
        organizationId,
        templateId: data.templateId,
        name: data.name,
        recipients,
        totalCount: recipients.length,
        status: 'SENDING',
        variables: data.variables ? (data.variables as any) : undefined,
        sentAt: new Date(),
      },
    });

    let sentCount = 0;
    let failedCount = 0;
    const errors: string[] = [];

    // If WhatsApp is not configured, the campaign is FAILED — not "sent".
    // This branch used to do `sentCount = data.recipients.length`, reporting a
    // fully-delivered campaign to an audience that received nothing at all.
    if (!config?.phoneNumberId || !config?.accessToken) {
      await prisma.broadcastCampaign.update({
        where: { id: campaign.id },
        data: { sentCount: 0, failedCount: recipients.length, status: 'FAILED' },
      });
      throw new BadRequestException(
        'WhatsApp is not connected for this organization, so no messages were sent. ' +
        'Configure your Meta credentials under Settings → WhatsApp Integration.'
      );
    }

    const client = resolveWhatsAppClient(config);

    for (const phone of recipients) {
      try {
        const components: any[] = [];
        if (data.variables && Object.keys(data.variables).length > 0) {
          components.push({
            type: 'body',
            parameters: Object.values(data.variables).map(v => ({ type: 'text', text: v })),
          });
        }

        await client.sendTemplateMessage(phone, template.name, template.language, components);
        sentCount++;
      } catch (err) {
        failedCount++;
        const message = (err as Error).message;
        if (errors.length < 5) errors.push(message.slice(0, 200));
        log.warn('broadcast_recipient_failed', { phone: phone.slice(-4), error: message });
      }
    }

    const campaignResult = await prisma.broadcastCampaign.update({
      where: { id: campaign.id },
      data: {
        sentCount,
        failedCount,
        status: sentCount === 0 ? 'FAILED' : failedCount > 0 ? 'PARTIAL' : 'COMPLETED',
      },
      include: { template: true },
    });

    // Surface why delivery failed instead of returning a green campaign row.
    return { ...campaignResult, errors };
  }
}
