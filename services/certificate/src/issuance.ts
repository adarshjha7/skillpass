import { randomUUID } from 'node:crypto';
import { and, eq, sql } from 'drizzle-orm';
import {
  appendEvent,
  EventTypes,
  sha256Hex,
  type Actor,
  type BatchApprovedData,
  type CertificateIssuedData,
  type CertificateSnapshot,
  type Db,
  type DbOrTx,
  type Logger,
  type Tx,
} from '@skillpass/common';
import { certificateFiles, certificates, issuanceBatches, issuanceJobs } from './schema.js';
import { candidateToken, hashCode, newCertificateNumber, verificationCode } from './ids.js';
import { renderCertificatePdf } from './pdf.js';

export const SERVICE = 'certificate';
type CertRow = typeof certificates.$inferSelect;
type JobRow = typeof issuanceJobs.$inferSelect;

export interface Settings {
  webUrl: string;
  linkSecret: string;
  codeSecret: string;
  leaseSeconds: number;
}

export const links = (s: Settings, c: { id: string; number: string }) => {
  const token = candidateToken(s.linkSecret, c.id);
  return {
    token,
    candidateLink: `${s.webUrl}/my/${c.id}?t=${token}`,
    pdfLink: `${s.webUrl}/api/certificate/candidate/certificates/${c.id}/pdf?t=${token}`,
    verifyUrl: `${s.webUrl}/v/${c.number}?c=${verificationCode(s.codeSecret, c.number)}`,
  };
};

export async function snapshot(tx: DbOrTx, c: CertRow): Promise<CertificateSnapshot> {
  const lookup = async (id: string | null) => {
    if (!id) return null;
    const [r] = await tx.select({ number: certificates.number }).from(certificates).where(eq(certificates.id, id));
    return r?.number ?? null;
  };
  return {
    id: c.id,
    number: c.number,
    status: c.status as CertificateSnapshot['status'],
    version: c.version,
    candidateId: c.candidateId,
    enrolmentNo: c.enrolmentNo,
    candidateName: c.candidateName,
    courseCode: c.courseCode,
    courseName: c.courseName,
    centreId: c.centreId,
    centreName: c.centreName,
    districtId: c.districtId,
    batchId: c.batchId,
    ruleVersion: c.ruleVersion,
    overrideReason: c.overrideReason,
    issuedAt: c.issuedAt.toISOString(),
    revokedAt: c.revokedAt?.toISOString() ?? null,
    revokeReason: c.revokeReason,
    replacedById: c.replacedById,
    replacedByNumber: await lookup(c.replacedById),
    replacesId: c.replacesId,
    replacesNumber: await lookup(c.replacesId),
    verificationCodeHash: c.verificationCodeHash,
  };
}

export async function emitCertificateEvent(
  tx: Tx,
  s: Settings,
  c: CertRow,
  type: typeof EventTypes.CertificateIssued | typeof EventTypes.CertificateRevoked | typeof EventTypes.CertificateReplaced,
  reason: string,
  actor?: Actor,
) {
  const snap = await snapshot(tx, c);
  const l = links(s, c);
  const data =
    type === EventTypes.CertificateIssued
      ? ({ certificate: snap, delivery: { phone: c.phone, candidateLink: l.candidateLink, pdfLink: l.pdfLink }, reason } as CertificateIssuedData)
      : { certificate: snap, reason };
  await appendEvent(tx, SERVICE, {
    type,
    aggregate: { type: 'certificate', id: c.id, version: c.version },
    refs: { certificateId: c.id, certificateNumber: c.number, batchId: c.batchId, courseCode: c.courseCode },
    scope: { centreId: c.centreId, districtId: c.districtId },
    actor,
    data,
  });
}

/** batch.approved -> one durable job per certifiable candidate (idempotent: duplicates hit unique keys). */
export async function planIssuance(tx: Tx, eventId: string, d: BatchApprovedData) {
  const inserted = await tx
    .insert(issuanceBatches)
    .values({ batchId: d.batchId, revision: d.revision, total: d.candidates.length, approvedEventId: eventId })
    .onConflictDoNothing()
    .returning();
  if (!inserted.length) return 0;
  if (!d.candidates.length) return 0;
  await tx
    .insert(issuanceJobs)
    .values(
      d.candidates.map((candidate) => ({
        batchId: d.batchId,
        candidateId: candidate.candidateId,
        payload: {
          candidate,
          batchId: d.batchId,
          revision: d.revision,
          centreId: d.centreId,
          centreName: d.centreName,
          districtId: d.districtId,
          course: d.course,
          ruleVersion: d.ruleVersion,
        },
      })),
    )
    .onConflictDoNothing();
  return d.candidates.length;
}

/** Lease the next pending job whose lease is free or expired. */
export async function claimJob(db: Db, workerId: string, leaseSeconds: number): Promise<JobRow | undefined> {
  const res = await db.execute(sql`
    update issuance_jobs set leased_until = now() + make_interval(secs => ${leaseSeconds}), leased_by = ${workerId},
           attempts = attempts + 1, updated_at = now()
    where id = (
      select id from issuance_jobs
      where status = 'PENDING' and (leased_until is null or leased_until < now())
      order by created_at, id
      limit 1
      for update skip locked)
    returning id`);
  const id = (res.rows[0] as { id: string } | undefined)?.id;
  if (!id) return undefined;
  const [job] = await db.select().from(issuanceJobs).where(eq(issuanceJobs.id, id));
  return job;
}

export interface Chaos {
  crashAfterJobs: number | null;
}

/**
 * Generate one certificate. The expensive part (PDF) happens outside the transaction; the commit is
 * all-or-nothing: certificate row + PDF + certificate.issued event + job DONE. If the process dies at
 * any point before commit, nothing is visible and the job is retried after its lease expires; if it
 * dies after commit, the job is DONE and will never run again. Unique indexes are the final backstop.
 */
