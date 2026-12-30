import { access, lstat, readdir, readFile, realpath } from "node:fs/promises";
import net from "node:net";
import path from "node:path";
import { readConfig, resolveConfigPath, type KyoubeConfig } from "../config.js";
import { readBoardKey, resolveBoardApiKey, resolveBoardKeyPath } from "../key-store.js";
import { CoreApiError, createCoreClient, withTimeout, type CompanySkill, type CompanySummary, type CoreClient, type InstalledPlugin, type ProjectFolder } from "../core-api.js";
import { createBoardKeyApi, currentKey, RENEW_WITHIN_MS, type BoardKeyApi } from "../board-key-renewal.js";
import { describeHarness, harnessesForAdapterTypes, missingHarnesses, probeHarnesses, systemProbe, type HarnessSpec, type HarnessStatus } from "../harnesses.js";
import { describeMissing, KYOUBE_SKILLS, missingKyoubeSkills } from "../skills.js";
import { byCompany, needsVersion } from "../skill-versions.js";
import { readState, resolveStatePath, type AgentRulesState } from "../agent-rules/state.js";
import { failureLines, type PassReport } from "../agent-rules/report.js";
import { planPluginInstalls, scanPluginRoot, type LocalPluginBundle } from "../plugins.js";
import { readQuestionSummaries, type QuestionSummary } from "../agent-rules/questions-db.js";
import { agentRulesEnabled } from "./agent-rules.js";
import { AUTH_MODULE_PATH, ENFORCE_MODULE_PATH, HOOK_MARKER, licensePaths, licenseStatus, readTrimmed, readUserSnapshot, TRUSTED_KEYS, type LicenseStatus } from "@kyoube/license";
import { pathToFileURL } from "node:url";
import { coreDatabaseUrl, openCoreUsersDb } from "../license/core-db.js";
import { visibilityDoctorChecks } from "../visibility/doctor.js";
import { feedbackSharingDoctorCheck } from "../feedback-share.js";
import { runnerDoctorCheck } from "./runner-default.js";
import { antigravityRuntimeCheck, antigravityRuntimeState } from "../antigravity-runtime.js";
import { appsSqlIsolationDoctorCheck } from "../apps-db.js";
import { refusedRootReason, withoutTrailingSlash } from "@kyoube/plugin-kit/worker";

export interface Check { name: string; ok: boolean; detail: string; /** Printed as WARN; doesn't fail doctor. */ warn?: boolean }

/**
 * Whether every company's skill library holds both Kyoube skills. A company
 * with none is not an error state for the instance — the worker installs them
 * when the company is created — but a company that is missing one after that
 * is, because its agents cannot be given the skill.
 */
export function skillsCheck(companies: CompanySummary[], skillsByCompany: Map<string, Array<Pick<CompanySkill, "slug" | "key">>>): Check {
  if (companies.length === 0) return { name: "skills", ok: true, detail: "no company yet — installed automatically when one is created" };
  const missing = companies
    .map((company) => ({ company, slugs: missingKyoubeSkills(skillsByCompany.get(company.id) ?? []) }))
    .filter(({ slugs }) => slugs.length > 0);
  const names = KYOUBE_SKILLS.map((skill) => skill.slug).join(" + ");
  if (missing.length === 0) return { name: "skills", ok: true, detail: `${names} present in ${companies.length}/${companies.length} companies` };
  return { name: "skills", ok: false, detail: `missing in ${describeMissing(missing)} — open Company Settings → Data access there and click "Install the Kyoube Data skill"` };
}

/**
 * Whether any skill lacks the saved version the core gives agents a skill from. The core leaves
 * such a skill out of every run without a word on the agent's page; `ensure-plugins` saves one
 * at each start, so a skill still listed here is one it could not save.
 */
export function skillVersionsCheck(companies: CompanySummary[], skillsByCompany: Map<string, CompanySkill[]>): Check {
  const unsaved = companies.flatMap((company) =>
    (skillsByCompany.get(company.id) ?? []).filter(needsVersion).map((skill) => ({ company, slug: skill.slug })),
  );
  if (unsaved.length === 0) return { name: "skill versions", ok: true, detail: "every skill that agents can be given has a saved version" };
  return {
    name: "skill versions",
    ok: false,
    detail: `no saved version, so agents run without them: ${byCompany(unsaved)}. Run kyoube ensure-plugins, which saves one`,
  };
}

function tcpReachable(url: string): Promise<{ ok: boolean; detail: string }> {
  return new Promise((resolve) => {
    let host = "";
    let port = 5432;
    try {
      const parsed = new URL(url);
      host = parsed.hostname;
      port = Number(parsed.port || 5432);
    } catch {
      resolve({ ok: false, detail: "invalid URL" });
      return;
    }
    const socket = net.connect({ host, port, timeout: 5000 });
    socket.once("connect", () => { socket.destroy(); resolve({ ok: true, detail: `${host}:${port} reachable` }); });
    socket.once("timeout", () => { socket.destroy(); resolve({ ok: false, detail: `${host}:${port} timed out` }); });
    socket.once("error", (error) => { resolve({ ok: false, detail: `${host}:${port} ${error.message}` }); });
  });
}

async function fileExists(filePath: string): Promise<boolean> {
  try {
    await access(filePath);
    return true;
  } catch {
    return false;
  }
}

/**
 * A public deployment (`KYOUBE_DEPLOYMENT_EXPOSURE=public`) with a non-`https://` public URL
 * means the board key, session cookies, and every plugin API call travel in the clear to whoever
 * is on the path — put TLS in front (a reverse proxy or load balancer) and point
 * `KYOUBE_PUBLIC_URL` at the `https://` address before exposing the instance. A `private`
 * deployment (the default, e.g. behind a VPN/tailnet) is not warned about either way: the operator
 * has already decided who can reach it. The function still reads `env.PAPERCLIP_DEPLOYMENT_EXPOSURE`,
 * which is what compose sets inside the container.
 */
export function exposureWarning(env: NodeJS.ProcessEnv, publicUrl: string): string | null {
  if ((env.PAPERCLIP_DEPLOYMENT_EXPOSURE ?? "private") !== "public") return null;
  if (!publicUrl.startsWith("https://")) return `KYOUBE_DEPLOYMENT_EXPOSURE=public but KYOUBE_PUBLIC_URL is ${publicUrl}; put TLS in front and use an https URL`;
  return null;
}

