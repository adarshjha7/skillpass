import { describe, expect, it } from 'vitest';
import { MemoryBucket } from './ratelimit.js';

describe('token bucket', () => {
  it('allows bursts up to capacity then throttles', () => {
    const b = new MemoryBucket();
    expect(b.take('p', 1000, 10, 1000, 0).allowed).toBe(true);
    const second = b.take('p', 1000, 10, 500, 0);
    expect(second.allowed).toBe(false);
    expect(second.retryAfterMs).toBe(50_000);
  });
  it('refills over time', () => {
    const b = new MemoryBucket();
    b.take('p', 100, 10, 100, 0);
    expect(b.take('p', 100, 10, 50, 5000).allowed).toBe(true);
  });
  it('keeps partners independent', () => {
    const b = new MemoryBucket();
    b.take('a', 10, 1, 10, 0);
    expect(b.take('b', 10, 1, 10, 0).allowed).toBe(true);
  });
});
