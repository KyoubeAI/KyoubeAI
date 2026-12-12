import { mkdir, mkdtemp, readdir, readFile, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { createKeptToolsStore, resolveKeptToolsPath } from "../src/plugin-tools-kept.js";
import type { KeptToolsConnection } from "../src/plugin-tools.js";

const kept = (connectionId: string, extra: Partial<KeptToolsConnection> = {}): KeptToolsConnection => ({
  connectionId,
  keptAt: "2026-12-12T10:00:00.000Z",
  status: "active",
  enabled: true,
  tools: ["data_query"],
  askFirst: [],
  access: "all_agents",
  ...extra,
});

async function home() {
  return mkdtemp(path.join(os.tmpdir(), "kyoube-kept-tools-"));
}

describe("the kept Kyoube tools connections on the home volume", () => {
  it("live next to the agent-rules state", () => {
    expect(resolveKeptToolsPath("/kyoubeai")).toBe("/kyoubeai/.kyoube/kyoube-tools-kept.json");
  });

  it("read as none before anything was kept", async () => {
    expect(await createKeptToolsStore(resolveKeptToolsPath(await home())).read()).toEqual({});
  });

  it("are written whole, readable by the owner only, and read back", async () => {
    const file = resolveKeptToolsPath(await home());
    const store = createKeptToolsStore(file);
    const entries = [kept("k1"), kept("k2", { enabled: false, access: { agentIds: ["a1"] }, restoring: { connectionId: "n1", finished: true } })];
    await store.edit((companies) => { companies.c1 = entries; });
    expect(await store.read()).toEqual({ c1: entries });
    expect(JSON.parse(await readFile(file, "utf8"))).toEqual({ version: 1, companies: { c1: entries } });
    expect((await stat(file)).mode & 0o777).toBe(0o600);
    expect(await readdir(path.dirname(file))).toEqual(["kyoube-tools-kept.json"]);
  });

  it("are edited on what the file holds now, so what another process kept in between stays", async () => {
    const file = resolveKeptToolsPath(await home());
    const mine = createKeptToolsStore(file);
    const theirs = createKeptToolsStore(file);
    await mine.edit((companies) => { companies.c1 = [kept("k1")]; });
    await theirs.edit((companies) => { companies.c2 = [kept("k2")]; });
    await mine.edit((companies) => { delete companies.c1; });
    expect(await mine.read()).toEqual({ c2: [kept("k2")] });
  });

  it("read a broken file as none, and say so", async () => {
    const file = resolveKeptToolsPath(await home());
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, "{ not json");
    const warnings: string[] = [];
    expect(await createKeptToolsStore(file, (line) => warnings.push(line)).read()).toEqual({});
    expect(warnings).toEqual([expect.stringMatching(/^kyoube: ignoring malformed .*kyoube-tools-kept\.json/)]);
  });

  it("leave out an entry that is not a kept connection, and say so", async () => {
    const file = resolveKeptToolsPath(await home());
    await mkdir(path.dirname(file), { recursive: true });
    const bad = [
      { ...kept("k2"), enabled: "yes" },
      { ...kept("k3"), access: { agentIds: [1] } },
      { ...kept("k4"), tools: "data_query" },
      { ...kept("k5"), restoring: { connectionId: "n1" } },
      "k6",
    ];
    await writeFile(file, JSON.stringify({ version: 1, companies: { c1: [kept("k1"), ...bad], c2: "nothing", c3: [kept("k7", { access: "all_agents" })] } }));
    const warnings: string[] = [];
    expect(await createKeptToolsStore(file, (line) => warnings.push(line)).read()).toEqual({ c1: [kept("k1")], c3: [kept("k7")] });
    expect(warnings).toEqual([expect.stringMatching(/ignoring 6 unreadable entries/)]);
  });

  it("say so once for each content of the file, however often they are read", async () => {
    const file = resolveKeptToolsPath(await home());
    await mkdir(path.dirname(file), { recursive: true });
    const warnings: string[] = [];
    const store = createKeptToolsStore(file, (line) => warnings.push(line));
    const readTwice = async () => { await store.read(); await store.read(); };
    await writeFile(file, "{ not json");
    await readTwice();
    await writeFile(file, "{ still not json");
    await readTwice();
    await writeFile(file, JSON.stringify({ version: 1, companies: { c1: ["k1"] } }));
    await readTwice();
    // Mended, then broken the same way again: said again.
    await writeFile(file, JSON.stringify({ version: 1, companies: {} }));
    await readTwice();
    await writeFile(file, "{ not json");
    await readTwice();
    expect(warnings).toEqual([
      expect.stringMatching(/^kyoube: ignoring malformed /),
      expect.stringMatching(/^kyoube: ignoring malformed /),
      expect.stringMatching(/ignoring 1 unreadable entries/),
      expect.stringMatching(/^kyoube: ignoring malformed /),
    ]);
  });
});
