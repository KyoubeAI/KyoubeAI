import { describe, expect, it } from "vitest";
import { pluginWatcherAlive, pluginsCheck } from "../src/commands/doctor.js";
import type { InstalledPlugin } from "../src/core-api.js";
import type { LocalPluginBundle } from "../src/plugins.js";

const NAMES = ["agent-rules", "apps", "files", "license", "notify", "studio", "terminal"];
const bundles: LocalPluginBundle[] = NAMES.map((name) => ({ dir: `/opt/kyoube/plugins/${name}`, name, pluginKey: `kyoube.${name}`, version: "2.0.0" }));
const row = (bundle: LocalPluginBundle, over: Partial<InstalledPlugin> = {}): InstalledPlugin => ({ id: `id-${bundle.name}`, pluginKey: bundle.pluginKey, version: bundle.version, status: "ready", packagePath: bundle.dir, ...over });
const NODE = "/usr/local/bin/node";
const watcher = [NODE, "/opt/kyoube/bootstrap/cli.js", "ensure-plugins", "--watch"];
const doctorItself = [NODE, "/opt/kyoube/bootstrap/cli.js", "doctor"];
const server = [NODE, "--import", "./server/node_modules/tsx/dist/loader.mjs", "server/dist/index.js"];

describe("pluginsCheck", () => {
  it("fails and names the four bundles that are not installed when three of seven are", () => {
    const check = pluginsCheck(bundles.slice(0, 3).map((bundle) => row(bundle)), bundles);
    expect(check).toMatchObject({ name: "plugins", ok: false });
    for (const name of NAMES.slice(3)) expect(check.detail).toContain(`kyoube.${name}`);
    expect(check.detail).toMatch(/not installed/);
    expect(check.detail).not.toMatch(/not installed:.*kyoube\.(agent-rules|apps|files)/);
  });

  it("fails and names the plugins and versions when all seven are ready at the previous version", () => {
    const check = pluginsCheck(bundles.map((bundle) => row(bundle, { version: "1.9.0" })), bundles);
    expect(check.ok).toBe(false);
    expect(check.detail).toContain("kyoube.terminal 1.9.0, bundle 2.0.0");
    for (const name of NAMES) expect(check.detail).toContain(`kyoube.${name}`);
  });

  it("is ok, in the old wording, when all seven are at the bundle's version and ready", () => {
    const check = pluginsCheck(bundles.map((bundle) => row(bundle)), bundles);
    expect(check.ok).toBe(true);
    expect(check.detail).toBe(bundles.map((bundle) => `${bundle.pluginKey}@2.0.0=ready`).join(", "));
  });

  it("still fails on a plugin that is not ready, and on none installed", () => {
    expect(pluginsCheck(bundles.map((bundle, i) => row(bundle, i === 0 ? { status: "error" } : {})), bundles)).toMatchObject({ ok: false });
    expect(pluginsCheck([], bundles)).toMatchObject({ ok: false });
    expect(pluginsCheck([], [])).toMatchObject({ ok: false, detail: "none installed" });
  });

  // Just after an update, the watcher upgrades the plugins once the core answers; doctor runs in the meantime.
  it("warns, naming the plugins, while the plugin watcher is still at work on plugins behind the image or not installed", () => {
    const behind = pluginsCheck(bundles.map((bundle) => row(bundle, { version: "1.9.0" })), bundles, true);
    expect(behind).toMatchObject({ name: "plugins", ok: true, warn: true });
    expect(behind.detail).toContain("kyoube.terminal 1.9.0, bundle 2.0.0");
    expect(behind.detail).toContain("the plugin watcher is still at work; run `kyoube doctor` again in a minute");
    const missing = pluginsCheck(bundles.slice(0, 3).map((bundle) => row(bundle)), bundles, true);
    expect(missing).toMatchObject({ name: "plugins", ok: true, warn: true });
    expect(missing.detail).toMatch(/not installed: kyoube\.license, kyoube\.notify, kyoube\.studio, kyoube\.terminal/);
    expect(missing.detail).toContain("the plugin watcher is still at work");
  });

  it("fails as before on plugins behind or not installed when no watcher is at work", () => {
    expect(pluginsCheck(bundles.map((bundle) => row(bundle, { version: "1.9.0" })), bundles, false)).toMatchObject({ ok: false });
    expect(pluginsCheck(bundles.slice(0, 3).map((bundle) => row(bundle)), bundles, false).detail).toContain("(kyoube ensure-plugins)");
  });

  it("is ok in the old wording when all are ready at the bundle's version, watcher or not; a plugin in error still fails", () => {
    const ready = bundles.map((bundle) => row(bundle));
    expect(pluginsCheck(ready, bundles, true)).toEqual({ name: "plugins", ok: true, detail: bundles.map((bundle) => `${bundle.pluginKey}@2.0.0=ready`).join(", ") });
    expect(pluginsCheck(bundles.map((bundle, i) => row(bundle, i === 0 ? { status: "error" } : {})), bundles, true)).toMatchObject({ ok: false });
  });

  it("without bundles on disk judges the installed rows alone, as before", () => {
    expect(pluginsCheck([row(bundles[0]!)], [])).toMatchObject({ ok: true, detail: "kyoube.agent-rules@2.0.0=ready" });
  });
});

describe("pluginWatcherAlive", () => {
  it("is true while an ensure-plugins --watch process runs", async () => {
    expect(await pluginWatcherAlive(async () => [server, watcher, doctorItself])).toBe(true);
  });

  it("is false without one: a one-shot ensure-plugins, doctor itself, or a process list it cannot read", async () => {
    expect(await pluginWatcherAlive(async () => [server, doctorItself])).toBe(false);
    expect(await pluginWatcherAlive(async () => [[NODE, "/opt/kyoube/bootstrap/cli.js", "ensure-plugins"]])).toBe(false);
    expect(await pluginWatcherAlive(async () => { throw new Error("EACCES"); })).toBe(false);
  });
});