/** What doctor says while sign-up is closed, on any instance: an invitee cannot join until it opens. */
export const SIGN_UP_CLOSED = "closed (to let an invitee in, set KYOUBE_AUTH_DISABLE_SIGN_UP=false and run `docker compose up -d`)";

/**
 * On a public instance, open sign-up lets anyone who reaches the address create an account.
 * Warn (never fail) unless `KYOUBE_AUTH_DISABLE_SIGN_UP=true`; compose passes it as
 * `PAPERCLIP_AUTH_DISABLE_SIGN_UP`. Closed sign-up is reported on any instance, with how to let an
 * invitee in; open sign-up on a private instance is not a warning.
 */
export function signUpCheck(env: NodeJS.ProcessEnv): Check {
  const name = "sign-up";
  if (env.PAPERCLIP_AUTH_DISABLE_SIGN_UP === "true") return { name, ok: true, detail: SIGN_UP_CLOSED };
  if ((env.PAPERCLIP_DEPLOYMENT_EXPOSURE ?? "private") !== "public") return { name, ok: true, detail: "private instance" };
  return {
    name, ok: true, warn: true,
    detail: "anyone who reaches this address can create an account. Set KYOUBE_AUTH_DISABLE_SIGN_UP=true once everyone has joined (set false and run `docker compose up -d` to let someone accept an invite). Ignore if something in front, such as Cloudflare Access, already limits who reaches it.",
  };
}

/** Marker `scripts/migrate-from-0.1.sh` leaves in the home volume; while it exists the entrypoint keeps the legacy `/paperclip` path resolvable. */
export const MIGRATION_MARKER = ".migrated-from-paperclip-home";

/** The `.env` keys this release still accepts through compose fallbacks, and what replaces them. */
export const LEGACY_ENV_KEYS: Record<string, string> = {
  PAPERCLIP_PUBLIC_URL: "KYOUBE_PUBLIC_URL",
  PAPERCLIP_DEPLOYMENT_EXPOSURE: "KYOUBE_DEPLOYMENT_EXPOSURE",
  PAPERCLIP_VERSION: "KYOUBE_CORE_VERSION",
};

/**
 * Compose cannot tell the container which `.env` key supplied a value, so it
 * passes the names of the legacy keys that were set (`KYOUBE_LEGACY_ENV_KEYS`,
 * built with `${VAR:+VAR }` substitutions in docker-compose.yml). Informational:
 * the values still work this release.
 */
export function legacyEnvCheck(env: NodeJS.ProcessEnv): Check {
  const keys = (env.KYOUBE_LEGACY_ENV_KEYS ?? "").split(/\s+/).filter(Boolean);
  if (keys.length === 0) return { name: "legacy env", ok: true, detail: "none" };
  const renames = keys.map((key) => `${key} -> ${LEGACY_ENV_KEYS[key] ?? "?"}`).join(", ");
  return { name: "legacy env", ok: true, detail: `${renames} (still honoured; bash scripts/migrate-from-0.1.sh renames them in .env; the old names go away next release)` };
}

export async function legacyHomeLinkCheck(home: string, exists: (file: string) => Promise<boolean> = fileExists): Promise<Check> {
  const marker = path.posix.join(home, MIGRATION_MARKER);
  if (!(await exists(marker))) return { name: "legacy home link", ok: true, detail: "none" };
  return {
    name: "legacy home link",
    ok: true,
    detail: `/paperclip -> ${home} compatibility link active (${marker} exists); run 'bash scripts/migrate-from-0.1.sh --check' and delete the marker when it reports 0 legacy paths`,
  };
}

/**
 * scripts/smoke.sh writes this file so kyoube.notify will send to its local
 * receiver. Nothing else should: on a real instance it would let one URL
 * outside the push services receive notifications.
 */
export async function pushTestEndpointCheck(home: string, env: NodeJS.ProcessEnv, exists: (file: string) => Promise<boolean> = fileExists): Promise<Check | null> {
  const file = path.posix.join(home, "kyoube", "push-test-endpoint");
  if (!(await exists(file))) return null;
  if ((env.PAPERCLIP_DEPLOYMENT_EXPOSURE ?? "private") === "public") {
    return { name: "push test endpoint", ok: false, detail: `${file} exists on a public instance; delete it (only the smoke test writes it)` };
  }
  return { name: "push test endpoint", ok: true, warn: true, detail: `${file} exists, so notifications may also go to a test receiver; delete it unless this is the smoke test` };
}

/**
 * Whether the Files plugin refuses `folder` as the folder of project `projectId` in `companyId`:
 * a path that is not plain (absolute, no `.`/`..` or empty segment but one trailing slash); `/`;
 * `/proc`, `/sys`, `/dev`, `/etc`, `/run`; `/app`, `/opt/kyoube` or a folder above them; the home
 * or a folder above it; `<home>/kyoube`; a hidden folder directly under the home;
 * `<home>/instances` except `<home>/instances/<id>/projects/<companyId>/<projectId>/…` (the names
 * under the home and the ids compared without regard to case), each with what is inside it.
 * The plugin's own rule, `refusedRootReason` from @kyoube/plugin-kit, which is held to
 * packages/plugin-kit/tests/fixtures/workspace-root-cases.json.
 */
export function refusedProjectFolder(folder: string, home: string, companyId: string, projectId: string): boolean {
  return refusedRootReason(folder, home, companyId, projectId) !== null;
}

/**
 * A plain absolute path with the links in the part of it that exists followed, as the plugin
 * resolves a folder, or `null` when it cannot be resolved: it goes up a folder only when the last
 * part does not exist at all (not even as a link that leads nowhere), and any other failure
 * (`ELOOP`, `EACCES`, `ENOTDIR`…) gives `null`. Never collapses `..` as text.
 */
async function resolvedAsFarAsExists(absolute: string): Promise<string | null> {
  const rest: string[] = [];
  for (let head = absolute; ; head = path.posix.dirname(head)) {
    try {
      return path.posix.join(await realpath(head), ...rest);
    } catch (error) {
      if (!isMissing(error) || path.posix.dirname(head) === head) return null;
      try {
        await lstat(head);
        return null;
      } catch (lstatError) {
        if (!isMissing(lstatError)) return null;
      }
      rest.unshift(path.posix.basename(head));
    }
  }
}

function isMissing(error: unknown): boolean {
  return (error as NodeJS.ErrnoException | null)?.code === "ENOENT";
}

/**
 * `refusedProjectFolder` for the folder as written and as the disk resolves it, against the home as
 * written and resolved, as the plugin judges it. A folder (or home) that cannot be resolved is
 * refused, and so is one the disk no longer resolves to the judged folder when asked again.
 */
