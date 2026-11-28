import { and, asc, eq, inArray, sql } from 'drizzle-orm';
import {
  appendEvent,
  conflict,
  EventTypes,
  forbidden,
  HttpError,
  notFound,
  type Actor,
  type AuthUser,
  type BatchApprovedData,
  type BatchSubmittedData,
  type CertifiableCandidate,
  type EventType,
  type Tx,
} from '@skillpass/common';
import { assignments, cases, delegations, officers, overrides, policies, votes } from './schema.js';

export const SERVICE = 'workflow';
export const ACTIVE_STAGES = ['DISTRICT', 'QUALITY', 'STATE'] as const;
export type Stage = (typeof ACTIVE_STAGES)[number] | 'APPROVED' | 'REJECTED' | 'RETURNED';
export type Decision = 'APPROVE' | 'REJECT' | 'RETURN';
type CaseRow = typeof cases.$inferSelect;

const STAGE_ROLE: Record<(typeof ACTIVE_STAGES)[number], AuthUser['role']> = {
  DISTRICT: 'DISTRICT_OFFICER',
  QUALITY: 'QUALITY',
  STATE: 'STATE',
};

export const DEFAULT_POLICY = { districtQuorum: 2, largeBatchThreshold: 50, slaSeconds: { DISTRICT: 48 * 3600, QUALITY: 24 * 3600, STATE: 24 * 3600 } };

export async function latestPolicy(tx: Tx) {
  const [p] = await tx.select().from(policies).orderBy(sql`${policies.version} desc`).limit(1);
  return p ?? { version: 0, ...DEFAULT_POLICY, createdBy: 'default', createdAt: new Date() };
}

const actorOf = (u: AuthUser, onBehalfOf?: string, delegationId?: string): Actor => ({ id: u.id, name: u.name, role: u.role, onBehalfOf, delegationId });
const addSeconds = (s: number) => new Date(Date.now() + s * 1000);

/** Increment the case version (every change gets a new version, carried on its event). */
async function bump(tx: Tx, caseId: string, patch: Partial<typeof cases.$inferInsert> = {}): Promise<CaseRow> {
  const [row] = await tx
    .update(cases)
    .set({ ...patch, version: sql`${cases.version} + 1`, updatedAt: new Date() })
    .where(eq(cases.id, caseId))
    .returning();
  return row!;
}

async function emit(tx: Tx, c: CaseRow, type: EventType, data: Record<string, unknown> = {}, actor?: Actor) {
  await appendEvent(tx, SERVICE, {
    type,
    aggregate: { type: 'case', id: c.id, version: c.version },
    refs: { batchId: c.batchId, caseId: c.id, courseCode: c.courseCode },
    scope: { centreId: c.centreId, districtId: c.districtId },
    actor,
    data: { batchId: c.batchId, caseId: c.id, caseVersion: c.version, revision: c.revision, stage: c.stage, ...data },
  });
}

/** Lock a case row for the rest of the transaction. All decisions on a case are serialised through this lock. */
async function lockCase(tx: Tx, caseId: string): Promise<CaseRow> {
  const [c] = await tx.select().from(cases).where(eq(cases.id, caseId)).for('update');
  if (!c) throw notFound('Case not found');
  return c;
}

/** Available = active district officer, not currently on leave (no running outgoing hand-over), least loaded first. */
export async function pickOfficers(tx: Tx, districtId: string, n: number, exclude: string[]): Promise<Array<{ userId: string; name: string }>> {
  if (n <= 0) return [];
  const excludeList = exclude.length ? sql`and o.user_id not in (${sql.join(exclude.map((e) => sql`${e}::uuid`), sql`, `)})` : sql``;
  const res = await tx.execute(sql`
    select o.user_id as "userId", o.name
    from officers o
    where o.district_id = ${districtId} and o.role = 'DISTRICT_OFFICER' and o.active
      ${excludeList}
      and not exists (
        select 1 from delegations d
        where d.from_officer_id = o.user_id and d.ended_at is null and d.starts_at <= now() and d.ends_at > now())
    order by (select count(*) from assignments a where a.officer_id = o.user_id and a.status = 'ACTIVE'), o.name
    limit ${n}`);
  return res.rows as Array<{ userId: string; name: string }>;
}

