import { describe, expect, it } from 'vitest';
import { candidateToken, newCertificateNumber, verificationCode } from './ids.js';

describe('certificate identifiers', () => {
  it('formats numbers and does not repeat', () => {
    const seen = new Set(Array.from({ length: 5000 }, () => newCertificateNumber()));
    expect(seen.size).toBe(5000);
    for (const n of [...seen].slice(0, 10)) expect(n).toMatch(/^SP-\d{4}-[0-9A-HJKMNP-TV-Z]{8}$/);
  });
  it('derives a stable verification code per number and secret', () => {
    expect(verificationCode('s', 'SP-2026-AAAA0000')).toBe(verificationCode('s', 'SP-2026-AAAA0000'));
    expect(verificationCode('s', 'SP-2026-AAAA0000')).not.toBe(verificationCode('other', 'SP-2026-AAAA0000'));
  });
  it('gives each certificate its own candidate token', () => {
    expect(candidateToken('s', 'a')).not.toBe(candidateToken('s', 'b'));
    expect(candidateToken('s', 'a')).toHaveLength(32);
  });
});
