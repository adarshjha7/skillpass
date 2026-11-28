import { maskName, normaliseName, safeEqual, sha256Hex } from '@skillpass/common';
import type { ViewRow } from './projection.js';

export type Result = 'VALID' | 'REVOKED' | 'REPLACED' | 'NOT_FOUND';

/** Only VALID is ever reported as genuine. Anything else (including unknown states) is not. */
export function publicAnswer(number: string, row: ViewRow | null | undefined, code?: string) {
  if (!row) return { number, result: 'NOT_FOUND' as Result, valid: false, message: 'No certificate with this number was issued by the Navodaya Skills Mission.' };
  const result = (['VALID', 'REVOKED', 'REPLACED'].includes(row.status) ? row.status : 'REVOKED') as Result;
  const codeOk = !!code && safeEqual(sha256Hex(code.toUpperCase()), row.codeHash);
  return {
    number: row.number,
    result,
    valid: result === 'VALID',
    // Full name only for someone holding the document (code from its QR); otherwise masked.
    candidateName: codeOk ? row.candidateName : maskName(row.candidateName),
    holderVerified: codeOk,
    courseName: row.courseName,
    centreName: row.centreName,
    issuedAt: row.issuedAt,
    revokedAt: result === 'REVOKED' ? row.revokedAt : null,
    replacedBy: result === 'REPLACED' ? row.replacedByNumber : null,
    message:
      result === 'VALID'
        ? 'This certificate is genuine and valid.'
        : result === 'REPLACED'
          ? `This certificate has been replaced by ${row.replacedByNumber} and is no longer valid.`
          : 'This certificate has been cancelled by the issuing authority and is no longer valid.',
  };
}

export function partnerAnswer(number: string, row: ViewRow | null | undefined, candidateName?: string) {
  if (!row) return { number, result: 'NOT_FOUND' as Result, valid: false };
  const result = (['VALID', 'REVOKED', 'REPLACED'].includes(row.status) ? row.status : 'REVOKED') as Result;
  return {
    number: row.number,
    result,
    valid: result === 'VALID',
    nameMatch: candidateName === undefined ? null : normaliseName(candidateName) === normaliseName(row.candidateName),
    candidateNameMasked: maskName(row.candidateName),
    courseCode: row.courseCode,
    courseName: row.courseName,
    issuedAt: row.issuedAt,
    revokedAt: result === 'REVOKED' ? row.revokedAt : null,
    replacedBy: result === 'REPLACED' ? row.replacedByNumber : null,
  };
}