/** Everyone already involved in this revision of the case (holds or held an assignment, or voted). */
async function involvedOfficers(tx: Tx, c: CaseRow): Promise<string[]> {
  const a = await tx.select({ id: assignments.officerId, orig: assignments.originalOfficerId }).from(assignments).where(and(eq(assignments.caseId, c.id), eq(assignments.revision, c.revision)));
  const v = await tx.select({ id: votes.actorId }).from(votes).where(and(eq(votes.caseId, c.id), eq(votes.revision, c.revision)));
  return [...new Set([...a.flatMap((r) => [r.id, r.orig]), ...v.map((r) => r.id)])];
}

async function escalate(tx: Tx, c: CaseRow, reason: string): Promise<CaseRow> {
  const updated = await bump(tx, c.id, { escalated: true, escalationLevel: 2, escalationReason: reason });
  await emit(tx, updated, EventTypes.ReviewEscalated, { reason, deadline: c.deadline?.toISOString() ?? null });
  return updated;
}

// ---------------------------------------------------------------- start / restart review

export async function startReview(tx: Tx, d: BatchSubmittedData): Promise<void> {
  const [existing] = await tx.select().from(cases).where(eq(cases.batchId, d.batchId)).for('update');
  if (existing && existing.revision >= d.revision) return; // duplicate or stale submission event
  const policy = await latestPolicy(tx);
  const values = {
    revision: d.revision,
    title: d.title,
    centreId: d.centreId,
    centreName: d.centreName,
    districtId: d.districtId,
    courseCode: d.course.code,
    courseName: d.course.name,
    ruleVersionId: d.ruleVersion.id,
    ruleVersion: d.ruleVersion.version,
    candidateCount: d.summary.total,
    qualifiedCount: d.summary.qualified,
    candidates: d.candidates,
    stage: 'DISTRICT',
    quorum: policy.districtQuorum,
    largeBatchThreshold: policy.largeBatchThreshold,
    policyVersion: policy.version,
    stageEnteredAt: new Date(),
    deadline: addSeconds(policy.slaSeconds.DISTRICT),
    escalationLevel: 0,
    escalated: false,
    escalationReason: null,
  };
  let c: CaseRow;
  if (existing) {
    await tx.update(assignments).set({ status: 'RELEASED', updatedAt: new Date() }).where(and(eq(assignments.caseId, existing.id), eq(assignments.status, 'ACTIVE')));
    c = await bump(tx, existing.id, values);
  } else {
    [c] = (await tx.insert(cases).values({ batchId: d.batchId, ...values }).returning()) as [CaseRow];
  }
  const picked = await pickOfficers(tx, c.districtId, c.quorum, []);
  if (picked.length) {
    await tx.insert(assignments).values(picked.map((o) => ({ caseId: c.id, revision: c.revision, stage: 'DISTRICT', officerId: o.userId, originalOfficerId: o.userId })));
  }
  await emit(tx, c, EventTypes.ReviewStarted, { assignees: picked, quorum: c.quorum, ruleVersion: c.ruleVersion });
  if (picked.length < c.quorum) {
    await escalate(tx, c, `Only ${picked.length} available officer(s) in district for a quorum of ${c.quorum}`);
  }
}

// ---------------------------------------------------------------- decisions

/**
 * Record one reviewer's decision. The case row lock serialises concurrent decisions on the same case,
 * so when two officers approve at the same moment, exactly one of them sees the quorum reached and
 * advances the stage; the unique vote constraint stops one person voting twice.
 */
