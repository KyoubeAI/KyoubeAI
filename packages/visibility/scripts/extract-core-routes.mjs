#!/usr/bin/env node
// Prints every route the core serves, as the sorted JSON array that
// tests/fixtures/core-routes-<core version>.json holds: one entry per method and path,
// `{ "method": "GET", "path": "/companies/:companyId/attention/history", "file": "routes/attention.js", "mount": "api" }`.
// tests/core-routes.spec.ts fails when there is no such fixture for the pinned core (CORE_VERSION), when
// a route has no class in tests/fixtures/core-route-classes-<core version>.json, or when a class names
// no route.
//
// `mount` says where the route is served, and so how to read `path`:
// - "api": on the core's API router (app.js `const api = Router()`, mounted at /api) after
//   boardMutationGuard, where the visibility route gate is mounted; `path` is relative to /api, as in
//   ROUTE_GATE_PATHS (docker/core-patches/patches.mjs).
// - "api-before-gate": on the API router before the gate (only agent avatars); relative to /api.
// - "app": on the Express app itself, outside the API router and so outside the gate (webhooks,
//   the public MCP endpoint and its OAuth, worker transports, auth, static files); `path` is absolute.
// - "upgrade": a WebSocket upgrade the HTTP server answers outside Express; `path` is absolute.
// The method is upper case: GET, POST, PUT, PATCH, DELETE, HEAD, ALL (every method), USE (a
// middleware or sub-application on a path prefix: it may answer any method under it; a USE without
// a path of its own is listed at its router's mount path, with the `line` of its call, so two in one
// file are two entries). An Express GET route answers HEAD too.
//
// How: app.js is read for every router it mounts (api.use, app.use and the two routers it builds,
// publicMcpIngress and staticUi), each mounted factory function is found in its file, and every
// `router.<verb>(` and `router[<verb>](` inside it is read; a path is resolved when it is a string, a
// template, an array or a `+` of those, or a constant declared in the factory, its file, or a module
// it imports (relative modules and @paperclipai/shared, read from packages/shared/src as the server
// loads it). A registration whose path cannot be resolved must be listed in DYNAMIC_ROUTES below, by
// file, line and call; one that is in neither fails the script, as does an entry that matches
// nothing, a registration outside every mounted factory in any file that builds a router, a mounted
// factory (or a function it hands its router to) that registers nothing on `router`, a `Router()`
// anywhere under server/dist (tests aside) bound to another name than `router` and not listed in
// ROUTER_BINDINGS, any reference to Router in such a file but `Router` imported from express as
// itself, a call `Router(` and a call `express.Router(` (an alias, `const R = express.Router`,
// `exp.Router()`, `express["Router"]`, a Router from another module), express imported under another
// name than `express`, as a namespace, by require() or import() or re-exported, the router package or
// express's internals imported, a route chain off a router (`router.route(path).get(…)`), a WebSocket upgrade handler not listed in
// UPGRADES, and an app.js that no longer mounts its routers as read here. Each failure names the file
// and line, and the script exits 1.
// Anything else app.js itself registers or mounts (an inline handler, a static file server, a
// middleware not in APP_MIDDLEWARE) is listed as a route of app.js, so it is classified too.
//
// At a core bump, unpack the new core (version as in ARG KYOUBE_CORE_VERSION) and run it:
//
//   mkdir -p /tmp/core-<version> && docker run --rm --entrypoint tar ghcr.io/paperclipai/paperclip:<version> \
//     -C /app -cf - server/dist packages/shared/src | tar -xf - -C /tmp/core-<version>
//   node packages/visibility/scripts/extract-core-routes.mjs /tmp/core-<version>/server/dist \
//     > packages/visibility/tests/fixtures/core-routes-<version>.json
//
// then diff it against the old fixture and classify what was added, removed or changed
// (docs/upgrading.md, "Upgrading the core"). No network, no dependencies beyond Node.

import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

/**
 * Registrations whose path is computed at run time, by file, line and the call's start as it
 * reads in the file; `routes` are the full routes they serve (mount and path as in the output).
 * Each was read by hand in core 2026.1207.0. A changed line or call fails the script, so each is
 * read again at a bump.
 */
