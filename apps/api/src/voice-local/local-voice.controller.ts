import { Body, Controller, ForbiddenException, Get, Header, HttpCode, Param, Post, Query } from '@nestjs/common';
import { SkipThrottle } from '@nestjs/throttler';
import { LocalVoiceService } from './local-voice.service';
import { outgoingCalls } from '../telephony/outgoing-calls';

/**
 * Called by Asterisk's CURL() on the same server, never by a browser. Plain
 * text replies because the dialplan reads them with CUT(): `ok <uuid>`,
 * `fallback <reason>`, or an outcome word. Authenticated by the shared
 * LOCAL_VOICE_SECRET that only the API and the bridge's config hold.
 *
 * A wrong secret is 403 — and the dialplan treats anything but `ok` as
 * fallback, so even a misconfigured secret costs the caller nothing: they get
 * the ElevenLabs agent, exactly as before this existed.
 */
@SkipThrottle()
@Controller('api/voice-local')
export class LocalVoiceController {
  constructor(private readonly voice: LocalVoiceService) {}

  @Post('register')
  @HttpCode(200)
  @Header('Content-Type', 'text/plain')
  async register(@Body() body: { secret?: string; from?: string; to?: string; testCall?: string }): Promise<string> {
    if (!this.voice.secretMatches(body?.secret)) throw new ForbiddenException('fallback bad-secret');
    // testCall: the deploy's own test call (post-deploy-call.ts), behind the same secret: kept nowhere.
    return this.voice.register(body?.from ?? '', body?.to ?? '', { testCall: body?.testCall === '1' });
  }

  @Get('outcome/:uuid')
  @Header('Content-Type', 'text/plain')
  outcome(@Param('uuid') uuid: string, @Query('secret') secret: string): string {
    if (!this.voice.secretMatches(secret)) throw new ForbiddenException('fallback bad-secret');
    return this.voice.outcomeOf(uuid);
  }

  /**
   * The bridge asks for an outgoing call (infra/sip-bridge/outgoing.sh, every
   * two seconds): `dial <uuid> <number>` or `none`.
   */
  @Post('outgoing/next')
  @HttpCode(200)
  @Header('Content-Type', 'text/plain')
  outgoingNext(@Body() body: { secret?: string; max?: string }): string {
    if (!this.voice.secretMatches(body?.secret)) throw new ForbiddenException('none bad-secret');
    return this.voice.nextOutgoing(Number(body?.max) || 0);
  }

  /** The outgoing call ended before it reached the voice line (no answer, engaged, refused), with Asterisk's reason. */
  @Post('outgoing/ended')
  @HttpCode(200)
  @Header('Content-Type', 'text/plain')
  async outgoingEnded(@Body() body: { secret?: string; uuid?: string; reason?: string; sip?: string }): Promise<string> {
    if (!this.voice.secretMatches(body?.secret)) throw new ForbiddenException('bad-secret');
    await outgoingCalls.ended(String(body?.uuid ?? ''), String(body?.reason ?? ''), String(body?.sip ?? ''));
    return 'ok';
  }

  /** The waiting room reports each step (joined, admitted, abandoned, timeout, full). Always `ok`. */
  @Post('queue-event')
  @HttpCode(200)
  @Header('Content-Type', 'text/plain')
  async queueEvent(@Body() body: { secret?: string; event?: string; ticket?: string; wait?: string; waiting?: string }): Promise<string> {
    if (!this.voice.secretMatches(body?.secret)) throw new ForbiddenException('bad-secret');
    return this.voice.queueEvent(body ?? {});
  }

  /**
   * A caller who could not be answered within the waiting room's limit:
   * `ok <reference>` once a callback request is in the agency's queue, or
   * `none <reason>` (withheld number, unknown dialled number) so the caller is
   * asked to call again instead of being promised a call that cannot happen.
   */
  @Post('queue-callback')
  @HttpCode(200)
  @Header('Content-Type', 'text/plain')
  async queueCallback(@Body() body: { secret?: string; from?: string; to?: string }): Promise<string> {
    if (!this.voice.secretMatches(body?.secret)) throw new ForbiddenException('none bad-secret');
    return this.voice.queueCallback(body?.from ?? '', body?.to ?? '');
  }
}
