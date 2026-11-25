import net from "node:net";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { createCoreClient, createJsonRequest } from "../src/core-api.js";
import { withPg } from "../src/pg.js";
import { assistantConnectionsCheck } from "../src/commands/doctor.js";

const sockets = new Set<net.Socket>();
const servers: net.Server[] = [];

/** A server that accepts the connection and never answers. */
async function silentServer(): Promise<string> {
  const server = net.createServer((socket) => {
    sockets.add(socket);
    socket.on("error", () => {});
    socket.on("close", () => sockets.delete(socket));
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

afterEach(async () => {
  for (const socket of sockets) socket.destroy();
  await Promise.all(servers.splice(0).map((server) => new Promise((resolve) => server.close(resolve))));
});

describe("a core that accepts the connection and never answers", () => {
  it("makes createJsonRequest reject within its timeout, saying what timed out", async () => {
    const apiBase = await silentServer();
    const request = createJsonRequest({ apiBase, timeoutMs: 150 });
    const started = Date.now();
    await expect(request("/api/plugins", { method: "POST", body: {} })).rejects.toThrow(/POST \/api\/plugins timed out after 0\.15 ?s/);
    expect(Date.now() - started).toBeLessThan(3000);
  });

  it("takes a longer timeout for one call", async () => {
    const apiBase = await silentServer();
    const request = createJsonRequest({ apiBase, timeoutMs: 5000 });
    const started = Date.now();
    await expect(request("/api/x", { timeoutMs: 100 })).rejects.toThrow(/GET \/api\/x timed out/);
    expect(Date.now() - started).toBeLessThan(3000);
  });

  it("gives the install and upgrade POSTs the long timeout", async () => {
    const apiBase = await silentServer();
    const client = createCoreClient({ apiBase, requestTimeoutMs: 5000, longRequestTimeoutMs: 120 });
    const started = Date.now();
    await expect(client.installLocalPlugin("/opt/x")).rejects.toThrow(/POST \/api\/plugins\/install timed out/);
    await expect(client.upgradePlugin("p1")).rejects.toThrow(/POST \/api\/plugins\/p1\/upgrade timed out/);
    expect(Date.now() - started).toBeLessThan(3000);
  });

  it("makes waitForHealth return by its deadline", async () => {
    const apiBase = await silentServer();
    const client = createCoreClient({ apiBase, requestTimeoutMs: 5000 });
    const started = Date.now();
    await expect(client.waitForHealth({ timeoutMs: 300, intervalMs: 20 })).rejects.toThrow(/did not become healthy within 300ms/);
    expect(Date.now() - started).toBeLessThan(3000);
  });
});

describe("withPg", () => {
  function fakePool(endError?: Error) {
    const calls: string[] = [];
    const pool = { end: async () => { calls.push("end"); if (endError) throw endError; } };
    return { pool, calls };
  }

  it("ends the pool after the work, and passes the timeouts", async () => {
    const { pool, calls } = fakePool();
    let options: unknown;
    const result = await withPg("postgres://x", async () => "done", (opts) => { options = opts; return pool as never; });
    expect(result).toBe("done");
    expect(calls).toEqual(["end"]);
    expect(options).toMatchObject({ connectionString: "postgres://x", max: 1, connectionTimeoutMillis: 10_000, query_timeout: 30_000 });
  });

  it("ends the pool when the work throws, and keeps the work's error when ending fails too", async () => {
    const { pool, calls } = fakePool(new Error("end failed"));
    await expect(withPg("postgres://x", async () => { throw new Error("query failed"); }, () => pool as never)).rejects.toThrow("query failed");
    expect(calls).toEqual(["end"]);
  });

  it("reports an ending error when the work succeeded", async () => {
    const { pool } = fakePool(new Error("end failed"));
    await expect(withPg("postgres://x", async () => 1, () => pool as never)).rejects.toThrow("end failed");
  });
});

describe("doctor's raw fetch calls", () => {
  it("carry a timeout signal", async () => {
    const signals: Array<AbortSignal | null | undefined> = [];
    const fetchImpl: typeof fetch = async (_url, init) => {
      signals.push(init?.signal);
      return new Response(null, { status: 503 });
    };
    await assistantConnectionsCheck({ publicUrl: "https://x.test", apiBase: "http://127.0.0.1:3100", boardKey: null, companyId: null, fetchImpl });
    expect(signals[0]).toBeInstanceOf(AbortSignal);
  });
});
