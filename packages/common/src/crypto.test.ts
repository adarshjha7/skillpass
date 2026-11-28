import { describe, expect, it } from 'vitest';
import { signPayload, verifySignature } from './crypto.js';
import { maskName, redact } from './mask.js';

describe('webhook signatures', () => {
  const secret = 'whsec_test';
  const body = JSON.stringify({ hello: 'world' });

  it('verifies a correctly signed payload', () => {
    expect(verifySignature(secret, body, signPayload(secret, body))).toBe(true);
  });
  it('rejects a tampered body', () => {
    expect(verifySignature(secret, body + ' ', signPayload(secret, body))).toBe(false);
  });
  it('rejects a wrong secret', () => {
    expect(verifySignature('other', body, signPayload(secret, body))).toBe(false);
  });
  it('rejects a replayed (old) signature', () => {
    const old = signPayload(secret, body, Math.floor(Date.now() / 1000) - 3600);
    expect(verifySignature(secret, body, old)).toBe(false);
  });
  it('rejects missing / malformed headers', () => {
    expect(verifySignature(secret, body, undefined)).toBe(false);
    expect(verifySignature(secret, body, 'garbage')).toBe(false);
  });
});

describe('privacy helpers', () => {
  it('masks names', () => {
    expect(maskName('Ravi Kumar')).toBe('R*** K****');
  });
  it('redacts personal fields deeply', () => {
    expect(redact({ a: { phone: '9999', name: 'x' }, list: [{ candidateLink: 'l' }] })).toEqual({
      a: { phone: '[redacted]', name: 'x' },
      list: [{ candidateLink: '[redacted]' }],
    });
  });
});
