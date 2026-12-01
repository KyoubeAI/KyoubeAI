import os from "node:os";
import path from "node:path";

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

/** The PATH searched when the server has none. */
const DEFAULT_SEARCH_PATH = "/usr/local/bin:/opt/homebrew/bin:/usr/local/sbin:/usr/bin:/bin:/usr/sbin:/sbin";

/**
 * The PATH every process this adapter starts searches (the run, the model list and the environment
 * test): `<home>/.local/bin`, where `kyoube harness install agy` puts agy, then the server user's own
 * `~/.local/bin`, then the server's PATH or a default when it has none. An empty entry is dropped,
 * since POSIX reads one as the current folder.
 */
export function antigravitySearchPath(home: string): string {
  const localBin = path.join(home, ".local", "bin");
  const userLocalBin = path.join(os.homedir(), ".local", "bin");
  const basePath = process.env.PATH ?? DEFAULT_SEARCH_PATH;
  return [localBin, userLocalBin, basePath].filter(Boolean).join(path.delimiter);
}
