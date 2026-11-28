import { describe, expect, it } from 'vitest';
import { api, caseFor, candidates, createBatch, decide, http, submit, timeline, tokenOf, usernameOf, waitCertificates, waitFor, GATEWAY } from '../src/lib.js';

describe('Moment 3 — two officers approve at the same moment', () => {
  it('moves the batch forward exactly once', async () => {
    const batchId = await createBatch('centre.pune', 'ELEC-ASST', candidates(3));
    await submit('centre.pune', batchId);
    const c = await caseFor(batchId);
    const [a, b] = c.assignments.map((x: any) => x.officerId);
    const [ua, ub] = [await usernameOf(a), await usernameOf(b)];
    // fire both approvals plus duplicate clicks, all at once
    const results = await Promise.all([decide(ua, c.id, 'APPROVE'), decide(ub, c.id, 'APPROVE'), decide(ua, c.id, 'APPROVE'), decide(ub, c.id, 'APPROVE')]);
    const statuses = results.map((r) => r.status).sort();
    expect(statuses).toEqual([200, 200, 409, 409]);
    await waitFor('stage advanced event', async () => (await timeline(`batchId=${batchId}`)).some((e) => e.type === 'review.stage.advanced'));
    const events = await timeline(`batchId=${batchId}`);
    expect(events.filter((e) => e.type === 'review.stage.advanced')).toHaveLength(1);
    expect(events.filter((e) => e.type === 'review.vote.recorded')).toHaveLength(2);
    expect((await caseFor(batchId)).stage).toBe('STATE');

    // two state officers approve at the same moment: one approval, one batch.approved, one set of certificates
    const finals = await Promise.all([decide('state1', c.id, 'APPROVE'), decide('state2', c.id, 'APPROVE')]);
    expect(finals.map((r) => r.status).sort()).toEqual([200, 409]);
    const certs = await waitCertificates(batchId, 3);
    await new Promise((r) => setTimeout(r, 3000));
    expect((await timeline(`batchId=${batchId}`)).filter((e) => e.type === 'batch.approved')).toHaveLength(1);
    expect(certs).toHaveLength(3);
  });
});

describe('Never: acting at a step that is not yours, or as someone else', () => {
  it('enforces step, assignment, district and role', async () => {
    const batchId = await createBatch('centre.pune', 'ELEC-ASST', candidates(2));
    await submit('centre.pune', batchId);
    const c = await caseFor(batchId);
    const assigned = new Set(c.assignments.map((x: any) => x.officerId));
    const others = ['officer.pune1', 'officer.pune2', 'officer.pune3'];
    let unassigned: string | undefined;
    for (const u of others) if (!assigned.has((await api('identity', '/auth/me', { token: await tokenOf(u) })).body.id)) unassigned = u;

    expect((await decide('officer.nashik1', c.id, 'APPROVE')).status).toBe(403); // other district
    if (unassigned) expect((await decide(unassigned, c.id, 'APPROVE')).status).toBe(403); // not assigned
    expect((await decide('quality1', c.id, 'APPROVE')).status).toBe(403); // not their step
    expect((await decide('state1', c.id, 'APPROVE')).status).toBe(403); // final say comes later
    const centre = await api('workflow', `/cases/${c.id}/decisions`, { token: await tokenOf('centre.pune'), json: { decision: 'APPROVE' } });
    expect(centre.status).toBe(403);
    const first = await usernameOf(c.assignments[0].officerId);
    expect((await decide(first, c.id, 'REJECT')).status).toBe(400); // reason required
  });

  it('rejects forged or tampered tokens', async () => {
    const { token } = { token: await tokenOf('officer.pune1') };
    const [h, p, s] = token.split('.');
    const payload = JSON.parse(Buffer.from(p!, 'base64url').toString());
    const forged = `${h}.${Buffer.from(JSON.stringify({ ...payload, role: 'STATE' })).toString('base64url')}.${s}`;
    expect((await http(`${GATEWAY}/api/workflow/queue`, { token: forged })).status).toBe(401);
    const none = `${Buffer.from(JSON.stringify({ alg: 'none', typ: 'JWT' })).toString('base64url')}.${p}.`;
    expect((await http(`${GATEWAY}/api/workflow/queue`, { token: none })).status).toBe(401);
    expect((await http(`${GATEWAY}/api/workflow/queue`)).status).toBe(401);
  });

  it('a centre cannot see another centre’s batch', async () => {
    const batchId = await createBatch('centre.nashik', 'ELEC-ASST', candidates(1));
    expect((await api('batch', `/batches/${batchId}`, { token: await tokenOf('centre.pune') })).status).toBe(404);
  });
});

