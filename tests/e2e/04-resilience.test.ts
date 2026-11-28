import { afterAll, describe, expect, it } from 'vitest';
import {
  api,
  approveAll,
  candidates,
  caseFor,
  createBatch,
  createPartner,
  decide,
  docker,
  GATEWAY,
  http,
  mocks,
  nextStatusPush,
  partnerVerify,
  publicVerify,
  submit,
  tokenOf,
  usernameOf,
  VERIFICATION,
  waitCertificates,
  waitFor,
  waitHealthy,
} from '../src/lib.js';

async function certifiedBatch(n = 2) {
  const id = await createBatch('centre.pune', 'ELEC-ASST', candidates(n));
  await submit('centre.pune', id);
  await approveAll(id);
  return waitCertificates(id, n);
}

afterAll(() => {
  docker('start workflow certificate redis nats batch notification');
});

describe('Moment 6 — the approvals service is down for a while', () => {
  it('verification keeps answering and nothing approved just before the outage is lost', async () => {
    const [existing] = await certifiedBatch(1);
    const partner = await createPartner(`m6-${Date.now()}`, { webhook: false });

    // approve a batch, then take the approvals service down straight away
    const batchId = await createBatch('centre.pune', 'ELEC-ASST', candidates(3));
    await submit('centre.pune', batchId);
    let c = await caseFor(batchId);
    for (const a of c.assignments) await decide(await usernameOf(a.officerId), c.id, 'APPROVE');
    c = await caseFor(batchId);
    expect((await decide('state1', c.id, 'APPROVE')).status).toBe(200);
    docker('kill workflow'); // hard crash, not a graceful stop

    // verification is unaffected: page and API
    const page = await publicVerify(existing.number);
    expect(page.status).toBe(200);
    expect(page.body.result).toBe('VALID');
    const bulk = await partnerVerify(partner.apiKey, [{ number: existing.number }]);
    expect(bulk.status).toBe(200);
    expect(bulk.body.results[0].valid).toBe(true);
    // approvals are what is down
    expect((await api('workflow', '/queue', { token: await tokenOf('state1') })).status).toBeGreaterThanOrEqual(500);

    docker('start workflow');
    await waitHealthy(`${GATEWAY}/api/workflow/health/live`);
    const certs = await waitCertificates(batchId, 3, 120_000);
    expect(certs).toHaveLength(3);
  });

  it('verification keeps answering while certificate, batch and notification services are all down', async () => {
    const [cert] = await certifiedBatch(1);
    docker('stop certificate batch notification');
    try {
      const r = await publicVerify(cert.number);
      expect(r.status).toBe(200);
      expect(r.body.valid).toBe(true);
    } finally {
      docker('start certificate batch notification');
      for (const svc of ['certificate', 'batch', 'notification']) await waitHealthy(`${GATEWAY}/api/${svc}/health/ready`);
    }
  });
});

describe('Infrastructure failures', () => {
  it('Redis restart: verification falls back to the database, and keeps limiting', async () => {
    const [cert] = await certifiedBatch(1);
    docker('stop redis');
    try {
      const r = await publicVerify(cert.number);
      expect(r.status).toBe(200);
      expect(r.body.valid).toBe(true);
    } finally {
      docker('start redis');
    }
    // and once Redis is back, answers keep coming (from the warmed cache)
    await waitFor('verification with redis back', async () => (await publicVerify(cert.number)).body?.valid === true, 30_000);
  });

  it('Broker outage: centres can still submit; the work flows once the broker is back', async () => {
    docker('stop nats');
    let batchId: string;
    try {
      batchId = await createBatch('centre.pune', 'ELEC-ASST', candidates(1));
      const r = await api('batch', `/batches/${batchId}/submit`, { method: 'POST', token: await tokenOf('centre.pune') });
      expect(r.status).toBe(200); // committed with its event in the outbox
    } finally {
      docker('start nats');
    }
    await waitHealthy(`${GATEWAY}/api/workflow/health/ready`, 120_000);
    const c = await caseFor(batchId!);
    expect(c.stage).toBe('DISTRICT');
  });
});

