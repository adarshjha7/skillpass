import { execSync } from 'node:child_process';
import { afterAll, describe, expect, it } from 'vitest';
import { api, approveAll, candidates, CERTIFICATE, certificatesOf, createBatch, http, mocks, submit, tokenOf, waitCertificates, waitFor } from '../src/lib.js';

const restartCount = () => Number(execSync('docker inspect -f "{{.RestartCount}}" skillpass-certificate-1').toString().trim());

async function messagesOf(batchId: string) {
  return (await api('notification', `/messages?batchId=${batchId}`, { token: await tokenOf('state1') })).body as any[];
}

afterAll(async () => {
  await mocks.reset();
});

describe('Moment 4 — 75 approved candidates, unreliable WhatsApp and SMS', () => {
  it('every candidate ends up with exactly one certificate on their phone', async () => {
    await mocks.control('whatsapp', { failRate: 0.35, timeoutRate: 0.1, receiptFailRate: 0.3, hangMs: 4000 });
    await mocks.control('sms', { failRate: 0.25, timeoutRate: 0.05, receiptFailRate: 0.1, hangMs: 4000 });
    const rows = candidates(75);
    const batchId = await createBatch('centre.pune', 'ELEC-ASST', rows);
    await submit('centre.pune', batchId);
    await approveAll(batchId);
    const certs = await waitCertificates(batchId, 75);

    const delivered = await waitFor(
      'all 75 messages delivered',
      async () => {
        const m = await messagesOf(batchId);
        return m.length === 75 && m.every((x) => x.status === 'DELIVERED') ? m : undefined;
      },
      240_000,
      2000,
    );
    expect(new Set(delivered.map((m) => m.certificateId)).size).toBe(75);
    expect(delivered.some((m) => m.deliveredVia === 'SMS')).toBe(true); // fallback really happened

    // What actually reached the phones (the stand-in records every delivered message):
    for (const row of rows) {
      const inbox = await mocks.inbox(`+91${row.phone}`);
      const cert = certs.find((c) => c.enrolmentNo === row.enrolmentNo);
      expect(inbox, `phone of ${row.enrolmentNo}`).toHaveLength(1);
      expect(inbox[0].certificateNumber).toBe(cert.number);
    }
  });
});

describe('Moment 5 — the certificate worker crashes halfway', () => {
  it('finishes the batch after restart with no gaps and no duplicates', async () => {
    await mocks.reset();
    const before = restartCount();
    const rows = candidates(75);
    const batchId = await createBatch('centre.pune', 'ELEC-ASST', rows);
    await submit('centre.pune', batchId);
    const chaos = await http(`${CERTIFICATE}/internal/chaos`, { json: { crashAfterJobs: 30 } });
    expect(chaos.status).toBe(200);
    await approveAll(batchId);

    await waitFor('certificate service crashed and was restarted', async () => restartCount() > before, 120_000, 1000);
    const certs = await waitCertificates(batchId, 75, 180_000);
    await new Promise((r) => setTimeout(r, 3000));
    const final = await certificatesOf(batchId);
    expect(final).toHaveLength(75);
    expect(new Set(final.map((c) => c.number)).size).toBe(75); // no two share a number
    expect(new Set(final.map((c) => c.enrolmentNo)).size).toBe(75); // nobody twice
    expect(new Set(final.map((c) => c.enrolmentNo))).toEqual(new Set(rows.map((r) => r.enrolmentNo))); // nobody missing
    const progress = await api('certificate', `/issuance/${batchId}`, { token: await tokenOf('state1') });
    expect(progress.body.jobs).toEqual({ DONE: 75 });
    expect(progress.body.batch.status).toBe('COMPLETED');
    expect(certs.length).toBe(75);
    // each certificate gets exactly one message
    await waitFor('75 messages', async () => (await messagesOf(batchId)).length === 75, 60_000);
  });
});

describe('Never: two valid certificates for the same course', () => {
  it('skips a candidate who already holds a valid certificate for the course', async () => {
    const rows = candidates(2);
    const first = await createBatch('centre.pune', 'ELEC-ASST', rows);
    await submit('centre.pune', first);
    await approveAll(first);
    await waitCertificates(first, 2);
    // the same people turn up again in a later batch of the same course
    const second = await createBatch('centre.pune', 'ELEC-ASST', [...rows.map((r) => ({ ...r })), ...candidates(1)]);
    await submit('centre.pune', second);
    await approveAll(second);
    const progress = await waitFor('second batch completed', async () => {
      const p = await api('certificate', `/issuance/${second}`, { token: await tokenOf('state1') });
      return p.body.batch?.status === 'COMPLETED' ? p.body : undefined;
    });
    expect(progress.jobs).toEqual({ DONE: 1, SKIPPED: 2 });
    const all = await api('certificate', `/certificates?q=${rows[0]!.enrolmentNo}`, { token: await tokenOf('state1') });
    expect(all.body.filter((c: any) => c.status === 'VALID')).toHaveLength(1);
  });
});
