import { describe, expect, it } from "vitest";
import { DECISIONS_CONFIG_SCHEMA, parseProviderSettings, ProviderResolver, validateDecisionsConfig } from "../../src/decisions/config.js";
import { DataError } from "../../src/data/errors.js";
import manifest from "../../src/manifest.js";
import { SECRET_CALL_RETRY_MS, SecretCache } from "../../src/secrets/cache.js";
import { asBackgroundWork, BackgroundAccess } from "../../src/host-scope.js";
import { createHostScope, type HostScope } from "../host-scope.js";

const KEY = { type: "secret_ref", secretId: "11111111-1111-4111-8111-111111111111", version: "latest" };

/** The resolver as the plugin builds it: the key read through a SecretCache over the host's lookup. */
function providerResolver(deps: { getConfig: (companyId: string) => Promise<Record<string, unknown>>; resolveSecret: (ref: unknown, companyId: string) => Promise<string>; now?: () => number; background?: BackgroundAccess }) {
  return new ProviderResolver({ getConfig: deps.getConfig, background: deps.background, cache: new SecretCache({ resolve: (ref, companyId) => deps.resolveSecret(ref, companyId), now: deps.now }) });
}

function problem(raw: Record<string, unknown>): string {
  try { parseProviderSettings(raw); return "none"; } catch (error) { return error instanceof DataError ? `${error.code}: ${error.message}` : String(error); }
}

describe("parseProviderSettings", () => {
  it("is null until a provider is chosen", () => {
    expect(parseProviderSettings({})).toBeNull();
    expect(parseProviderSettings({ decisionsProvider: "" })).toBeNull();
  });
  it("uses the preset base URLs", () => {
    expect(parseProviderSettings({ decisionsProvider: "typesafe", decisionsModel: "jev-1.13.0", decisionsApiKey: KEY })).toEqual({ provider: "typesafe", baseUrl: "https://api.typesafe.ai", model: "jev-1.13.0", apiKeyRef: KEY });
    expect(parseProviderSettings({ decisionsProvider: "openrouter", decisionsModel: "typesafe/jev-1.13", decisionsApiKey: KEY })!.baseUrl).toBe("https://openrouter.ai/api");
    expect(parseProviderSettings({ decisionsProvider: "vercel", decisionsModel: "typesafe-ai/jev", decisionsApiKey: KEY })!.baseUrl).toBe("https://ai-gateway.vercel.sh/typesafe");
  });
  it("takes a custom https base URL and nothing else", () => {
    expect(parseProviderSettings({ decisionsProvider: "custom", decisionsBaseUrl: "https://kev.example.com/api/", decisionsModel: "kev-9b", decisionsApiKey: KEY })!.baseUrl).toBe("https://kev.example.com/api");
    expect(problem({ decisionsProvider: "custom", decisionsBaseUrl: "http://kev.example.com", decisionsModel: "kev", decisionsApiKey: KEY })).toMatch(/^disabled: .*https/);
    expect(problem({ decisionsProvider: "custom", decisionsBaseUrl: "https://u:p@kev.example.com", decisionsModel: "kev", decisionsApiKey: KEY })).toMatch(/^disabled/);
    expect(problem({ decisionsProvider: "custom", decisionsModel: "kev", decisionsApiKey: KEY })).toMatch(/base URL/);
  });
  it("refuses aliases that move and missing pieces", () => {
    expect(problem({ decisionsProvider: "typesafe", decisionsModel: "jev-latest", decisionsApiKey: KEY })).toMatch(/pinned/);
    expect(problem({ decisionsProvider: "openrouter", decisionsModel: "~typesafe/jev-latest", decisionsApiKey: KEY })).toMatch(/pinned/);
    expect(problem({ decisionsProvider: "typesafe", decisionsApiKey: KEY })).toMatch(/model/);
    expect(problem({ decisionsProvider: "typesafe", decisionsModel: "jev-1.13.0" })).toMatch(/API key/);
    expect(problem({ decisionsProvider: "acme", decisionsModel: "x", decisionsApiKey: KEY })).toMatch(/provider/);
  });
  it("validates a saved config for the host", () => {
    expect(validateDecisionsConfig({})).toEqual({ ok: true });
    expect(validateDecisionsConfig({ decisionsProvider: "typesafe", decisionsModel: "jev-latest", decisionsApiKey: KEY }).ok).toBe(false);
  });
});