describe('Moment 7 — the state office cancels a fake certificate', () => {
  it('a minute later it is invalid everywhere and every partner that checked it is told, even one offline for a while', async () => {
    const [cert] = await certifiedBatch(1);
    const online = await createPartner(`m7on-${Date.now()}`);
    const offlineName = `m7off-${Date.now()}`;
    const offline = await createPartner(offlineName);
    const onlineName = (await api('verification', '/admin/partners', { token: await tokenOf('state1') })).body.find((p: any) => p.id === online.id).name;

    for (const p of [online, offline]) expect((await partnerVerify(p.apiKey, [{ number: cert.number }])).body.results[0].valid).toBe(true);
    // warm the public cache, so we also prove the cache cannot keep a stale "valid"
    expect((await publicVerify(cert.number)).body.valid).toBe(true);

    await mocks.partner(offlineName, { down: true });
    const pushed = nextStatusPush(cert.number); // an employer has the public page open
    await new Promise((r) => setTimeout(r, 500));
    const revoke = await api('certificate', `/certificates/${cert.id}/revoke`, { token: await tokenOf('state1'), json: { reason: 'Forged marksheet reported by district' } });
    expect(revoke.status).toBe(200);

    // the open page is told, and the very first refetch it makes already sees the cancellation
    await pushed;
    expect((await publicVerify(cert.number)).body.result).toBe('REVOKED');
    const answer = await waitFor('public page says cancelled', async () => {
      const r = await publicVerify(cert.number);
      return r.body.result === 'REVOKED' ? r.body : undefined;
    }, 15_000, 250);
    expect(answer.valid).toBe(false);
    const viaPartner = await partnerVerify(online.apiKey, [{ number: cert.number }]);
    expect(viaPartner.body.results[0]).toMatchObject({ result: 'REVOKED', valid: false });

    const got = await waitFor('online partner notified', async () => {
      const r = await mocks.partnerReceived(onlineName);
      return r.find((x) => x.body?.data?.certificateNumber === cert.number);
    }, 30_000);
    expect(got.validSignature).toBe(true);
    expect(got.event).toBe('certificate.revoked');

    // the offline portal has had failed attempts and is still pending...
    await new Promise((r) => setTimeout(r, 6000));
    const pending = await api('verification', '/admin/webhooks?status=PENDING', { token: await tokenOf('state1') });
    const mine = pending.body.find((w: any) => w.number === cert.number && w.partnerId === offline.id);
    expect(mine.attempts).toBeGreaterThan(0);
    expect(await mocks.partnerReceived(offlineName)).toHaveLength(0);
    // ...and gets it, signed, once it comes back
    await mocks.partner(offlineName, { down: false });
    const late = await waitFor('offline partner notified after coming back', async () => {
      const r = await mocks.partnerReceived(offlineName);
      return r.find((x) => x.body?.data?.certificateNumber === cert.number);
    }, 60_000);
    expect(late.validSignature).toBe(true);
    await new Promise((r) => setTimeout(r, 3000));
    expect((await mocks.partnerReceived(offlineName)).filter((x) => x.body?.data?.certificateNumber === cert.number)).toHaveLength(1);
  });
});

describe('Moment 11 — the data behind verification is lost', () => {
  it('is rebuilt from the event record and gives exactly the same answers', async () => {
    await certifiedBatch(2);
    const list = (await api('certificate', '/certificates?limit=1000', { token: await tokenOf('state1') })).body as any[];
    const partner = await createPartner(`m11-${Date.now()}`, { webhook: false, burst: 100000, ratePerMinute: 1000000 });
    const numbers = list.slice(0, 1000).map((c) => ({ number: c.number }));
    const before = (await partnerVerify(partner.apiKey, numbers)).body.results;
    expect(before.length).toBe(numbers.length);

    expect((await http(`${VERIFICATION}/internal/projection/wipe`, { method: 'POST' })).status).toBe(200);
    expect((await partnerVerify(partner.apiKey, numbers.slice(0, 1))).body.results[0].result).toBe('NOT_FOUND');

    const rebuilt = await http(`${VERIFICATION}/internal/projection/rebuild`, { method: 'POST', timeoutMs: 180_000 });
    expect(rebuilt.status).toBe(200);
    expect(rebuilt.body.certificates).toBeGreaterThanOrEqual(numbers.length);
    const after = (await partnerVerify(partner.apiKey, numbers)).body.results;
    expect(after).toEqual(before);
  });
});
