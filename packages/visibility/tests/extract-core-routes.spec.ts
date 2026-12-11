import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
// @ts-expect-error: a plain .mjs script without types
import { extractCoreRoutes } from "../scripts/extract-core-routes.mjs";

type Tables = { dynamicRoutes: unknown[]; upgrades: Record<string, string[][]>; appMiddleware: string[]; routerFactories: Record<string, { file: string; factory: string; mountPath?: string }>; routerBindings: Record<string, string[]> };
const NO_TABLES: Tables = { dynamicRoutes: [], upgrades: {}, appMiddleware: ["boardMutationGuard(", "express.json("], routerFactories: {}, routerBindings: { "app.js": ["api", "publicMcpIngress", "staticUi"] } };

const APP = `import express, { Router } from "express";
import { companyRoutes } from "./routes/companies.js";
import { thingRoutes } from "./routes/things.js";
import { avatarRoutes } from "./routes/avatars.js";
import { hookRoutes } from "./routes/hooks.js";
export async function createApp(db, opts = {
    a: 1,
}) {
    const app = express();
    const staticUi = express.Router();
    app.use("/api/hooks", express.json({ limit: "1mb" }));
    const publicMcpIngress = Router();
    app.use(publicMcpIngress);
    app.use(hookRoutes(db));
    app.get("/api/x/callback", async (req, res) => {
        res.redirect(303, "/");
    });
    const api = Router();
    const avatars = avatarRoutes();
    api.use(avatars.router);
    api.use(boardMutationGuard());
    api.use("/companies", companyRoutes(db));
    api.use(thingRoutes(db));
    app.use("/api", api);
    app.use("/api", (_req, res) => {
        res.status(404).json({ error: "API route not found" });
    });
    staticUi.get(/.*/, (req, res) => res.end());
    app.use(staticUi);
}
`;

const COMPANIES = `import { Router } from "express";
import { PART } from "./paths.js";
export function companyRoutes(db) {
    const router = Router();
    const local = "/c", other = "/e";
    router.get("/:companyId/x", async (req, res) => { res.json({}); });
    router.post(["/a", "/b"], async (req, res) => { res.json({}); });
    router.put(local + "/d", async (req, res) => { res.json({}); });
    router.delete(\`\${PART}/:id\`, async (req, res) => { res.json({}); });
    router.patch(other, async (req, res) => { res.json({}); });
    router.use((req, res, next) => next());
    return router;
}
`;

const THINGS = `import { Router } from "express";
import { registerMore } from "./more.js";
export function thingRoutes(db) {
    const router = Router();
    router.get("/things/:id", async (req, res) => { res.json({ url: "/not/a/route" }); });
    registerMore(router, db);
    return router;
}
`;

const MORE = `export function registerMore(router, db) {
    router.post("/things/:id/more", async (req, res) => { res.json({}); });
}
`;

async function core(files: Record<string, string>): Promise<string> {
  const root = await mkdtemp(path.join(os.tmpdir(), "vis-routes-"));
  const all: Record<string, string> = {
    "server/dist/app.js": APP,
    "server/dist/routes/companies.js": COMPANIES,
    "server/dist/routes/paths.js": 'export const PART = "/parts";\n',
    "server/dist/routes/things.js": THINGS,
    "server/dist/routes/more.js": MORE,
    "server/dist/routes/avatars.js": 'import { Router } from "express";\nexport function avatarRoutes() {\n    const router = Router();\n    router.get("/avatars/:file", (req, res) => res.end());\n    return { router };\n}\n',
    "server/dist/routes/hooks.js": 'import { Router } from "express";\nexport function hookRoutes(db) {\n    const router = Router();\n    router.post("/api/hooks/:publicId", async (req, res) => { res.json({}); });\n    return router;\n}\n',
    "packages/shared/src/index.ts": "export {};\n",
    ...files,
  };
  for (const [name, text] of Object.entries(all)) {
    await mkdir(path.dirname(path.join(root, name)), { recursive: true });
    await writeFile(path.join(root, name), text);
  }
  return path.join(root, "server/dist");
}

