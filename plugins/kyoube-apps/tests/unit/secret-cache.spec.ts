import { describe, expect, it } from "vitest";
import { isRateLimited, SECRET_CACHE_MS, SECRET_CALL_RETRY_MS, SecretBackoff, SecretCache } from "../../src/secrets/cache.js";

const REF = { type: "secret_ref", secretId: "s1", version: "latest" };

function setup(ttlMs?: number) {
  const calls: Array<{ binding: unknown; companyId: string; configPath: string }> = [];
  const clock = { t: 1000 };
  let impl: (n: number) => Promise<string> = async (n) => `v${n}`;
  const cache = new SecretCache({
    resolve: (binding, companyId, configPath) => { calls.push({ binding, companyId, configPath }); return impl(calls.length); },
    now: () => clock.t,
    ttlMs,
  });
  return { cache, calls, clock, setImpl: (f: (n: number) => Promise<string>) => { impl = f; } };
}

describe("SecretCache", () => {
  it("defaults to a 60 second TTL", () => { expect(SECRET_CACHE_MS).toBe(60_000); });

  it("reuses a value within the TTL", async () => {
    const { cache, calls, clock } = setup();
    expect(await cache.get("c1", "decisions", REF, "k")).toBe("v1");
    clock.t += SECRET_CACHE_MS - 1;
    expect(await cache.get("c1", "decisions", REF, "k")).toBe("v1");
    expect(calls).toHaveLength(1);
  });

  it("resolves again after expiry", async () => {
    const { cache, calls, clock } = setup();
    await cache.get("c1", "decisions", REF, "k");
    clock.t += SECRET_CACHE_MS;
    expect(await cache.get("c1", "decisions", REF, "k")).toBe("v2");
    expect(calls).toHaveLength(2);
  });

  it("resolves again for a different configPath or binding", async () => {
    const { cache, calls } = setup();
    await cache.get("c1", "s", REF, "a");
    await cache.get("c1", "s", REF, "b");
    await cache.get("c1", "s", { ...REF, version: "2" }, "b");
    expect(calls).toHaveLength(3);
  });

  it("keeps slots apart", async () => {
    const { cache, calls } = setup();
    await cache.get("c1", "a", REF, "k");
    await cache.get("c1", "b", REF, "k");
    expect(calls).toHaveLength(2);
  });

  it("shares one in-flight lookup between concurrent cold gets", async () => {
    const { cache, calls } = setup();
    const [a, b] = await Promise.all([cache.get("c1", "s", REF, "k"), cache.get("c1", "s", REF, "k")]);
    expect(a).toBe(b);
    expect(calls).toHaveLength(1);
  });

  it("invalidate(companyId) drops that company only", async () => {
    const { cache, calls } = setup();
    await cache.get("c1", "s", REF, "k");
    await cache.get("c2", "s", REF, "k");
    cache.invalidate("c1");
    await cache.get("c1", "s", REF, "k");
    await cache.get("c2", "s", REF, "k");
    expect(calls.map((c) => c.companyId)).toEqual(["c1", "c2", "c1"]);
  });

  it("a lookup started before invalidate never fills the cache after it", async () => {
    const { cache, calls, setImpl } = setup();
    let release!: (v: string) => void;
    setImpl(() => new Promise<string>((r) => { release = r; }));
    const first = cache.get("c1", "s", REF, "k");
    cache.invalidate("c1");
    release("stale");
    expect(await first).toBe("stale");
    setImpl(async () => "fresh");
    expect(await cache.get("c1", "s", REF, "k")).toBe("fresh");
    expect(calls).toHaveLength(2);
  });

  it("invalidate() drops everything", async () => {
    const { cache, calls } = setup();
    await cache.get("c1", "s", REF, "k");
    await cache.get("c2", "s", REF, "k");
    cache.invalidate();
    await cache.get("c1", "s", REF, "k");
    await cache.get("c2", "s", REF, "k");
    expect(calls).toHaveLength(4);
  });

  it("keeps no value from a rejection and rethrows the resolver's error", async () => {
    const { cache, calls, clock, setImpl } = setup();
    const boom = new Error("boom");
    setImpl(async () => { throw boom; });
    await expect(cache.get("c1", "s", REF, "k")).rejects.toBe(boom);
    setImpl(async () => "ok");
    clock.t += SECRET_CALL_RETRY_MS;
    expect(await cache.get("c1", "s", REF, "k")).toBe("ok");
    expect(calls).toHaveLength(2);
  });
});

