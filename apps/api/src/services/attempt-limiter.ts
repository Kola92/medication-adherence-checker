// Fixed-window attempt counter, kept in process memory.
//
// Good enough for MedTrack because the API runs as one Render instance: a
// restart forgets the counts, and a second instance would keep its own.
// If the API ever scales out, move these counters to Redis.
export interface LimiterRule {
  limit: number;
  windowMs: number;
}

interface Window {
  count: number;
  resetAt: number;
}

export class AttemptLimiter {
  private windows = new Map<string, Window>();

  constructor(
    private readonly rule: LimiterRule,
    private readonly now: () => number = Date.now,
    private readonly maxKeys = 10_000
  ) {}

  // Seconds until this key may try again, or 0 if it may try now.
  retryAfterSeconds(key: string): number {
    const window = this.current(key);
    if (!window || window.count < this.rule.limit) {
      return 0;
    }
    return Math.max(1, Math.ceil((window.resetAt - this.now()) / 1000));
  }

  hit(key: string): void {
    const window = this.current(key);
    if (window) {
      window.count += 1;
      return;
    }
    this.prune();
    this.windows.set(key, { count: 1, resetAt: this.now() + this.rule.windowMs });
  }

  reset(key: string): void {
    this.windows.delete(key);
  }

  clear(): void {
    this.windows.clear();
  }

  get size(): number {
    return this.windows.size;
  }

  private current(key: string): Window | undefined {
    const window = this.windows.get(key);
    if (window && window.resetAt <= this.now()) {
      this.windows.delete(key);
      return undefined;
    }
    return window;
  }

  // Bounds memory if someone sprays many emails or IPs: drop expired
  // windows first, then the oldest ones (Map keeps insertion order).
  private prune(): void {
    if (this.windows.size < this.maxKeys) {
      return;
    }
    const now = this.now();
    for (const [key, window] of this.windows) {
      if (window.resetAt <= now) {
        this.windows.delete(key);
      }
    }
    for (const key of this.windows.keys()) {
      if (this.windows.size < this.maxKeys) {
        break;
      }
      this.windows.delete(key);
    }
  }
}
