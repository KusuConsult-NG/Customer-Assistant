/**
 * How noisy the recorded calls are, and what the noise did to them. Reads only:
 * nothing is written, no provider is called, and only call ids and numbers are
 * printed.
 *
 *   node apps/api/dist/voice-local/noise-report.js [agency-slug] [--calls 200]
 *
 * For each call: the background level, how much of it passes for the caller's
 * voice with the fixed limits and with ones raised above the background
 * (noise.ts), and the seconds of sound loud enough to interrupt while the
 * agent was talking. Then whether noisy calls were flagged by the per-call
 * quality check (call-quality.ts) more often than quiet ones.
 */
import { CALL_RECORDING_BUCKET, downloadObject } from '../common/object-storage';
import { isErasedCall, localRecordingFrom } from '../common/call-recording';
import { BARGE_IN_RMS, CALLER_VOICE_RMS, NoiseFloor } from './noise';
import { rms } from './pcm';
import { recordingChannel } from './replay';

const FRAME = 320;
/** A frame of the agent's side louder than this is the agent talking. */
const AGENT_RMS = 200;

export interface CallNoise {
  secs: number;
  /** The background through the call (median RMS). */
  background: number;
  /** The background alone is within reach of the fixed voice limit for at least half the call. */
  noisy: boolean;
  /** Share of the caller's side taken for a voice (%). */
  voicePct: { fixed: number; adaptive: number };
  /** Seconds of caller-side sound loud enough to interrupt, while the agent talked. */
  overAgentSecs: { fixed: number; adaptive: number };
}

export function measureCall(caller: Buffer, agent: Buffer): CallNoise {
  const floor = new NoiseFloor();
  const floors: number[] = [];
  const n = Math.floor(caller.length / FRAME);
  const voice = { fixed: 0, adaptive: 0 };
  const over = { fixed: 0, adaptive: 0 };
  for (let i = 0; i < n; i++) {
    const level = rms(caller.subarray(i * FRAME, (i + 1) * FRAME));
    floor.add(level);
    floors.push(floor.level);
    const limits = floor.limits();
    if (level > CALLER_VOICE_RMS) voice.fixed++;
    if (level > limits.voice) voice.adaptive++;
    if (level <= BARGE_IN_RMS || rms(agent.subarray(i * FRAME, (i + 1) * FRAME)) <= AGENT_RMS) continue;
    over.fixed++;
    if (level > limits.loud) over.adaptive++;
  }
  floors.sort((a, b) => a - b);
  const background = Math.round(floors[Math.floor(floors.length / 2)] ?? 0);
  const pct = (x: number) => (n ? Math.round((x / n) * 100) : 0);
  const secs = (x: number) => Math.round((x * 20) / 100) / 10;
  return {
    secs: Math.round((n * 20) / 1000),
    background,
    noisy: background * 2 > CALLER_VOICE_RMS,
    voicePct: { fixed: pct(voice.fixed), adaptive: pct(voice.adaptive) },
    overAgentSecs: { fixed: secs(over.fixed), adaptive: secs(over.adaptive) },
  };
}

interface Group {
  calls: number;
  /** Calls the quality check judged. */
  checked: number;
  flagged: number;
}

/** `flagged`: what the quality check said of the call, or null when it did not judge it. */
export function summarise(calls: Array<{ m: CallNoise; flagged: boolean | null }>): { noisy: Group; quiet: Group } {
  const group = (noisy: boolean): Group => {
    const of = calls.filter((c) => c.m.noisy === noisy);
    return { calls: of.length, checked: of.filter((c) => c.flagged !== null).length, flagged: of.filter((c) => c.flagged).length };
  };
  return { noisy: group(true), quiet: group(false) };
}