export const DYNAMIC_ROUTES = [
  // routes/issues.js: `for (const method of ["get", "post"]) router[method]("/companies/:companyId/chats/:agentRef", …)`.
  { file: "routes/issues.js", line: 14917, call: 'router[method]("/companies/:companyId/chats/:agentRef",', routes: [["GET", "/companies/:companyId/chats/:agentRef", "api"], ["POST", "/companies/:companyId/chats/:agentRef", "api"]] },
  // routes/tool-access.js: OAUTH_CLIENT_ID_METADATA_DOCUMENT_PATH ("/api/tools/oauth/client-metadata",
  // services/tool-access/oauth/client-metadata.js:8) with its /api removed, on the API router.
  { file: "routes/tool-access.js", line: 837, call: 'router.get(OAUTH_CLIENT_ID_METADATA_DOCUMENT_PATH.replace(/^\\/api/, ""),', routes: [["GET", "/tools/oauth/client-metadata", "api"]] },
  // routes/muse.js: `for (const route of MUSE_PUBLIC_ROUTES)`, GET or POST by route.method, every path of
  // MUSE_PUBLIC_ROUTES (packages/shared/src/muse-protocol.ts), read from there.
  { file: "routes/muse.js", line: 139, call: "router.get(route.path,", routes: "MUSE_PUBLIC_ROUTES:GET" },
  { file: "routes/muse.js", line: 141, call: "router.post(route.path,", routes: "MUSE_PUBLIC_ROUTES:POST" },
  // routes/public-mcp.js publicMcpIngressRoutes, mounted twice in app.js (publicMcpIngress): with the
  // personal OAuth (resource origin + PUBLIC_MCP_PATH, "/mcp/paperclip": endpoint "/mcp/paperclip",
  // oauthPath "/mcp/oauth", metadataPath "/.well-known/oauth-authorization-server") and with the Dot
  // runner's (resource origin + "/mcp/runner": endpoint "/mcp/runner", oauthPath "/mcp/runner/oauth",
  // metadataPath "/.well-known/oauth-authorization-server/mcp/runner/oauth"); public-mcp.js:51-58.
  { file: "routes/public-mcp.js", line: 76, call: "router.use([oauthPath, endpoint],", routes: [["USE", "/mcp/oauth", "app"], ["USE", "/mcp/paperclip", "app"], ["USE", "/mcp/runner/oauth", "app"], ["USE", "/mcp/runner", "app"]] },
  { file: "routes/public-mcp.js", line: 81, call: 'router.use(["/.well-known/oauth-protected-resource", metadataPath, endpoint, oauthPath + "/register", oauthPath + "/authorize", oauthPath + "/token"],', routes: [["USE", "/.well-known/oauth-protected-resource", "app"], ["USE", "/.well-known/oauth-authorization-server", "app"], ["USE", "/.well-known/oauth-authorization-server/mcp/runner/oauth", "app"], ["USE", "/mcp/paperclip", "app"], ["USE", "/mcp/runner", "app"], ["USE", "/mcp/oauth/register", "app"], ["USE", "/mcp/oauth/authorize", "app"], ["USE", "/mcp/oauth/token", "app"], ["USE", "/mcp/runner/oauth/register", "app"], ["USE", "/mcp/runner/oauth/authorize", "app"], ["USE", "/mcp/runner/oauth/token", "app"]] },
  // The discovery documents (services/public-mcp/discovery.js mcpDiscoveryDocuments): personal profile
  // /.well-known/oauth-protected-resource, …/mcp/paperclip and /.well-known/oauth-authorization-server;
  // Dot profile /.well-known/oauth-protected-resource/mcp/runner and
  // /.well-known/oauth-authorization-server/mcp/runner/oauth.
  { file: "routes/public-mcp.js", line: 87, call: "router.get(entry.path,", routes: [["GET", "/.well-known/oauth-protected-resource", "app"], ["GET", "/.well-known/oauth-protected-resource/mcp/paperclip", "app"], ["GET", "/.well-known/oauth-authorization-server", "app"], ["GET", "/.well-known/oauth-protected-resource/mcp/runner", "app"], ["GET", "/.well-known/oauth-authorization-server/mcp/runner/oauth", "app"]] },
  { file: "routes/public-mcp.js", line: 88, call: "router.use(oauthPath,", routes: [["USE", "/mcp/oauth", "app"], ["USE", "/mcp/runner/oauth", "app"]] },
  { file: "routes/public-mcp.js", line: 89, call: 'router.post(oauthPath + "/register",', routes: [["POST", "/mcp/oauth/register", "app"], ["POST", "/mcp/runner/oauth/register", "app"]] },
  { file: "routes/public-mcp.js", line: 90, call: 'router.post(oauthPath + "/device_authorization",', routes: [["POST", "/mcp/oauth/device_authorization", "app"], ["POST", "/mcp/runner/oauth/device_authorization", "app"]] },
  { file: "routes/public-mcp.js", line: 91, call: 'router.get(oauthPath + "/authorize",', routes: [["GET", "/mcp/oauth/authorize", "app"], ["GET", "/mcp/runner/oauth/authorize", "app"]] },
  { file: "routes/public-mcp.js", line: 92, call: 'router.post(oauthPath + "/token",', routes: [["POST", "/mcp/oauth/token", "app"], ["POST", "/mcp/runner/oauth/token", "app"]] },
  { file: "routes/public-mcp.js", line: 93, call: 'router.post(oauthPath + "/revoke",', routes: [["POST", "/mcp/oauth/revoke", "app"], ["POST", "/mcp/runner/oauth/revoke", "app"]] },
  { file: "routes/public-mcp.js", line: 99, call: "router.all(endpoint,", routes: [["ALL", "/mcp/paperclip", "app"], ["ALL", "/mcp/runner", "app"]] },
  // services/public-mcp/file-transfers.js createPublicMcpTransfers, `prefix = options.pathPrefix ?? "/mcp/files"`:
  // mounted twice in app.js, as `transfers` (no pathPrefix) and `grokTransfers` (pathPrefix "/mcp/runner/files").
  { file: "services/public-mcp/file-transfers.js", line: 164, call: "router.use(prefix,", routes: [["USE", "/mcp/files", "app"], ["USE", "/mcp/runner/files", "app"]] },
  { file: "services/public-mcp/file-transfers.js", line: 171, call: 'router.put(prefix + "/upload",', routes: [["PUT", "/mcp/files/upload", "app"], ["PUT", "/mcp/runner/files/upload", "app"]] },
  { file: "services/public-mcp/file-transfers.js", line: 225, call: 'router.get(prefix + "/download",', routes: [["GET", "/mcp/files/download", "app"], ["GET", "/mcp/runner/files/download", "app"]] },
  { file: "services/public-mcp/file-transfers.js", line: 234, call: "router.use(prefix,", routes: [["USE", "/mcp/files", "app"], ["USE", "/mcp/runner/files", "app"]] },
];

/**
 * WebSocket upgrades the HTTP server answers outside Express (`server.on("upgrade", …)`), by file,
 * with the path each accepts. The plugin API socket (realtime/plugin-api-ws.js) hands its request to
 * the Express app, so it is served by USE /plugins/:pluginId/api and not listed here.
 */
export const UPGRADES = {
  "realtime/live-events-ws.js": [["/api/companies/:companyId/events/ws"]],
  "realtime/runner-prp-ws.js": [["/api/runner/v1/connect/:runId"]],
  "realtime/environment-custom-image-terminal-ws.js": [["/api/environment-custom-image-setup-sessions/:setupSessionId/terminal/ws"]],
  "realtime/plugin-api-ws.js": [],
};

/**
 * What app.js passes to `.use` that is not a router of routes: middleware that only passes the
 * request on (parsers, logging, guards, the actor), by the start of the expression. Anything else
 * app.js mounts must be a route factory the script can read, or it fails.
 */