export async function processJob(db: Db, s: Settings, job: JobRow, log: Logger, beforeCommit?: () => void) {
  const p = job.payload;
  const cand = p.candidate;

  const id = randomUUID();
  const number = newCertificateNumber();
  const code = verificationCode(s.codeSecret, number);
  const issuedAt = new Date();
  const pdf = await renderCertificatePdf({
    number,
    candidateName: cand.name,
    enrolmentNo: cand.enrolmentNo,
    courseName: p.course.name,
    centreName: p.centreName,
    issuedAt,
    verifyUrl: links(s, { id, number }).verifyUrl,
  });

  beforeCommit?.();

  await db.transaction(async (tx) => {
    const [locked] = await tx.select().from(issuanceJobs).where(eq(issuanceJobs.id, job.id)).for('update');
    if (!locked || locked.status !== 'PENDING') return; // someone else finished it

    const skip = async (reason: string) => {
      await tx.update(issuanceJobs).set({ status: 'SKIPPED', skipReason: reason, updatedAt: new Date() }).where(eq(issuanceJobs.id, job.id));
      await appendEvent(tx, SERVICE, {
        type: EventTypes.CertificateIssuanceSkipped,
        aggregate: { type: 'issuance-job', id: job.id, version: 1 },
        refs: { batchId: p.batchId, courseCode: p.course.code },
        scope: { centreId: p.centreId, districtId: p.districtId },
        data: { batchId: p.batchId, candidateId: cand.candidateId, enrolmentNo: cand.enrolmentNo, reason },
      });
      log.warn({ batchId: p.batchId, candidateId: cand.candidateId, reason }, 'issuance skipped');
    };

    // Defence in depth: never certify someone who failed the rules without a recorded override and reason.
    if (!cand.qualified && !cand.override?.reason?.trim()) return skip('NOT_QUALIFIED_WITHOUT_OVERRIDE');

    const [valid] = await tx
      .select({ id: certificates.id, number: certificates.number })
      .from(certificates)
      .where(and(eq(certificates.enrolmentNo, cand.enrolmentNo), eq(certificates.courseCode, p.course.code), eq(certificates.status, 'VALID')));
    if (valid) return skip(`ALREADY_CERTIFIED:${valid.number}`);

    const [row] = await tx
      .insert(certificates)
      .values({
        id,
        number,
        candidateId: cand.candidateId,
        enrolmentNo: cand.enrolmentNo,
        candidateName: cand.name,
        phone: cand.phone,
        courseCode: p.course.code,
        courseName: p.course.name,
        centreId: p.centreId,
        centreName: p.centreName,
        districtId: p.districtId,
        batchId: p.batchId,
        batchRevision: p.revision,
        ruleVersionId: p.ruleVersion.id,
        ruleVersion: p.ruleVersion.version,
        qualified: cand.qualified,
        overrideReason: cand.override?.reason ?? null,
        overrideBy: cand.override?.by ?? null,
        status: 'VALID',
        verificationCodeHash: hashCode(code),
        issuedAt,
      })
      .returning();
    await tx.insert(certificateFiles).values({ certificateId: id, pdf, sha256: sha256Hex(pdf) });
    await emitCertificateEvent(tx, s, row!, EventTypes.CertificateIssued, 'BATCH_APPROVED');
    await tx.update(issuanceJobs).set({ status: 'DONE', certificateId: id, lastError: null, updatedAt: new Date() }).where(eq(issuanceJobs.id, job.id));
  });

  await completeBatchIfDone(db, p.batchId);
}

/** Emit batch.certified exactly once, when the last job of the batch is finished. */
export async function completeBatchIfDone(db: Db, batchId: string) {
  await db.transaction(async (tx) => {
    const [b] = await tx.select().from(issuanceBatches).where(eq(issuanceBatches.batchId, batchId)).for('update');
    if (!b || b.status === 'COMPLETED') return;
    const counts = await tx.execute(sql`
      select count(*) filter (where status = 'PENDING')::int as pending,
             count(*) filter (where status = 'DONE')::int as done,
             count(*) filter (where status = 'SKIPPED')::int as skipped,
             count(*) filter (where status = 'FAILED')::int as failed
      from issuance_jobs where batch_id = ${batchId}`);
    const c = counts.rows[0] as { pending: number; done: number; skipped: number; failed: number };
    if (c.pending > 0) return;
    await tx.update(issuanceBatches).set({ status: 'COMPLETED', completedAt: new Date() }).where(eq(issuanceBatches.batchId, batchId));
    const [one] = await tx.select().from(issuanceJobs).where(eq(issuanceJobs.batchId, batchId)).limit(1);
    await appendEvent(tx, SERVICE, {
      type: EventTypes.BatchCertified,
      aggregate: { type: 'issuance', id: batchId, version: 1 },
      refs: { batchId },
      scope: { centreId: one?.payload.centreId, districtId: one?.payload.districtId },
      data: { batchId, revision: b.revision, issued: c.done, skipped: c.skipped, failed: c.failed },
    });
  });
}

export async function failJob(db: Db, job: JobRow, err: Error) {
  const giveUp = job.attempts >= 10;
  await db
    .update(issuanceJobs)
    .set({
      status: giveUp ? 'FAILED' : 'PENDING',
      lastError: err.message.slice(0, 1000),
      // back off before the next attempt
      leasedUntil: sql`now() + make_interval(secs => ${Math.min(300, 2 ** job.attempts)})`,
      updatedAt: new Date(),
    })
    .where(and(eq(issuanceJobs.id, job.id), eq(issuanceJobs.status, 'PENDING')));
  if (giveUp) await completeBatchIfDone(db, job.batchId);
}