describe("ProviderResolver", () => {
  function resolver(config: Record<string, unknown>) {
    let clock = 0;
    const lookups: unknown[] = [];
    const r = providerResolver({
      getConfig: async () => config,
      resolveSecret: async (ref) => { lookups.push(ref); return `key-${lookups.length}`; },
      now: () => clock,
    });
    return { r, lookups, advance: (ms: number) => { clock += ms; } };
  }
  const config = { decisionsProvider: "typesafe", decisionsModel: "jev-1.13.0", decisionsApiKey: KEY };

  it("caches the key for 60 seconds per company", async () => {
    const { r, lookups, advance } = resolver(config);
    expect((await r.resolve("c1")).apiKey).toBe("key-1");
    advance(59_000);
    expect((await r.resolve("c1")).apiKey).toBe("key-1");
    advance(2_000);
    expect((await r.resolve("c1")).apiKey).toBe("key-2");
    expect(lookups).toHaveLength(2);
  });
  it("looks the key up again when invalidated or when the secret reference changes", async () => {
    const { r, lookups } = resolver(config);
    await r.resolve("c1");
    r.invalidate("c1");
    await r.resolve("c1");
    config.decisionsApiKey = { ...KEY, version: 2 } as never;
    await r.resolve("c1");
    expect(lookups).toHaveLength(3);
  });
  it("looks a cold key up once for any number of callers at the same time", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const lookups: unknown[] = [];
    const r = providerResolver({ getConfig: async () => config, resolveSecret: async (ref) => { lookups.push(ref); await gate; return "key-1"; } });
    const pending = Array.from({ length: 8 }, () => r.resolve("c1"));
    await new Promise((resolve) => setTimeout(resolve, 0));
    release();
    expect((await Promise.all(pending)).map((target) => target.apiKey)).toEqual(Array(8).fill("key-1"));
    expect(lookups).toHaveLength(1);
    // Each company still has its own lookup.
    await r.resolve("c2");
    expect(lookups).toHaveLength(2);
  });
  it("never lets a lookup started before a config change fill the cache after it", async () => {
    const releases: Array<() => void> = [];
    let n = 0;
    const r = providerResolver({
      getConfig: async () => config,
      resolveSecret: async () => { n += 1; const value = `key-${n}`; await new Promise<void>((resolve) => releases.push(resolve)); return value; },
    });
    const before = r.resolve("c1");
    await new Promise((resolve) => setTimeout(resolve, 0));
    r.invalidate("c1");
    releases[0]!();
    expect((await before).apiKey).toBe("key-1");
    // The old lookup's key was not cached: the next caller looks the key up again.
    const after = r.resolve("c1");
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(releases).toHaveLength(2);
    releases[1]!();
    expect((await after).apiKey).toBe("key-2");
    expect((await r.resolve("c1")).apiKey).toBe("key-2");
    expect(n).toBe(2);
    // Invalidating every company works the same way.
    r.invalidate();
    const third = r.resolve("c1");
    await new Promise((resolve) => setTimeout(resolve, 0));
    releases[2]!();
    expect((await third).apiKey).toBe("key-3");
  });
  it("keeps no key from a failed lookup, and asks again once its back-off ends", async () => {
    let fail = true;
    let n = 0;
    let clock = 0;
    const r = providerResolver({ getConfig: async () => config, resolveSecret: async () => { n += 1; if (fail) throw new Error("secrets offline"); return "key-ok"; }, now: () => clock });
    const failed = await Promise.all([r.resolve("c1"), r.resolve("c1")].map((p) => p.catch((error: unknown) => error)));
    expect(failed.map((error) => (error as DataError).code)).toEqual(["disabled", "disabled"]);
    expect(n).toBe(1);
    fail = false;
    clock += SECRET_CALL_RETRY_MS;
    expect((await r.resolve("c1")).apiKey).toBe("key-ok");
    expect(n).toBe(2);
  });
  it("asks for an unresolvable key once per back-off however often decisions come, and answers disabled meanwhile", async () => {
    // The core allows 30 lookups a minute per company and plugin, failed ones counted, shared with every connection.
    let clock = 0;
    let lookups = 0;
    const r = providerResolver({ getConfig: async () => config, resolveSecret: async () => { lookups += 1; throw new Error("Secret is not bound to plugin"); }, now: () => clock });
    for (let i = 0; i < 40; i++) {
      await expect(r.resolve("c1")).rejects.toMatchObject({ code: "disabled" });
      clock += 300;
    }
    expect(lookups).toBe(1);
    expect(clock).toBeLessThan(SECRET_CALL_RETRY_MS);
    // Another company is not held back by this one's failure.
    await expect(r.resolve("c2")).rejects.toMatchObject({ code: "disabled" });
    expect(lookups).toBe(2);
    clock = SECRET_CALL_RETRY_MS;
    await expect(r.resolve("c1")).rejects.toMatchObject({ code: "disabled" });
    expect(lookups).toBe(3);
  });
  it("answers disabled when no provider is set or the secret cannot be read", async () => {
    await expect(resolver({}).r.resolve("c1")).rejects.toMatchObject({ code: "disabled" });
    const broken = providerResolver({ getConfig: async () => config, resolveSecret: async () => { throw new Error("binding_missing sk-123"); } });
    const error = await broken.resolve("c1").catch((e: unknown) => e);
    expect(error).toMatchObject({ code: "disabled" });
    expect(String((error as Error).message)).not.toContain("sk-123");
  });
});

