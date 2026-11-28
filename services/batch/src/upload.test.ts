import { describe, expect, it } from 'vitest';
import { readSpreadsheet, validateRows } from './upload.js';

const limits = { maxTheory: 100, maxPractical: 100 };
const csv = (body: string) => Buffer.from(`enrolment_no,name,phone,attendance_pct,theory_marks,practical_marks\n${body}`);

describe('spreadsheet validation', () => {
  it('accepts a clean file and normalises phones', async () => {
    const { rows } = await readSpreadsheet(csv('NSM-000001,Ravi Kumar,98765 43210,80,60,70\nNSM-000002,Asha Rao,+919876543211,90,70,80'), 'a.csv');
    const { valid, errors } = validateRows(rows, limits);
    expect(errors).toEqual([]);
    expect(valid.map((v) => v.phone)).toEqual(['+919876543210', '+919876543211']);
  });

  it('reports every bad row with its row number and column', async () => {
    const { rows } = await readSpreadsheet(
      csv(['NSM-000001,Ravi Kumar,9876543210,80,60,70', 'NSM-000001,Dup Person,9876543211,80,60,70', 'NSM-000003,,12345,180,abc,', 'x,Asha,9876543212,50,50,50'].join('\n')),
      'a.csv',
    );
    const { valid, errors } = validateRows(rows, limits);
    expect(valid).toHaveLength(1);
    expect(errors.find((e) => e.row === 3)?.message).toMatch(/Duplicate/);
    const row4 = errors.filter((e) => e.row === 4).map((e) => e.column);
    expect(row4).toEqual(expect.arrayContaining(['name', 'phone', 'attendancePct', 'theoryMarks', 'practicalMarks']));
    expect(errors.find((e) => e.row === 5)?.column).toBe('enrolmentNo');
  });

  it('rejects a file with missing columns', async () => {
    const { headerErrors } = await readSpreadsheet(Buffer.from('name,phone\nA,9876543210'), 'a.csv');
    expect(headerErrors[0]!.message).toMatch(/Missing required column/);
  });

  it('flags candidates already in the batch', async () => {
    const { rows } = await readSpreadsheet(csv('NSM-000001,Ravi Kumar,9876543210,80,60,70'), 'a.csv');
    expect(validateRows(rows, limits, new Set(['NSM-000001'])).errors[0]!.message).toMatch(/already/);
  });

  it('refuses practical marks for a course without a practical', async () => {
    const { rows } = await readSpreadsheet(csv('NSM-000001,Ravi Kumar,9876543210,80,60,70'), 'a.csv');
    expect(validateRows(rows, { maxTheory: 100, maxPractical: 0 }).errors[0]!.column).toBe('practicalMarks');
  });
});