async function main() {
  const args = process.argv.slice(2);
  const at = args.indexOf('--calls');
  const take = at >= 0 ? Number(args[at + 1]) : 200;
  if (!Number.isInteger(take) || take < 1 || take > 2_000) throw new Error('--calls needs a number from 1 to 2000');
  const slug = args.find((a, i) => !a.startsWith('--') && (at < 0 || i !== at + 1)) ?? process.env.LOCAL_VOICE_ORGANIZATION_SLUG?.trim();
  if (!slug) throw new Error('Usage: node apps/api/dist/voice-local/noise-report.js <agency-slug> [--calls 200]');
  const { prisma } = await import('@ace/database');
  const org = await prisma.organization.findUnique({ where: { slug }, select: { id: true } });
  if (!org) throw new Error(`No agency with slug "${slug}".`);
  const rows = await prisma.callLog.findMany({
    where: { organizationId: org.id, callSid: { startsWith: 'local-' }, recordingUrl: { not: null } },
    select: { callSid: true, recordingUrl: true, fromNumber: true, startedAt: true },
    orderBy: { startedAt: 'desc' },
    take,
  });
  const oldest = rows[rows.length - 1]?.startedAt;
  const verdicts = new Map<string, boolean>();
  if (oldest) {
    const events = await prisma.systemEvent.findMany({ where: { kind: 'call_quality', createdAt: { gte: oldest } }, select: { status: true, detail: true } });
    for (const e of events) verdicts.set(String((e.detail as any)?.callSid), e.status === 'flagged');
  }
  const measured: Array<{ callSid: string; startedAt: Date; m: CallNoise; flagged: boolean | null }> = [];
  let unread = 0;
  // One at a time: a busy line keeps the processor.
  for (const r of rows) {
    const stored = localRecordingFrom(r.recordingUrl);
    if (!stored || isErasedCall(r)) continue;
    try {
      const wav = await downloadObject(CALL_RECORDING_BUCKET, stored);
      measured.push({ callSid: r.callSid, startedAt: r.startedAt, m: measureCall(recordingChannel(wav, 0), recordingChannel(wav, 1)), flagged: verdicts.get(r.callSid) ?? null });
    } catch {
      unread++;
    }
  }
  await prisma.$disconnect();
  if (!measured.length) {
    console.log(`No recording could be measured (${rows.length} call(s) found, ${unread} unreadable).`);
    process.exit(1);
  }
  const s = summarise(measured);
  const line = (name: string, g: Group) => `${name}: ${g.calls} call(s); ${g.flagged} of the ${g.checked} checked were flagged by the quality check${g.checked ? ` (${Math.round((g.flagged / g.checked) * 100)}%)` : ''}`;
  console.log(`Measured ${measured.length} recorded call(s)${unread ? `, ${unread} could not be read` : ''}. Nothing was changed.\n`);
  console.log(line('Noisy', s.noisy));
  console.log(line('Quiet', s.quiet));
  console.log('\nNoisiest calls. "voice": share of the caller\'s side taken for a voice; "over agent": seconds of sound loud');
  console.log('enough to interrupt while the agent talked. Each is: limits now -> limits raised above the noise.\n');
  console.log('started (UTC)     background  voice         over agent       flagged  call');
  for (const x of [...measured].sort((a, b) => b.m.background - a.m.background).slice(0, 20)) {
    const { m } = x;
    console.log(
      [
        x.startedAt.toISOString().slice(0, 16).replace('T', ' ').padEnd(17),
        String(m.background).padStart(10),
        ` ${m.voicePct.fixed}% -> ${m.voicePct.adaptive}%`.padEnd(14),
        `${m.overAgentSecs.fixed}s -> ${m.overAgentSecs.adaptive}s`.padEnd(16),
        (x.flagged === null ? '-' : x.flagged ? 'yes' : 'no').padEnd(8),
        x.callSid,
      ].join(' '),
    );
  }
  process.exit(0);
}

if (require.main === module) {
  main().catch((e) => {
    console.error(e?.message ?? e);
    process.exit(1);
  });
}