describe("ProviderResolver outside a request (the fill job, a fill an action started)", () => {
  const config = { decisionsProvider: "typesafe", decisionsModel: "jev-1.13.0", decisionsApiKey: KEY };
  function resolverOn(host: HostScope) {
    const logs: Array<{ level: string; message: string; meta: Record<string, unknown> }> = [];
    const background = new BackgroundAccess({
      info: (message, meta) => logs.push({ level: "info", message, meta }),
      warn: (message, meta) => logs.push({ level: "warn", message, meta }),
    });
    const r = providerResolver({
      getConfig: host.configGet,
      resolveSecret: host.gate("secrets.resolve", (_ref: unknown, companyId: string) => companyId, async () => "key-1"),
      background,
    });
    return { r, background, logs };
  }
  /** What a job is: the host gives it no invocation, and the plugin marks it as background work. */
  const job = <T>(host: HostScope, fn: () => Promise<T>) => host.outside(() => asBackgroundWork(fn));

  it("asks the host once for a company it will not serve outside a request, then answers 'no settings' itself until told the settings changed", async () => {
    const host = createHostScope();
    const { r, background, logs } = resolverOn(host);
    for (let run = 0; run < 3; run++) expect(await job(host, () => r.settings("c1"))).toBeNull();
    await expect(job(host, () => r.resolve("c1"))).rejects.toMatchObject({ code: "disabled" });
    expect(host.calls("config.get", "c1")).toBe(1);
    // Worded as what is known: the host's background set is the companies whose stored settings it
    // could list at worker start or at the last save, and that listing is best-effort.
    expect(logs).toEqual([{
      level: "info",
      message: "the host does not let the plugin's background work act on this company: it has no stored plugin settings, or the host could not read them when the worker started. Its AI columns are not filled and jobs leave out its activity-log lines; the plugin does not ask again until plugin settings are saved or the app restarts, which refreshes that",
      meta: { companyId: "c1", method: "config.get", error: expect.stringContaining('is not allowed to perform "config.get": company context is required') },
    }]);
    // The plugin's settings were saved (onConfigChanged): the next background read asks again.
    background.forget();
    expect(await job(host, () => r.settings("c1"))).toBeNull();
    expect(host.calls("config.get", "c1")).toBe(2);
  });

  it("always asks the host inside a request, and a refusal outside one never colours that answer", async () => {
    const host = createHostScope();
    const { r } = resolverOn(host);
    expect(await job(host, () => r.settings("c1"))).toBeNull();
    expect(await host.invoke("c1", () => r.settings("c1"))).toBeNull();
    host.store("c1", config);
    expect((await host.invoke("c1", () => r.settings("c1")))?.provider).toBe("typesafe");
    expect(host.calls("config.get", "c1")).toBe(3);
  });

  it("reads a company with stored settings from a job, as the host allows", async () => {
    const host = createHostScope();
    host.store("c1", config);
    const { r, logs } = resolverOn(host);
    expect((await job(host, () => r.resolve("c1"))).apiKey).toBe("key-1");
    expect(logs).toEqual([]);
  });

  it("still fails on a settings read that fails for any other reason", async () => {
    const r = providerResolver({ getConfig: async () => { throw new Error("host went away"); }, resolveSecret: async () => "k" });
    await expect(r.settings("c1")).rejects.toThrow("host went away");
  });

  it("reads the host's refusal while another request is open as no settings, as from a job alone", async () => {
    const host = createHostScope();
    const { r, logs } = resolverOn(host);
    let release!: () => void;
    const request = host.invoke("c2", () => new Promise<void>((resolve) => { release = resolve; }));
    expect(await job(host, () => r.settings("c1"))).toBeNull();
    release();
    await request;
    expect(logs).toEqual([expect.objectContaining({ level: "info", meta: expect.objectContaining({ error: expect.stringContaining("missing, expired, or unknown invocation scope") }) })]);
  });

  it("warns about and rethrows a refusal for another company than the request's, and does not remember it", async () => {
    const host = createHostScope();
    host.store("c1", config);
    const { r, logs } = resolverOn(host);
    for (const run of [() => host.invoke("c2", () => r.settings("c1")), () => host.invoke("c2", () => asBackgroundWork(() => r.settings("c1")))]) {
      await expect(run()).rejects.toMatchObject({ message: expect.stringContaining('requested company "c1" but the current invocation is scoped to company "c2"') });
    }
    expect(logs.map((entry) => entry.level)).toEqual(["warn", "warn"]);
    expect((await job(host, () => r.settings("c1")))?.provider).toBe("typesafe");
  });
});

describe("manifest", () => {
  it("declares the provider config with a secret-ref key and the two capabilities", () => {
    expect(manifest.instanceConfigSchema).toMatchObject({ type: "object", properties: DECISIONS_CONFIG_SCHEMA.properties });
    expect(DECISIONS_CONFIG_SCHEMA.properties.decisionsApiKey).toEqual({ type: ["string", "object"], format: "secret-ref", title: "Typed decisions: API key", description: "A company secret holding the provider's API key." });
    expect(manifest.capabilities).toEqual(expect.arrayContaining(["http.outbound", "secrets.read-ref"]));
  });
  it("never declares a capability that answers cards or approvals", () => {
    expect(manifest.capabilities).not.toContain("issue.interactions.respond");
    expect(manifest.capabilities).not.toContain("approvals.respond");
  });
});