describe("SecretCache: the back-off after a failed lookup (R14)", () => {
  const broken = async () => { throw new Error("Secret is not bound to plugin"); };
  const limited = async () => { const error = new Error("Rate limit exceeded for secret resolution"); error.name = "RateLimitExceededError"; throw error; };

  it("waits 15 s per company and slot before asking again, rejecting with a SecretBackoff meanwhile", async () => {
    const { cache, calls, clock, setImpl } = setup();
    setImpl(broken);
    const start = clock.t;
    await expect(cache.get("c1", "s", REF, "k")).rejects.toThrow("not bound");
    clock.t += SECRET_CALL_RETRY_MS - 1;
    const backoff = await cache.get("c1", "s", REF, "k").catch((error: unknown) => error);
    expect(backoff).toBeInstanceOf(SecretBackoff);
    expect(isRateLimited(backoff)).toBe(false);
    expect(calls).toHaveLength(1);
    // Another slot, company or binding asks for itself.
    await cache.get("c1", "other", REF, "k").catch(() => undefined);
    await cache.get("c2", "s", REF, "k").catch(() => undefined);
    await cache.get("c1", "s", REF, "another-path").catch(() => undefined);
    expect(calls).toHaveLength(4);
    clock.t = start + SECRET_CALL_RETRY_MS;
    setImpl(async () => "ok");
    expect(await cache.get("c1", "s", REF, "k")).toBe("ok");
    expect(calls).toHaveLength(5);
  });

  it("lets a caller wait longer, and clears the failure once a lookup succeeds", async () => {
    const { cache, calls, clock, setImpl } = setup();
    setImpl(broken);
    await cache.get("c1", "s", REF, "k").catch(() => undefined);
    clock.t += SECRET_CALL_RETRY_MS;
    await expect(cache.get("c1", "s", REF, "k", { retryMs: SECRET_CACHE_MS })).rejects.toBeInstanceOf(SecretBackoff);
    expect(calls).toHaveLength(1);
    setImpl(async () => "ok");
    expect(await cache.get("c1", "s", REF, "k")).toBe("ok");
    expect(await cache.get("c1", "s", REF, "k", { retryMs: SECRET_CACHE_MS })).toBe("ok");
    expect(calls).toHaveLength(2);
  });

  it("backs a rate-limited lookup off 15 s only, whatever the caller asked, and says it was rate limited", async () => {
    const { cache, calls, clock, setImpl } = setup();
    setImpl(limited);
    await cache.get("c1", "s", REF, "k").catch(() => undefined);
    const backoff = await cache.get("c1", "s", REF, "k", { retryMs: SECRET_CACHE_MS }).catch((error: unknown) => error);
    expect(isRateLimited(backoff)).toBe(true);
    clock.t += SECRET_CALL_RETRY_MS;
    setImpl(async () => "ok");
    expect(await cache.get("c1", "s", REF, "k", { retryMs: SECRET_CACHE_MS })).toBe("ok");
    expect(calls).toHaveLength(2);
  });

  it("forgets a back-off on invalidate, and never records one from a lookup that started before it", async () => {
    const { cache, calls, setImpl } = setup();
    setImpl(broken);
    await cache.get("c1", "s", REF, "k").catch(() => undefined);
    cache.invalidate("c1");
    await cache.get("c1", "s", REF, "k").catch(() => undefined);
    expect(calls).toHaveLength(2);
    cache.invalidate();
    let fail!: (error: unknown) => void;
    setImpl(() => new Promise<string>((_resolve, reject) => { fail = reject; }));
    const before = cache.get("c1", "s", REF, "k").catch(() => undefined);
    cache.invalidate("c1");
    fail(new Error("old binding gone"));
    await before;
    setImpl(async () => "ok");
    expect(await cache.get("c1", "s", REF, "k")).toBe("ok");
    expect(calls).toHaveLength(4);
  });
});
