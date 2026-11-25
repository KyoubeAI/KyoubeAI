import pg from "pg";

/** How long a connection may take to open, and how long one query may run, before `kyoube` gives up. */
export const PG_CONNECTION_TIMEOUT_MS = 10_000;
export const PG_QUERY_TIMEOUT_MS = 30_000;

type Pool = pg.Pool;

function openPool(options: pg.PoolConfig): Pool {
  const pool = new pg.Pool(options);
  // An idle connection dropped by a database restart must not crash a long-lived `--watch` process.
  pool.on("error", () => {});
  return pool;
}

/**
 * Runs `fn` against a one-connection pool that times out instead of hanging, and always ends the
 * pool, also when `fn` throws. An error from ending the pool never hides `fn`'s own error.
 * `open` is a seam for tests.
 */
export async function withPg<T>(url: string, fn: (pool: Pool) => Promise<T>, open: (options: pg.PoolConfig) => Pool = openPool): Promise<T> {
  const pool = open({
    connectionString: url,
    max: 1,
    connectionTimeoutMillis: PG_CONNECTION_TIMEOUT_MS,
    query_timeout: PG_QUERY_TIMEOUT_MS,
  });
  let result: T;
  try {
    result = await fn(pool);
  } catch (error) {
    await pool.end().catch(() => {});
    throw error;
  }
  await pool.end();
  return result;
}