export async function refusedProjectFolderOnDisk(folder: string, home: string, companyId: string, projectId: string): Promise<boolean> {
  if (refusedProjectFolder(folder, home, companyId, projectId)) return true;
  const root = await resolvedAsFarAsExists(withoutTrailingSlash(folder));
  const realHome = await resolvedAsFarAsExists(path.posix.resolve(home));
  if (root === null || realHome === null) return true;
  if ([folder, root].some((candidate) => [home, realHome].some((base) => refusedProjectFolder(candidate, base, companyId, projectId)))) return true;
  return (await resolvedAsFarAsExists(root)) !== root;
}

/** WARN for the project folders the Files tab refuses (`refused`, out of `total` configured). */
export function projectFoldersCheck(total: number, refused: Array<ProjectFolder & { company: string }>): Check {
  const name = "project folders";
  if (refused.length === 0) return { name, ok: true, detail: `${total} configured, none on KyoubeAI's own or the system's folders` };
  const named = refused.slice(0, 3).map((folder) => `${folder.company} / ${folder.projectName} (${folder.cwd})`).join(", ");
  const more = refused.length > 3 ? ` and ${refused.length - 3} more` : "";
  return { name, ok: true, warn: true, detail: `${named}${more}: not a plain absolute path or one that cannot be resolved, a system folder, the server's program folders or above them, the KyoubeAI home or above it, its kyoube or a hidden folder, or the core's instance folder outside the project's own folders; the Files tab will not open them — give each project a folder of its own` };
}

export async function projectFoldersDoctorCheck(home: string, client: Pick<CoreClient, "listCompanies" | "listProjectFolders">): Promise<Check> {
  try {
    let total = 0;
    const refused: Array<ProjectFolder & { company: string }> = [];
    for (const company of await client.listCompanies()) {
      for (const folder of await client.listProjectFolders(company.id)) {
        total += 1;
        if (await refusedProjectFolderOnDisk(folder.cwd, home, company.id, folder.projectId)) refused.push({ ...folder, company: company.name });
      }
    }
    return projectFoldersCheck(total, refused);
  } catch (error) {
    return { name: "project folders", ok: true, warn: true, detail: `could not list them: ${error instanceof Error ? error.message : String(error)}` };
  }
}

async function readOptional(filePath: string): Promise<string | null> {
  try {
    return await readFile(filePath, "utf8");
  } catch {
    return null;
  }
}

/** One informational line per harness CLI on PATH; the image ships none of its own. */
export function harnessChecks(statuses: HarnessStatus[]): Check[] {
  const installed = statuses.filter((status) => status.path);
  if (installed.length === 0) return [{ name: "harnesses", ok: true, detail: "none installed — see README → Harnesses (kyoube harness install <name>)" }];
  return installed.map((status) => ({ name: `${status.spec.name} cli`, ok: true, detail: describeHarness(status) }));
}

/** Fails when an agent's harness is not installed or does not run: that agent's runs would fail. */
export function harnessesInUseCheck(statuses: HarnessStatus[], inUse: Map<string, number>): Check {
  if (inUse.size === 0) return { name: "harnesses in use", ok: true, detail: "no agents yet" };
  const used = [...inUse.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([type, count]) => `${type} (${count})`).join(", ");
  const missing = missingHarnesses(statuses, inUse.keys());
  const needed = new Set(harnessesForAdapterTypes(inUse.keys()).map((spec) => spec.name));
  const broken = statuses.filter((status) => needed.has(status.spec.name) && status.path && status.version === null).map((status) => status.spec);
  if (missing.length === 0 && broken.length === 0) return { name: "harnesses in use", ok: true, detail: used };
  const fix = (spec: HarnessSpec) => {
    if (spec.name === "codex") return "restore the core image";
    return spec.install ? `kyoube harness install ${spec.name}` : `install ${spec.label}`;
  };
  const problems: string[] = [];
  if (missing.length > 0) problems.push(`not installed: ${missing.map((spec) => spec.name).join(", ")} (${missing.map(fix).join("; ")})`);
  if (broken.length > 0) problems.push(`does not run: ${broken.map((spec) => spec.name).join(", ")} (${broken.map(fix).join("; ")})`);
  return { name: "harnesses in use", ok: false, detail: `${used} — ${problems.join(" — ")}` };
}

/** The packages `sudo apt install` kept (docker/system/apt-record) and whether the last start put them back. */
export function systemPackagesCheck(list: string | null, status: string | null, logPath: string): Check {
  const packages = (list ?? "").split("\n").map((line) => line.trim()).filter((line) => line.length > 0 && !line.startsWith("#"));
  if (/^failed\b/.test(status?.trim() ?? "")) {
    return { name: "system packages", ok: false, detail: `reinstalling the kept packages failed at the last start — see ${logPath} (${packages.join(", ")})` };
  }
  if (packages.length === 0) return { name: "system packages", ok: true, detail: "none kept (sudo apt install <package> keeps one across restarts and updates)" };
  const shown = packages.slice(0, 8).join(", ") + (packages.length > 8 ? `, … (${packages.length - 8} more)` : "");
  return { name: "system packages", ok: true, detail: `${packages.length} kept: ${shown}` };
}

export const AGENT_RULES_STALE_MS = 5 * 60_000;

/**
 * The agent working rules (docs/agent-rules.md), from the last pass the
 * background loop recorded. Skipped agents get their own line, which is always
 * ok: they are left alone on purpose, but someone should know.
 */
export function agentRulesChecks(env: NodeJS.ProcessEnv, state: AgentRulesState, now: number): Check[] {
  const checks = rulesChecks(env, state, now);
  const tools = kyoubeToolsCheck(agentRulesEnabled(env) ? state.lastPass : state.lastGroupsPass);
  return tools ? [...checks, tools] : checks;
}

/**
 * The companies where the last pass found only archived connections of the Kyoube tools: someone
 * removed them, and every pass leaves that alone (plugin-tools.ts). Ok, because it was chosen, but
 * named, because those companies' agents have none of the Kyoube tools. No line when there is none.
 */
function kyoubeToolsCheck(pass: PassReport | null | undefined): Check | null {
  const removed = (Array.isArray(pass?.companies) ? pass.companies : []).filter((company) => company.tools === "removed");
  if (removed.length === 0) return null;
  const names = removed.map((company) => `"${company.name}"`).join(", ");
  return { name: "kyoube tools", ok: true, detail: `removed in ${names}: agents there have no Kyoube tools until an owner or admin connects Kyoube Data & Apps there again` };
}

