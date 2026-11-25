/** The core allows 30 secret lookups a minute per company; one cached value per slot stays far below it. */
export const SECRET_CACHE_MS = 60_000;

/**
 * Ruling R14: after a secret lookup fails, `get` does not ask the core again for this long, per
 * company and slot, unless its caller waits longer. The core allows 30 lookups a minute per company
 * and plugin and counts the failed ones (plugin-secrets-handler, core 2026.1023.0), so a broken
 * connection polled by an app or an agent, or a decisions key that does not resolve, would otherwise
 * spend the whole company's budget, and every other secret's with it.
 */
export const SECRET_CALL_RETRY_MS = 15_000;

/** What `get` rejects with while a failed lookup's back-off runs: no lookup was made. The core's message is never kept. */
export class SecretBackoff extends Error {
  constructor(readonly rateLimited: boolean) {
    super("the secret lookup failed moments ago and is not asked again yet");
    this.name = "SecretBackoff";
  }
}

/**
 * The core refuses a lookup over its limit with this (a RateLimitExceededError on the host; the
 * worker sees the host's message on a JSON-RPC error), and a back-off that follows such a refusal
 * says so too. The core does not count a refused lookup, and it says nothing about the secret.
 */
export function isRateLimited(error: unknown): boolean {
  if (error instanceof SecretBackoff) return error.rateLimited;
  if (!(error instanceof Error)) return false;
  return error.name === "RateLimitExceededError" || /rate limit exceeded for secret resolution/i.test(error.message);
}

export interface SecretCacheDeps {
  resolve(binding: unknown, companyId: string, configPath: string): Promise<string>;
  now?(): number;
  ttlMs?: number;
}

interface Entry { ref: string; configPath: string; value: string; expires: number }
interface Running { ref: string; configPath: string; generation: string; promise: Promise<string> }
interface Failure { ref: string; configPath: string; at: number; rateLimited: boolean }

export class SecretCache {
  /** Worker memory only: never logged, never written anywhere, dropped on a config change. */
  private readonly values = new Map<string, Entry>();
  /** The lookup under way per company and slot, shared by every caller that finds the cache cold meanwhile. */
  private readonly inflight = new Map<string, Running>();
  /** The last failed lookup per company and slot, until one succeeds: when it failed, and whether the core's rate limit refused it. */
  private readonly failures = new Map<string, Failure>();
  /** Bumped by `invalidate`, so a lookup that started before a config change never fills the cache, or records a failure, after it. */
  private readonly generations = new Map<string, number>();
  private epoch = 0;

  constructor(private readonly deps: SecretCacheDeps) {}

  private now(): number {
    return this.deps.now?.() ?? Date.now();
  }

  /**
   * `slot` names the secret within the company (e.g. "decisions", "connection:stripe"). A failed
   * lookup rejects with the resolver's error and keeps no value. For `retryMs` after it (default
   * SECRET_CALL_RETRY_MS) the same slot and binding reject with a `SecretBackoff` instead of asking
   * the core again; a lookup the core's rate limit refused backs off SECRET_CALL_RETRY_MS whatever
   * the caller asked, since it says nothing about the secret.
   */
  async get(companyId: string, slot: string, binding: unknown, configPath: string, opts: { retryMs?: number } = {}): Promise<string> {
    const key = `${companyId}\u0000${slot}`;
    const ref = JSON.stringify(binding);
    const now = this.now();
    const cached = this.values.get(key);
    if (cached && cached.ref === ref && cached.configPath === configPath && cached.expires > now) return cached.value;
    const failed = this.failures.get(key);
    if (failed && failed.ref === ref && failed.configPath === configPath) {
      const wait = failed.rateLimited ? SECRET_CALL_RETRY_MS : (opts.retryMs ?? SECRET_CALL_RETRY_MS);
      if (failed.at + wait > now) throw new SecretBackoff(failed.rateLimited);
    }
    return this.lookup(companyId, key, ref, binding, configPath, now);
  }

  invalidate(companyId?: string | null): void {
    if (companyId) {
      this.generations.set(companyId, (this.generations.get(companyId) ?? 0) + 1);
      const prefix = `${companyId}\u0000`;
      for (const key of [...this.values.keys()]) if (key.startsWith(prefix)) this.values.delete(key);
      for (const key of [...this.inflight.keys()]) if (key.startsWith(prefix)) this.inflight.delete(key);
      for (const key of [...this.failures.keys()]) if (key.startsWith(prefix)) this.failures.delete(key);
    } else {
      this.epoch += 1;
      this.values.clear();
      this.inflight.clear();
      this.failures.clear();
    }
  }

  private generation(companyId: string): string {
    return `${this.epoch}:${this.generations.get(companyId) ?? 0}`;
  }

  /**
   * One secret lookup per company, slot and reference at a time: the core allows 30 a minute, and a
   * burst of rows or app calls on a cold cache must not spend them all. A failed lookup keeps no
   * value; it is recorded for the back-off, and a successful one clears that.
   */
  private lookup(companyId: string, key: string, ref: string, binding: unknown, configPath: string, startedAt: number): Promise<string> {
    const generation = this.generation(companyId);
    const running = this.inflight.get(key);
    if (running && running.ref === ref && running.configPath === configPath && running.generation === generation) return running.promise;
    let settle!: { resolve(value: string): void; reject(error: unknown): void };
    const promise = new Promise<string>((resolve, reject) => { settle = { resolve, reject }; });
    const entry: Running = { ref, configPath, generation, promise };
    // In place before the lookup starts, so even a secret port that throws at once clears it below.
    this.inflight.set(key, entry);
    void (async () => {
      try {
        const value = await this.deps.resolve(binding, companyId, configPath);
        if (this.generation(companyId) === generation) {
          this.values.set(key, { ref, configPath, value, expires: startedAt + (this.deps.ttlMs ?? SECRET_CACHE_MS) });
          this.failures.delete(key);
        }
        settle.resolve(value);
      } catch (error) {
        if (this.generation(companyId) === generation) {
          this.failures.set(key, { ref, configPath, at: this.now(), rateLimited: isRateLimited(error) });
        }
        settle.reject(error);
      } finally {
        if (this.inflight.get(key) === entry) this.inflight.delete(key);
      }
    })();
    return promise;
  }
}
