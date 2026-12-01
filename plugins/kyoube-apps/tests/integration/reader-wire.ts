import { connect, createServer, type Socket } from "node:net";

/** One message a session sent the database: a simple query ("Q") or the text of an extended-protocol Parse ("P"). */
export interface SentStatement {
  type: "Q" | "P";
  text: string;
}

/**
 * A relay in front of the test database for sql_select's own sessions. SqlReader logs in with a
 * connection string of its own (src/db/sql-reader.ts), so the statement's bytes travel on the
 * reader's connection and never on the plugin's pool: a test that wants to see what sql_select sends
 * and receives gives the reader `url` and reads it here.
 *
 * - `received()`: the bytes the database sent back, over every session so far, as the worker's
 *   socket counts them.
 * - `sent()`: each statement text the sessions sent, in order (startup and authentication aside).
 * - `sessions()`: how many sessions were opened through it.
 *
 * Both directions go through `pipe`, so a slow reader slows the database, as on a real socket.
 */
export interface ReaderWire {
  url: string;
  received(): number;
  sent(): SentStatement[];
  sessions(): number;
  reset(): void;
  close(): Promise<void>;
}

/** Reads the frontend's messages off one session's stream: the startup message has no type byte, every later one has. */
function frontendReader(onStatement: (statement: SentStatement) => void): (chunk: Buffer) => void {
  let pending: Buffer = Buffer.alloc(0);
  let started = false;
  return (chunk) => {
    pending = pending.length === 0 ? chunk : Buffer.concat([pending, chunk]);
    for (;;) {
      if (!started) {
        if (pending.length < 4) return;
        const length = pending.readInt32BE(0);
        if (pending.length < length) return;
        pending = pending.subarray(length);
        started = true;
        continue;
      }
      if (pending.length < 5) return;
      const type = String.fromCharCode(pending[0]!);
      const length = pending.readInt32BE(1);
      if (pending.length < 1 + length) return;
      const body = pending.subarray(5, 1 + length);
      if (type === "Q") onStatement({ type, text: body.subarray(0, body.indexOf(0)).toString("utf8") });
      if (type === "P") {
        const name = body.indexOf(0);
        onStatement({ type, text: body.subarray(name + 1, body.indexOf(0, name + 1)).toString("utf8") });
      }
      pending = pending.subarray(1 + length);
    }
  };
}

export async function readerWire(databaseUrl: string): Promise<ReaderWire> {
  const target = new URL(databaseUrl);
  let received = 0;
  let sessions = 0;
  let statements: SentStatement[] = [];
  const open = new Set<Socket>();
  const server = createServer((worker) => {
    sessions += 1;
    const database = connect(Number(target.port || 5432), target.hostname);
    open.add(worker);
    open.add(database);
    const read = frontendReader((statement) => statements.push(statement));
    worker.on("data", read);
    database.on("data", (chunk: Buffer) => { received += chunk.length; });
    worker.pipe(database);
    database.pipe(worker);
    const drop = () => { worker.destroy(); database.destroy(); open.delete(worker); open.delete(database); };
    worker.on("error", drop).on("close", drop);
    database.on("error", drop).on("close", drop);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("the relay has no TCP port");
  const url = new URL(databaseUrl);
  url.hostname = "127.0.0.1";
  url.port = String(address.port);
  return {
    url: url.toString(),
    received: () => received,
    sent: () => [...statements],
    sessions: () => sessions,
    reset() { received = 0; sessions = 0; statements = []; },
    close: () => new Promise<void>((resolve) => {
      for (const socket of open) socket.destroy();
      server.close(() => resolve());
    }),
  };
}
