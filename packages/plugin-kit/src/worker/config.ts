import { readFile } from "node:fs/promises";

export const DEFAULT_KYOUBE_CONFIG_PATH = "/kyoubeai/kyoube/config.json";

/** The fields of the file the Kyoube entrypoint renders at container start that a plugin may require. */
export interface KyoubeConfig {
  home: string;
  hermesHome: string;
  dataDatabaseUrl: string;
  publicUrl: string;
  paperclipApiUrl: string;
}

/**
 * Reads the file the Kyoube entrypoint renders at container start (plugin workers receive no
 * environment), requiring only `keys`, each a non-empty string; other fields are ignored.
 */
export async function readKyoubeConfig<K extends keyof KyoubeConfig>(
  keys: readonly K[],
  filePath: string = process.env.KYOUBE_CONFIG_PATH ?? DEFAULT_KYOUBE_CONFIG_PATH,
): Promise<Pick<KyoubeConfig, K>> {
  const text = await readFile(filePath, "utf8");
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    // A bare SyntaxError ("Unexpected token …") gives no clue *which* file is broken, and the
    // path is resolved from an env var, so name it: this is the operator's only diagnostic.
    throw new Error(`kyoube config ${filePath} is not valid JSON: ${error instanceof Error ? error.message : String(error)}`);
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new Error(`kyoube config ${filePath} is not a JSON object`);
  }
  const raw = parsed as Record<string, unknown>;
  const config: Partial<Pick<KyoubeConfig, K>> = {};
  for (const field of keys) {
    const value = raw[field];
    if (typeof value !== "string" || value.length === 0) {
      throw new Error(`kyoube config ${filePath} is missing ${field}`);
    }
    config[field] = value as Pick<KyoubeConfig, K>[K];
  }
  return config as Pick<KyoubeConfig, K>;
}
