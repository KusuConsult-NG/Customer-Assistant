/**
 * Whether the link for adding a photograph can reach this number after a call:
 * the agency's approved WhatsApp template, or SMS, which here only goes to
 * numbers outside Nigeria. A caller is not told to expect a message that
 * nothing can send.
 */
export function canSendPhotoLink(phone: string | null | undefined, env: NodeJS.ProcessEnv = process.env): boolean {
  if (!phone) return false;
  if (env.ELEVENLABS_API_KEY && env.ELEVENLABS_AGENT_ID && env.ELEVENLABS_WHATSAPP_PHONE_NUMBER_ID && env.ELEVENLABS_WHATSAPP_TEMPLATE_NAME) return true;
  const nigerian = /^(\+?234|0)/.test(phone.trim());
  return !nigerian && !!(env.TWILIO_ACCOUNT_SID && env.TWILIO_AUTH_TOKEN && env.TWILIO_PHONE_NUMBER);
}
