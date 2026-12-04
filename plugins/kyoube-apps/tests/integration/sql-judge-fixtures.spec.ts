import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import type { PoolClient, QueryConfig } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { SchemaService } from "../../src/data/schema-service.js";
import { catalogQuery, collectReferences, judgeReferences, JudgeRefusal, SUPPORTED_POSTGRES_MAJORS, type CatalogRow } from "../../src/data/sql-judge.js";
import { ensureCompany, resetCompanyCache, type CompanyScope } from "../../src/db/company-scope.js";
import { migrationsDirFrom, runMetaMigrations } from "../../src/db/migrate.js";
import { analyseStatement } from "../../src/db/sql-probe.js";
import { createTestDatabase } from "./setup.js";
import { FIXTURES, JUDGE_TABLES, type JudgeFixture } from "./sql-judge-statements.js";

/**
 * The trees the unit tests judge (tests/unit/sql-judge.spec.ts) are recorded from a real server,
 * one file per supported major version, and this keeps them honest: each recorded tree must be what
 * this server stores for its statement today, and the judge must say of the live tree what the
 * fixture list expects. `KYOUBE_SQL_JUDGE_FIXTURES=write` records them again (after a change to
 * FIXTURES, or for a new major version).
 */
const A = "7a7a7a7a-7a7a-4a7a-8a7a-7a7a7a7a7a7a";

export interface RecordedTree { name: string; sql: string; tree: string; locked: number[]; facts: CatalogRow[]; expect: "accepted" | { kind: string; subject: string } }
export interface RecordedTrees { serverVersion: string; own: string; trees: RecordedTree[] }

let db: Awaited<ReturnType<typeof createTestDatabase>>;
let scope: CompanyScope;
let client: PoolClient;
let major: number;
let serverVersion: string;

beforeAll(async () => {
  db = await createTestDatabase();
  resetCompanyCache();
  await runMetaMigrations(db.pool, migrationsDirFrom(import.meta.url.replace("tests/integration/sql-judge-fixtures.spec.ts", "src/db/migrate.ts")));
  const schema = new SchemaService(db.pool);
  scope = await ensureCompany(db.pool, A);
  for (const [name, fields] of Object.entries(JUDGE_TABLES)) await schema.createTable(scope, { name, fields: fields as never }, { kind: "user", id: "u1" });
  client = await db.pool.connect();
  serverVersion = (await client.query<{ server_version: string }>("SHOW server_version")).rows[0]!.server_version;
  major = Number(serverVersion.split(".")[0]);
  // Things a company's schema never holds in a real installation (the plugin makes tables there and
  // nothing else), made here as the company's role so that a statement can name them.
  await client.query(`SET ROLE "${scope.role}"`);
  await client.query(`CREATE FUNCTION "${scope.schema}".own_lower(text) RETURNS text LANGUAGE sql IMMUTABLE RETURN pg_catalog.lower($1)`);
  await client.query(`CREATE FUNCTION "${scope.schema}".lower(text) RETURNS text LANGUAGE sql IMMUTABLE RETURN pg_catalog.upper($1)`);
  await client.query(`CREATE OPERATOR "${scope.schema}".%%% (LEFTARG = text, RIGHTARG = text, FUNCTION = pg_catalog.textcat)`);
  await client.query(`CREATE COLLATION "${scope.schema}".own_collation FROM "C"`);
  await client.query(`CREATE DOMAIN "${scope.schema}".own_domain AS text`);
  await client.query(`CREATE VIEW "${scope.schema}".orders_view AS SELECT ref FROM "${scope.schema}".orders`);
  await client.query("RESET ROLE");
}, 60_000);
afterAll(async () => {
  client?.release();
  await db.close();
});

const extended = (text: string): QueryConfig => ({ text, queryMode: "extended" }) as QueryConfig;

/** The tree this server stores for a fixture's statement, with the tables locked for it and what the catalog says of its references. */
async function record(fixture: JudgeFixture): Promise<RecordedTree> {
  const sql = fixture.sql.replaceAll("OWN", `"${scope.schema}"`);
  await client.query("BEGIN");
  try {
    await client.query(`SET LOCAL standard_conforming_strings = on; SET LOCAL search_path TO "${scope.schema}", pg_temp; SET LOCAL ROLE "${scope.role}"`);
    const locked = (await client.query<{ oid: number }>(
      "SELECT c.oid::int AS oid FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = $1 AND c.relkind = 'r' ORDER BY 1", [scope.schema],
    )).rows.map((row) => row.oid);
    let tree: string;
    if (fixture.bare) {
      await client.query(extended(`CREATE FUNCTION pg_temp.kyoube_bare() RETURNS void LANGUAGE sql BEGIN ATOMIC ${sql}; END`));
      tree = (await client.query<{ body: string }>("SELECT prosqlbody::text AS body FROM pg_catalog.pg_proc WHERE proname = 'kyoube_bare' AND pronamespace = pg_my_temp_schema()")).rows[0]!.body;
    } else {
      tree = (await analyseStatement(client, sql)).body;
    }
    let facts: CatalogRow[] = [];
    try {
      const lookup = catalogQuery(collectReferences(tree, major));
      facts = (await client.query<CatalogRow>(lookup.text, lookup.values)).rows.map((row) => ({ ...row, oid: Number(row.oid), ref: Number(row.ref), rel: Number(row.rel) }));
    } catch (error) {
      if (!(error instanceof JudgeRefusal)) throw error;
    }
    return { name: fixture.name, sql: fixture.sql, tree, locked, facts, expect: "accepted" };
  } finally {
    await client.query("ROLLBACK");
  }
}