function rulesChecks(env: NodeJS.ProcessEnv, state: AgentRulesState, now: number): Check[] {
  if (!agentRulesEnabled(env)) {
    // Switched off without `kyoube agent-rules off`: the last pass's changes are all still in place.
    if (state.lastPass?.mode === "apply") {
      return [{ name: "agent rules", ok: false, detail: "off (KYOUBE_AGENT_RULES=off), but the rules are still applied: run kyoube agent-rules off" }, ...groupSyncChecks(state, now)];
    }
    return [{ name: "agent rules", ok: true, detail: "off (KYOUBE_AGENT_RULES=off); the loop still syncs user groups" }, ...groupSyncChecks(state, now)];
  }
  const pass = state.lastPass;
  if (!pass) {
    return [{ name: "agent rules", ok: false, detail: "no pass yet — the container starts kyoube agent-rules --watch; run kyoube agent-rules --once to see what stops it" }];
  }
  const skippedAgents = pass.companies.flatMap((company) => company.skipped.map((item) => `${company.name} / ${item.agent}: ${item.reason}`));
  const skipped: Check = { name: "agent rules skipped", ok: true, detail: skippedAgents.length > 0 ? skippedAgents.join("; ") : "none" };
  if (pass.mode === "revert") {
    return [{ name: "agent rules", ok: false, detail: `removed at ${pass.at} by kyoube agent-rules off; the running loop puts them back within a minute unless KYOUBE_AGENT_RULES=off` }, skipped];
  }
  if (!(now - Date.parse(pass.at) <= AGENT_RULES_STALE_MS)) {
    return [{ name: "agent rules", ok: false, detail: `last pass at ${pass.at}, more than 5 minutes ago — is kyoube agent-rules --watch running?` }, skipped];
  }
  const failures = failureLines(pass).map((line) => line.replace(/^kyoube: agent rules: /, ""));
  if (failures.length > 0) {
    return [{ name: "agent rules", ok: false, detail: `${failures[0]}${failures.length > 1 ? ` (and ${failures.length - 1} more)` : ""}` }, skipped];
  }
  const companies = pass.companies.length;
  const passed = pass.companies.filter((company) => company.guard?.selfTest.status === "pass").length;
  return [{ name: "agent rules", ok: true, detail: `in force in ${companies} ${companies === 1 ? "company" : "companies"} (self-test passed in ${passed}) as of ${pass.at}` }, skipped];
}

/**
 * With the rules off, the loop runs only the user-groups step (ruling R15), recorded as
 * `lastGroupsPass`. With the rules on, group failures are part of the `agent rules` line instead.
 */
function groupSyncChecks(state: AgentRulesState, now: number): Check[] {
  const pass = state.lastGroupsPass;
  if (!pass || !Array.isArray(pass.companies)) {
    return [{ name: "user groups", ok: false, detail: "no group sync yet — kyoube agent-rules --watch syncs user groups even with the rules off; run kyoube agent-rules --once to see what stops it" }];
  }
  const checks: Check[] = [];
  const failures = failureLines(pass).map((line) => line.replace(/^kyoube: user groups: /, ""));
  if (!(now - Date.parse(pass.at) <= AGENT_RULES_STALE_MS)) {
    checks.push({ name: "user groups", ok: false, detail: `last group sync at ${pass.at}, more than 5 minutes ago — is kyoube agent-rules --watch running?` });
  } else if (failures.length > 0) {
    checks.push({ name: "user groups", ok: false, detail: `${failures[0]}${failures.length > 1 ? ` (and ${failures.length - 1} more)` : ""}` });
  } else {
    const companies = pass.companies.length;
    checks.push({ name: "user groups", ok: true, detail: `synced in ${companies} ${companies === 1 ? "company" : "companies"} as of ${pass.at}` });
  }
  const skipped = pass.companies.flatMap((company) => company.skipped.map((item) => `${company.name} / ${item.agent}: ${item.reason}`));
  if (skipped.length > 0) checks.push({ name: "user groups skipped", ok: true, detail: skipped.join("; ") });
  return checks;
}

export async function agentRulesDoctorChecks(
  env: NodeJS.ProcessEnv,
  statePath: string,
  now: number,
  read: (file: string) => Promise<AgentRulesState> = (file) => readState(file, () => {}),
): Promise<Check[]> {
  // Off, an unreadable file still gives the plain "off" line; the group sync it would record is
  // reported as unreadable rather than missing.
  if (!agentRulesEnabled(env)) {
    try {
      return agentRulesChecks(env, await read(statePath), now);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return [
        { name: "agent rules", ok: true, detail: "off (KYOUBE_AGENT_RULES=off); the loop still syncs user groups" },
        { name: "user groups", ok: false, detail: `cannot read ${statePath}: ${message}` },
      ];
    }
  }
  try {
    return agentRulesChecks(env, await read(statePath), now);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return [{ name: "agent rules", ok: false, detail: `cannot read ${statePath}: ${message}` }];
  }
}

export function claudeCredentialDetail(raw: string | null, filePath: string): string {
  if (raw === null) return `not found (${filePath}) — only agents without an AI connection use it`;
  try {
    const expiresAt = (JSON.parse(raw) as { claudeAiOauth?: { expiresAt?: unknown } }).claudeAiOauth?.expiresAt;
    if (typeof expiresAt === "number") return `present (${filePath}); access token until ${new Date(expiresAt).toISOString()}, which Claude refreshes itself`;
    return `present (${filePath})`;
  } catch {
    return `present but unreadable (${filePath})`;
  }
}

/**
 * Whether the user limit is enforced: the seat check loads, and the served
 * auth module carries the core patch's hook. Either missing means sign-ups are
 * refused with LICENSE_CHECK_FAILED, or the limit isn't enforced at all.
 */
