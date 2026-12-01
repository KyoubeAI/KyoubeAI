import { mkdtemp, readFile, rm, writeFile, mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { classicLayoutEnabled, layoutPass, runLayout, type LayoutDeps } from "../src/commands/layout.js";
import { LAYOUT_LOCK_KEY, LIST_USER_IDS_SQL, openLayoutDb, READY_SQL, SET_CLASSIC_SQL, type LayoutDb, type LayoutTx } from "../src/layout/core-db.js";
import { readRecord, resolveRecordPath, writeRecord } from "../src/layout/record.js";

const NOW = new Date("2026-11-26T10:00:00Z");

interface Row { classic: boolean; coordinator: boolean; other: string }

/** The core's table in memory: a transaction works on a copy that replaces the table only on commit. */
class FakeCore implements LayoutDb {
  rows = new Map<string, Row>();
  ready = true;
  failSetClassic = false;
  failCommit = false;
  transactions = 0;
  writes: string[][] = [];
  reads = 0;
  constructor(public users: string[]) {}
  async transaction<T>(fn: (tx: LayoutTx) => Promise<T>): Promise<T> {
    this.transactions += 1;
    const work = new Map([...this.rows].map(([id, row]) => [id, { ...row }]));
    const tx: LayoutTx = {
      ready: async () => { this.reads += 1; return this.ready; },
      listUserIds: async () => { this.reads += 1; return [...this.users]; },
      setClassic: async (ids) => {
        if (this.failSetClassic) throw new Error("write failed");
        this.writes.push(ids);
        const changed: string[] = [];
        for (const id of ids) {
          const row = work.get(id);
          if (!row) { work.set(id, { classic: true, coordinator: false, other: "default" }); changed.push(id); }
          else if (!row.classic) { row.classic = true; row.coordinator = false; changed.push(id); }
        }
        return changed;
      },
    };
    const result = await fn(tx);
    if (this.failCommit) throw new Error("commit failed");
    this.rows = work;
    return result;
  }
  /** What the person does in Settings. */
  choose(id: string, classic: boolean) { this.rows.set(id, { classic, coordinator: !classic, other: "default" }); }
}

let dir: string;
let file: string;
let lines: string[];
beforeEach(async () => { dir = await mkdtemp(path.join(tmpdir(), "kyoube-layout-")); file = resolveRecordPath(dir); lines = []; });
afterEach(async () => { await rm(dir, { recursive: true, force: true }); });

const recorded = async () => Object.keys(JSON.parse(await readFile(file, "utf8")).handled).sort();

describe("layoutPass", () => {
  it("puts a person never seen on Classic and records them", async () => {
    const core = new FakeCore(["a"]);
    expect(await layoutPass(core, file, NOW)).toEqual({ status: "done", recorded: 1, changed: 1 });
    expect(core.rows.get("a")).toMatchObject({ classic: true, coordinator: false });
    expect(await recorded()).toEqual(["a"]);
  });

  it("leaves someone who chose Coordinator themselves after they were recorded", async () => {
    const core = new FakeCore(["a"]);
    await layoutPass(core, file, NOW);
    core.choose("a", false);
    expect(await layoutPass(core, file, NOW)).toEqual({ status: "done", recorded: 0, changed: 0 });
    expect(core.rows.get("a")).toMatchObject({ classic: false, coordinator: true });
    expect(core.writes).toEqual([["a"]]);
  });

  it("records someone already on Classic without writing their row", async () => {
    const core = new FakeCore(["a"]);
    core.rows.set("a", { classic: true, coordinator: false, other: "theirs" });
    expect(await layoutPass(core, file, NOW)).toEqual({ status: "done", recorded: 1, changed: 0 });
    expect(core.rows.get("a")).toEqual({ classic: true, coordinator: false, other: "theirs" });
    expect(await recorded()).toEqual(["a"]);
  });

  it("changes only the layout of a row that says Coordinator, whatever else the row holds", async () => {
    const core = new FakeCore(["a"]);
    core.rows.set("a", { classic: false, coordinator: true, other: "kept" });
    await layoutPass(core, file, NOW);
    expect(core.rows.get("a")).toEqual({ classic: true, coordinator: false, other: "kept" });
  });

  it("sets a person who appears on a later pass once, and nobody twice", async () => {
    const core = new FakeCore(["a"]);
    await layoutPass(core, file, NOW);
    core.users.push("b");
    expect(await layoutPass(core, file, NOW)).toEqual({ status: "done", recorded: 1, changed: 1 });
    expect(await layoutPass(core, file, NOW)).toEqual({ status: "done", recorded: 0, changed: 0 });
    expect(core.writes).toEqual([["a"], ["b"]]);
    expect(await recorded()).toEqual(["a", "b"]);
  });

  it("survives a restart: the record on disk is what decides", async () => {
    const first = new FakeCore(["a"]);
    await layoutPass(first, file, NOW);
    first.choose("a", false);
    const afterRestart = new FakeCore(["a"]);
    afterRestart.rows = first.rows;
    await layoutPass(afterRestart, file, NOW);
    expect(afterRestart.writes).toEqual([]);
    expect(afterRestart.rows.get("a")?.classic).toBe(false);
  });

  it("is quiet and does nothing while the core's tables are not there yet, and works once they are", async () => {
    const core = new FakeCore(["a"]);
    core.ready = false;
    expect(await layoutPass(core, file, NOW)).toEqual({ status: "waiting" });
    await expect(readFile(file, "utf8")).rejects.toThrow();
    core.ready = true;
    expect(await layoutPass(core, file, NOW)).toEqual({ status: "done", recorded: 1, changed: 1 });
  });

  it("rolls the rows back, and records nobody, when the write fails", async () => {
    const core = new FakeCore(["a"]);
    core.failSetClassic = true;
    await expect(layoutPass(core, file, NOW)).rejects.toThrow("write failed");
    await expect(readFile(file, "utf8")).rejects.toThrow();
    core.failSetClassic = false;
    expect(await layoutPass(core, file, NOW)).toEqual({ status: "done", recorded: 1, changed: 1 });
  });

  it("rolls the rows back when the record cannot be written, so nothing is half done", async () => {
    const core = new FakeCore(["a"]);
    await mkdir(file, { recursive: true }); // a directory where the file goes: the rename fails
    await expect(layoutPass(core, file, NOW)).rejects.toThrow();
    expect(core.rows.size).toBe(0);
  });

  it("when the commit fails after the record was written, the person stays recorded and is never flipped later", async () => {
    const core = new FakeCore(["a"]);
    core.failCommit = true;
    await expect(layoutPass(core, file, NOW)).rejects.toThrow("commit failed");
    expect(core.rows.size).toBe(0); // not on Classic: the core's own default
    expect(await recorded()).toEqual(["a"]);
    core.failCommit = false;
    core.choose("a", false);
    await layoutPass(core, file, NOW);
    expect(core.rows.get("a")?.classic).toBe(false);
  });

  it("refuses to go on from a record it cannot read, instead of treating everyone as new", async () => {
    await writeFile(file, "{ not json");
    const core = new FakeCore(["a"]);
    await expect(layoutPass(core, file, NOW)).rejects.toThrow("is not valid JSON");
    expect(core.writes).toEqual([]);
    await writeFile(file, JSON.stringify({ version: 2 }));
    await expect(layoutPass(core, file, NOW)).rejects.toThrow("is not a layout record");
  });
});

describe("the record file", () => {
  it("is synced to disk before the rename, and its directory after it", async () => {
    const calls: string[] = [];
    const real = await import("node:fs/promises");
    const fsOps = {
      mkdir: real.mkdir,
      open: async (target: string, flags: string, mode?: number) => {
        const handle = await real.open(target, flags, mode);
        return {
          writeFile: (data: string) => handle.writeFile(data),
          sync: async () => { calls.push(target.endsWith(".tmp") ? "sync file" : "sync dir"); await handle.sync(); },
          close: () => handle.close(),
        };
      },
      rename: async (from: string, to: string) => { calls.push("rename"); await real.rename(from, to); },
    };
    await writeRecord(file, { version: 1, handled: { a: "t" } }, fsOps);
    expect(calls).toEqual(["sync file", "rename", "sync dir"]);
    expect(JSON.parse(await readFile(file, "utf8")).handled).toEqual({ a: "t" });
  });

  it("refuses an empty file with the way out, instead of guessing", async () => {
    await writeFile(file, "");
    await expect(readRecord(file)).rejects.toThrow(/is empty.*restore it from a backup.*delete it/s);
    const core = new FakeCore(["a"]);
    await expect(layoutPass(core, file, NOW)).rejects.toThrow("is empty");
    expect(core.writes).toEqual([]);
  });
});

describe("a file system that cannot sync", () => {
  /** Real files, with `sync` failing for the directory, or for the temp file. */
  async function failingFs(which: "dir" | "file") {
    const real = await import("node:fs/promises");
    return {
      mkdir: real.mkdir,
      rename: real.rename,
      open: async (target: string, flags: string, mode?: number) => {
        const handle = await real.open(target, flags, mode);
        const isTemp = target.endsWith(".tmp");
        return {
          writeFile: (data: string) => handle.writeFile(data),
          sync: async () => {
            if ((which === "file") === isTemp) throw Object.assign(new Error("ENOTSUP: not supported"), { code: "ENOTSUP" });
            await handle.sync();
          },
          close: () => handle.close(),
        };
      },
    };
  }
  const logs = () => lines;

  it("still records, commits and moves the person when only the directory cannot be synced, and says so once", async () => {
    const core = new FakeCore(["a"]);
    const fs = await failingFs("dir");
    const run = (maxPasses: number) => runLayout({ watch: true }, {}, {
      dir: async () => dir, openDb: () => core, now: () => NOW, log: (line) => logs().push(line), sleep: async () => { core.users.push(`n${core.users.length}`); }, recordFs: fs, maxPasses,
    });
    await run(3);
    expect(core.rows.get("a")?.classic).toBe(true);
    expect(await recorded()).toEqual(["a", "n1", "n2"]);
    expect(lines.filter((l) => l.includes("could not be synced"))).toEqual(["kyoube: layout: the layout record is written but could not be synced to disk on this file system (ENOTSUP: not supported)"]);
    expect(lines.filter((l) => l.includes("put "))).toHaveLength(3);
  });

  it("fails the pass, records nobody, changes no row and leaves no temp file when the file itself cannot be synced", async () => {
    const core = new FakeCore(["a"]);
    await expect(layoutPass(core, file, NOW, await failingFs("file"))).rejects.toThrow("ENOTSUP");
    await expect(readFile(file, "utf8")).rejects.toThrow();
    expect(core.rows.size).toBe(0);
    const { readdir } = await import("node:fs/promises");
    expect(await readdir(dir)).toEqual([]);
  });
});

describe("kyoube layout", () => {
  function deps(db: LayoutDb, extra: Partial<LayoutDeps> = {}): Partial<LayoutDeps> {
    return { dir: async () => dir, openDb: () => db, now: () => NOW, log: (line) => lines.push(line), sleep: async () => {}, ...extra };
  }

  it("logs one line when it changes someone and nothing on the passes that have nothing to do", async () => {
    const core = new FakeCore(["a", "b"]);
    expect(await runLayout({ watch: true }, {}, deps(core, { maxPasses: 3 }))).toBe(0);
    expect(lines).toEqual(["kyoube: layout: put 2 people on the Classic layout (their own choice stands from now on)"]);
  });

  it("logs nothing for people already on Classic", async () => {
    const core = new FakeCore(["a"]);
    core.choose("a", true);
    await runLayout({ watch: true }, {}, deps(core, { maxPasses: 1 }));
    expect(lines).toEqual([]);
  });

  it("picks up a person who appears on a later pass", async () => {
    const core = new FakeCore(["a"]);
    let passes = 0;
    await runLayout({ watch: true }, {}, deps(core, { maxPasses: 2, sleep: async () => { passes += 1; core.users.push("b"); } }));
    expect(passes).toBe(1);
    expect(core.rows.get("b")?.classic).toBe(true);
    expect(lines).toHaveLength(2);
  });

  it("does not log while the core is not ready, nor retry noisily", async () => {
    const core = new FakeCore(["a"]);
    core.ready = false;
    await runLayout({ watch: true }, {}, deps(core, { maxPasses: 3 }));
    expect(lines).toEqual([]);
    expect(core.transactions).toBe(3);
  });

  it("says once, after ten minutes of waiting, that it is still waiting for the core's layout column, and nothing more while it waits", async () => {
    // A later core that renames the column would otherwise leave the loop waiting for ever, silently.
    const core = new FakeCore(["a"]);
    core.ready = false;
    let passes = 0;
    // One pass a minute: 11 passes in, ten minutes of waiting have gone by.
    await runLayout({ watch: true }, {}, deps(core, { maxPasses: 30, sleep: async () => { passes += 1; if (passes === 25) core.ready = true; } }));
    expect(lines).toEqual([
      expect.stringContaining("still waiting for the core's layout setting"),
      "kyoube: layout: put 1 person on the Classic layout (their own choice stands from now on)",
    ]);
    expect(lines[0]).toContain("user_workspace_preferences.classic_workspace_enabled");
    expect(lines[0]).toContain("nobody is being put on the Classic layout");
  });

  it("says nothing when the core's tables arrive within ten minutes", async () => {
    const core = new FakeCore(["a"]);
    core.ready = false;
    let passes = 0;
    await runLayout({ watch: true }, {}, deps(core, { maxPasses: 12, sleep: async () => { passes += 1; if (passes === 9) core.ready = true; } }));
    expect(lines).toEqual(["kyoube: layout: put 1 person on the Classic layout (their own choice stands from now on)"]);
  });

  it("says the directory-sync warning again after a pass that recorded someone cleanly", async () => {
    const core = new FakeCore(["a"]);
    const real = await import("node:fs/promises");
    let pass = 0;
    // The directory sync fails on passes 1 and 3, and works on pass 2; each pass records a new person.
    const fs = {
      mkdir: real.mkdir,
      rename: real.rename,
      open: async (target: string, flags: string, mode?: number) => {
        const handle = await real.open(target, flags, mode);
        return {
          writeFile: (data: string) => handle.writeFile(data),
          sync: async () => {
            if (!target.endsWith(".tmp") && pass !== 2) throw Object.assign(new Error("ENOTSUP: not supported"), { code: "ENOTSUP" });
            await handle.sync();
          },
          close: () => handle.close(),
        };
      },
    };
    const dirFn = async () => { pass += 1; return dir; };
    await runLayout({ watch: true }, {}, deps(core, { dir: dirFn, recordFs: fs, maxPasses: 3, sleep: async () => { core.users.push(`n${core.users.length}`); } }));
    expect(lines.filter((l) => l.includes("could not be synced"))).toHaveLength(2);
    expect(lines.filter((l) => l.includes("put "))).toHaveLength(3);
  });

  it("--once logs the directory-sync warning, still moves the person and exits 0", async () => {
    const core = new FakeCore(["a"]);
    const real = await import("node:fs/promises");
    const fs = {
      mkdir: real.mkdir,
      rename: real.rename,
      open: async (target: string, flags: string, mode?: number) => {
        const handle = await real.open(target, flags, mode);
        return {
          writeFile: (data: string) => handle.writeFile(data),
          sync: async () => { if (!target.endsWith(".tmp")) throw Object.assign(new Error("ENOTSUP: not supported"), { code: "ENOTSUP" }); await handle.sync(); },
          close: () => handle.close(),
        };
      },
    };
    expect(await runLayout({ once: true }, {}, deps(core, { recordFs: fs }))).toBe(0);
    expect(lines).toEqual([
      "kyoube: layout: the layout record is written but could not be synced to disk on this file system (ENOTSUP: not supported)",
      "kyoube: layout: put 1 person on the Classic layout (their own choice stands from now on)",
    ]);
    expect(core.rows.get("a")?.classic).toBe(true);
    expect(await recorded()).toEqual(["a"]);
  });

  it("logs a failure once however many passes repeat it, and recovers", async () => {
    const core = new FakeCore(["a"]);
    core.failSetClassic = true;
    let n = 0;
    await runLayout({ watch: true }, {}, deps(core, { maxPasses: 4, sleep: async () => { n += 1; if (n === 3) core.failSetClassic = false; } }));
    expect(lines).toEqual([
      "kyoube: layout: could not put new people on the Classic layout: write failed",
      "kyoube: layout: put 1 person on the Classic layout (their own choice stands from now on)",
    ]);
  });

  it("logs the same failure again after a pass that only waited for the core", async () => {
    const core = new FakeCore(["a"]);
    core.failSetClassic = true;
    let n = 0;
    // Pass 1 fails, pass 2 finds the core not ready, pass 3 fails the same way, pass 4 gets through.
    const sleep = async () => { n += 1; if (n === 1) core.ready = false; if (n === 2) core.ready = true; if (n === 3) core.failSetClassic = false; };
    await runLayout({ watch: true }, {}, deps(core, { maxPasses: 4, sleep }));
    expect(lines).toEqual([
      "kyoube: layout: could not put new people on the Classic layout: write failed",
      "kyoube: layout: could not put new people on the Classic layout: write failed",
      "kyoube: layout: put 1 person on the Classic layout (their own choice stands from now on)",
    ]);
  });

  it("with KYOUBE_CLASSIC_LAYOUT=off reads and writes nothing, in --watch and --once", async () => {
    const core = new FakeCore(["a"]);
    let opened = 0;
    for (const flags of [{ watch: true }, { once: true }] as Array<Record<string, true>>) {
      expect(await runLayout(flags, { KYOUBE_CLASSIC_LAYOUT: "off" }, deps(core, { openDb: () => { opened += 1; return core; } }))).toBe(0);
    }
    expect(opened).toBe(0);
    expect(core.reads).toBe(0);
    expect(core.rows.size).toBe(0);
    await expect(readFile(file, "utf8")).rejects.toThrow();
    expect(lines).toHaveLength(2);
  });

  it("reads the off switch the way the other settings are read", () => {
    expect(classicLayoutEnabled({})).toBe(true);
    expect(classicLayoutEnabled({ KYOUBE_CLASSIC_LAYOUT: "on" })).toBe(true);
    expect(classicLayoutEnabled({ KYOUBE_CLASSIC_LAYOUT: " OFF " })).toBe(false);
  });

  it("--once reports a failure and a not-ready core", async () => {
    const core = new FakeCore(["a"]);
    core.ready = false;
    expect(await runLayout({ once: true }, {}, deps(core))).toBe(0);
    expect(lines).toEqual(["kyoube: layout: the core's database is not set up yet; nothing done"]);
    core.ready = true;
    core.failSetClassic = true;
    expect(await runLayout({ once: true }, {}, deps(core))).toBe(1);
  });

  it("keeps going when the config cannot be read on the first pass, and does its work on the second", async () => {
    const core = new FakeCore(["a"]);
    let reads = 0;
    const dirFn = async () => { reads += 1; if (reads === 1) throw new Error("config.json missing"); return dir; };
    expect(await runLayout({ watch: true }, {}, deps(core, { dir: dirFn, maxPasses: 3 }))).toBe(0);
    expect(lines).toEqual([
      "kyoube: layout: could not put new people on the Classic layout: config.json missing",
      "kyoube: layout: put 1 person on the Classic layout (their own choice stands from now on)",
    ]);
  });

  it("needs a flag", async () => {
    expect(await runLayout({}, {}, deps(new FakeCore([])))).toBe(1);
  });
});

describe("openLayoutDb (what is sent to the database)", () => {
  function fakePool(answers: Record<string, unknown[]>, failOn?: string) {
    const log: string[] = [];
    const client = {
      query: async (sql: string, params?: unknown[]) => {
        log.push(params ? `${sql} ${JSON.stringify(params)}` : sql);
        if (failOn && sql.startsWith(failOn)) throw new Error("boom");
        return { rows: answers[sql] ?? [] };
      },
      release: () => log.push("release"),
    };
    return { log, pool: { connect: async () => client, end: async () => {}, on: () => {} } };
  }

  it("takes the shared lock, runs the pass and commits, in that order", async () => {
    const { log, pool } = fakePool({ [READY_SQL]: [{ ready: true }], [LIST_USER_IDS_SQL]: [{ id: "a" }], [SET_CLASSIC_SQL]: [{ user_id: "a" }] });
    const result = await openLayoutDb("postgres://x", () => pool as never).transaction(async (tx) => ({ ready: await tx.ready(), users: await tx.listUserIds(), changed: await tx.setClassic(["a"]) }));
    expect(result).toEqual({ ready: true, users: ["a"], changed: ["a"] });
    expect(log).toEqual(["BEGIN", `SELECT pg_advisory_xact_lock($1) [${LAYOUT_LOCK_KEY}]`, READY_SQL, LIST_USER_IDS_SQL, `${SET_CLASSIC_SQL} [["a"]]`, "COMMIT", "release"]);
  });

  it("rolls back when the pass throws", async () => {
    const { log, pool } = fakePool({});
    await expect(openLayoutDb("postgres://x", () => pool as never).transaction(async () => { throw new Error("stop"); })).rejects.toThrow("stop");
    expect(log).toEqual(["BEGIN", `SELECT pg_advisory_xact_lock($1) [${LAYOUT_LOCK_KEY}]`, "ROLLBACK", "release"]);
  });

  it("writes nothing for an empty list", async () => {
    const { log, pool } = fakePool({});
    await openLayoutDb("postgres://x", () => pool as never).transaction((tx) => tx.setClassic([]));
    expect(log.some((entry) => entry.includes("user_workspace_preferences"))).toBe(false);
  });

  it("the write names only the layout columns and updates only a row that is not on Classic", () => {
    expect(SET_CLASSIC_SQL).toContain("DO UPDATE SET classic_workspace_enabled = true, coordinator_workspace_enabled = false, updated_at = now() WHERE user_workspace_preferences.classic_workspace_enabled = false");
    expect(SET_CLASSIC_SQL).not.toMatch(/DELETE|TRUNCATE/i);
  });
});
