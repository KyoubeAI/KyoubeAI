/**
 * Lets a refusal be written to the activity log at most once per window for each (company,
 * kind, subject). The refusal itself is never limited; only its log line is, so a page that
 * polls a forbidden action cannot fill the company's activity log. In memory and bounded:
 * when full, expired keys go first, then the oldest.
 */
export class DenialLogLimiter {
  private readonly last = new Map<string, number>();

  constructor(
    private readonly now: () => number,
    private readonly windowMs: number = 60_000,
    private readonly maxKeys: number = 1_000,
  ) {}

  /** True when the caller should write this refusal's log line now. */
  shouldLog(key: string): boolean {
    const nowMs = this.now();
    const previous = this.last.get(key);
    if (previous !== undefined && nowMs - previous < this.windowMs) return false;
    this.last.delete(key); // re-insert at the end so Map order stays oldest-first
    if (this.last.size >= this.maxKeys) {
      for (const [other, at] of this.last) {
        if (nowMs - at >= this.windowMs) this.last.delete(other);
      }
      while (this.last.size >= this.maxKeys) {
        const oldest = this.last.keys().next();
        if (oldest.done) break;
        this.last.delete(oldest.value);
      }
    }
    this.last.set(key, nowMs);
    return true;
  }
}
