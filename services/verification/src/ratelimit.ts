import type { Redis } from 'ioredis';

/**
 * Token bucket. `capacity` tokens, refilled at `refillPerSec`. A request costs one token per
 * certificate looked up, so a 1,000-number request costs 1,000. Runs atomically in Redis so all
 * replicas share one budget per partner; falls back to a per-instance bucket if Redis is down.
 */
const LUA = `
local cap = tonumber(ARGV[1])
local rate = tonumber(ARGV[2])
local cost = tonumber(ARGV[3])
local now = tonumber(ARGV[4])
local d = redis.call('HMGET', KEYS[1], 'tokens', 'ts')
local tokens = tonumber(d[1]) or cap
local ts = tonumber(d[2]) or now
tokens = math.min(cap, tokens + math.max(0, now - ts) / 1000 * rate)
local allowed = 0
local wait = 0
if tokens >= cost then
  tokens = tokens - cost
  allowed = 1
else
  wait = math.ceil((cost - tokens) / rate * 1000)
end
redis.call('HSET', KEYS[1], 'tokens', tostring(tokens), 'ts', tostring(now))
redis.call('PEXPIRE', KEYS[1], 3600000)
return {allowed, wait, math.floor(tokens)}
`;

export interface LimitResult {
  allowed: boolean;
  retryAfterMs: number;
  remaining: number;
  backend: 'redis' | 'memory';
}

export class MemoryBucket {
  private buckets = new Map<string, { tokens: number; ts: number }>();
  take(key: string, capacity: number, refillPerSec: number, cost: number, now = Date.now()): LimitResult {
    const b = this.buckets.get(key) ?? { tokens: capacity, ts: now };
    b.tokens = Math.min(capacity, b.tokens + (Math.max(0, now - b.ts) / 1000) * refillPerSec);
    b.ts = now;
    let allowed = false;
    let retryAfterMs = 0;
    if (b.tokens >= cost) {
      b.tokens -= cost;
      allowed = true;
    } else retryAfterMs = Math.ceil(((cost - b.tokens) / refillPerSec) * 1000);
    this.buckets.set(key, b);
    return { allowed, retryAfterMs, remaining: Math.floor(b.tokens), backend: 'memory' };
  }
}

export class RateLimiter {
  private memory = new MemoryBucket();
  constructor(private readonly redis: Redis | null) {}

  async take(key: string, capacity: number, refillPerSec: number, cost: number): Promise<LimitResult> {
    if (this.redis && this.redis.status === 'ready') {
      try {
        const [allowed, wait, remaining] = (await this.redis.eval(LUA, 1, `rl:${key}`, capacity, refillPerSec, cost, Date.now())) as [number, number, number];
        return { allowed: allowed === 1, retryAfterMs: wait, remaining, backend: 'redis' };
      } catch {
        /* fall through to memory */
      }
    }
    return this.memory.take(key, capacity, refillPerSec, cost);
  }
}