export const APP_MIDDLEWARE = [
  "databaseOperationMiddleware", "idleAdmissionMiddleware", "express.json(", "createChatWebhookDiagnostics(", "chatWebhookBodyParser",
  "dotPrincipalHttp.bodyParser", "apiCompression(", "httpLogger", "privateHostnameGuard(", "cloudRuntimeIdentityMiddleware(", "actorMiddleware(",
  "cloudControlMiddleware(", "skillAccessRequestContext", "boardMutationGuard(", "errorHandler", "staticUiCompression(",
];

/**
 * Objects app.js builds whose `.router` it mounts, when the builder is not itself the factory. With
 * `mountPath`, the constant the builder returns as the object's `.path`, where app.js mounts its
 * router (`app.use(x.path, x.router)`): the builder must return `{ path: <mountPath>, router:
 * <factory>(…) }`, or the script fails; without the entry, the router's registrations fail as outside
 * every mounted factory.
 */
export const ROUTER_FACTORIES = {
  createDotPrincipalHttp: { file: "modules/external-agents/cloud-principal-http.js", factory: "dotPrincipalControlRoutes" },
  // The same-origin PostHog proxy (routes/posthog-proxy.js resolvePostHogProxyMount), at POSTHOG_PROXY_PATH
  // ("/_ph", services/cloud-posthog-browser.js:15). app.js:400-402 mounts it only when the core resolves
  // Paperclip Cloud browser analytics (services/cloud-posthog-browser.js:1-7 and resolveCloudPostHogConfig in
  // services/cloud-posthog-config.js:120: a cloud-managed instance with a PostHog project token, a cloud stack
  // id and PAPERCLIP_POSTHOG_BROWSER_ENABLED=1). Self-hosted servers, KyoubeAI's among them, never mount it;
  // it is listed so that it is classified all the same. Read by hand in core 2026.1207.0.
  resolvePostHogProxyMount: { file: "routes/posthog-proxy.js", factory: "posthogProxyRoutes", mountPath: "POSTHOG_PROXY_PATH" },
};

/**
 * The `Router()` bindings named otherwise than `router`, by file, each read by hand in core
 * 2026.1207.0: app.js's three routers, which the script reads by name, and the default UI router
 * the warm-standby middleware takes as a parameter, which it only calls (app.js passes staticUi).
 * Any other name would hide its routes from the script, so it fails, as does an entry that matches
 * nothing.
 */
export const ROUTER_BINDINGS = { "app.js": ["api", "publicMcpIngress", "staticUi"], "middleware/cloud-warm-standby.js": ["staticUi"] };

/** Test code under server/dist, which builds routers of its own that the server never mounts. */
const TEST_FILE = /\.(?:test|spec|fixture)\.js$/;