export async function decide(tx: Tx, caseId: string, u: AuthUser, decision: Decision, reason?: string) {
  const c = await lockCase(tx, caseId);
  // A repeated click (even one that arrives after the batch moved on) is answered as "already decided".
  const [already] = await tx.select().from(votes).where(and(eq(votes.caseId, c.id), eq(votes.revision, c.revision), eq(votes.actorId, u.id)));
  if (already) throw conflict('You have already recorded a decision on this batch', { decision: already.decision, stage: already.stage });
  if (!(ACTIVE_STAGES as readonly string[]).includes(c.stage)) throw conflict(`This batch is already ${c.stage}`);
  const stage = c.stage as (typeof ACTIVE_STAGES)[number];
  if (u.role !== STAGE_ROLE[stage]) throw forbidden(`This batch is at the ${stage} stage; it is not your step`);
  if (decision !== 'APPROVE' && !reason?.trim()) throw new HttpError(400, 'REASON_REQUIRED', 'A reason is required to reject or send back');

  let onBehalfOf: string | undefined;
  let delegationId: string | undefined;
  if (stage === 'DISTRICT') {
    const [a] = await tx
      .select()
      .from(assignments)
      .where(and(eq(assignments.caseId, c.id), eq(assignments.revision, c.revision), eq(assignments.stage, 'DISTRICT'), eq(assignments.officerId, u.id), eq(assignments.status, 'ACTIVE')))
      .for('update');
    if (!a) throw forbidden('This batch is not assigned to you');
    if (a.delegationId) {
      const [dl] = await tx.select().from(delegations).where(eq(delegations.id, a.delegationId));
      // Check at the moment of acting, not only when the scheduler gets round to ending it.
      if (!dl || dl.endedAt || dl.endsAt <= new Date()) throw forbidden('The hand-over that gave you this batch has ended');
      onBehalfOf = a.originalOfficerId;
      delegationId = a.delegationId;
    }
    await tx.update(assignments).set({ status: 'COMPLETED', updatedAt: new Date() }).where(eq(assignments.id, a.id));
  }

  await tx.insert(votes).values({
    caseId: c.id,
    revision: c.revision,
    stage,
    actorId: u.id,
    actorName: u.name,
    actorRole: u.role,
    onBehalfOf,
    delegationId,
    decision,
    reason: reason?.trim() || null,
    ruleVersion: c.ruleVersion,
  });
  const actor = actorOf(u, onBehalfOf, delegationId);
  let cur = await bump(tx, c.id);
  await emit(tx, cur, EventTypes.ReviewVoteRecorded, { decision, reason: reason ?? null, ruleVersion: c.ruleVersion }, actor);

  if (decision === 'REJECT' || decision === 'RETURN') {
    await tx.update(assignments).set({ status: 'RELEASED', updatedAt: new Date() }).where(and(eq(assignments.caseId, c.id), eq(assignments.status, 'ACTIVE')));
    cur = await bump(tx, c.id, { stage: decision === 'REJECT' ? 'REJECTED' : 'RETURNED', deadline: null });
    await emit(tx, cur, decision === 'REJECT' ? EventTypes.BatchRejected : EventTypes.BatchReturned, { reason, fromStage: stage }, actor);
    return cur;
  }

  if (stage === 'DISTRICT') {
    const [{ n }] = (await tx
      .select({ n: sql<number>`count(distinct ${votes.actorId})::int` })
      .from(votes)
      .where(and(eq(votes.caseId, c.id), eq(votes.revision, c.revision), eq(votes.stage, 'DISTRICT'), eq(votes.decision, 'APPROVE')))) as [{ n: number }];
    if (n < c.quorum) return cur;
  }
  return advance(tx, cur, stage, actor);
}

async function advance(tx: Tx, c: CaseRow, from: (typeof ACTIVE_STAGES)[number], actor: Actor): Promise<CaseRow> {
  await tx.update(assignments).set({ status: 'RELEASED', updatedAt: new Date() }).where(and(eq(assignments.caseId, c.id), eq(assignments.status, 'ACTIVE')));
  const to: Stage = from === 'DISTRICT' ? (c.candidateCount >= c.largeBatchThreshold ? 'QUALITY' : 'STATE') : from === 'QUALITY' ? 'STATE' : 'APPROVED';
  if (to === 'APPROVED') {
    const cur = await bump(tx, c.id, { stage: 'APPROVED', deadline: null });
    const ovs = await tx.select().from(overrides).where(and(eq(overrides.caseId, c.id), eq(overrides.revision, c.revision)));
    const byCandidate = new Map(ovs.map((o) => [o.candidateId, o]));
    const certify: CertifiableCandidate[] = c.candidates
      .filter((cand) => cand.qualified || byCandidate.has(cand.candidateId))
      .map((cand) => {
        const o = byCandidate.get(cand.candidateId);
        return o ? { ...cand, override: { reason: o.reason, by: o.actorId, byName: o.actorName, at: o.createdAt.toISOString() } } : cand;
      });
    const data: BatchApprovedData = {
      batchId: c.batchId,
      caseId: c.id,
      caseVersion: cur.version,
      revision: c.revision,
      centreId: c.centreId,
      centreName: c.centreName,
      districtId: c.districtId,
      course: { code: c.courseCode, name: c.courseName },
      ruleVersion: { id: c.ruleVersionId, version: c.ruleVersion },
      approvedBy: actor.id,
      candidates: certify,
    };
    await emit(tx, cur, EventTypes.BatchApproved, data as unknown as Record<string, unknown>, actor);
    return cur;
  }
  const policy = await latestPolicy(tx);
  const cur = await bump(tx, c.id, {
    stage: to,
    stageEnteredAt: new Date(),
    deadline: addSeconds(policy.slaSeconds[to]),
    escalated: false,
    escalationLevel: 0,
    escalationReason: null,
  });
  await emit(tx, cur, EventTypes.ReviewStageAdvanced, { from, to }, actor);
  return cur;
}

