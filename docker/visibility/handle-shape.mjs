// Build-time check (docker/Dockerfile) of the core's database handles, as the need-to-know decision
// tells them apart (packages/visibility/src/core-entry.ts, `outsideTransaction`): a read nobody
// waits for is started only on the core's pooled database, never on a transaction, which its caller
// may have committed or rolled back by the time the read runs. The rule rests on drizzle's shapes:
// `$client` on the database alone, `rollback` on a transaction alone. A core whose transactions
// carried `$client` and lost `rollback` would have them taken for the database; this fails the
// build before such an image exists.
//
// The handles are the core's own, not stand-ins: the database from its `createDb`
// (packages/db/src/client.ts, with the wrappers it installs), on a URL nothing is ever asked of
// (postgres-js connects on its first query, and none is sent), and a transaction and a savepoint
// made through that database's own `transaction` methods, with the connection's begin and savepoint
// answered here instead of by a server.
//
// Usage, from the core's /app: node --import ./server/node_modules/tsx/dist/loader.mjs
//   handle-shape.mjs [decide.mjs] [server dir]
import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";

const [decide = "/opt/kyoube/visibility/decide.mjs", server = "/app/server"] = process.argv.slice(2);

function fail(message) {
  console.error(`visibility handle check: ${message}`);
  process.exit(1);
}

const { outsideTransaction } = await import(pathToFileURL(decide).href);
if (typeof outsideTransaction !== "function") fail(`${decide} exports no outsideTransaction`);
const client = createRequire(`${server}/package.json`).resolve("@paperclipai/db/client");
const { createDb } = await import(pathToFileURL(client).href);
if (typeof createDb !== "function") fail(`${client} exports no createDb`);

const db = createDb("postgres://kyoube-check:unused@127.0.0.1:9/kyoube_check");
const connection = db?.$client;
if (typeof connection?.begin !== "function") fail("the database's $client is not a postgres-js client with begin()");
// What a server would hand the callbacks: a connection inside a transaction, which can open a savepoint.
const inTransaction = { savepoint: (work) => work(inTransaction) };
connection.begin = (work) => work(inTransaction);
let transaction;
let savepoint;
await db.transaction(async (tx) => {
  transaction = tx;
  await tx.transaction(async (inner) => { savepoint = inner; });
});

function check(what, handle, expected) {
  const found = {
    $client: handle?.$client !== undefined && handle?.$client !== null,
    rollback: typeof handle === "object" && handle !== null && "rollback" in handle,
    select: typeof handle?.select === "function",
    transaction: typeof handle?.transaction === "function",
    outsideTransaction: outsideTransaction(handle),
  };
  for (const [key, value] of Object.entries(expected)) {
    if (found[key] !== value) fail(`${what}: ${key} is ${found[key]}, expected ${value} (${JSON.stringify(found)})`);
  }
}
check("the database", db, { $client: true, rollback: false, select: true, transaction: true, outsideTransaction: true });
check("a transaction", transaction, { $client: false, rollback: true, outsideTransaction: false });
check("a savepoint", savepoint, { $client: false, rollback: true, outsideTransaction: false });
console.log("visibility handle shapes ok: $client on the database only, rollback on transactions and savepoints only");
process.exit(0);
