// The guard build.mjs runs on the manifest bundle.
//
// dist/manifest.js is bundled whole (`packages: "bundle"`): the host and `kyoube ensure-plugins`
// import it before this plugin's node_modules are necessarily on disk. The worker bundle instead
// loads WORKER_EXTERNAL from node_modules. A module of one of those packages inside the manifest
// means the manifest reached worker runtime code, and a CommonJS one such as pg cannot even load
// there: inlined into an ES module, its `require("events")` throws ("Dynamic require of "events"
// is not supported"), which is how the image built at d6666b3 failed to install the plugin.

/** What the worker bundle keeps external (build.mjs uses this list for it). */
export const WORKER_EXTERNAL = ["@paperclipai/plugin-sdk", "@paperclipai/plugin-sdk/*", "pg", "pgsql-ast-parser", "zod"];

/**
 * The packages of WORKER_EXTERNAL the manifest may carry: exactly the ones it carries, which load
 * as ES modules or as CommonJS with no `require` of their own at load. The SQL parser was allowed
 * while the manifest still reached it (until d734697); it has no use for it, so it is refused too.
 */
export const MANIFEST_ALLOWED_PACKAGES = ["zod", "@paperclipai/plugin-sdk"];

/** The package an esbuild input path belongs to (the last node_modules segment), or null for own source. */
export function packageOf(input) {
  const match = /^(?:.*\/)?node_modules\/((?:@[^/]+\/)?[^/]+)\//.exec(input);
  return match ? match[1] : null;
}

/** The imports from an entry point of the bundle to `target`, by the shortest path. */
function chainTo(metafile, target) {
  const entries = Object.keys(metafile.inputs).filter((input) => !Object.values(metafile.inputs).some((other) => other.imports.some((imported) => imported.path === input)));
  const previous = new Map(entries.map((entry) => [entry, null]));
  const queue = [...entries];
  while (queue.length > 0) {
    const at = queue.shift();
    if (at === target) break;
    for (const imported of metafile.inputs[at]?.imports ?? []) {
      if (previous.has(imported.path) || !metafile.inputs[imported.path]) continue;
      previous.set(imported.path, at);
      queue.push(imported.path);
    }
  }
  const chain = [];
  for (let at = target; at !== null && at !== undefined; at = previous.get(at)) chain.unshift(at);
  return chain;
}

/** Throws, naming each offending module and the imports that reached it, when the manifest holds a module of a forbidden package. */
export function assertManifestKeepsOutWorkerPackages(metafile, external = WORKER_EXTERNAL, allowed = MANIFEST_ALLOWED_PACKAGES) {
  const forbidden = new Set(external.map((name) => name.replace(/\/\*$/, "")).filter((name) => !allowed.includes(name)));
  const first = new Map();
  for (const input of Object.keys(metafile.inputs)) {
    const name = packageOf(input);
    if (name !== null && forbidden.has(name) && !first.has(name)) first.set(name, input);
  }
  if (first.size === 0) return;
  const found = [...first].map(([name, input]) => `  package "${name}" (${input}), reached by:\n    ${chainTo(metafile, input).join(" -> ")}`);
  throw new Error(
    `dist/manifest.js would carry modules the worker loads from node_modules, and the manifest is imported without them:\n${found.join("\n")}\n` +
      `Import what the manifest needs as a type, or move it to a module that does not import the package.`,
  );
}

/**
 * Writes a bundle esbuild built with `write: false` once the guard has passed, and not at all when
 * it fails: a build that fails then leaves no dist/manifest.js on disk that cannot load.
 */
export async function writeGuardedBundle(result, write, external = WORKER_EXTERNAL, allowed = MANIFEST_ALLOWED_PACKAGES) {
  assertManifestKeepsOutWorkerPackages(result.metafile, external, allowed);
  for (const file of result.outputFiles) await write(file.path, file.contents);
}