describe('Send back, fix and resubmit; overrides', () => {
  it('a returned batch can be fixed and resubmitted as a new revision', async () => {
    const rows = candidates(2);
    const batchId = await createBatch('centre.pune', 'ELEC-ASST', rows);
    await submit('centre.pune', batchId);
    const c = await caseFor(batchId);
    const officer = await usernameOf(c.assignments[0].officerId);
    expect((await decide(officer, c.id, 'RETURN', 'Phone numbers look wrong')).status).toBe(200);
    const centre = await tokenOf('centre.pune');
    const returned = await waitFor('batch returned', async () => {
      const b = await api('batch', `/batches/${batchId}`, { token: centre });
      return b.body.status === 'RETURNED' ? b.body : undefined;
    });
    expect(returned.lastReason).toBe('Phone numbers look wrong');
    const cand = returned.candidates[0];
    expect((await api('batch', `/batches/${batchId}/candidates/${cand.id}`, { method: 'PATCH', token: centre, json: { phone: '9811122233' } })).status).toBe(200);
    await submit('centre.pune', batchId);
    const c2 = await caseFor(batchId, 2);
    expect(c2.revision).toBe(2);
    expect(c2.stage).toBe('DISTRICT');
    expect(c2.votes.filter((v: any) => v.revision === 2)).toHaveLength(0);
  });

  it('never certifies a failing candidate without a recorded override and reason', async () => {
    const rows = candidates(3, { fail: [1, 2] });
    const batchId = await createBatch('centre.pune', 'ELEC-ASST', rows);
    await submit('centre.pune', batchId);
    let c = await caseFor(batchId);
    for (const a of c.assignments) await decide(await usernameOf(a.officerId), c.id, 'APPROVE');
    c = await caseFor(batchId);
    const failing = c.candidates.filter((x: any) => !x.qualified);
    expect(failing).toHaveLength(2);
    const state = await tokenOf('state1');
    expect((await api('workflow', `/cases/${c.id}/overrides`, { token: state, json: { candidateId: failing[0].candidateId, reason: 'short' } })).status).toBe(400);
    expect((await api('workflow', `/cases/${c.id}/overrides`, { token: await tokenOf('officer.pune1'), json: { candidateId: failing[0].candidateId, reason: 'Medical leave documented' } })).status).toBe(403);
    expect((await api('workflow', `/cases/${c.id}/overrides`, { token: state, json: { candidateId: failing[0].candidateId, reason: 'Medical leave, documented by centre' } })).status).toBe(201);
    expect((await decide('state1', c.id, 'APPROVE')).status).toBe(200);
    const certs = await waitCertificates(batchId, 2);
    await new Promise((r) => setTimeout(r, 2000));
    const final = await waitCertificates(batchId, 2);
    expect(final).toHaveLength(2); // 1 qualified + 1 overridden; the other failing candidate gets nothing
    const overridden = certs.find((x) => x.enrolmentNo === failing[0].enrolmentNo);
    expect(overridden.overrideReason).toBe('Medical leave, documented by centre');
    expect(certs.some((x) => x.enrolmentNo === failing[1].enrolmentNo)).toBe(false);
  });

  it('large batches go through quality review', async () => {
    const batchId = await createBatch('centre.nashik', 'ELEC-ASST', candidates(55));
    await submit('centre.nashik', batchId);
    const c = await caseFor(batchId);
    for (const a of c.assignments) await decide(await usernameOf(a.officerId), c.id, 'APPROVE');
    expect((await caseFor(batchId)).stage).toBe('QUALITY');
    expect((await decide('state1', c.id, 'APPROVE')).status).toBe(403);
    expect((await decide('quality2', c.id, 'APPROVE')).status).toBe(200);
    expect((await caseFor(batchId)).stage).toBe('STATE');
  });
});
