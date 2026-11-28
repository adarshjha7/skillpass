import { parse as parseCsv } from 'csv-parse/sync';
import ExcelJS from 'exceljs';
import type { CourseLimits } from './rules.js';

export interface RowError {
  row: number;
  column?: string;
  value?: string;
  message: string;
}

export interface ValidCandidate {
  row: number;
  enrolmentNo: string;
  name: string;
  phone: string;
  attendancePct: number;
  theoryMarks: number | null;
  practicalMarks: number | null;
}

export const MAX_ROWS = 2000;

const HEADER_ALIASES: Record<string, string> = {
  enrolment_no: 'enrolmentNo',
  enrollment_no: 'enrolmentNo',
  enrolment_number: 'enrolmentNo',
  enrolmentno: 'enrolmentNo',
  candidate_id: 'enrolmentNo',
  name: 'name',
  candidate_name: 'name',
  full_name: 'name',
  phone: 'phone',
  mobile: 'phone',
  phone_number: 'phone',
  attendance: 'attendancePct',
  attendance_pct: 'attendancePct',
  attendance_percent: 'attendancePct',
  attendance_: 'attendancePct',
  theory: 'theoryMarks',
  theory_marks: 'theoryMarks',
  marks: 'theoryMarks',
  practical: 'practicalMarks',
  practical_marks: 'practicalMarks',
};

export const normaliseHeader = (h: string) =>
  HEADER_ALIASES[h.trim().toLowerCase().replace(/%/g, '_').replace(/[^a-z0-9]+/g, '_').replace(/^_|_$/g, '')] ??
  HEADER_ALIASES[h.trim().toLowerCase().replace(/[^a-z0-9]+/g, '_')];

/** Turn an uploaded spreadsheet (CSV or XLSX) into raw string records keyed by canonical column name. */
export async function readSpreadsheet(buffer: Buffer, filename: string): Promise<{ rows: Array<Record<string, string>>; headerErrors: RowError[] }> {
  let matrix: string[][];
  if (/\.xlsx$/i.test(filename)) {
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.load(buffer as unknown as ArrayBuffer);
    const ws = wb.worksheets[0];
    matrix = [];
    ws?.eachRow({ includeEmpty: true }, (row) => {
      const values = (row.values as unknown[]).slice(1);
      matrix.push(values.map((v) => (v === null || v === undefined ? '' : typeof v === 'object' && 'text' in (v as object) ? String((v as { text: unknown }).text) : String(v))));
    });
  } else {
    matrix = parseCsv(buffer.toString('utf8').replace(/^﻿/, ''), { relax_column_count: true, skip_empty_lines: false, trim: true }) as string[][];
  }
  if (matrix.length === 0) return { rows: [], headerErrors: [{ row: 1, message: 'File is empty' }] };
  const header = matrix[0]!.map((h) => normaliseHeader(String(h)));
  const required = ['enrolmentNo', 'name', 'phone', 'attendancePct', 'theoryMarks'];
  const missing = required.filter((r) => !header.includes(r));
  if (missing.length) {
    return { rows: [], headerErrors: [{ row: 1, message: `Missing required column(s): ${missing.join(', ')}. Expected: enrolment_no, name, phone, attendance_pct, theory_marks, practical_marks` }] };
  }
  const rows = matrix.slice(1).map((cells, i) => {
    const rec: Record<string, string> = { __row: String(i + 2) };
    header.forEach((h, idx) => {
      if (h) rec[h] = String(cells[idx] ?? '').trim();
    });
    return rec;
  });
  return { rows, headerErrors: [] };
}

const NAME_RE = /^[\p{L}][\p{L} .'-]{1,99}$/u;
const ENROLMENT_RE = /^[A-Z0-9][A-Z0-9-]{5,19}$/;

function num(value: string | undefined): number | null {
  if (value === undefined || value === '') return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : NaN;
}

/**
 * Validate every row and report *every* problem. The caller saves nothing unless the error list is empty.
 * `existingEnrolments` are already in the batch (append mode).
 */
export function validateRows(
  rows: Array<Record<string, string>>,
  limits: CourseLimits,
  existingEnrolments: Set<string> = new Set(),
): { valid: ValidCandidate[]; errors: RowError[] } {
  const errors: RowError[] = [];
  const valid: ValidCandidate[] = [];
  const seen = new Map<string, number>();
  const nonEmpty = rows.filter((r) => Object.entries(r).some(([k, v]) => k !== '__row' && v !== ''));
  if (nonEmpty.length === 0) errors.push({ row: 2, message: 'No candidate rows found' });
  if (nonEmpty.length > MAX_ROWS) errors.push({ row: MAX_ROWS + 2, message: `Too many rows: at most ${MAX_ROWS} per upload` });

  for (const r of nonEmpty.slice(0, MAX_ROWS)) {
    const row = Number(r.__row);
    const before = errors.length;
    const err = (column: string, message: string) => errors.push({ row, column, value: r[column], message });

    const enrolmentNo = (r.enrolmentNo ?? '').toUpperCase();
    if (!enrolmentNo) err('enrolmentNo', 'Enrolment number is required');
    else if (!ENROLMENT_RE.test(enrolmentNo)) err('enrolmentNo', 'Enrolment number must be 6-20 letters, digits or dashes');
    else if (seen.has(enrolmentNo)) err('enrolmentNo', `Duplicate enrolment number (also on row ${seen.get(enrolmentNo)})`);
    else if (existingEnrolments.has(enrolmentNo)) err('enrolmentNo', 'Candidate is already in this batch');
    if (enrolmentNo) seen.set(enrolmentNo, seen.get(enrolmentNo) ?? row);

    const name = (r.name ?? '').replace(/\s+/g, ' ');
    if (!name) err('name', 'Name is required');
    else if (!NAME_RE.test(name)) err('name', 'Name may contain only letters, spaces, dots, apostrophes and dashes');

    const digits = (r.phone ?? '').replace(/[\s-]/g, '').replace(/^(\+91|91|0)(?=\d{10}$)/, '');
    if (!r.phone) err('phone', 'Phone is required');
    else if (!/^[6-9]\d{9}$/.test(digits)) err('phone', 'Phone must be a 10-digit Indian mobile number');

    const attendance = num(r.attendancePct);
    if (attendance === null) err('attendancePct', 'Attendance % is required');
    else if (Number.isNaN(attendance) || attendance < 0 || attendance > 100) err('attendancePct', 'Attendance % must be a number from 0 to 100');

    const theory = num(r.theoryMarks);
    if (theory === null) err('theoryMarks', 'Theory marks are required');
    else if (Number.isNaN(theory) || theory < 0 || theory > limits.maxTheory) err('theoryMarks', `Theory marks must be a number from 0 to ${limits.maxTheory}`);

    const practical = num(r.practicalMarks);
    if (limits.maxPractical > 0) {
      if (practical === null) err('practicalMarks', 'Practical marks are required for this course');
      else if (Number.isNaN(practical) || practical < 0 || practical > limits.maxPractical) err('practicalMarks', `Practical marks must be a number from 0 to ${limits.maxPractical}`);
    } else if (practical !== null) {
      err('practicalMarks', 'This course has no practical; leave practical marks empty');
    }

    if (errors.length === before) {
      valid.push({ row, enrolmentNo, name, phone: `+91${digits}`, attendancePct: attendance!, theoryMarks: theory, practicalMarks: limits.maxPractical > 0 ? practical : null });
    }
  }
  return { valid, errors };
}
