/**
 * Minimal circuit breaker per provider: after `threshold` consecutive failures, stop calling the
 * provider for `openMs`, then let one call through to probe it (half-open).
 */
export class CircuitBreaker {
  private failures = 0;
  private openedAt = 0;
  constructor(
    readonly name: string,
    private readonly threshold = 5,
    private readonly openMs = 30_000,
    private readonly now = () => Date.now(),
  ) {}

  get state(): 'closed' | 'open' | 'half-open' {
    if (this.failures < this.threshold) return 'closed';
    return this.now() - this.openedAt >= this.openMs ? 'half-open' : 'open';
  }

  canCall(): boolean {
    return this.state !== 'open';
  }

  success() {
    this.failures = 0;
  }

  failure() {
    this.failures++;
    if (this.failures >= this.threshold) this.openedAt = this.now();
  }
}
