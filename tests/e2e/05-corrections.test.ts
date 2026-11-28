import { describe, expect, it } from 'vitest';
import { api, approveAll, candidates, createBatch, createPartner, GATEWAY, mocks, partnerVerify, publicVerify, submit, timeline, tokenOf, waitCertificates, waitFor } from '../src/lib.js';

describe('Moment 8 — a candidate’s name is misspelt', () => {
  it('after approval the new certificate is valid, the old one points to it, and nothing is lost', async () => {
    const [row] = candidates(1);
    row!.name = 'Rvi Kumar';
    const batchId = await createBatch('centre.pune', 'ELEC-ASST', [row!]);
    await submit('centre.pune', batchId);
    await approveAll(batchId);
    const [old] = await waitCertificates(batchId, 1);
    const partnerName = `m8-${Date.now()}`;
    const partner = await createPartner(partnerName);
    await partnerVerify(partner.apiKey, [{ number: old.number }]);

    // the candidate's private link arrives on their phone
    const msg = await waitFor('certificate message on phone', async () => (await mocks.inbox(`+91${row!.phone}`))[0], 90_000);
    const link = new URL(msg.text.match(/https?:\/\/\S+/)![0]);
    const [, , id] = link.pathname.split('/');
    const t = link.searchParams.get('t')!;
    const mine = await api('certificate', `/candidate/certificates/${id}?t=${t}`);
    expect(mine.status).toBe(200);
    expect(mine.body.candidateName).toBe('Rvi Kumar');
    const pdf = await fetch(`${GATEWAY}/api/certificate/candidate/certificates/${id}/pdf?t=${t}`);
    expect(pdf.headers.get('content-type')).toBe('application/pdf');
    expect((await pdf.arrayBuffer()).byteLength).toBeGreaterThan(1000);

    // a stranger without the token gets nothing
    expect((await api('certificate', `/candidate/certificates/${id}?t=${t.slice(0, -1)}x`)).status).toBe(404);
    expect((await api('certificate', `/candidate/certificates/${id}/pdf`)).status).toBe(404);

    const req = await api('certificate', `/candidate/certificates/${id}/corrections?t=${t}`, { json: { requestedName: 'Ravi Kumar', reason: 'Spelling mistake in first name' } });
    expect(req.status).toBe(201);
    expect((await api('certificate', `/candidate/certificates/${id}/corrections?t=${t}`, { json: { requestedName: 'Ravi K', reason: 'again please' } })).status).toBe(409);

    const approve = await api('certificate', `/corrections/${req.body.id}/approve`, { token: await tokenOf('state1'), json: {} });
    expect(approve.status).toBe(200);
    const { newNumber } = approve.body;

    const oldAnswer = await waitFor('old shows replaced', async () => {
      const r = await publicVerify(old.number);
      return r.body.result === 'REPLACED' ? r.body : undefined;
    }, 15_000, 250);
    expect(oldAnswer.valid).toBe(false);
    expect(oldAnswer.replacedBy).toBe(newNumber);
    const fresh = await waitFor('new is valid', async () => {
      const r = await publicVerify(newNumber);
      return r.body.valid ? r.body : undefined;
    }, 15_000, 250);
    expect(fresh.result).toBe('VALID');

    // only one valid certificate for this person and course
    const all = await api('certificate', `/certificates?q=${row!.enrolmentNo}`, { token: await tokenOf('state1') });
    expect(all.body.map((c: any) => c.status).sort()).toEqual(['REPLACED', 'VALID']);
    expect(all.body.find((c: any) => c.status === 'VALID').candidateName).toBe('Ravi Kumar');

    // the history is complete and traceable
    const history = await waitFor('history', async () => {
      const h = await timeline(`certificateNumber=${old.number}`);
      return h.some((e) => e.type === 'certificate.replaced') ? h : undefined;
    });
    expect(history.map((e) => e.type)).toEqual(expect.arrayContaining(['certificate.issued', 'correction.requested', 'certificate.replaced', 'correction.approved']));
    expect(history.find((e) => e.type === 'correction.approved').actorName).toBeTruthy();

    // the partner that checked the old one is told it was replaced, and the candidate gets the new one
    await waitFor('partner told about replacement', async () => (await mocks.partnerReceived(partnerName)).find((x) => x.event === 'certificate.replaced' && x.body.data.replacedBy === newNumber), 30_000);
    await waitFor('new certificate on phone', async () => (await mocks.inbox(`+91${row!.phone}`)).some((m) => m.certificateNumber === newNumber), 90_000);
  });
});
