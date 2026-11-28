import { afterAll, describe, expect, it } from 'vitest';
import { api, candidates, caseFor, createBatch, DEFAULT_POLICY, decide, setPolicy, submit, tokenOf, waitFor } from '../src/lib.js';

// Nashik is used here so these deliberately-stuck batches do not interfere with other suites.
const me = async (u: string) => (await api('identity', '/auth/me', { token: await tokenOf(u) })).body.id as string;

afterAll(async () => {
  await setPolicy(DEFAULT_POLICY);
  const t = await tokenOf('officer.nashik1');
  for (const d of (await api('workflow', '/delegations', { token: t })).body) if (d.active) await api('workflow', `/delegations/${d.id}/end`, { method: 'POST', token: t });
});

describe('Moment 9 — an officer goes on leave with batches waiting', () => {
  it('moves the work to a colleague immediately, and the hand-over stops working the moment it ends', async () => {
    await setPolicy(DEFAULT_POLICY);
    const n1 = await me('officer.nashik1');
    const n2 = await me('officer.nashik2');
    const batches: string[] = [];
    for (let i = 0; i < 10; i++) {
      const id = await createBatch('centre.nashik', 'RETAIL-SA', candidates(1, { practical: false }));
      await submit('centre.nashik', id);
      batches.push(id);
    }
    const cases = await Promise.all(batches.map((b) => caseFor(b)));
    const queueBefore = (await api('workflow', '/queue', { token: await tokenOf('officer.nashik1') })).body as any[];
    expect(queueBefore.length).toBeGreaterThan(0);

    // nashik1 hands over to nashik2 for a few seconds
    const start = await api('workflow', '/delegations', { token: await tokenOf('officer.nashik1'), json: { toOfficerId: n2, endsAt: new Date(Date.now() + 8000).toISOString(), reason: 'Leave' } });
    expect(start.status).toBe(201);
    expect((await api('workflow', '/queue', { token: await tokenOf('officer.nashik1') })).body).toHaveLength(0);
    for (const c of cases) {
      const fresh = await caseFor(c.batchId);
      const holders = fresh.assignments.filter((a: any) => a.status === 'ACTIVE').map((a: any) => a.officerId);
      expect(holders).not.toContain(n1); // nothing waits for the absent officer
      expect(new Set(holders).size).toBe(holders.length); // nobody holds two votes on one batch
      expect(holders.length).toBe(2);
    }
    // nashik2 now holds some of them on behalf of nashik1
    const queue2 = (await api('workflow', '/queue', { token: await tokenOf('officer.nashik2') })).body as any[];
    const viaHandover = queue2.filter((q) => q.viaHandover);
    expect(viaHandover.length).toBeGreaterThan(1);
    // acting through the hand-over works while it lasts, and is recorded as on behalf of nashik1
    expect((await decide('officer.nashik2', viaHandover[0].id, 'APPROVE')).status).toBe(200);
    const voted = await caseFor(viaHandover[0].batchId);
    expect(voted.votes.find((v: any) => v.actorId === n2).onBehalfOf).toBe(n1);

    // the hand-over ends: work returns, and acting through it is refused
    await waitFor('hand-over expired and work returned', async () => {
      const q = (await api('workflow', '/queue', { token: await tokenOf('officer.nashik1') })).body as any[];
      return q.length > 0;
    }, 30_000);
    const late = await decide('officer.nashik2', viaHandover[1].id, 'APPROVE');
    expect(late.status).toBe(403);
  });

  it('nothing sits past its deadline: overdue work moves to a colleague, then the state office is told', async () => {
    await setPolicy({ ...DEFAULT_POLICY, slaSeconds: { DISTRICT: 3, QUALITY: 3, STATE: 3 } });
    const id = await createBatch('centre.nashik', 'RETAIL-SA', candidates(1, { practical: false }));
    await submit('centre.nashik', id);
    const c = await caseFor(id);
    const firstHolders = c.assignments.map((a: any) => a.officerId).sort();

    const reassigned = await waitFor('reassigned after first deadline', async () => {
      const x = await caseFor(id);
      return x.escalationLevel >= 1 ? x : undefined;
    }, 30_000);
    const holders = reassigned.assignments.filter((a: any) => a.status === 'ACTIVE').map((a: any) => a.officerId).sort();
    expect(holders).not.toEqual(firstHolders); // someone else was given the work

    const escalated = await waitFor('escalated to the state office', async () => {
      const x = await caseFor(id);
      return x.escalated ? x : undefined;
    }, 30_000);
    expect(escalated.escalationReason).toMatch(/Deadline|available/);
    const stuck = (await api('workflow', '/cases?stuck=true', { token: await tokenOf('state1') })).body as any[];
    expect(stuck.map((s) => s.batchId)).toContain(id);
  });
});
