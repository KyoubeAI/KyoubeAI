// The server's own database and auth secrets never reach a process this adapter starts (the
// agent and agy still run as the server's user, but they are not handed these). One rule for
// every spawn site: the run, the model list and the environment test.
const SERVER_ONLY_ENV_KEY =
  /^(DATABASE_URL|KYOUBE_DATABASE_URL|KYOUBE_BOARD_API_KEY|BETTER_AUTH_.*|POSTGRES_.*)$/i;

export function isServerOnlyEnvKey(key: string): boolean {
  return SERVER_ONLY_ENV_KEY.test(key);
}

/** The server's environment as a child process may inherit it. */
export function inheritableServerEnv(
  base: NodeJS.ProcessEnv = process.env,
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(base)) {
    if (typeof v === "string" && !isServerOnlyEnvKey(k)) out[k] = v;
  }
  return out;
}