export async function licenceEnforcementCheck(opts: {
  modulePath: string;
  authModulePath: string;
  importModule?: (file: string) => Promise<unknown>;
  readText?: (file: string) => Promise<string | null>;
}): Promise<Check> {
  const name = "licence enforcement";
  const importModule = opts.importModule ?? ((file: string) => import(pathToFileURL(file).href));
  const readText = opts.readText ?? readOptional;
  try {
    const module = (await importModule(opts.modulePath)) as { checkSeat?: unknown };
    if (typeof module.checkSeat !== "function") return { name, ok: false, detail: `${opts.modulePath} has no checkSeat; rebuild the image` };
  } catch (error) {
    return { name, ok: false, detail: `${opts.modulePath} does not load (${error instanceof Error ? error.message : String(error)}): every sign-up is refused until the image is fixed` };
  }
  const authText = await readText(opts.authModulePath);
  if (!authText?.includes(HOOK_MARKER)) {
    return { name, ok: false, detail: `${opts.authModulePath} has no licensing hook: the core patch did not apply, so the user limit is not enforced` };
  }
  if (authText.split("databaseHooks").length - 1 > 1) {
    return { name, ok: false, detail: `${opts.authModulePath} has more than one databaseHooks block: a core change may override the licensing hook` };
  }
  return { name, ok: true, detail: `active (the sign-up hook calls ${opts.modulePath})` };
}

/** The licence status as one doctor line; WARN whenever the status needs someone's attention. */
export function licenceCheck(status: LicenseStatus, snapshotAt: string | null): Check {
  const notes: string[] = [];
  if (status.problem) notes.push(status.problem);
  if (status.expiringSoon && status.daysLeft !== null) notes.push(`expires in ${status.daysLeft} ${status.daysLeft === 1 ? "day" : "days"}`);
  if (status.overLimit) notes.push("over the user limit: no new user can be added");
  else if (status.atLimit) notes.push("at the user limit: the next sign-up is refused");
  const detail = `${status.summary}${notes.length > 0 ? ` — ${notes.join("; ")}` : ""}${snapshotAt ? ` (count from the user snapshot of ${snapshotAt})` : ""}`;
  return status.needsAttention ? { name: "licence", ok: true, warn: true, detail } : { name: "licence", ok: true, detail };
}

async function licenceDoctorChecks(env: NodeJS.ProcessEnv, home: string): Promise<Check[]> {
  const enforcement = await licenceEnforcementCheck({ modulePath: ENFORCE_MODULE_PATH, authModulePath: AUTH_MODULE_PATH });
  const paths = licensePaths(path.posix.join(home, "kyoube"));
  let count: number | null = null;
  let snapshotAt: string | null = null;
  try {
    const db = openCoreUsersDb(coreDatabaseUrl(env));
    try {
      count = (await db.listUsers()).length;
    } finally {
      await db.close();
    }
  } catch {
    const snapshot = await readUserSnapshot(paths.users);
    if (snapshot) {
      count = snapshot.users.length;
      snapshotAt = snapshot.at;
    }
  }
  if (count === null) return [enforcement, { name: "licence", ok: false, detail: "cannot count the users: the core database and the user snapshot are both unavailable" }];
  const status = licenseStatus({ key: await readTrimmed(paths.key), instanceId: await readTrimmed(paths.instanceId), userCount: count, now: new Date(), trustedKeys: TRUSTED_KEYS });
  return [enforcement, licenceCheck(status, snapshotAt)];
}

/** Where the image ships the agent-questions module and the core file the standing patch changes (docker/Dockerfile). */
export const ASK_LEVEL_MODULE_PATH = "/opt/kyoube/core-patches/ask-level.mjs";
export const ASK_LEVEL_PATCHED_PATH = "/app/server/dist/services/issue-thread-interactions.js";
export const ASK_LEVEL_MARKER = "kyoube-ask-level";

const plural = (count: number, one: string, many: string) => `${count} ${count === 1 ? one : many}`;

export function questionCountsText(summaries: QuestionSummary[] | null): string {
  if (summaries === null) return "counts unavailable (the core database cannot be read)";
  if (summaries.length === 0) return "no questions between agents in the last 7 days";
  return `last 7 days: ${summaries.map((summary) => {
    const most = summary.top ? ` (most: ${summary.top.name}, ${summary.top.asked})` : "";
    const atLimit = summary.tasksAtLimit > 0 ? `, ${plural(summary.tasksAtLimit, "task", "tasks")} at the limit` : "";
    return `${summary.company} ${plural(summary.asked, "question", "questions")} by ${plural(summary.askers, "agent", "agents")}${most}${atLimit}`;
  }).join("; ")}`;
}

/**
 * Whether agent questions are checked (docs/agent-rules.md): the module loads,
 * and the served interactions service carries the patch's marker. Either
 * missing means questions to agents are refused (module) or stay people-only
 * (patch). With the rules on and both present, it adds how often agents asked.
 */
export async function agentQuestionsCheck(opts: {
  env: NodeJS.ProcessEnv;
  summaries: QuestionSummary[] | null;
  modulePath?: string;
  patchedPath?: string;
  importModule?: (file: string) => Promise<unknown>;
  readText?: (file: string) => Promise<string | null>;
}): Promise<Check> {
  const name = "agent questions";
  if (!agentRulesEnabled(opts.env)) return { name, ok: true, detail: "off (KYOUBE_AGENT_RULES=off): agents' questions follow the core's own rules" };
  const modulePath = opts.modulePath ?? ASK_LEVEL_MODULE_PATH;
  const patchedPath = opts.patchedPath ?? ASK_LEVEL_PATCHED_PATH;
  const importModule = opts.importModule ?? ((file: string) => import(pathToFileURL(file).href));
  const readText = opts.readText ?? readOptional;
  try {
    const module = (await importModule(modulePath)) as { applyAskLevel?: unknown };
    if (typeof module.applyAskLevel !== "function") return { name, ok: false, detail: `${modulePath} has no applyAskLevel; rebuild the image` };
  } catch (error) {
    return { name, ok: false, detail: `${modulePath} does not load (${error instanceof Error ? error.message : String(error)}): every question from an agent to an agent is refused until the image is fixed` };
  }
  if (!(await readText(patchedPath))?.includes(ASK_LEVEL_MARKER)) {
    return { name, ok: false, detail: `${patchedPath} has no ask-level check: the core patch did not apply, so agents' questions to agents stay people-only` };
  }
  return { name, ok: true, detail: `active; ${questionCountsText(opts.summaries)}` };
}

/** The doctor line, with the counts read from the core database; unreadable counts never fail it. */
export async function agentQuestionsDoctorCheck(
  env: NodeJS.ProcessEnv,
  deps: {
    read?: (url: string) => Promise<QuestionSummary[]>;
    importModule?: (file: string) => Promise<unknown>;
    readText?: (file: string) => Promise<string | null>;
  } = {},
): Promise<Check> {
  const read = deps.read ?? readQuestionSummaries;
  let summaries: QuestionSummary[] | null = null;
  if (agentRulesEnabled(env)) {
    try {
      summaries = await read(coreDatabaseUrl(env));
    } catch {
      summaries = null;
    }
  }
  return agentQuestionsCheck({ env, summaries, importModule: deps.importModule, readText: deps.readText });
}