// ---------------------------------------------------------------- overrides

export async function recordOverride(tx: Tx, caseId: string, u: AuthUser, candidateId: string, reason: string) {
  const c = await lockCase(tx, caseId);
  if (!(ACTIVE_STAGES as readonly string[]).includes(c.stage)) throw conflict(`This batch is already ${c.stage}`);
  const cand = c.candidates.find((x) => x.candidateId === candidateId);
  if (!cand) throw notFound('Candidate is not in this batch');
  if (cand.qualified) throw conflict('Candidate already qualifies; no override needed');
  const [row] = await tx
    .insert(overrides)
    .values({ caseId: c.id, revision: c.revision, candidateId, reason: reason.trim(), actorId: u.id, actorName: u.name })
    .onConflictDoNothing()
    .returning();
  if (!row) throw conflict('An override is already recorded for this candidate');
  const cur = await bump(tx, c.id);
  await emit(tx, cur, EventTypes.ReviewOverrideRecorded, { candidateId, enrolmentNo: cand.enrolmentNo, reason, failedReasons: cand.reasons, ruleVersion: c.ruleVersion }, actorOf(u));
  return row;
}

// ---------------------------------------------------------------- hand-overs (delegation)

async function reassign(tx: Tx, c: CaseRow, a: typeof assignments.$inferSelect, toId: string, reason: string, delegationId: string | null) {
  await tx
    .update(assignments)
    .set({ officerId: toId, delegationId, originalOfficerId: delegationId ? a.originalOfficerId : toId, updatedAt: new Date() })
    .where(eq(assignments.id, a.id));
  const cur = await bump(tx, c.id);
  await emit(tx, cur, EventTypes.ReviewReassigned, { from: a.officerId, to: toId, reason, delegationId });
  return cur;
}

export async function startDelegation(tx: Tx, u: AuthUser, toOfficerId: string, endsAt: Date, reason?: string) {
  if (u.role !== 'DISTRICT_OFFICER') throw forbidden('Only district officers hand over their queue');
  if (toOfficerId === u.id) throw conflict('You cannot hand over to yourself');
  if (endsAt <= new Date()) throw conflict('The hand-over must end in the future');
  if (endsAt.getTime() > Date.now() + 90 * 86400_000) throw conflict('A hand-over can last at most 90 days');
  // Serialise hand-overs from the same officer.
  const [me] = await tx.select().from(officers).where(eq(officers.userId, u.id)).for('update');
  if (!me) throw forbidden('You are not on the reviewer roster');
  const [to] = await tx.select().from(officers).where(eq(officers.userId, toOfficerId));
  if (!to || to.role !== 'DISTRICT_OFFICER' || !to.active) throw notFound('Colleague not found');
  if (to.districtId !== me.districtId) throw conflict('Hand over to an officer in your own district');
  const activeFrom = (id: string) =>
    tx
      .select()
      .from(delegations)
      .where(and(eq(delegations.fromOfficerId, id), sql`${delegations.endedAt} is null`, sql`${delegations.endsAt} > now()`));
  if ((await activeFrom(u.id)).length) throw conflict('You already have an active hand-over');
  if ((await activeFrom(toOfficerId)).length) throw conflict('That colleague is on leave themselves');

  const [d] = await tx.insert(delegations).values({ fromOfficerId: u.id, toOfficerId, endsAt, reason }).returning();
  await appendEvent(tx, SERVICE, {
    type: EventTypes.DelegationStarted,
    aggregate: { type: 'delegation', id: d!.id, version: 1 },
    refs: { userId: u.id },
    scope: { districtId: me.districtId ?? undefined },
    actor: actorOf(u),
    data: { delegationId: d!.id, from: u.id, fromName: u.name, to: toOfficerId, toName: to.name, endsAt: endsAt.toISOString(), reason },
  });

  // Move the queue right now, so nothing waits for the absent officer.
  const mine = await tx
    .select()
    .from(assignments)
    .where(and(eq(assignments.officerId, u.id), eq(assignments.status, 'ACTIVE')))
    .orderBy(asc(assignments.caseId));
  let moved = 0;
  for (const a of mine) {
    const c = await lockCase(tx, a.caseId);
    const involved = await involvedOfficers(tx, c);
    if (!involved.includes(toOfficerId)) {
      await reassign(tx, c, a, toOfficerId, 'HANDOVER', d!.id);
      moved++;
      continue;
    }
    // The colleague is already a reviewer on this batch: one person cannot cast two votes, so pick someone else.
    const [alt] = await pickOfficers(tx, c.districtId, 1, [...involved, u.id]);
    if (alt) {
      await reassign(tx, c, a, alt.userId, 'HANDOVER_CONFLICT', null);
      moved++;
    } else {
      await tx.update(assignments).set({ status: 'RELEASED', updatedAt: new Date() }).where(eq(assignments.id, a.id));
      await escalate(tx, c, 'Officer on leave and no other officer available in district');
    }
  }
  return { delegation: d!, moved };
}

