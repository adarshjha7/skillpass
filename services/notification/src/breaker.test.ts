import { describe, expect, it } from 'vitest';
import { CircuitBreaker } from './breaker.js';

describe('circuit breaker', () => {
  it('opens after consecutive failures and half-opens after the cool-down', () => {
    let t = 0;
    const b = new CircuitBreaker('wa', 3, 1000, () => t);
    b.failure();
    b.failure();
    expect(b.canCall()).toBe(true);
    b.failure();
    expect(b.state).toBe('open');
    expect(b.canCall()).toBe(false);
    t = 1500;
    expect(b.state).toBe('half-open');
    b.success();
    expect(b.state).toBe('closed');
  });
  it('re-opens if the probe fails', () => {
    let t = 0;
    const b = new CircuitBreaker('wa', 1, 1000, () => t);
    b.failure();
    t = 2000;
    expect(b.canCall()).toBe(true);
    b.failure();
    expect(b.canCall()).toBe(false);
  });
});
