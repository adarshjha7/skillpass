import { randomBytes } from 'node:crypto';
import { hmacBase64Url, hmacHex, sha256Hex } from '@skillpass/common';

// Crockford base32 (no I, L, O, U): readable over the phone, no ambiguous characters.
const ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';

export function randomCode(len: number): string {
  const bytes = randomBytes(len);
  let out = '';
  for (let i = 0; i < len; i++) out += ALPHABET[bytes[i]! % 32];
  return out;
}

/** SP-<year>-<8 random chars>: ~10^12 combinations per year, so numbers cannot be enumerated. */
export function newCertificateNumber(now = new Date()): string {
  return `SP-${now.getUTCFullYear()}-${randomCode(8)}`;
}

/** Short code printed on the certificate / in its QR: proves the checker has seen the document itself. */
export function verificationCode(secret: string, number: string): string {
  const hex = hmacHex(secret, `verify:${number}`);
  let out = '';
  for (let i = 0; i < 10; i++) out += ALPHABET[parseInt(hex.slice(i * 2, i * 2 + 2), 16) % 32];
  return out;
}

export const hashCode = (code: string) => sha256Hex(code.toUpperCase());

/** Unguessable per-certificate token for the candidate's private link. */
export function candidateToken(secret: string, certificateId: string): string {
  return hmacBase64Url(secret, `candidate:${certificateId}`).slice(0, 32);
}