/** End a hand-over (by the officer, the state office, or the scheduler at its end date). Idempotent. */
export async function endDelegation(tx: Tx, delegationId: string, endedBy: string, u?: AuthUser) {
  const [d] = await tx.select().from(delegations).where(eq(delegations.id, delegationId)).for('update');
  if (!d) throw notFound('Hand-over not found');
  if (u && u.role !== 'STATE' && u.id !== d.fromOfficerId) throw forbidden('Only the officer who handed over (or the state office) can end it');
  if (d.endedAt) return d;
  const [ended] = await tx.update(delegations).set({ endedAt: new Date(), endedBy }).where(eq(delegations.id, d.id)).returning();
  const held = await tx
    .select()
    .from(assignments)
    .where(and(eq(assignments.delegationId, d.id), eq(assignments.status, 'ACTIVE')))
    .orderBy(asc(assignments.caseId));
  for (const a of held) {
    const c = await lockCase(tx, a.caseId);
    await tx.update(assignments).set({ officerId: a.originalOfficerId, delegationId: null, updatedAt: new Date() }).where(eq(assignments.id, a.id));
    const cur = await bump(tx, c.id);
    await emit(tx, cur, EventTypes.ReviewReassigned, { from: a.officerId, to: a.originalOfficerId, reason: 'HANDOVER_ENDED', delegationId: d.id });
  }
  const [from] = await tx.select().from(officers).where(eq(officers.userId, d.fromOfficerId));
  await appendEvent(tx, SERVICE, {
    type: EventTypes.DelegationEnded,
    aggregate: { type: 'delegation', id: d.id, version: 2 },
    refs: { userId: d.fromOfficerId },
    scope: { districtId: from?.districtId ?? undefined },
    data: { delegationId: d.id, from: d.fromOfficerId, to: d.toOfficerId, endedBy, returned: held.length },
  });
  return ended!;
}

// ---------------------------------------------------------------- SLA enforcement

/**
 * Called by the scheduler for one overdue case (already locked with SKIP LOCKED).
 * First breach at district stage: hand pending work to other available officers.
 * Second breach, or nobody available, or overdue at quality/state stage: escalate to the state office.
 */
export async function handleOverdue(tx: Tx, c: CaseRow) {
  if (c.stage === 'DISTRICT' && c.escalationLevel === 0) {
    const pending = await tx
      .select()
      .from(assignments)
      .where(and(eq(assignments.caseId, c.id), eq(assignments.revision, c.revision), eq(assignments.status, 'ACTIVE')));
    const involved = await involvedOfficers(tx, c);
    const replacements = await pickOfficers(tx, c.districtId, pending.length, involved);
    let cur = c;
    for (const [i, a] of pending.entries()) {
      const rep = replacements[i];
      if (rep) cur = await reassign(tx, cur, a, rep.userId, 'SLA_BREACH', null);
    }
    const policy = await latestPolicy(tx);
    cur = await bump(tx, c.id, { escalationLevel: 1, deadline: addSeconds(policy.slaSeconds.DISTRICT) });
    if (replacements.length < pending.length || pending.length === 0) {
      await escalate(tx, cur, 'Deadline passed and no other officer is available');
    }
    return;
  }
  await escalate(tx, c, `Deadline passed at ${c.stage} stage`);
}

export async function overdueCaseIds(tx: Tx): Promise<string[]> {
  const rows = await tx
    .select({ id: cases.id })
    .from(cases)
    .where(and(inArray(cases.stage, [...ACTIVE_STAGES]), eq(cases.escalated, false), sql`${cases.deadline} < now()`))
    .limit(25)
    .for('update', { skipLocked: true });
  return rows.map((r) => r.id);
}