function verdict(recorded: Pick<RecordedTree, "tree" | "facts" | "locked">): "accepted" | { kind: string; subject: string } {
  try {
    judgeReferences(collectReferences(recorded.tree, major), recorded.facts, new Set(recorded.locked));
    return "accepted";
  } catch (error) {
    if (!(error instanceof JudgeRefusal)) throw error;
    return { kind: error.kind, subject: error.subject };
  }
}

/**
 * A tree with every number a database assigns for itself (16384 and above) replaced by its order of appearance,
 * and a constant's bytes written unsigned: Postgres prints them as C chars, so the byte 0xE9 is 233 on ARM (where
 * the fixtures are recorded) and -23 on x86 (a GitHub runner). The judge only counts them (sql-node-text.ts).
 */
function normalised(tree: string): string {
  const seen = new Map<string, number>();
  return tree.replace(/(:constvalue \d+ \[)([-\d ]*)\]/g, (_, head: string, bytes: string) => `${head}${bytes.replace(/-\d+/g, (byte) => String(256 + Number(byte)))}]`).replace(/(?<=[\s(])\d{5,}(?=[\s)}])/g, (number) => {
    if (Number(number) < 16384) return number;
    if (!seen.has(number)) seen.set(number, seen.size);
    return `#${seen.get(number)}`;
  });
}

const fixtureFile = (): string => fileURLToPath(new URL(`../unit/fixtures/sql-judge-${major}.json`, import.meta.url));

describe("the trees recorded for the judge's unit tests", () => {
  it("runs on a Postgres version the judge supports", () => {
    expect(SUPPORTED_POSTGRES_MAJORS).toContain(major);
  });

  it("gets from this server, for every fixture, a tree the judge reads and judges as the fixture says", async () => {
    const trees: RecordedTree[] = [];
    const wrong: string[] = [];
    for (const fixture of FIXTURES) {
      let recorded: RecordedTree;
      try {
        recorded = await record(fixture);
      } catch (error) {
        wrong.push(`${fixture.name}: Postgres would not analyse it (${(error as Error).message})`);
        continue;
      }
      const got = verdict(recorded);
      const said = got === "accepted" ? "accepted" : `${got.kind} [${got.subject}]`;
      if (fixture.expect === "accepted" || got === "accepted") {
        if (fixture.expect !== got) wrong.push(`${fixture.name}: ${said}`);
      } else if (got.kind !== fixture.expect.kind || (typeof fixture.expect.subject === "string" ? got.subject !== fixture.expect.subject : !fixture.expect.subject.test(got.subject))) {
        wrong.push(`${fixture.name}: ${said}`);
      }
      trees.push({ ...recorded, expect: got });
    }
    expect(wrong).toEqual([]);
    if (process.env.KYOUBE_SQL_JUDGE_FIXTURES === "write") {
      // One tree to a line, so a change to one fixture is one line of a diff.
      writeFileSync(fixtureFile(), `{"serverVersion": ${JSON.stringify(serverVersion)}, "own": ${JSON.stringify(scope.schema)}, "trees": [\n${trees.map((tree) => JSON.stringify(tree)).join(",\n")}\n]}\n`);
    }
    // The recorded file is this server's: the same statements, the same trees but for the OIDs this database assigned.
    expect(existsSync(fixtureFile()), `no recorded trees for Postgres ${major}: run with KYOUBE_SQL_JUDGE_FIXTURES=write`).toBe(true);
    const recorded = JSON.parse(readFileSync(fixtureFile(), "utf8")) as RecordedTrees;
    expect(recorded.trees.map((tree) => tree.name)).toEqual(FIXTURES.map((fixture) => fixture.name));
    for (const [index, live] of trees.entries()) {
      const stored = recorded.trees[index]!;
      expect(stored.sql, live.name).toBe(live.sql);
      expect(normalised(stored.tree.replaceAll(recorded.own, "OWN")), live.name).toBe(normalised(live.tree.replaceAll(scope.schema, "OWN")));
      // A refusal that names an object of this database names it by an OID the database assigned.
      const said = (expect: RecordedTree["expect"]): string => (expect === "accepted" ? expect : `${expect.kind} [${expect.subject.replace(/\d{5,}/g, "#")}]`);
      expect(said(stored.expect), live.name).toBe(said(live.expect));
    }
  }, 120_000);
});
