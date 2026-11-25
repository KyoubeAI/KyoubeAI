import { describe, expect, it } from "vitest";
import { pluginsCheck } from "../src/commands/doctor.js";
import type { InstalledPlugin } from "../src/core-api.js";
import type { LocalPluginBundle } from "../src/plugins.js";

const NAMES = ["agent-rules", "apps", "files", "license", "notify", "studio", "terminal"];
const bundles: LocalPluginBundle[] = NAMES.map((name) => ({ dir: `/opt/kyoube/plugins/${name}`, name, pluginKey: `kyoube.${name}`, version: "2.0.0" }));
const row = (bundle: LocalPluginBundle, over: Partial<InstalledPlugin> = {}): InstalledPlugin => ({ id: `id-${bundle.name}`, pluginKey: bundle.pluginKey, version: bundle.version, status: "ready", packagePath: bundle.dir, ...over });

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

  it("without bundles on disk judges the installed rows alone, as before", () => {
    expect(pluginsCheck([row(bundles[0]!)], [])).toMatchObject({ ok: true, detail: "kyoube.agent-rules@2.0.0=ready" });
  });
});
