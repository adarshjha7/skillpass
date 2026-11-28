import { describe, expect, it } from 'vitest';
import { sha256Hex } from '@skillpass/common';
import { partnerAnswer, publicAnswer } from './answer.js';
import type { ViewRow } from './projection.js';

const row = (over: Partial<ViewRow> = {}): ViewRow => ({
  number: 'SP-2026-AAAA0000',
  certificateId: 'x',
  status: 'VALID',
  candidateName: 'Ravi Kumar',
  courseCode: 'ELEC-ASST',
  courseName: 'Assistant Electrician',
  centreName: 'Centre',
  districtId: 'D-PUNE',
  issuedAt: '2026-01-01T00:00:00.000Z',
  revokedAt: null,
  replacedByNumber: null,
  replacesNumber: null,
  codeHash: sha256Hex('ABCDEFGHJK'),
  version: 1,
  ...over,
});

describe('verification answers', () => {
  it('reports valid certificates as genuine with a masked name', () => {
    const a = publicAnswer('SP-2026-AAAA0000', row());
    expect(a.valid).toBe(true);
    expect(a.candidateName).toBe('R*** K****');
  });
  it('shows the full name only with the code from the QR', () => {
    expect(publicAnswer('n', row(), 'abcdefghjk').candidateName).toBe('Ravi Kumar');
    expect(publicAnswer('n', row(), 'WRONGCODE0').candidateName).toBe('R*** K****');
  });
  it('never reports revoked or replaced certificates as valid', () => {
    expect(publicAnswer('n', row({ status: 'REVOKED' })).valid).toBe(false);
    const rep = publicAnswer('n', row({ status: 'REPLACED', replacedByNumber: 'SP-2026-BBBB1111' }));
    expect(rep.valid).toBe(false);
    expect(rep.replacedBy).toBe('SP-2026-BBBB1111');
    expect(publicAnswer('n', row({ status: 'SOMETHING_NEW' })).valid).toBe(false);
  });
  it('gives partners a name match instead of the name', () => {
    const a = partnerAnswer('n', row(), 'ravi  KUMAR');
    expect(a.nameMatch).toBe(true);
    expect(JSON.stringify(a)).not.toContain('Ravi Kumar');
    expect(partnerAnswer('n', row(), 'Someone Else').nameMatch).toBe(false);
  });
  it('answers not-found for unknown numbers', () => {
    expect(partnerAnswer('n', undefined).result).toBe('NOT_FOUND');
  });
});