/** Under this much time left, the stored key should already have been renewed (at a week, within the hour). */
export const RENEWAL_OVERDUE_MS = RENEW_WITHIN_MS - 24 * 60 * 60 * 1000;

/**
 * The `board key` line: where the key comes from and when the core stops taking it. Keys from
 * `kyoube setup` last 30 days and the agent-rules loop renews the stored one a week before
 * (board-key-renewal.ts); one from KYOUBE_BOARD_API_KEY is the operator's to renew.
 */
export async function boardKeyDoctorCheck(input: { env: NodeJS.ProcessEnv; keyPath: string; apiBase: string; api?: BoardKeyApi; now?: Date }): Promise<Check> {
  const name = "board key";
  const apiKey = await resolveBoardApiKey(input.env, input.keyPath);
  if (!apiKey) return { name, ok: false, detail: "missing — run kyoube setup" };
  const fromEnv = Boolean(input.env.KYOUBE_BOARD_API_KEY?.trim());
  const stored = fromEnv ? null : await readBoardKey(input.keyPath);
  const source = fromEnv ? "from environment" : `stored (user ${stored?.userId ?? "?"})`;
  const api = input.api ?? createBoardKeyApi({ apiBase: input.apiBase });
  const now = input.now ?? new Date();
  try {
    const key = await currentKey(api, apiKey);
    if (key.expiresAt === null) return { name, ok: true, detail: `${source}, never expires` };
    const left = Date.parse(key.expiresAt) - now.getTime();
    const day = key.expiresAt.slice(0, 10);
    if (fromEnv) {
      return left > RENEW_WITHIN_MS
        ? { name, ok: true, detail: `${source}, expires ${day}` }
        : { name, ok: true, warn: true, detail: `${source}, expires ${day}: replace KYOUBE_BOARD_API_KEY before then (KyoubeAI renews only the key kyoube setup stored)` };
    }
    return left > RENEWAL_OVERDUE_MS
      ? { name, ok: true, detail: `${source}, expires ${day}, renewed automatically a week before` }
      : { name, ok: true, warn: true, detail: `${source}, expires ${day} and was not renewed: the app log says why (kyoube: could not renew the board key)` };
  } catch (error) {
    if (error instanceof CoreApiError && error.status === 401) {
      const fix = fromEnv
        ? "replace KYOUBE_BOARD_API_KEY"
        : `stored ${stored?.createdAt.slice(0, 10) ?? "?"}; a key from kyoube setup lasts 30 days. Run kyoube setup and approve its link as an instance admin`;
      return { name, ok: false, detail: `${source}, but the core no longer takes it (${fix}; docs/operations.md)` };
    }
    return { name, ok: true, warn: true, detail: `${source}; could not read when it expires: ${error instanceof Error ? error.message : String(error)}` };
  }
}

const LOCALHOST_URL = /^http:\/\/(localhost|127\.0\.0\.1|\[::1\])(:\d+)?(\/|$)/i;

/**
 * The `assistant connections` line: whether assistants can sign in at the public URL, and whether
 * the KyoubeAI table, app and file tools reach the core's MCP endpoint. The endpoint has no off
 * switch since core 2026.1202.0 (`enablePublicMcp` is retired and read as true). The sign-in
 * metadata is read at the API origin, since doctor runs inside the container. At a public URL that
 * is neither https:// nor loopback the core mounts no MCP routes, so the metadata path falls to the
 * web app's page; the experimental settings answering with the board key then says the core is up.
 */
