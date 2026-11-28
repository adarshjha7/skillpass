import { describe, expect, it } from 'vitest';
import { api, approveAll, candidates, createBatch, createPartner, http, partnerVerify, publicVerify, submit, VERIFICATION, waitCertificates } from '../src/lib.js';

describe('Moment 10 — a job portal checks 1,000 certificates in one request', () => {
  it('answers each one, slows down a portal over its limit, and does not slow anyone else', async () => {
    const id = await createBatch('centre.pune', 'ELEC-ASST', candidates(5));
    await submit('centre.pune', id);
    await approveAll(id);
    const certs = await waitCertificates(id, 5);
    const greedy = await createPartner(`greedy-${Date.now()}`, { ratePerMinute: 1200, burst: 1500, webhook: false });
    const polite = await createPartner(`polite-${Date.now()}`, { webhook: false });

    const items = [
      ...certs.map((c) => ({ number: c.number, candidateName: c.candidateName })),
      ...Array.from({ length: 995 }, (_, i) => ({ number: `SP-2026-ZZ${String(i).padStart(6, '0')}` })),
    ];
    const t0 = Date.now();
    const first = await partnerVerify(greedy.apiKey, items);
    expect(first.status).toBe(200);
    expect(first.body.results).toHaveLength(1000);
    expect(first.body.results.slice(0, 5).every((r: any) => r.valid && r.nameMatch === true)).toBe(true);
    expect(first.body.results.slice(5).every((r: any) => r.result === 'NOT_FOUND')).toBe(true);
    expect(Date.now() - t0).toBeLessThan(5000);

    const second = await partnerVerify(greedy.apiKey, items);
    expect(second.status).toBe(429);
    expect(Number(second.headers.get('retry-after') ?? second.body.error.details.retryAfterSeconds)).toBeGreaterThan(0);

    // meanwhile the polite portal and the public page are unaffected
    const t1 = Date.now();
    const other = await partnerVerify(polite.apiKey, [{ number: certs[0]!.number }]);
    expect(other.status).toBe(200);
    expect((await publicVerify(certs[0]!.number)).status).toBe(200);
    expect(Date.now() - t1).toBeLessThan(1500);
  });

  it('refuses bad keys, oversized requests and leaks no personal data', async () => {
    expect((await partnerVerify('spk_fake_key', [{ number: 'SP-2026-AAAAAAAA' }])).status).toBe(401);
    expect((await http(`${VERIFICATION}/partner/v1/verifications`, { json: { certificates: [{ number: 'x' }] } })).status).toBe(401);
    const p = await createPartner(`limits-${Date.now()}`, { webhook: false });
    const tooMany = await partnerVerify(p.apiKey, Array.from({ length: 1001 }, () => ({ number: 'SP-2026-AAAAAAAA' })));
    expect(tooMany.status).toBe(400);
    const junk = await http(`${VERIFICATION}/partner/v1/verifications`, { headers: { 'x-api-key': p.apiKey, 'content-type': 'application/json' }, body: '{"certificates": [', method: 'POST' });
    expect(junk.status).toBe(400);

    const id = await createBatch('centre.pune', 'ELEC-ASST', candidates(1));
    await submit('centre.pune', id);
    await approveAll(id);
    const [cert] = await waitCertificates(id, 1);
    const asPartner = JSON.stringify((await partnerVerify(p.apiKey, [{ number: cert.number }])).body);
    const asPublic = JSON.stringify((await publicVerify(cert.number)).body);
    for (const leak of [cert.candidateName, cert.enrolmentNo, '+91']) {
      expect(asPartner).not.toContain(leak);
      expect(asPublic).not.toContain(leak);
    }
    // the state office console is not reachable with a partner key
    expect((await api('verification', '/admin/partners', { headers: { 'x-api-key': p.apiKey } })).status).toBe(401);
  });
});
