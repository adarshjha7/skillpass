import { describe, expect, it } from 'vitest';
import { api, caseFor, createBatch, candidates, decide, submit, tokenOf, timeline, usernameOf, waitFor } from '../src/lib.js';

const csv = (rows: string[]) => `enrolment_no,name,phone,attendance_pct,theory_marks,practical_marks\n${rows.join('\n')}\n`;

async function upload(batchId: string, content: string, filename = 'batch.csv', mode = 'append') {
  const fd = new FormData();
  fd.append('file', new Blob([content], { type: 'text/csv' }), filename);
  return api('batch', `/batches/${batchId}/candidates/upload?mode=${mode}`, { token: await tokenOf('centre.pune'), body: fd, method: 'POST' });
}

describe('Moment 1 — spreadsheet with a few bad rows', () => {
  it('reports exactly what is wrong and saves nothing', async () => {
    const created = await api('batch', '/batches', { token: await tokenOf('centre.pune'), json: { courseCode: 'ELEC-ASST', title: 'Moment 1 upload' } });
    const batchId = created.body.id as string;
    const res = await upload(
      batchId,
      csv([
        'M1A-000001,Ravi Kumar,9876500001,82,65,70',
        'M1A-000002,Asha Patil,98765,82,65,70', // bad phone
        'M1A-000003,,9876500003,82,65,70', // missing name
        'M1A-000001,Dup Name,9876500004,82,65,70', // duplicate enrolment
        'M1A-000005,Imran Shaikh,9876500005,180,65,70', // attendance > 100
        'M1A-000006,Pooja More,9876500006,82,65,', // practical missing
      ]),
    );
    expect(res.status).toBe(422);
    const errors = res.body.error.details.errors as Array<{ row: number; column: string }>;
    expect(errors.map((e) => [e.row, e.column])).toEqual(
      expect.arrayContaining([
        [3, 'phone'],
        [4, 'name'],
        [5, 'enrolmentNo'],
        [6, 'attendancePct'],
        [7, 'practicalMarks'],
      ]),
    );
    const b = await api('batch', `/batches/${batchId}`, { token: await tokenOf('centre.pune') });
    expect(b.body.candidates).toHaveLength(0); // nothing half-saved

    const ok = await upload(batchId, csv(['M1A-000001,Ravi Kumar,9876500001,82,65,70', 'M1A-000002,Asha Patil,9876500002,60,65,70']));
    expect(ok.status).toBe(200);
    expect(ok.body.inserted).toBe(2);
    const listed = (await api('batch', '/batches', { token: await tokenOf('centre.pune') })).body.find((x: any) => x.id === batchId);
    expect(listed.candidateCount).toBe(2); // the centre's list shows the real count
    const preview = await api('batch', `/batches/${batchId}/evaluation`, { token: await tokenOf('centre.pune') });
    const asha = preview.body.results.find((r: any) => r.candidate.enrolmentNo === 'M1A-000002');
    expect(asha.qualified).toBe(false);
    expect(asha.reasons[0]).toMatch(/attendance/i);
  });

  it('rejects a file that is not a spreadsheet, and submission twice', async () => {
    const batchId = await createBatch('centre.pune', 'ELEC-ASST', candidates(2));
    const bad = await upload(batchId, 'just some text', 'notes.txt');
    expect(bad.status).toBe(400);
    await submit('centre.pune', batchId);
    const again = await api('batch', `/batches/${batchId}/submit`, { method: 'POST', token: await tokenOf('centre.pune') });
    expect(again.status).toBe(409);
    const edit = await upload(batchId, csv(['M1B-000009,Late Add,9876500009,90,90,90']));
    expect(edit.status).toBe(409); // cannot change a batch under review
  });
});

describe('Moment 2 — the state office raises a pass mark', () => {
  it('keeps decided batches on their rule, judges new ones by the new rule, and records the version on every decision', async () => {
    const state = await tokenOf('state1');
    // start from a known rule: theory >= 50%, attendance >= 70%
    const baseline = [
      { id: 'min-attendance', label: 'Minimum attendance %', field: 'attendancePct', op: '>=', value: 70 },
      { id: 'min-theory-pct', label: 'Minimum theory %', field: 'theoryPct', op: '>=', value: 50 },
    ];
    expect((await api('batch', '/courses/RETAIL-SA/rules', { token: state, json: { criteria: baseline, note: 'Test baseline' } })).status).toBe(201);
    const before = (await api('batch', '/courses/RETAIL-SA/rules', { token: state })).body[0];
    // A candidate with 55% theory passes the current rule (>= 50%)
    const row = () => [{ ...candidates(1, { practical: false })[0]!, theoryMarks: 55 }];
    const oldBatch = await createBatch('centre.pune', 'RETAIL-SA', row());
    const oldSub = await submit('centre.pune', oldBatch);
    expect(oldSub.summary.qualified).toBe(1);

    const raised = before.criteria.map((c: any) => (c.field === 'theoryPct' ? { ...c, value: 60 } : c));
    const pub = await api('batch', '/courses/RETAIL-SA/rules', { token: state, json: { criteria: raised, note: 'Raise theory pass mark to 60%' } });
    expect(pub.status).toBe(201);
    expect(pub.body.version).toBe(before.version + 1);

    const newBatch = await createBatch('centre.pune', 'RETAIL-SA', row());
    const newSub = await submit('centre.pune', newBatch);
    expect(newSub.ruleVersion).toBe(before.version + 1);
    expect(newSub.summary.qualified).toBe(0); // same marks, new rule: fails

    const oldCase = await caseFor(oldBatch);
    expect(oldCase.ruleVersion).toBe(before.version); // still judged by the rule in force at submission
    expect(oldCase.candidates[0].qualified).toBe(true);
    const newCase = await caseFor(newBatch);
    expect(newCase.ruleVersion).toBe(before.version + 1);

    // a decision records which rule version applied
    const officer = await usernameOf(oldCase.assignments[0].officerId);
    expect((await decide(officer, oldCase.id, 'APPROVE')).status).toBe(200);
    const vote = await waitFor('vote in audit log', async () => (await timeline(`batchId=${oldBatch}`)).find((e) => e.type === 'review.vote.recorded'));
    expect(vote.payload.data.ruleVersion).toBe(before.version);
    expect(vote.actorName).toBeTruthy();

    // put the rule back (as yet another version — history is never rewritten)
    await api('batch', '/courses/RETAIL-SA/rules', { token: state, json: { criteria: before.criteria, note: 'Restore after test' } });
  });

  it('only the state office can change rules, and bad rules are refused', async () => {
    const r = await api('batch', '/courses/RETAIL-SA/rules', { token: await tokenOf('officer.pune1'), json: { criteria: [] } });
    expect(r.status).toBe(403);
    const bad = await api('batch', '/courses/RETAIL-SA/rules', { token: await tokenOf('state1'), json: { criteria: [{ id: 'x', label: 'x', field: 'salary', op: '>=', value: 1 }] } });
    expect(bad.status).toBe(400);
  });
});