export async function assistantConnectionsCheck(input: {
  publicUrl: string;
  apiBase: string;
  boardKey: string | null;
  companyId: string | null;
  fetchImpl?: typeof fetch;
}): Promise<Check> {
  const name = "assistant connections";
  const fetchImpl = input.fetchImpl ?? fetch;
  const doFetch = (url: string, init?: RequestInit) => withTimeout(`GET ${url}`, 30_000, (signal) => fetchImpl(url, { ...init, signal }));
  const notHttps: Check = { name, ok: false, detail: "on, but KYOUBE_PUBLIC_URL is not https:// — assistants cannot sign in (docs/mcp.md)" };
  const unreadable = (why: string): Check => ({ name, ok: false, detail: `could not read the MCP sign-in metadata (${why}) (docs/mcp.md)` });
  const wellKnown = `${new URL(input.apiBase).origin}/.well-known/oauth-protected-resource/mcp/kyoubeai`;
  let response: Response;
  try {
    response = await doFetch(wellKnown);
  } catch (error) {
    return unreadable(error instanceof Error ? error.message : String(error));
  }

  const publicUrl = input.publicUrl.replace(/\/+$/, "");
  const signInPossible = publicUrl.startsWith("https://") || LOCALHOST_URL.test(publicUrl);
  let isMetadata = false;
  if (response.status === 200) {
    try {
      const body = (await response.json()) as { resource?: unknown } | null;
      isMetadata = typeof body?.resource === "string";
    } catch {
      // a page, not the metadata
    }
  }
  if (!isMetadata) {
    if (signInPossible) return unreadable(response.status === 200 ? "200, not the metadata" : String(response.status));
    if (!input.boardKey) return unreadable("no board key");
    try {
      const settings = await doFetch(`${input.apiBase}/api/instance/settings/experimental`, { headers: { Authorization: `Bearer ${input.boardKey}` } });
      return settings.ok ? notHttps : unreadable(`settings ${settings.status}`);
    } catch (error) {
      return unreadable(`settings: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  if (!signInPossible) return notHttps;
  const endpoint = `${publicUrl}/mcp/kyoubeai`;
  if (!input.companyId) return { name, ok: true, detail: `on at ${endpoint} — no company yet` };

  const unavailable: Check = { name, ok: false, detail: "on, but the table and app tools are unavailable — see Settings → System plugins → Kyoube Data & Apps → Status → Recent Logs" };
  if (!input.boardKey) return unavailable;
  try {
    const headers = { Authorization: `Bearer ${input.boardKey}` };
    const catalogue = (plugin: string) => `${input.apiBase}/api/plugins/${plugin}/api/mcp/tools?companyId=${encodeURIComponent(input.companyId!)}`;
    const response = await doFetch(catalogue("kyoube.apps"), { headers });
    if (!response.ok) return unavailable;
    const body = (await response.json()) as { tools?: unknown };
    if (!Array.isArray(body.tools)) return unavailable;
    let fileTools: number | null = null;
    try {
      const files = await doFetch(catalogue("kyoube.files"), { headers });
      if (files.ok) {
        const filesBody = (await files.json()) as { tools?: unknown };
        if (Array.isArray(filesBody.tools)) fileTools = filesBody.tools.length;
      }
    } catch {
      // reported below as the files tools missing
    }
    // Claude on the web cannot reach a loopback address; Claude Code on the same machine can.
    const connect = publicUrl.startsWith("https://")
      ? `Add to Claude: https://claude.ai/customize/connectors?modal=add-custom-connector&connectorName=KyoubeAI&connectorUrl=${encodeURIComponent(endpoint)}`
      : `Claude Code: claude mcp add --transport http kyoubeai ${endpoint}`;
    if (fileTools === null) {
      return { name, ok: true, warn: true, detail: `on at ${endpoint}, ${body.tools.length} KyoubeAI tools; files tools missing (kyoube.files not answering) — ${connect}` };
    }
    return { name, ok: true, detail: `on at ${endpoint}, ${body.tools.length + fileTools} KyoubeAI tools — ${connect}` };
  } catch {
    return unavailable;
  }
}

/**
 * The `plugins` line: every `kyoube.*` row ready, and every bundle the image ships installed at the
 * version it ships. The rows alone cannot say that a bundle was never installed or is a version
 * behind, so the bundles on disk are held against them with the planner `ensure-plugins` uses.
 * With no bundles on disk (a development shell) only the rows are judged.
 * Plugins behind the image or not installed while the plugin watcher (`ensure-plugins --watch`,
 * `watcherAlive`) is still at work give a WARN, not a FAIL: after an update the watcher upgrades
 * them only once the core answers its health check, which is when `update.sh` runs doctor.
 */
export function pluginsCheck(installed: InstalledPlugin[], bundles: LocalPluginBundle[], watcherAlive = false): Check {
  const ours = installed.filter((plugin) => plugin.pluginKey.startsWith("kyoube."));
  const list = ours.map((plugin) => `${plugin.pluginKey}@${plugin.version}=${plugin.status}`).join(", ") || "none installed";
  const plans = planPluginInstalls(bundles, installed);
  const missing = plans.filter((plan) => plan.action === "install").map((plan) => plan.bundle.pluginKey);
  const behind = plans
    .filter((plan) => plan.installed && plan.installed.status !== "uninstalled" && plan.installed.version !== plan.bundle.version)
    .map((plan) => `${plan.bundle.pluginKey} ${plan.installed!.version}, bundle ${plan.bundle.version}`);
  const notReady = ours.some((plugin) => plugin.status !== "ready");
  const problems: string[] = [];
  if (missing.length > 0) problems.push(`not installed: ${missing.join(", ")}`);
  if (behind.length > 0) problems.push(`behind the image: ${behind.join("; ")}`);
  if (problems.length === 0 && (ours.length === 0 || notReady)) return { name: "plugins", ok: false, detail: list };
  if (problems.length > 0 && watcherAlive) {
    return { name: "plugins", ok: true, warn: true, detail: `${list} — ${problems.join("; ")}: the plugin watcher is still at work; run \`kyoube doctor\` again in a minute` };
  }
  if (problems.length > 0) return { name: "plugins", ok: false, detail: `${list} — ${problems.join("; ")} (kyoube ensure-plugins)` };
  return { name: "plugins", ok: true, detail: list };
}

/** Whether the plugin watcher, `kyoube ensure-plugins --watch`, is running; false when the process list cannot be read. */
export async function pluginWatcherAlive(readCmdlines: () => Promise<string[][]> = procCmdlines): Promise<boolean> {
  try {
    return (await readCmdlines()).some((argv) => argv.includes("ensure-plugins") && argv.includes("--watch"));
  } catch {
    return false;
  }
}

/** Every readable process's command line as `/proc` lists it; `root` is a seam for tests. Unreadable or vanished entries are left out. */
export async function procCmdlines(root = "/proc"): Promise<string[][]> {
  const lines: string[][] = [];
  for (const entry of await readdir(root)) {
    if (!/^\d+$/.test(entry)) continue;
    try {
      const raw = await readFile(path.join(root, entry, "cmdline"), "utf8");
      lines.push(raw.split("\0").filter((part) => part.length > 0));
    } catch {
      // the process ended, or its command line is not ours to read
    }
  }
  return lines;
}

/**
 * The `server entry` line: the running server started from `server/dist/index.js`. The build-time
 * patches (licence enforcement, visibility, agent questions, ...) change files under `server/dist`,
 * so a server started from any other entry runs without them whatever the marker lines say.
 */
export async function serverEntryCheck(readCmdlines: () => Promise<string[][]> = procCmdlines): Promise<Check> {
  const name = "server entry";
  let entries: string[];
  try {
    entries = (await readCmdlines()).flatMap((argv) => argv.filter((arg) => /(^|\/)server\/[^/]+\/index\.m?js$/.test(arg)));
  } catch (error) {
    return { name, ok: true, warn: true, detail: `cannot read the process list (${error instanceof Error ? error.message : String(error)}); not checked` };
  }
  if (entries.length === 0) return { name, ok: true, warn: true, detail: "no running server process found; not checked" };
  if (entries.some((entry) => /(^|\/)server\/dist\/index\.js$/.test(entry))) {
    return { name, ok: true, detail: "server/dist/index.js — the build-time patches are in the running server" };
  }
  return { name, ok: false, detail: `the server runs ${entries[0]}, not server/dist/index.js: the build-time patches are applied to server/dist and are not in effect` };
}

export function formatCheck(check: Check): string {
  return `${check.ok ? (check.warn ? "WARN" : "ok  ") : "FAIL"} ${check.name.padEnd(20)} ${check.detail}`;
}

export async function runDoctor(env: NodeJS.ProcessEnv): Promise<number> {
  const checks: Check[] = [];
  const configPath = resolveConfigPath(env);
  let config: KyoubeConfig;
  try {
    config = await readConfig(configPath);
    checks.push({ name: "config", ok: true, detail: configPath });
  } catch (error) {
    checks.push({ name: "config", ok: false, detail: error instanceof Error ? error.message : String(error) });
    return report(checks);
  }

  const warning = exposureWarning(env, config.publicUrl);
  checks.push({ name: "exposure", ok: warning === null, detail: warning ?? "private or https" });
  checks.push(signUpCheck(env));
  checks.push(legacyEnvCheck(env));

  const client = createCoreClient({ apiBase: config.paperclipApiUrl });
  let deploymentMode: string | null = null;
  try {
    const health = await client.getHealth();
    deploymentMode = health.deploymentMode ?? null;
    // `/api/health` redacts `version` for an anonymous caller on an
    // `authenticated` instance (which is what this probe is) but always
    // reports `commit`, so lead with the commit and only add `version` when
    // the full payload came back.
    const parts = [
      `commit ${health.commit ? health.commit.slice(0, 7) : "?"}`,
      `mode ${health.deploymentMode ?? "?"}`,
      `bootstrap ${health.bootstrapStatus ?? "?"}`,
    ];
    if (health.version) parts.unshift(`version ${health.version}`);
    checks.push({ name: "core", ok: health.status === "ok", detail: parts.join(" ") });
  } catch (error) {
    checks.push({ name: "core", ok: false, detail: error instanceof Error ? error.message : String(error) });
  }

  const db = await tcpReachable(config.dataDatabaseUrl);
  checks.push({ name: "kyoube database", ok: db.ok, detail: db.detail });
  // sql_select's isolation at the database (1.19.0): the readers, the company roles and the
  // built-in functions revoked from PUBLIC (src/apps-db.ts). Fails when any is not as it must be.
  checks.push(db.ok
    ? await appsSqlIsolationDoctorCheck(config.dataDatabaseUrl)
    : { name: "apps sql isolation", ok: false, detail: "not checked: the kyoube database is unreachable" });

  const keyPath = resolveBoardKeyPath(config);
  const apiKey = await resolveBoardApiKey(env, keyPath);
  checks.push(await boardKeyDoctorCheck({ env, keyPath, apiBase: config.paperclipApiUrl }));

  let inUse: Map<string, number> | null = null;
  /** Agents on the core's own Antigravity, for its runtime's line; null when the core could not be asked. */
  let antigravityAgents: number | null = null;
  if (apiKey) {
    try {
      const authed = createCoreClient({ apiBase: config.paperclipApiUrl, apiKey });
      const plugins = await authed.listPlugins();
      checks.push(pluginsCheck(plugins, await scanPluginRoot(config.pluginRoot), await pluginWatcherAlive()));
    } catch (error) {
      checks.push({ name: "plugins", ok: false, detail: error instanceof Error ? error.message : String(error) });
    }
    let firstCompanyId: string | null = null;
    try {
      const authed = createCoreClient({ apiBase: config.paperclipApiUrl, apiKey });
      firstCompanyId = (await authed.listCompanies())[0]?.id ?? null;
    } catch {
      // the skills check below reports an unreachable core
    }
    checks.push(await assistantConnectionsCheck({ publicUrl: config.publicUrl, apiBase: config.paperclipApiUrl, boardKey: apiKey, companyId: firstCompanyId }));
    try {
      const authed = createCoreClient({ apiBase: config.paperclipApiUrl, apiKey });
      const companies = await authed.listCompanies();
      const skillsByCompany = new Map<string, CompanySkill[]>();
      for (const company of companies) skillsByCompany.set(company.id, await authed.listCompanySkills(company.id));
      checks.push(skillsCheck(companies, skillsByCompany));
      checks.push(skillVersionsCheck(companies, skillsByCompany));
    } catch (error) {
      checks.push({ name: "skills", ok: false, detail: error instanceof Error ? error.message : String(error) });
    }
    try {
      const authed = createCoreClient({ apiBase: config.paperclipApiUrl, apiKey });
      const counts = new Map<string, number>();
      let antigravity = 0;
      for (const company of await authed.listCompanies()) {
        for (const agent of await authed.listAgents(company.id)) {
          if (agent.status === "terminated" || !agent.adapterType) continue;
          counts.set(agent.adapterType, (counts.get(agent.adapterType) ?? 0) + 1);
          if (agent.acpxAgent === "antigravity") antigravity += 1;
        }
      }
      inUse = counts;
      antigravityAgents = antigravity;
    } catch (error) {
      checks.push({ name: "harnesses in use", ok: false, detail: error instanceof Error ? error.message : String(error) });
    }
    checks.push(await projectFoldersDoctorCheck(config.home, createCoreClient({ apiBase: config.paperclipApiUrl, apiKey })));
  }

  const harnessEnv = { ...env, HOME: config.home, HERMES_HOME: config.hermesHome };
  const statuses = await probeHarnesses(config.home, systemProbe(harnessEnv));
  checks.push(...harnessChecks(statuses));
  if (inUse) checks.push(harnessesInUseCheck(statuses, inUse));
  checks.push(await runnerDoctorCheck(config.home));
  checks.push(antigravityRuntimeCheck(await antigravityRuntimeState({ home: config.home }), antigravityAgents));

  const stateDir = path.posix.join(config.home, ".kyoube");
  checks.push(systemPackagesCheck(
    await readOptional(path.posix.join(stateDir, "apt-packages.txt")),
    await readOptional(path.posix.join(stateDir, "apt-restore.status")),
    path.posix.join(stateDir, "apt-restore.log"),
  ));
  checks.push(...await agentRulesDoctorChecks(env, resolveStatePath(config.home), Date.now()));
  checks.push(await agentQuestionsDoctorCheck(env));
  checks.push(...await visibilityDoctorChecks(env, config, deploymentMode, apiKey));
  checks.push(...await licenceDoctorChecks(env, config.home));
  // Feedback votes stay on the instance (1.19.0): the patches are in, and what was stored before them.
  checks.push(await feedbackSharingDoctorCheck(env));
  checks.push(await serverEntryCheck());

  const claudeFile = path.posix.join(config.home, ".claude", ".credentials.json");
  checks.push({ name: "claude credentials", ok: true, detail: claudeCredentialDetail(await readOptional(claudeFile), claudeFile) });
  for (const [name, filePath] of [
    ["pi config dir", path.posix.join(config.home, ".pi")],
    ["hermes config", path.posix.join(config.hermesHome, "config.yaml")],
  ] as const) {
    const present = await fileExists(filePath);
    checks.push({ name, ok: true, detail: present ? `present (${filePath})` : `not found (${filePath}) — set up from the Terminal once the harness is installed` });
  }
  checks.push(await legacyHomeLinkCheck(config.home));
  const pushTest = await pushTestEndpointCheck(config.home, env);
  if (pushTest) checks.push(pushTest);

  return report(checks);
}

function report(checks: Check[]): number {
  for (const check of checks) console.log(formatCheck(check));
  return checks.every((check) => check.ok) ? 0 : 1;
}
