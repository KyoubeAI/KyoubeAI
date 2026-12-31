// The built-in adapter deliberately ignores OpenAI's general model endpoint.
// Use only CLI-visible entries from the *active binary's* local catalog. No
// account, network refresh or prompts are involved. Keep core's older choices.
import { execFile } from "node:child_process";
import { realpath } from "node:fs/promises";
import { createRequire } from "node:module";
import { promisify } from "node:util";

const run = promisify(execFile);
const cli = "/usr/local/bin/codex";

export function mergeModels(catalog, core) {
  if (!Array.isArray(catalog?.models) || !core?.length) throw Error("Missing model list");
  const curated = new Map(core.map(model => [model.id, model]));
  const models = new Map();
  for (const { slug, visibility } of catalog.models) {
    if (visibility !== "list" || typeof slug !== "string" || !/^[a-z0-9][a-z0-9._-]{0,127}$/i.test(slug)) continue;
    models.set(slug, curated.get(slug) ?? { id: slug, label: slug });
  }
  if (!models.size) throw Error("Empty Codex catalog");
  for (const [id, model] of curated) if (!models.has(id)) models.set(id, model);
  return [...models.values()];
}

async function readModels(binary) {
  const { stdout } = await run(binary, ["debug", "models", "--bundled"], {
    cwd: "/tmp", env: { HOME: "/tmp", PATH: "/usr/local/bin:/usr/bin:/bin" },
    timeout: 10000, killSignal: "SIGKILL", maxBuffer: 8 * 1024 * 1024,
  });
  const adapter = createRequire("/app/server/package.json").resolve("@paperclipai/adapter-codex-local");
  return mergeModels(JSON.parse(stdout), (await import(adapter)).models);
}

// Paperclip re-reads the override when its raw value changes. Keep an
// operator's explicit Codex list authoritative, including on CLI upgrades.
export function catalogRefresh({ env = process.env, resolve = realpath, read = readModels, log = console.info } = {}) {
  const original = env.PAPERCLIP_ADAPTER_MODELS;
  const declared = original?.trim() ? JSON.parse(original) : {};
  if (!declared || typeof declared !== "object" || Array.isArray(declared) || Object.hasOwn(declared, "codex_local")) return null;
  let last;
  let busy = false;
  return async () => {
    if (busy) return;
    busy = true;
    try {
      const binary = await resolve(cli);
      if (binary === last) return;
      const models = await read(binary);
      if (binary !== await resolve(cli)) return;
      env.PAPERCLIP_ADAPTER_MODELS = JSON.stringify({ ...declared, codex_local: models });
      last = binary;
      log("kyoube: Codex catalog refreshed (" + models.length + " models)");
    } catch {
      // A missing CLI or an incompatible catalog must never block startup
      // or leave models from a rolled-back binary advertised.
      if (original === undefined) delete env.PAPERCLIP_ADAPTER_MODELS;
      else env.PAPERCLIP_ADAPTER_MODELS = original;
      if (last !== null) log("kyoube: using the core Codex model list until discovery succeeds");
      last = null;
    } finally {
      busy = false;
    }
  };
}