const VERB = /(?<![\w$.])router(?:\.(get|post|put|patch|delete|head|options|all|use)|\[([^\]\n]+)\])\(/g;

function fail(message) {
  throw new Error(`extract-core-routes: ${message}`);
}

// ── A small scanner: enough JavaScript to read call arguments in the core's compiled files ──

/** The index after the string, template or regex literal starting at i. */
function skipLiteral(src, i) {
  const quote = src[i];
  if (quote === "`") {
    let j = i + 1;
    while (j < src.length && src[j] !== "`") {
      if (src[j] === "\\") j += 2;
      else if (src[j] === "$" && src[j + 1] === "{") j = skipBalanced(src, j + 1);
      else j += 1;
    }
    return j + 1;
  }
  if (quote === "/") {
    let j = i + 1;
    let inClass = false;
    while (j < src.length && (inClass || src[j] !== "/")) {
      if (src[j] === "\\") j += 1;
      else if (src[j] === "[") inClass = true;
      else if (src[j] === "]") inClass = false;
      j += 1;
    }
    j += 1;
    while (/[a-z]/i.test(src[j] ?? "")) j += 1;
    return j;
  }
  let j = i + 1;
  while (j < src.length && src[j] !== quote) j += src[j] === "\\" ? 2 : 1;
  return j + 1;
}

/** A `/` starts a regex literal where an operand is expected. */
function regexStart(src, i) {
  let k = i - 1;
  while (k >= 0 && /\s/.test(src[k])) k -= 1;
  return k < 0 || /[(,=:[!&|?{};+\-*%<>~^]/.test(src[k]) || /\breturn$/.test(src.slice(Math.max(0, k - 6), k + 1));
}

/** From an opening bracket at i, the index after its matching close. */
function skipBalanced(src, i) {
  const open = src[i];
  const close = { "(": ")", "[": "]", "{": "}" }[open];
  let depth = 0;
  let j = i;
  while (j < src.length) {
    const c = src[j];
    if (c === '"' || c === "'" || c === "`" || (c === "/" && src[j + 1] !== "/" && src[j + 1] !== "*" && regexStart(src, j))) {
      j = skipLiteral(src, j);
      continue;
    }
    if (c === "/" && src[j + 1] === "/") {
      j = src.indexOf("\n", j);
      if (j < 0) return src.length;
      continue;
    }
    if (c === "/" && src[j + 1] === "*") {
      j = src.indexOf("*/", j) + 2;
      continue;
    }
    if (c === "(" || c === "[" || c === "{") depth += 1;
    else if (c === ")" || c === "]" || c === "}") {
      depth -= 1;
      if (depth === 0) {
        if (c !== close) throw new Error(`unbalanced ${open} at ${i}`);
        return j + 1;
      }
    }
    j += 1;
  }
  throw new Error(`unclosed ${open} at ${i}`);
}

/**
 * The source with every comment and the text of every string, template and regex literal blanked to
 * spaces (newlines and offsets kept), so a scan for a name sees code only; a template's `${…}` stays
 * code. With it, the [start, end) of each string literal, and of each template without `${…}`.
 */
function codeOnly(src) {
  const blank = (text) => text.replace(/[^\n]/g, " ");
  const parts = [];
  const strings = [];
  let start = 0;
  let i = 0;
  const literal = (end, text = blank(src.slice(i, end))) => {
    parts.push(src.slice(start, i), text);
    i = end;
    start = end;
  };
  while (i < src.length) {
    const c = src[i];
    if (c === "/" && src[i + 1] === "/") {
      const end = src.indexOf("\n", i);
      literal(end < 0 ? src.length : end);
    } else if (c === "/" && src[i + 1] === "*") {
      const end = src.indexOf("*/", i + 2);
      literal(end < 0 ? src.length : end + 2);
    } else if (c === '"' || c === "'") {
      const end = skipLiteral(src, i);
      strings.push([i, end]);
      literal(end);
    } else if (c === "/" && regexStart(src, i)) {
      literal(skipLiteral(src, i));
    } else if (c === "`") {
      let text = " ";
      let j = i + 1;
      let simple = true;
      while (j < src.length && src[j] !== "`") {
        if (src[j] === "\\") {
          text += blank(src.slice(j, j + 2));
          j += 2;
        } else if (src[j] === "$" && src[j + 1] === "{") {
          const close = skipBalanced(src, j + 1);
          const inner = codeOnly(src.slice(j + 2, close - 1));
          for (const [a, b] of inner.strings) strings.push([a + j + 2, b + j + 2]);
          text += "  " + inner.code + " ";
          simple = false;
          j = close;
        } else {
          text += blank(src[j]);
          j += 1;
        }
      }
      const end = Math.min(j + 1, src.length);
      if (end > j) text += " ";
      if (simple) strings.push([i, end]);
      literal(end, text);
    } else i += 1;
  }
  parts.push(src.slice(start));
  return { code: parts.join(""), strings };
}

/** The arguments of the call whose `(` is at i, as source text, split at top-level commas. */
function readArgs(src, i) {
  const end = skipBalanced(src, i);
  return splitTop(src.slice(i + 1, end - 1), ",").map((arg) => arg.trim()).filter((arg) => arg !== "");
}

/** Splits at a top-level separator character, outside brackets, strings and templates. */
function splitTop(text, separator) {
  const parts = [];
  let start = 0;
  let j = 0;
  while (j < text.length) {
    const c = text[j];
    if (c === '"' || c === "'" || c === "`" || (c === "/" && text[j + 1] !== "/" && text[j + 1] !== "*" && regexStart(text, j))) j = skipLiteral(text, j);
    else if (c === "(" || c === "[" || c === "{") j = skipBalanced(text, j);
    else if (c === separator && !(separator === "+" && (text[j + 1] === "+" || text[j + 1] === "="))) {
      parts.push(text.slice(start, j));
      start = j + 1;
      j += 1;
    } else j += 1;
  }
  parts.push(text.slice(start));
  return parts;
}

function lineOf(src, index) {
  return src.slice(0, index).split("\n").length;
}

/** An import declaration with bindings: its clause (`express, { Router }`) and module specifier. */
const IMPORT = /(?<![\w$.])import\s*((?:[\w$]+\s*,\s*)?(?:\{[^{}]*\}|\*\s*as\s+[\w$]+)|[\w$]+)\s*from\s*(["'])([^"'\n]*)\2/g;

/**
 * Fails on any way to reach Router or express that the script does not read: express is to be imported
 * as `express` (`import express from "express"`, with or without named imports), and Router named
 * only as itself in an import from express, called as `Router(` or as `express.Router(`. So a namespace
 * import, another default name, require() or import() of express, a re-export, the router package or
 * express's internals, an alias (`Router as R`, `{ Router: R } = express`), Router held as a value
 * (`const R = express.Router`, `const { Router } = express`, a parameter, an import from elsewhere),
 * `x.Router` on anything but `express`, and the string "Router" (`express["Router"]`) fail. Comments and
 * other strings are not read.
 */
function checkRouterForms(src, key) {
  const { code, strings } = codeOnly(src);
  const at = (index) => `${key}:${lineOf(src, index)}`;
  const accepted = [];
  let importsRouter = false;
  for (const m of src.matchAll(IMPORT)) {
    if (code.slice(m.index, m.index + 6) !== "import") continue;
    const [, clause, , module] = m;
    if (module === "router" || module.startsWith("router/") || module.startsWith("express/")) fail(`${at(m.index)}: imports \`${module}\`, which builds routers the script does not read`);
    if (module !== "express") continue;
    const namespace = /\*\s*as\s+([\w$]+)/.exec(clause);
    if (namespace) fail(`${at(m.index)}: express is imported as a namespace, \`${namespace[1]}\`; the script follows it only as \`express\`, so routers built with it would be missed`);
    const named = /\{([^{}]*)\}/.exec(clause)?.[1] ?? "";
    const defaultName = /^\s*([\w$]+)/.exec(clause)?.[1] ?? null;
    if (defaultName !== null && defaultName !== "express") fail(`${at(m.index)}: express is imported as \`${defaultName}\`; the script follows it only as \`express\`, so routers built with it would be missed`);
    for (const spec of named.split(",").map((part) => part.trim()).filter(Boolean)) {
      const [name, alias] = spec.split(/\s+as\s+/);
      if (name === "default") fail(`${at(m.index)}: express is imported as \`${alias}\`; the script follows it only as \`express\`, so routers built with it would be missed`);
      if (name === "Router" && alias !== undefined) fail(`${at(m.index)}: Router is imported or taken as \`${alias}\`; the script finds Router() only by that name, so routers built with it would be missed`);
      if (name === "Router") importsRouter = true;
      else if (alias === "Router") fail(`${at(m.index)}: \`${name}\` is imported from express as Router, which the script would read as Router()`);
    }
    accepted.push([m.index, m.index + m[0].length]);
  }
  for (const m of src.matchAll(/(?<![\w$.])(?:require|import)\s*\(\s*(["'])express(?:\/[^"'\n]*)?\1\s*\)|(?<![\w$.])export\s*(?:\*(?:\s*as\s+[\w$]+)?|\{[^{}]*\})\s*from\s*(["'])express(?:\/[^"'\n]*)?\2/g)) {
    if (!/^(?:require|import|export)/.test(code.slice(m.index, m.index + 7))) continue;
    fail(`${at(m.index)}: express is ${m[0].startsWith("export") ? "re-exported" : "taken by require() or import()"}; the script follows it only as \`import express from "express"\`, so routers built with it would be missed`);
  }
  for (const [start, end] of strings) {
    if (src.slice(start + 1, end - 1) === "Router") fail(`${at(start)}: the string "Router", a property of express the script does not read as express.Router()`);
  }
  for (const m of code.matchAll(/(?<![\w$])Router(?![\w$])/g)) {
    const i = m.index;
    if (accepted.some(([start, end]) => i >= start && i < end)) continue;
    const after = code[i + 6];
    const before = code[i - 1];
    const taken = /^\s*:\s*([\w$]+)/.exec(code.slice(i + 6, i + 80));
    if (taken && /\{[^{}]*$/.test(code.slice(Math.max(0, i - 200), i))) fail(`${at(i)}: Router is imported or taken as \`${taken[1]}\`; the script finds Router() only by that name, so routers built with it would be missed`);
    const call = after === "(";
    const viaExpress = before === "." && code.slice(i - 8, i) === "express." && !/[\w$.]/.test(code[i - 9] ?? "");
    if (call && (viaExpress || (before !== "." && importsRouter))) continue;
    const lineStart = src.lastIndexOf("\n", i) + 1;
    const lineEnd = src.indexOf("\n", i);
    fail(`${at(i)}: a reference to Router the script does not read: ${src.slice(lineStart, lineEnd < 0 ? src.length : lineEnd).trim().slice(0, 120).replace(/;$/, "")}; it reads only \`Router\` imported from express as itself, \`Router(\` and \`express.Router(\``);
  }
}

// ── Modules, functions and constants ──
/** Every route the core in `distDir` (an unpacked server/dist) serves, sorted; throws on anything it cannot read. */
export function extractCoreRoutes(distDir, tables = { dynamicRoutes: DYNAMIC_ROUTES, upgrades: UPGRADES, appMiddleware: APP_MIDDLEWARE, routerFactories: ROUTER_FACTORIES, routerBindings: ROUTER_BINDINGS }) {

  const DIST = path.resolve(distDir);
  const SHARED_SRC = path.resolve(DIST, "../../packages/shared/src");
  if (!existsSync(path.join(DIST, "app.js"))) fail(`no app.js in ${DIST}`);
  if (!existsSync(SHARED_SRC)) fail(`no packages/shared/src beside ${DIST} (unpack it with server/dist, as the header says)`);

  const sources = new Map();
  function source(absolute) {
    if (!sources.has(absolute)) sources.set(absolute, readFileSync(absolute, "utf8"));
    return sources.get(absolute);
  }
  const rel = (absolute) => path.relative(DIST, absolute).split(path.sep).join("/");

  /** The file a module specifier names, from the importing file; null for a package other than @paperclipai/shared. */
  function resolveModule(from, specifier) {
    if (specifier.startsWith(".")) {
      const target = path.resolve(path.dirname(from), specifier);
      if (existsSync(target)) return target;
      const ts = target.replace(/\.js$/, ".ts");
      return existsSync(ts) ? ts : null;
    }
    if (specifier === "@paperclipai/shared") return path.join(SHARED_SRC, "index.ts");
    if (specifier.startsWith("@paperclipai/shared/")) {
      const target = path.join(SHARED_SRC, `${specifier.slice("@paperclipai/shared/".length)}.ts`);
      return existsSync(target) ? target : null;
    }
    return null;
  }

  /** The import of a local name in a file: [file, exported name], or null. */
  function importOf(file, name) {
    for (const match of source(file).matchAll(/^import\s+(?:[\w$]+\s*,\s*)?\{([^}]*)\}\s*from\s*["']([^"']+)["']/gm)) {
      for (const part of match[1].split(",")) {
        const [imported, local = imported] = part.trim().split(/\s+as\s+/).map((s) => s.trim());
        if (local === name) {
          const target = resolveModule(file, match[2]);
          return target === null ? null : [target, imported];
        }
      }
    }
    return null;
  }

  /** The [start, end) offsets of the top-level function `name` in a file, or null. */
  function functionRange(file, name) {
    const src = source(file);
    const start = new RegExp(`^(?:export )?(?:async )?function\\*? ?${name.replace(/\$/g, "\\$")}\\(`, "m").exec(src);
    if (start === null) return null;
    // Past the parameters (which may hold default objects), then the body's braces.
    const params = skipBalanced(src, start.index + start[0].length - 1);
    const body = src.indexOf("{", params);
    return [start.index, skipBalanced(src, body)];
  }

  /** The top-level functions of a file, with their ranges. */
  function topFunctions(file) {
    const src = source(file);
    return [...src.matchAll(/^(?:export )?(?:async )?function\*? ?([\w$]+)\(/gm)].map((m) => ({ name: m[1], range: functionRange(file, m[1]) }));
  }

  /** The value of a constant `name` as seen at `at` in `file` within `scope` (a function range), as path strings, or null. */
  function resolveConstant(file, name, scope, at, depth) {
    const src = source(file);
    const declaration = new RegExp(`(?:\\b(?:const|let)\\s+|,\\s*)${name.replace(/\$/g, "\\$")}\\s*=(?![=>])`, "g");
    if (scope !== null) {
      let found = null;
      for (const m of src.slice(scope[0], at).matchAll(declaration)) found = m;
      if (found !== null) return evalPaths(file, valueAt(src, scope[0] + found.index + found[0].length), scope, at, depth + 1);
    }
    const top = new RegExp(`^(?:export )?(?:const|let) ${name.replace(/\$/g, "\\$")}\\s*(?::[^=]+)?=(?![=>])`, "m").exec(src);
    if (top !== null) return evalPaths(file, valueAt(src, top.index + top[0].length), null, 0, depth + 1);
    const imported = importOf(file, name);
    if (imported !== null) return exportedConstant(imported[0], imported[1], depth + 1);
    return null;
  }

  /** An exported constant of a module, following `export * from` and `export { … } from`. */
  function exportedConstant(file, name, depth) {
    if (depth > 12) return null;
    const src = source(file);
    if (new RegExp(`^export (?:const|let) ${name}\\s*(?::[^=]+)?=`, "m").test(src)) return resolveConstant(file, name, null, 0, depth);
    for (const m of src.matchAll(/^export\s+\{([^}]*)\}\s*from\s*["']([^"']+)["']/gm)) {
      for (const part of m[1].split(",")) {
        const [imported, local = imported] = part.trim().split(/\s+as\s+/).map((s) => s.trim());
        if (local === name) {
          const target = resolveModule(file, m[2]);
          if (target !== null) return exportedConstant(target, imported, depth + 1);
        }
      }
    }
    for (const m of src.matchAll(/^export\s+\*\s+from\s*["']([^"']+)["']/gm)) {
      const target = resolveModule(file, m[1]);
      if (target === null) continue;
      const value = exportedConstant(target, name, depth + 1);
      if (value !== null) return value;
    }
    return null;
  }

  /** The initializer text that starts at i (up to a top-level `,`, `;` or line end). */
  function valueAt(src, i) {
    let j = i;
    while (j < src.length) {
      const c = src[j];
      if (c === '"' || c === "'" || c === "`") j = skipLiteral(src, j);
      else if (c === "(" || c === "[" || c === "{") j = skipBalanced(src, j);
      else if (c === "," || c === ";" || c === "\n") break;
      else j += 1;
    }
    return src.slice(i, j).trim().replace(/\s+as\s+const$/, "");
  }

  /** The path strings an expression stands for, or null when it is not a constant path expression. */
  function evalPaths(file, text, scope, at, depth = 0) {
    if (depth > 12) return null;
    const expr = text.trim();
    if (expr === "") return null;
    const sum = splitTop(expr, "+");
    if (sum.length > 1) {
      let out = [""];
      for (const part of sum) {
        const values = evalPaths(file, part, scope, at, depth + 1);
        if (values === null) return null;
        out = out.flatMap((prefix) => values.map((value) => prefix + value));
      }
      return out;
    }
    if (expr.startsWith("[") && skipBalanced(expr, 0) === expr.length) {
      const out = [];
      for (const item of splitTop(expr.slice(1, -1), ",").filter((s) => s.trim() !== "")) {
        const values = evalPaths(file, item, scope, at, depth + 1);
        if (values === null) return null;
        out.push(...values);
      }
      return out;
    }
    if ((expr[0] === '"' || expr[0] === "'") && skipLiteral(expr, 0) === expr.length) return [JSON.parse(expr[0] === '"' ? expr : `"${expr.slice(1, -1).replace(/"/g, '\\"')}"`)];
    if (expr[0] === "`" && skipLiteral(expr, 0) === expr.length) {
      let out = [""];
      let j = 1;
      let literal = "";
      while (j < expr.length - 1) {
        if (expr[j] === "$" && expr[j + 1] === "{") {
          const end = skipBalanced(expr, j + 1);
          const values = evalPaths(file, expr.slice(j + 2, end - 1), scope, at, depth + 1);
          if (values === null) return null;
          out = out.flatMap((prefix) => values.map((value) => prefix + literal + value));
          literal = "";
          j = end;
        } else {
          literal += expr[j] === "\\" ? expr[j + 1] : expr[j];
          j += expr[j] === "\\" ? 2 : 1;
        }
      }
      return out.map((prefix) => prefix + literal);
    }
    if (/^[A-Za-z_$][\w$]*$/.test(expr)) return resolveConstant(file, expr, scope, at, depth);
    return null;
  }

  // ── Routes ──

  function join(...parts) {
    const joined = parts.filter((part) => part !== "" && part !== "/").join("").replace(/\/{2,}/g, "/");
    return joined === "" ? "/" : joined.length > 1 ? joined.replace(/\/$/, "") : joined;
  }

  const routes = new Map();
  /** One route; `line` only for a USE without a path of its own, which its line tells apart from another in the file. */
  function add(method, routePath, file, mount, line) {
    if (typeof routePath !== "string" || !routePath.startsWith("/")) fail(`${file}: ${method} path ${JSON.stringify(routePath)} is not absolute`);
    const entry = line === undefined ? { method, path: routePath, file, mount } : { method, path: routePath, file, mount, line };
    routes.set(JSON.stringify(entry), entry);
  }

  const dynamicUsed = new Set();
  const mountedRanges = new Map();

  function dynamicRoutes(entry) {
    if (Array.isArray(entry.routes)) return entry.routes;
    const [constant, method] = entry.routes.split(":");
    const file = path.join(SHARED_SRC, "muse-protocol.ts");
    const body = new RegExp(`export const ${constant} = \\[([\\s\\S]*?)\\] as const;`).exec(source(file))?.[1];
    if (body === undefined) fail(`no ${constant} in packages/shared/src/muse-protocol.ts`);
    const found = [...body.matchAll(/\{ method: "([A-Z]+)", path: "([^"]+)" \}/g)].filter((m) => m[1] === method).map((m) => [method, m[2], "app"]);
    if (found.length === 0) fail(`${constant} names no ${method} route`);
    return found;
  }

  /** Every registration of the factory `name` in `file`, mounted at `prefix` on `mount`. */
  function mountFactory(file, name, prefix, mount) {
    const range = functionRange(file, name);
    if (range === null) fail(`${rel(file)}: no function ${name}`);
    const key = rel(file);
    if (!mountedRanges.has(key)) mountedRanges.set(key, []);
    mountedRanges.get(key).push(range);
    const src = source(file);
    let registrations = 0;
    for (const m of src.slice(range[0], range[1]).matchAll(VERB)) {
      registrations += 1;
      const at = range[0] + m.index;
      const open = at + m[0].length - 1;
      const line = lineOf(src, at);
      const callStart = src.slice(at, src.indexOf("\n", at)).trim();
      const dynamic = tables.dynamicRoutes.find((entry) => entry.file === key && entry.line === line && callStart.startsWith(entry.call));
      if (dynamic !== undefined) {
        dynamicUsed.add(dynamic);
        for (const [method, routePath, routeMount] of dynamicRoutes(dynamic)) add(method, routePath, key, routeMount);
        continue;
      }
      if (m[2] !== undefined) fail(`${key}:${line}: router[${m[2]}](…) is not in DYNAMIC_ROUTES: ${callStart}`);
      const method = m[1].toUpperCase();
      const args = readArgs(src, open);
      const paths = args.length > 0 ? evalPaths(file, args[0], range, at) : null;
      if (paths === null && method === "USE" && (args.length === 1 || /^(?:async\s*)?(?:\(|function\b|[\w$]+\s*=>)/.test(args[0]))) {
        add(method, join(prefix, "/"), key, mount, line);
        continue;
      }
      if (paths === null) fail(`${key}:${line}: cannot resolve the path of ${callStart.slice(0, 120)}; add it to DYNAMIC_ROUTES`);
      for (const routePath of paths) add(method, join(prefix, routePath), key, mount);
    }
    // A function the factory hands its router to registers on it too (routes/agents.js
    // registerAgentProjectAccessRoutes(router, db), routes/agent-project-access.js).
    for (const m of src.slice(range[0], range[1]).matchAll(/(?<![\w$.]|function\*? ?)([\w$]+)\(router\s*[,)]/g)) {
      const helper = functionRange(file, m[1]) !== null ? [file, m[1]] : importOf(file, m[1]);
      if (helper === null) fail(`${key}:${lineOf(src, range[0] + m.index)}: hands its router to ${m[1]}, which the script cannot find`);
      const params = new RegExp(`function\\*? ?${helper[1]}\\(([\\w$]+)`).exec(source(helper[0]))?.[1];
      if (params !== "router") fail(`${rel(helper[0])}: ${helper[1]} names its router parameter ${params}, which the script does not read`);
      registrations += 1;
      mountFactory(helper[0], helper[1], prefix, mount);
    }
    if (registrations === 0) fail(`${key}: ${name} is mounted but registers nothing on \`router\`; read how it builds its router`);
  }

  // ── app.js: what it mounts, and where ──

  const APP = path.join(DIST, "app.js");
  const appSrc = source(APP);
  const createApp = functionRange(APP, "createApp");
  if (createApp === null) fail("no createApp in app.js");
  const gateAnchor = appSrc.indexOf("api.use(boardMutationGuard());", createApp[0]);
  if (gateAnchor < 0) fail("no api.use(boardMutationGuard()) in app.js: the gate's anchor moved");
  for (const required of ['app.use("/api", api);', "app.use(publicMcpIngress);", "app.use(staticUi);", "const api = Router();", "const publicMcpIngress = Router();", "const staticUi = express.Router();"]) {
    if (!appSrc.includes(required)) fail(`app.js no longer has \`${required}\`; read how it mounts its routers again`);
  }

  /** The factory a mounted expression names: [file, function], "middleware", or null. */
  function factoryOf(expr) {
    const call = /^([\w$]+)\(/.exec(expr);
    const member = /^([\w$]+)\.router$/.exec(expr);
    const bare = /^([\w$]+)$/.exec(expr);
    let name = call?.[1] ?? null;
    if (member !== null || bare !== null) {
      const local = (member ?? bare)[1];
      const built = new RegExp(`\\bconst ${local} = ([\\w$]+)\\(`).exec(appSrc.slice(createApp[0], createApp[1]));
      if (built === null) return null;
      name = built[1];
      if (Object.hasOwn(tables.routerFactories, name)) return [path.join(DIST, tables.routerFactories[name].file), tables.routerFactories[name].factory];
    }
    if (name === null) return null;
    const imported = importOf(APP, name);
    if (imported === null) return null;
    const range = functionRange(imported[0], imported[1]);
    if (range === null) return null;
    return /\bRouter\(/.test(source(imported[0]).slice(range[0], range[1])) ? [imported[0], imported[1]] : null;
  }

  /**
   * Where `app.use(x.path, x.router)` mounts x's router, when a ROUTER_FACTORIES builder with a
   * `mountPath` builds x: that constant's value, read in the builder's file once the builder is seen
   * to return it as `path` beside its factory's router. Null for any other pair of arguments.
   */
  function mountPathOf(pathArg, routerArg) {
    const local = /^([\w$]+)\.path$/.exec(pathArg)?.[1];
    if (local === undefined || routerArg !== `${local}.router`) return null;
    const builder = new RegExp(`\\bconst ${local} = ([\\w$]+)\\(`).exec(appSrc.slice(createApp[0], createApp[1]))?.[1];
    if (builder === undefined || !Object.hasOwn(tables.routerFactories, builder) || tables.routerFactories[builder].mountPath === undefined) return null;
    const { factory, mountPath } = tables.routerFactories[builder];
    const imported = importOf(APP, builder);
    const range = imported === null ? null : functionRange(imported[0], imported[1]);
    if (range === null) fail(`app.js: ${builder}, which builds ${local}, is no function the script can find`);
    const body = source(imported[0]).slice(range[0], range[1]);
    if (!new RegExp(`\\bpath: ${mountPath}\\b`).test(body) || !new RegExp(`\\brouter: ${factory}\\(`).test(body)) {
      fail(`${rel(imported[0])}: ${builder} no longer returns { path: ${mountPath}, router: ${factory}(…) }; read how app.js mounts ${local}.router again`);
    }
    const paths = resolveConstant(imported[0], mountPath, null, 0, 0);
    if (paths === null) fail(`${rel(imported[0])}: cannot resolve ${mountPath}, where app.js mounts ${local}.router`);
    return paths;
  }

  const BASES = { app: { mount: "app", prefix: "" }, api: { mount: "api", prefix: "" }, publicMcpIngress: { mount: "app", prefix: "" }, staticUi: { mount: "app", prefix: "" } };
  const bodyText = appSrc.slice(createApp[0], createApp[1]);
  for (const m of bodyText.matchAll(/(?<![\w$.])(app|api|publicMcpIngress|staticUi)\.(get|post|put|patch|delete|head|all|use)\(/g)) {
    const at = createApp[0] + m.index;
    const line = lineOf(appSrc, at);
    const args = readArgs(appSrc, at + m[0].length - 1);
    const base = BASES[m[1]];
    const method = m[2].toUpperCase();
    const mount = base.mount === "api" && at < gateAnchor ? "api-before-gate" : base.mount;
    let prefixes = args.length > 1 ? evalPaths(APP, args[0], createApp, at) : null;
    if (prefixes === null && args.length === 2) prefixes = mountPathOf(args[0], args[1]);
    if (prefixes === null && args.length > 0 && /^\/.*\/[a-z]*$/.test(args[0])) prefixes = [args[0] === "/.*/" ? "/*" : args[0]];
    const handlers = prefixes === null ? args : args.slice(1);
    if (method !== "USE" && prefixes === null) fail(`app.js:${line}: cannot resolve the path of ${m[0]}…`);
    for (const handler of handlers) {
      if (m[1] === "app" && handler === "api" && JSON.stringify(prefixes) === '["/api"]') continue;
      if (m[1] === "app" && (handler === "publicMcpIngress" || handler === "staticUi") && prefixes === null) continue;
      if (tables.appMiddleware.some((start) => handler.startsWith(start))) continue;
      const factory = factoryOf(handler);
      if (factory !== null) {
        for (const prefix of prefixes ?? [""]) mountFactory(factory[0], factory[1], join(base.prefix, prefix), mount);
        continue;
      }
      // An inline handler, another app.js value (a static file server, the auth handler): app.js's own route.
      // A pathless inline `use` is middleware unless it is the last handler of an /api 404.
      if (prefixes === null) {
        if (/^(?:async\s*)?\(/.test(handler)) continue;
        add(method, join(base.prefix, "/"), "app.js", mount, line);
        continue;
      }
      for (const prefix of prefixes) add(method, join(base.prefix, prefix), "app.js", mount);
    }
  }

  // ── Every router is named so the script reads it, and every registration is in a mounted factory ──

  /** Every .js file under dir, tests and installed packages aside. */
  function walk(dir, skip = ["__tests__", "node_modules"]) {
    return readdirSync(dir, { withFileTypes: true }).flatMap((d) => (d.isDirectory() ? (skip.includes(d.name) ? [] : walk(path.join(dir, d.name), skip)) : d.name.endsWith(".js") && !TEST_FILE.test(d.name) ? [path.join(dir, d.name)] : []));
  }
  const builders = new Set();
  const bindingsSeen = new Set();
  for (const file of walk(DIST)) {
    const src = source(file);
    const key = rel(file);
    // The Router() check below finds routers only in the forms it reads, so every other way to reach
    // Router or express fails here.
    checkRouterForms(src, key);
    // A route chain off a router (`router.route(path).get(…)`, Express's other way to register) puts
    // its verbs after the path, where the script does not read them.
    const routerNames = new Set(["router", ...(tables.routerBindings[key] ?? []), ...(key === "app.js" ? ["app"] : [])]);
    for (const m of src.matchAll(/(?<![\w$.])([\w$]+)\s*\.\s*route\(/g)) {
      if (routerNames.has(m[1])) fail(`${key}:${lineOf(src, m.index)}: \`${m[1]}.route(…)\` chains its verbs off a path; the script reads only \`${m[1]}.<verb>(path, …)\`, so those routes would be missed`);
    }
    for (const m of src.matchAll(/(?<![\w$.])(?:express\.)?Router\(/g)) {
      builders.add(key);
      const name = /([\w$]+)\s*=\s*$/.exec(src.slice(Math.max(0, m.index - 80), m.index))?.[1] ?? null;
      if (name === "router") continue;
      if (name !== null && (tables.routerBindings[key] ?? []).includes(name)) {
        bindingsSeen.add(`${key} ${name}`);
        continue;
      }
      fail(`${key}:${lineOf(src, m.index)}: a Router() ${name === null ? "bound to no name" : `bound to \`${name}\``}; the script reads only routers named \`router\` and those ROUTER_BINDINGS lists, so its routes would be missed`);
    }
  }
  for (const [key, names] of Object.entries(tables.routerBindings)) {
    for (const name of names) if (!bindingsSeen.has(`${key} ${name}`)) fail(`ROUTER_BINDINGS entry ${key} \`${name}\` matches no Router() binding; read the file again`);
  }
  for (const key of [...new Set([...builders, ...mountedRanges.keys()])].sort()) {
    if (key === "app.js") continue;
    const src = source(path.join(DIST, key));
    for (const m of src.matchAll(VERB)) {
      const covered = (mountedRanges.get(key) ?? []).some(([start, end]) => m.index >= start && m.index < end);
      if (!covered) fail(`${key}:${lineOf(src, m.index)}: a registration outside every factory app.js mounts: ${src.slice(m.index, src.indexOf("\n", m.index)).trim().slice(0, 120)}`);
    }
  }
  for (const entry of tables.dynamicRoutes) {
    if (!dynamicUsed.has(entry)) fail(`DYNAMIC_ROUTES entry ${entry.file}:${entry.line} \`${entry.call}\` matches no registration; read the file again`);
  }

  // ── WebSocket upgrades ──

  const upgradeFiles = walk(DIST, ["__tests__", "vendor", "node_modules"]).filter((file) => /\bserver\.on\("upgrade"/.test(source(file))).map(rel).sort();
  const listedUpgrades = Object.keys(tables.upgrades).sort();
  if (JSON.stringify(upgradeFiles) !== JSON.stringify(listedUpgrades)) fail(`WebSocket upgrade handlers are in ${upgradeFiles.join(", ")}; UPGRADES lists ${listedUpgrades.join(", ")}`);
  for (const [file, paths] of Object.entries(tables.upgrades)) for (const [routePath] of paths) add("GET", routePath, file, "upgrade");

  return [...routes.values()].sort((a, b) => a.mount.localeCompare(b.mount) || a.path.localeCompare(b.path) || a.method.localeCompare(b.method) || a.file.localeCompare(b.file) || (a.line ?? 0) - (b.line ?? 0));
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  const distArg = process.argv[2];
  if (!distArg) {
    console.error("usage: extract-core-routes.mjs <unpacked core>/server/dist");
    process.exit(2);
  }
  try {
    process.stdout.write(`${JSON.stringify(extractCoreRoutes(distArg), null, 2)}\n`);
  } catch (error) {
    console.error(error instanceof Error ? error.message : error);
    process.exit(1);
  }
}
