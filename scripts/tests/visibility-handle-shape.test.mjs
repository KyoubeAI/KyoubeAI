// scripts/tests/visibility-handle-shape.test.mjs
// The image build's check of the core's database handles (docker/visibility/handle-shape.mjs) against
// stand-in cores: one with drizzle's shapes, which passes, and doctored ones, which must fail the
// build. The build itself runs the check against the real core (docker/Dockerfile).
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const CHECK = path.join(ROOT, "docker", "visibility", "handle-shape.mjs");
let dir;
let decide;

before(async () => {
  dir = mkdtempSync(path.join(tmpdir(), "kyoube-handle-shape-"));
  // The decision as the image ships it: core-entry.ts bundled into one file, as build.mjs does.
  const esbuild = createRequire(path.join(ROOT, "packages", "visibility", "package.json"))("esbuild");
  decide = path.join(dir, "decide.mjs");
  await esbuild.build({ entryPoints: [path.join(ROOT, "packages", "visibility", "src", "core-entry.ts")], outfile: decide, bundle: true, platform: "node", format: "esm", target: ["node24"], logLevel: "silent" });
});

after(() => rmSync(dir, { recursive: true, force: true }));

/**
 * A core whose `@paperclipai/db/client` exports a `createDb` built like drizzle's postgres-js
 * driver: the database carries `$client` (whose `begin` the check answers itself) and no
 * `rollback`; a transaction and a savepoint carry `rollback` and no `$client`. The options doctor
 * one of those shapes.
 */
function core(name, { txClient = false, savepointClient = false, txRollback = true, dbClient = true, dbRollback = false } = {}) {
  const server = path.join(dir, name, "server");
  const pkg = path.join(server, "node_modules", "@paperclipai", "db");
  mkdirSync(path.join(pkg, "src"), { recursive: true });
  writeFileSync(path.join(server, "package.json"), JSON.stringify({ name: "@paperclipai/server", type: "module" }));
  writeFileSync(path.join(pkg, "package.json"), JSON.stringify({ name: "@paperclipai/db", type: "module", exports: { "./*": "./src/*.js" } }));
  writeFileSync(path.join(pkg, "src", "client.js"), `
class Transaction {
  constructor(connection, savepoint) {
    this.connection = connection;
    if (${txClient} && !savepoint) this.$client = connection;
    if (${savepointClient} && savepoint) this.$client = connection;
  }
  select() { return this; }
  transaction(work) { return this.connection.savepoint((inner) => work(new Transaction(inner, true))); }
  ${txRollback ? 'rollback() { throw new Error("rollback"); }' : ""}
}
class Database {
  select() { return this; }
  transaction(work) { return this.$client.begin((connection) => work(new Transaction(connection, false))); }
  ${dbRollback ? 'rollback() { throw new Error("rollback"); }' : ""}
}
export function createDb(url) {
  const db = new Database();
  if (${dbClient}) db.$client = { url, begin() { throw new Error("no server here"); } };
  return db;
}
`);
  return server;
}

function run(server) {
  const result = spawnSync(process.execPath, [CHECK, decide, server], { encoding: "utf8" });
  return { status: result.status, out: `${result.stdout}${result.stderr}` };
}

test("passes on drizzle's shapes: $client on the database only, rollback on transactions and savepoints only", () => {
  const { status, out } = run(core("drizzle"));
  assert.equal(status, 0, out);
  assert.match(out, /visibility handle shapes ok/);
});

test("fails the build when a transaction carries $client", () => {
  const { status, out } = run(core("tx-client", { txClient: true }));
  assert.equal(status, 1, out);
  assert.match(out, /visibility handle check: a transaction: \$client is true, expected false/);
});

test("fails the build when a transaction carries $client and no rollback, the shape the decision would take for the database", () => {
  const { status, out } = run(core("unsafe", { txClient: true, savepointClient: true, txRollback: false }));
  assert.equal(status, 1, out);
  assert.match(out, /visibility handle check: a transaction: \$client is true, expected false .*"outsideTransaction":true/);
});

test("fails the build when a savepoint carries $client", () => {
  const { status, out } = run(core("savepoint-client", { savepointClient: true }));
  assert.equal(status, 1, out);
  assert.match(out, /visibility handle check: a savepoint: \$client is true, expected false/);
});

test("fails the build when a transaction has no rollback", () => {
  const { status, out } = run(core("tx-no-rollback", { txRollback: false }));
  assert.equal(status, 1, out);
  assert.match(out, /visibility handle check: a transaction: rollback is false, expected true/);
});

test("fails the build when the database has rollback", () => {
  const { status, out } = run(core("db-rollback", { dbRollback: true }));
  assert.equal(status, 1, out);
  assert.match(out, /visibility handle check: the database: rollback is true, expected false/);
});

test("fails the build when the database has no $client", () => {
  const { status, out } = run(core("db-no-client", { dbClient: false }));
  assert.equal(status, 1, out);
  assert.match(out, /visibility handle check: the database's \$client is not a postgres-js client with begin\(\)/);
});

test("fails the build when the decision does not export outsideTransaction", () => {
  const stale = path.join(dir, "stale-decide.mjs");
  writeFileSync(stale, "export const decideBoard = () => null;\n");
  const result = spawnSync(process.execPath, [CHECK, stale, core("drizzle-again")], { encoding: "utf8" });
  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stderr, /exports no outsideTransaction/);
});
