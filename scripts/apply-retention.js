#!/usr/bin/env node
/**
 * Apply each agency's retention period (PRD §18 "retention/deletion schedules").
 *
 *   node scripts/apply-retention.js            # report only: what WOULD be removed
 *   node scripts/apply-retention.js --apply    # remove it
 *
 * For every agency with `retentionDays` set, message text, call transcripts
 * (with staff's corrected copy and the summary) and call recordings older than
 * that many days are REMOVED — replaced with a marker, not deleted as rows — so
 * the record that a conversation or call happened (and every dashboard and
 * report built on it) survives, while what the citizen said does not. An agency
 * with no period set is left alone.
 *
 * Recordings made by this server are files in STORAGE_DIR, and are deleted once
 * the database has committed. Until 23 Dec 2026 only their reference was
 * cleared: the audio stayed on disk, and in every backup, with nothing left
 * pointing to it. Audio ElevenLabs holds for backup-line calls is not deleted
 * here: that is done in the ElevenLabs workspace.
 *
 * Deliberately a script, report-first, like contacts:dedupe and
 * secrets:encrypt: removing citizens' words is irreversible and should be an
 * act somebody chose to perform, with the counts in front of them, not a
 * nightly side effect nobody looked at. Schedule it once the report has been
 * read and the period agreed with the agency's data-protection officer.
 *
 * Every applied run writes an AuditLog entry per agency with the counts.
 */
const fs = require('fs');
const path = require('path');
require(path.join(__dirname, '..', 'apps', 'api', 'dist', 'config', 'load-env.js'));
const { PrismaClient, Prisma } = require('@prisma/client');
const { localRecordingFrom } = require(path.join(__dirname, '..', 'apps', 'api', 'dist', 'common', 'call-recording.js'));
const { CALL_RECORDING_BUCKET, deleteObject, localObjectSize, storageDriver, storageRoot } = require(
  path.join(__dirname, '..', 'apps', 'api', 'dist', 'common', 'object-storage.js')
);

const MARKER = '[removed under the agency’s retention policy]';
const BATCH = 1000;

const batches = (list) => Array.from({ length: Math.ceil(list.length / BATCH) }, (_, i) => list.slice(i * BATCH, (i + 1) * BATCH));

/** Whether a recording is still on this server's disk; a reference that is not a valid path counts as not. */
function onDisk(file) {
  try {
    return localObjectSize(CALL_RECORDING_BUCKET, file) !== null;
  } catch {
    return false;
  }
}

/** Why the recordings cannot be deleted from here, or null. */
function cannotReachRecordings() {
  const driver = storageDriver();
  if (driver === 'none') return 'STORAGE_DIR is not set';
  if (driver === 'local' && !fs.existsSync(path.join(storageRoot(), CALL_RECORDING_BUCKET))) return `STORAGE_DIR (${storageRoot()}) holds no ${CALL_RECORDING_BUCKET} folder`;
  return null;
}

async function main() {
  const apply = process.argv.includes('--apply');
  const prisma = new PrismaClient();
  try {
    const orgs = await prisma.organization.findMany({
      where: { retentionDays: { not: null } },
      select: { id: true, name: true, retentionDays: true },
    });
    if (!orgs.length) {
      console.log('No agency has a retention period set. Nothing to do.');
      return;
    }
    let total = 0;
    for (const org of orgs) {
      const cutoff = new Date(Date.now() - org.retentionDays * 86_400_000);
      const msgWhere = { conversation: { organizationId: org.id }, sentAt: { lt: cutoff }, NOT: { content: MARKER } };
      const callWhere = {
        organizationId: org.id,
        startedAt: { lt: cutoff },
        // A call erased at the citizen's request holds only that note.
        NOT: { fromNumber: 'erased' },
        OR: [{ transcript: { not: null } }, { transcriptCorrected: { not: null } }, { summary: { not: null } }, { recordingUrl: { not: null } }],
      };
      const [messages, oldCalls] = await Promise.all([
        prisma.message.count({ where: msgWhere }),
        prisma.callLog.findMany({ where: callWhere, select: { id: true, recordingUrl: true } }),
      ]);
      const calls = oldCalls.length;
      const recordings = oldCalls.map((c) => localRecordingFrom(c.recordingUrl)).filter(Boolean);
      const missing = storageDriver() === 'local' ? recordings.filter((f) => !onDisk(f)).length : 0;
      total += messages + calls;
      console.log(`${org.name}: keep ${org.retentionDays} days (before ${cutoff.toISOString().slice(0, 10)}) — ${messages} message(s), ${calls} call transcript/recording(s), ${recordings.length} recording file(s)${missing ? ` (${missing} not on this disk)` : ''}`);
      if (!apply || messages + calls === 0) continue;
      const blocked = recordings.length ? cannotReachRecordings() : null;
      if (blocked) {
        throw new Error(`${org.name}: nothing was removed. ${blocked}, so its recordings cannot be deleted from here. Run this where they are (on the server: inside the api container).`);
      }
      await prisma.$transaction([
        prisma.message.updateMany({ where: msgWhere, data: { content: MARKER, mediaUrl: null } }),
        // By id: exactly the calls whose files are deleted below.
        ...batches(oldCalls.map((c) => c.id)).flatMap((ids) => [
          prisma.callLog.updateMany({ where: { id: { in: ids } }, data: { transcript: null, transcriptCorrected: null, summary: null, recordingUrl: null } }),
          // The entry for a correction quotes the transcript before and after.
          prisma.auditLog.updateMany({
            where: { organizationId: org.id, action: 'call_review.transcript_corrected', targetType: 'CallLog', targetId: { in: ids } },
            data: { previousValue: Prisma.DbNull, newValue: { removed: 'retention' } },
          }),
        ]),
        prisma.auditLog.create({
          data: {
            organizationId: org.id,
            actor: 'system:retention',
            action: 'retention.applied',
            targetType: 'Organization',
            targetId: org.id,
            newValue: { retentionDays: org.retentionDays, cutoff: cutoff.toISOString(), messages, calls, recordings: recordings.length },
          },
        }),
      ]);
      // Only after the commit: a file cannot be rolled back.
      const left = [];
      for (const file of recordings) {
        try {
          await deleteObject(CALL_RECORDING_BUCKET, file);
          if (storageDriver() === 'local' && onDisk(file)) left.push(file);
        } catch {
          left.push(file);
        }
      }
      console.log(`  applied; ${recordings.length - left.length} recording file(s) gone.`);
      if (left.length) {
        // The database no longer points to them, so this is the only list.
        console.error(`  ${left.length} recording file(s) could NOT be deleted. Delete them by hand from ${path.join(storageRoot(), CALL_RECORDING_BUCKET)}:\n    ${left.join('\n    ')}`);
        process.exitCode = 1;
      }
    }
    if (!apply && total > 0) console.log('\nReport only. Re-run with --apply to remove the above.');
  } finally {
    await prisma.$disconnect();
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