describe("extract-core-routes", () => {
  it("lists every route app.js mounts, with its full path, method and mount, sorted", async () => {
    expect(extractCoreRoutes(await core({}), NO_TABLES)).toEqual([
      { method: "DELETE", path: "/companies/parts/:id", file: "routes/companies.js", mount: "api" },
      { method: "POST", path: "/companies/a", file: "routes/companies.js", mount: "api" },
      { method: "POST", path: "/companies/b", file: "routes/companies.js", mount: "api" },
      { method: "PUT", path: "/companies/c/d", file: "routes/companies.js", mount: "api" },
      { method: "PATCH", path: "/companies/e", file: "routes/companies.js", mount: "api" },
      { method: "USE", path: "/companies", file: "routes/companies.js", mount: "api", line: 11 },
      { method: "GET", path: "/companies/:companyId/x", file: "routes/companies.js", mount: "api" },
      { method: "GET", path: "/things/:id", file: "routes/things.js", mount: "api" },
      { method: "POST", path: "/things/:id/more", file: "routes/more.js", mount: "api" },
      { method: "GET", path: "/avatars/:file", file: "routes/avatars.js", mount: "api-before-gate" },
      { method: "GET", path: "/*", file: "app.js", mount: "app" },
      { method: "USE", path: "/api", file: "app.js", mount: "app" },
      { method: "POST", path: "/api/hooks/:publicId", file: "routes/hooks.js", mount: "app" },
      { method: "GET", path: "/api/x/callback", file: "app.js", mount: "app" },
    ].sort((a, b) => a.mount.localeCompare(b.mount) || a.path.localeCompare(b.path) || a.method.localeCompare(b.method)));
  });

  it("fails on a path it cannot resolve, unless DYNAMIC_ROUTES lists it by file, line and call; and on an entry that matches nothing", async () => {
    const dist = await core({ "server/dist/routes/things.js": THINGS.replace('router.get("/things/:id",', "router.get(computed(),") });
    expect(() => extractCoreRoutes(dist, NO_TABLES)).toThrow(/routes\/things\.js:5: cannot resolve the path of router\.get\(computed\(\)/);
    const listed = { ...NO_TABLES, dynamicRoutes: [{ file: "routes/things.js", line: 5, call: "router.get(computed(),", routes: [["GET", "/things/computed", "api"]] }] };
    expect(extractCoreRoutes(dist, listed)).toContainEqual({ method: "GET", path: "/things/computed", file: "routes/things.js", mount: "api" });
    const moved = { ...NO_TABLES, dynamicRoutes: [{ file: "routes/things.js", line: 6, call: "router.get(computed(),", routes: [] }] };
    expect(() => extractCoreRoutes(dist, moved)).toThrow(/cannot resolve the path/);
    const stale = { ...NO_TABLES, dynamicRoutes: [{ file: "routes/things.js", line: 9, call: "router.get(gone,", routes: [] }] };
    const plain = await core({});
    expect(() => extractCoreRoutes(plain, stale)).toThrow(/DYNAMIC_ROUTES entry routes\/things\.js:9 .* matches no registration/);
    const computedVerb = await core({ "server/dist/routes/things.js": THINGS.replace('router.get("/things/:id",', 'router[verb]("/things/:id",') });
    expect(() => extractCoreRoutes(computedVerb, NO_TABLES)).toThrow(/routes\/things\.js:5: router\[verb\]/);
  });

  it("fails on a route file registration outside every factory app.js mounts", async () => {
    const dist = await core({ "server/dist/routes/orphan.js": 'import { Router } from "express";\nexport function orphanRoutes() {\n    const router = Router();\n    router.get("/orphan", (req, res) => res.end());\n    return router;\n}\n' });
    expect(() => extractCoreRoutes(dist, NO_TABLES)).toThrow(/routes\/orphan\.js:4: a registration outside every factory app\.js mounts/);
  });

  it("lists something app.js mounts that is neither known middleware nor a route factory as a route of app.js, so it gets a class; and fails when the gate's anchor is gone", async () => {
    const dist = await core({ "server/dist/app.js": APP.replace("api.use(boardMutationGuard());", "api.use(boardMutationGuard());\n    api.use(someNewThing);") });
    expect(() => extractCoreRoutes(dist, NO_TABLES)).not.toThrow();
    expect(extractCoreRoutes(dist, NO_TABLES)).toContainEqual({ method: "USE", path: "/", file: "app.js", mount: "api", line: 22 });
    const lost = await core({ "server/dist/app.js": APP.replace("api.use(boardMutationGuard());", "") });
    expect(() => extractCoreRoutes(lost, NO_TABLES)).toThrow(/boardMutationGuard/);
  });

  it("mounts the router of an object app.js builds at the constant its ROUTER_FACTORIES builder returns as `path` (`app.use(x.path, x.router)`), and fails without that entry or when the builder returns another path", async () => {
    const PROXY = 'import { Router } from "express";\nimport { PROXY_PATH } from "../services/proxy-config.js";\nexport function proxyRoutes(host) {\n    const router = Router();\n    router.use((req, res) => res.end());\n    return router;\n}\nexport function resolveProxyMount(env = process.env) {\n    if (!env.ON)\n        return null;\n    return { path: PROXY_PATH, router: proxyRoutes(env.HOST) };\n}\n';
    const files = {
      "server/dist/app.js": APP.replace('import { hookRoutes } from "./routes/hooks.js";', 'import { hookRoutes } from "./routes/hooks.js";\nimport { resolveProxyMount } from "./routes/proxy.js";').replace("    const app = express();", "    const app = express();\n    const proxy = resolveProxyMount(process.env);\n    if (proxy)\n        app.use(proxy.path, proxy.router);"),
      "server/dist/routes/proxy.js": PROXY,
      "server/dist/services/proxy-config.js": 'export const PROXY_PATH = "/_px";\n',
    };
    const dist = await core(files);
    const tables = { ...NO_TABLES, routerFactories: { resolveProxyMount: { file: "routes/proxy.js", factory: "proxyRoutes", mountPath: "PROXY_PATH" } } };
    const routes = extractCoreRoutes(dist, tables);
    expect(routes).toContainEqual({ method: "USE", path: "/_px", file: "routes/proxy.js", mount: "app", line: 5 });
    expect(routes.filter((r: { method: string; path: string; file: string }) => r.file === "app.js" && r.method === "USE" && r.path === "/")).toEqual([]);
    expect(() => extractCoreRoutes(dist, NO_TABLES)).toThrow(/routes\/proxy\.js:5: a registration outside every factory app\.js mounts/);
    const elsewhere = await core({ ...files, "server/dist/routes/proxy.js": PROXY.replace("path: PROXY_PATH", 'path: "/elsewhere"') });
    expect(() => extractCoreRoutes(elsewhere, tables)).toThrow(/routes\/proxy\.js: resolveProxyMount no longer returns \{ path: PROXY_PATH, router: proxyRoutes\(…\) \}/);
  });

  it("fails on a factory app.js mounts that registers nothing on `router`, as one naming its router otherwise would", async () => {
    const renamed = await core({ "server/dist/routes/things.js": 'import { Router } from "express";\nexport function thingRoutes(db) {\n    const r = Router();\n    r.get("/things/:id", (req, res) => res.end());\n    return r;\n}\n' });
    expect(() => extractCoreRoutes(renamed, NO_TABLES)).toThrow(/routes\/things\.js: thingRoutes is mounted but registers nothing on `router`/);
    const empty = await core({ "server/dist/routes/more.js": "export function registerMore(router, db) {\n}\n" });
    expect(() => extractCoreRoutes(empty, NO_TABLES)).toThrow(/routes\/more\.js: registerMore is mounted but registers nothing/);
  });

  it("fails on a Router() anywhere outside tests bound to another name than `router`, unless ROUTER_BINDINGS lists it; and on an entry that matches nothing", async () => {
    const sub = await core({ "server/dist/routes/things.js": THINGS.replace("    registerMore(router, db);", '    const extra = Router();\n    extra.get("/hidden", (req, res) => res.end());\n    router.use("/extra", extra);\n    registerMore(router, db);') });
    expect(() => extractCoreRoutes(sub, NO_TABLES)).toThrow(/routes\/things\.js:6: a Router\(\) bound to `extra`/);
    const unbound = await core({ "server/dist/services/sub.js": 'import express from "express";\nexport const mounted = [express.Router()];\n' });
    expect(() => extractCoreRoutes(unbound, NO_TABLES)).toThrow(/services\/sub\.js:2: a Router\(\) bound to no name/);
    const listed = await core({ "server/dist/middleware/standby.js": 'import { Router } from "express";\nexport function standby(staticUi = Router()) {\n    return (req, res, next) => staticUi(req, res, next);\n}\n' });
    expect(() => extractCoreRoutes(listed, NO_TABLES)).toThrow(/middleware\/standby\.js:2: a Router\(\) bound to `staticUi`/);
    expect(() => extractCoreRoutes(listed, { ...NO_TABLES, routerBindings: { ...NO_TABLES.routerBindings, "middleware/standby.js": ["staticUi"] } })).not.toThrow();
    const plain = await core({});
    expect(() => extractCoreRoutes(plain, { ...NO_TABLES, routerBindings: { ...NO_TABLES.routerBindings, "middleware/standby.js": ["staticUi"] } })).toThrow(/ROUTER_BINDINGS entry middleware\/standby\.js `staticUi` matches no Router\(\) binding/);
    const tests = await core({ "server/dist/routes/things.test.js": 'import { Router } from "express";\nconst r = Router();\nr.get("/t", (req, res) => res.end());\n', "server/dist/services/host.fixture.js": 'import express from "express";\nconst api = express.Router();\n' });
    expect(() => extractCoreRoutes(tests, NO_TABLES)).not.toThrow();
  });

  it("fails on Router imported or taken under another name, which would build routers the Router() check cannot see", async () => {
    const aliased = await core({ "server/dist/routes/things.js": THINGS.replace('import { Router } from "express";', 'import { Router as R } from "express";').replace("    const router = Router();", '    const router = R();\n    const extra = R();\n    extra.get("/hidden", (req, res) => res.end());\n    router.use("/extra", extra);') });
    expect(() => extractCoreRoutes(aliased, NO_TABLES)).toThrow(/routes\/things\.js:1: Router is imported or taken as `R`/);
    const destructured = await core({ "server/dist/services/sub.js": 'import express from "express";\nconst { json, Router: Make } = express;\nexport const sub = Make();\nsub.get("/hidden", (req, res) => res.end());\n' });
    expect(() => extractCoreRoutes(destructured, NO_TABLES)).toThrow(/services\/sub\.js:2: Router is imported or taken as `Make`/);
  });

  it("fails on express taken under another name than `express`, as a namespace, by require or import(), or re-exported, and on the router package or express's internals", async () => {
    const sub = (text: string) => core({ "server/dist/services/sub.js": text });
    const cases: Array<[string, RegExp]> = [
      ['import exp from "express";\nexport const sub = exp.Router();\nsub.get("/hidden", (req, res) => res.end());\n', /services\/sub\.js:1: express is imported as `exp`/],
      ['import * as ex from "express";\nexport const sub = ex.Router();\nsub.get("/hidden", (req, res) => res.end());\n', /services\/sub\.js:1: express is imported as a namespace, `ex`/],
      ['import { default as exp } from "express";\nexport const sub = exp.Router();\n', /services\/sub\.js:1: express is imported as `exp`/],
      ['import exp, { Router } from "express";\nexport const sub = exp.Router();\n', /services\/sub\.js:1: express is imported as `exp`/],
      ['const exp = require("express");\nexport const sub = exp.Router();\n', /services\/sub\.js:1: express is taken by require\(\) or import\(\)/],
      ['export const load = async () => (await import("express")).default;\n', /services\/sub\.js:1: express is taken by require\(\) or import\(\)/],
      ['export { Router as Make } from "express";\n', /services\/sub\.js:1: express is re-exported/],
      ['import makeRouter from "router";\nexport const sub = makeRouter();\n', /services\/sub\.js:1: imports `router`, which builds routers the script does not read/],
      ['import Layer from "express/lib/router/layer.js";\nexport const l = Layer;\n', /services\/sub\.js:1: imports `express\/lib\/router\/layer\.js`, which builds routers the script does not read/],
    ];
    for (const [text, error] of cases) await expect(sub(text).then((dist) => extractCoreRoutes(dist, NO_TABLES)), text).rejects.toThrow(error);
  });

  it("fails on any reference to Router but `Router` imported from express as itself, a call `Router(` and a call `express.Router(`, comments and strings aside", async () => {
    const sub = (text: string) => core({ "server/dist/services/sub.js": text });
    const cases: Array<[string, RegExp]> = [
      ['import express from "express";\nconst R3 = express.Router;\nexport const sub = R3();\nsub.get("/hidden", (req, res) => res.end());\n', /services\/sub\.js:2: a reference to Router the script does not read: const R3 = express\.Router; it reads only/],
      ['import express from "express";\nconst e = express;\nexport const sub = e.Router();\n', /services\/sub\.js:3: a reference to Router the script does not read/],
      ['import express from "express";\nexport const sub = express["Router"]();\n', /services\/sub\.js:2: the string "Router", a property of express the script does not read/],
      ['import { Router } from "express";\nconst Make = Router;\nexport const sub = Make();\n', /services\/sub\.js:2: a reference to Router the script does not read/],
      ['import express from "express";\nconst { Router } = express;\nexport const router = Router();\n', /services\/sub\.js:2: a reference to Router the script does not read/],
      ['import { Router } from "./my-router.js";\nexport function f() {\n    const router = Router();\n    return router;\n}\n', /services\/sub\.js:1: a reference to Router the script does not read/],
      ['export function f(Router) {\n    const router = Router();\n    return router;\n}\n', /services\/sub\.js:1: a reference to Router the script does not read/],
      ['import express from "express";\nexport const sub = express.Router ();\n', /services\/sub\.js:2: a reference to Router the script does not read/],
    ];
    for (const [text, error] of cases) await expect(sub(text).then((dist) => extractCoreRoutes(dist, NO_TABLES)), text).rejects.toThrow(error);
    const quiet = await sub('// Router\n/* the Router */\nexport const message = "Router application could not be created";\nexport const t = `a ${"Router app"} Router`;\nexport const re = /Router/;\n');
    expect(() => extractCoreRoutes(quiet, NO_TABLES)).not.toThrow();
    const forms = await sub('import express, { Router, json } from "express";\nimport { Router as Unused } from "./elsewhere.js";\n');
    expect(() => extractCoreRoutes(forms, NO_TABLES)).toThrow(/services\/sub\.js:2: a reference to Router the script does not read/);
  });

  it("fails on a route chain off a router (`router.route(path).get(…)`), whose verbs the script would not read", async () => {
    const chained = await core({ "server/dist/routes/things.js": THINGS.replace('router.get("/things/:id",', 'router.route("/things/:id").get(') });
    expect(() => extractCoreRoutes(chained, NO_TABLES)).toThrow(/routes\/things\.js:5: `router\.route\(…\)` chains its verbs off a path/);
    const onApp = await core({ "server/dist/app.js": APP.replace('app.get("/api/x/callback",', 'app.route("/api/x/callback").get(') });
    expect(() => extractCoreRoutes(onApp, NO_TABLES)).toThrow(/app\.js:15: `app\.route\(…\)` chains its verbs off a path/);
    const onApi = await core({ "server/dist/app.js": APP.replace("    api.use(thingRoutes(db));", '    api.use(thingRoutes(db));\n    api.route("/y").post((req, res) => res.end());') });
    expect(() => extractCoreRoutes(onApi, NO_TABLES)).toThrow(/app\.js:24: `api\.route\(…\)` chains its verbs off a path/);
  });

  it("fails on a registration outside every mounted factory in any file that builds a router, not only under routes/", async () => {
    const dist = await core({ "server/dist/services/extra.js": 'import { Router } from "express";\nexport function extraRoutes() {\n    const router = Router();\n    router.get("/extra", (req, res) => res.end());\n    return router;\n}\n' });
    expect(() => extractCoreRoutes(dist, NO_TABLES)).toThrow(/services\/extra\.js:4: a registration outside every factory app\.js mounts/);
  });

  it("lists each USE without a path of its own by its line, so two in one file are two routes", async () => {
    const dist = await core({ "server/dist/routes/companies.js": COMPANIES.replace("    return router;", "    router.use((err, req, res, next) => next(err));\n    return router;") });
    expect(extractCoreRoutes(dist, NO_TABLES).filter((r: { method: string; file: string }) => r.method === "USE" && r.file === "routes/companies.js")).toEqual([
      { method: "USE", path: "/companies", file: "routes/companies.js", mount: "api", line: 11 },
      { method: "USE", path: "/companies", file: "routes/companies.js", mount: "api", line: 12 },
    ]);
  });

  it("fails on a WebSocket upgrade handler UPGRADES does not list, and lists the ones it does", async () => {
    const dist = await core({ "server/dist/realtime/sock.js": 'export function setup(server) {\n    server.on("upgrade", (req, socket) => socket.end());\n}\n' });
    expect(() => extractCoreRoutes(dist, NO_TABLES)).toThrow(/WebSocket upgrade handlers are in realtime\/sock\.js/);
    expect(extractCoreRoutes(dist, { ...NO_TABLES, upgrades: { "realtime/sock.js": [["/api/sock"]] } })).toContainEqual({ method: "GET", path: "/api/sock", file: "realtime/sock.js", mount: "upgrade" });
  });
});
