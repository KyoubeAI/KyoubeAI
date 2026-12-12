import type { InstalledAdapterInfo } from "./adapters.js";

export interface HealthInfo {
  status: string;
  /**
   * Only present on the full (board-authenticated, or non-`authenticated`
   * deployment mode) `/api/health` payload. An anonymous probe against an
   * `authenticated` instance — which is what `kyoube doctor` makes — gets the
   * redacted body, which carries `commit` but no `version`.
   */
  version?: string;
  /** Build commit SHA of the running core server; present on both payloads. */
  commit?: string;
  deploymentMode?: string;
  deploymentExposure?: string;
  bootstrapStatus?: string;
}

export interface InstalledPlugin {
  id: string;
  pluginKey: string;
  version: string;
  status: string;
  packagePath: string | null;
}

export interface CliAuthChallenge {
  id: string;
  token: string;
  boardApiToken: string;
  approvalPath: string;
  approvalUrl: string | null;
  pollPath: string;
  expiresAt: string;
  suggestedPollIntervalMs: number;
}

export type CliAuthStatus = "pending" | "approved" | "cancelled" | "expired";

export interface CompanySummary {
  id: string;
  name: string;
}

/** One entry of a company's skill library (`GET /api/companies/:id/skills`), reduced to what `kyoube` checks. */
export interface CompanySkill {
  id: string;
  slug: string;
  key: string;
  name: string;
  /** Where the skill comes from: `local_path`, `catalog`, `github`, `skills_sh`, `url` or `managed`. */
  sourceType: string;
  /** The saved version agents are given; `null` for a skill installed before core 2026.1117 that was never saved since. */
  currentVersionId: string | null;
  /** The skill's folder or address: a catalog skill's folder under the company's `__catalog__`, a GitHub URL; `null` for none. */
  sourceLocator: string | null;
}

/** One agent from `GET /api/companies/:companyId/agents`, reduced to what `kyoube` checks. */
export interface AgentSummary {
  id: string;
  name: string;
  adapterType: string;
  status: string;
  /** The agent the core's native runner runs (`adapterConfig.acpxAgent` with `provider: "acpx"`), such as "antigravity"; absent for any other agent. */
  acpxAgent?: string;
}

/** One active person in a company (`GET /api/companies/:companyId/members`), the role lower-cased. */
export interface CompanyMember {
  userId: string;
  role: string | null;
}

/** One project workspace's configured local folder (`cwd`), from `GET /api/companies/:companyId/projects`. */
export interface ProjectFolder {
  projectId: string;
  projectName: string;
  workspaceName: string;
  cwd: string;
}

/** What the `skills.install` route answers: the host's resolution status for each managed skill. */
export interface SkillInstallResult {
  data: { status: string };
  apps: { status: string };
  /**
   * Per Kyoube skill, what the install did to the company's copy of its text (kyoube.apps 0.17.2+):
   * `current`, `refreshed`, `edited` (left as it is), `unsaved` (an old text with no saved version yet), `missing` or `failed`. Empty from an older worker.
   */
  texts: Record<string, string>;
}

export interface CoreClient {
  apiBase: string;
  getHealth(): Promise<HealthInfo>;
  waitForHealth(opts?: { timeoutMs?: number; intervalMs?: number }): Promise<HealthInfo>;
  listPlugins(): Promise<InstalledPlugin[]>;
  /** `GET /api/companies` — every company the key may see (all of them for an instance-admin board key). */
  listCompanies(): Promise<CompanySummary[]>;
  /** `GET /api/companies/:companyId/skills` — the company's skill library. */
  listCompanySkills(companyId: string): Promise<CompanySkill[]>;
  /** `GET /api/companies/:companyId/agents` — the company's agents (an instance-admin board key sees them all). */
  listAgents(companyId: string): Promise<AgentSummary[]>;
  /** `GET /api/companies/:companyId/members` — the company's active people; agents and inactive memberships are left out. */
  listMembers(companyId: string): Promise<CompanyMember[]>;
  /** `GET /api/companies/:companyId/projects` — the local folder of each project workspace that has one (active projects). */
  listProjectFolders(companyId: string): Promise<ProjectFolder[]>;
  /**
   * `POST /api/plugins/kyoube.apps/api/skills/install` — asks the `kyoube.apps`
   * worker to import its two managed skills into one company's library. A
   * board-only plugin route: the request itself is the company-scoped
   * invocation the host demands for that import.
   */
  installPluginSkills(companyId: string): Promise<SkillInstallResult>;
  /**
   * `POST /api/companies/:companyId/skills/:skillId/versions` — saves the skill's current files as a
   * new version and makes it the one agents are given (the core's "save a version").
   */
  createSkillVersion(companyId: string, skillId: string, label: string): Promise<{ id: string }>;
  installLocalPlugin(localPath: string): Promise<InstalledPlugin>;
  /**
   * `POST /api/plugins/:pluginId/upgrade`. Upstream re-reads the stored
   * `packagePath` from disk, so no body is needed for a local-path plugin
   * whose bundle directory already holds the new version.
   */
  upgradePlugin(pluginId: string): Promise<InstalledPlugin>;
  /**
   * `DELETE /api/plugins/:pluginId`. Soft delete by default (30-day retention,
   * the row is reactivated by a later install); `purge` hard-deletes the row
   * and all plugin-scoped data.
   */
  uninstallPlugin(pluginId: string, opts?: { purge?: boolean }): Promise<void>;
  createCliAuthChallenge(input: { command: string; clientName: string }): Promise<CliAuthChallenge>;
  getCliAuthChallengeStatus(pollPath: string, token: string): Promise<CliAuthStatus>;
  whoAmI(token: string): Promise<{ userId: string | null }>;
  /** `PUT /api/admin/users/:userId/company-access` — the companies the user belongs to; `[]` archives every membership. */
  setUserCompanyAccess(userId: string, companyIds: string[]): Promise<void>;
  /** `POST /api/admin/users/:userId/demote-instance-admin`. */
  demoteInstanceAdmin(userId: string): Promise<void>;
  /** `GET /api/adapters` — lists all registered built-in and external adapters. */
  listAdapters?(): Promise<InstalledAdapterInfo[]>;
  /** `POST /api/adapters/install` with `isLocalPath` — registers, or re-registers, a local external adapter package. */
  installLocalAdapter?(localPath: string): Promise<InstalledAdapterInfo>;
}

export class CoreApiError extends Error {
  readonly status: number;
  readonly body: unknown;
  /** `METHOD /path` of the refused request, so a message can say which call a core update broke. */
  readonly route: string;
  constructor(status: number, body: unknown, message: string, route = "") {
    super(message);
    this.name = "CoreApiError";
    this.status = status;
    this.body = body;
    this.route = route;
  }
}

export interface CoreClientOptions {
  apiBase: string;
  apiKey?: string;
  fetchImpl?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
  /** How long an ordinary request may take before it fails (default 30 s). */
  requestTimeoutMs?: number;
  /** How long the plugin install and upgrade POSTs may take (default 300 s); they load and start a worker. */
  longRequestTimeoutMs?: number;
}

export const REQUEST_TIMEOUT_MS = 30_000;
export const LONG_REQUEST_TIMEOUT_MS = 300_000;

const defaultSleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

export type JsonRequest = <T>(
  path: string,
  init?: { method?: string; body?: unknown; token?: string; timeoutMs?: number },
) => Promise<T>;

/** Runs `fn` with an abort signal that fires after `timeoutMs`; a timeout surfaces as an error saying what timed out. */
export async function withTimeout<T>(what: string, timeoutMs: number, fn: (signal: AbortSignal) => Promise<T>): Promise<T> {
  const signal = AbortSignal.timeout(timeoutMs);
  try {
    return await fn(signal);
  } catch (error) {
    if (signal.aborted) throw new Error(`${what} timed out after ${timeoutMs / 1000} s`, { cause: error });
    throw error;
  }
}

/**
 * The one HTTP helper every `kyoube` client shares: JSON in and out, the board
 * key as a bearer token, and a `CoreApiError` naming the route for any non-2xx.
 */
export function createJsonRequest(
  opts: Pick<CoreClientOptions, "apiBase" | "apiKey" | "fetchImpl"> & { timeoutMs?: number },
): JsonRequest {
  const apiBase = opts.apiBase.trim().replace(/\/+$/, "");
  const fetchImpl = opts.fetchImpl ?? fetch;
  return async <T>(path: string, init: { method?: string; body?: unknown; token?: string; timeoutMs?: number } = {}): Promise<T> => {
    const method = init.method ?? "GET";
    const headers: Record<string, string> = { accept: "application/json" };
    const token = init.token ?? opts.apiKey;
    if (token) headers.authorization = `Bearer ${token}`;
    if (init.body !== undefined) headers["content-type"] = "application/json";
    const { response, text } = await withTimeout(`${method} ${path}`, init.timeoutMs ?? opts.timeoutMs ?? REQUEST_TIMEOUT_MS, async (signal) => {
      const response = await fetchImpl(`${apiBase}${path}`, {
        method,
        headers,
        body: init.body === undefined ? undefined : JSON.stringify(init.body),
        signal,
      });
      return { response, text: await response.text() };
    });
    const body: unknown = text ? safeJson(text) : null;
    if (!response.ok) {
      const message =
        body && typeof body === "object" && typeof (body as { error?: unknown }).error === "string"
          ? (body as { error: string }).error
          : `KyoubeAI API request failed: ${response.status} ${method} ${path}`;
      throw new CoreApiError(response.status, body, message, `${method} ${path}`);
    }
    return body as T;
  };
}

function toInstalledPlugin(raw: unknown): InstalledPlugin {
  const record = (raw ?? {}) as Record<string, unknown>;
  return {
    id: String(record.id ?? ""),
    pluginKey: String(record.pluginKey ?? ""),
    version: String(record.version ?? ""),
    status: String(record.status ?? ""),
    packagePath: typeof record.packagePath === "string" ? record.packagePath : null,
  };
}

export function createCoreClient(opts: CoreClientOptions): CoreClient {
  const apiBase = opts.apiBase.trim().replace(/\/+$/, "");
  const sleep = opts.sleep ?? defaultSleep;
  const now = opts.now ?? (() => Date.now());

  const requestTimeoutMs = opts.requestTimeoutMs ?? REQUEST_TIMEOUT_MS;
  const longTimeoutMs = opts.longRequestTimeoutMs ?? LONG_REQUEST_TIMEOUT_MS;
  const request = createJsonRequest({ ...opts, timeoutMs: requestTimeoutMs });

  return {
    apiBase,
    getHealth: () => request<HealthInfo>("/api/health"),
    async waitForHealth({ timeoutMs = 180_000, intervalMs = 1000 } = {}) {
      const deadline = now() + timeoutMs;
      let lastError: unknown = null;
      while (now() < deadline) {
        try {
          // No single probe may outlast the deadline, or a core that accepts and never answers would hold this past it.
          return await request<HealthInfo>("/api/health", { timeoutMs: Math.max(1, Math.min(requestTimeoutMs, deadline - now())) });
        } catch (error) {
          lastError = error;
          await sleep(intervalMs);
        }
      }
      const reason = lastError instanceof Error ? lastError.message : String(lastError);
      throw new Error(`KyoubeAI at ${apiBase} did not become healthy within ${timeoutMs}ms (${reason})`);
    },
    async listCompanies() {
      const raw = await request<unknown>("/api/companies");
      // Upstream answers with a bare array today; tolerate an envelope so a
      // future `{ companies: [...] }` does not read as "no companies".
      const rows = Array.isArray(raw) ? raw : ((raw as { companies?: unknown[] } | null)?.companies ?? []);
      return rows.map((row) => {
        const record = (row ?? {}) as Record<string, unknown>;
        return { id: String(record.id ?? ""), name: String(record.name ?? "") };
      });
    },
    async listCompanySkills(companyId) {
      const raw = await request<unknown>(`/api/companies/${encodeURIComponent(companyId)}/skills`);
      const rows = Array.isArray(raw) ? raw : ((raw as { skills?: unknown[] } | null)?.skills ?? []);
      return rows.map((row) => {
        const record = (row ?? {}) as Record<string, unknown>;
        return {
          id: String(record.id ?? ""),
          slug: String(record.slug ?? ""),
          key: String(record.key ?? ""),
          name: String(record.name ?? ""),
          sourceType: String(record.sourceType ?? ""),
          currentVersionId: typeof record.currentVersionId === "string" ? record.currentVersionId : null,
          sourceLocator: typeof record.sourceLocator === "string" && record.sourceLocator !== "" ? record.sourceLocator : null,
        };
      });
    },
    async listAgents(companyId) {
      const raw = await request<unknown>(`/api/companies/${encodeURIComponent(companyId)}/agents`);
      const rows = Array.isArray(raw) ? raw : ((raw as { agents?: unknown[] } | null)?.agents ?? []);
      return rows.map((row) => {
        const record = (row ?? {}) as Record<string, unknown>;
        const config = (record.adapterConfig ?? {}) as Record<string, unknown>;
        const runs = record.adapterType === "paperclip_runner" && config.provider === "acpx" && typeof config.acpxAgent === "string" ? config.acpxAgent : null;
        return {
          id: String(record.id ?? ""),
          name: String(record.name ?? ""),
          adapterType: String(record.adapterType ?? ""),
          status: String(record.status ?? ""),
          ...(runs ? { acpxAgent: runs } : {}),
        };
      });
    },
    async listMembers(companyId) {
      const raw = await request<unknown>(`/api/companies/${encodeURIComponent(companyId)}/members`);
      // Upstream answers `{ members: [...] }`; take a bare array too, as scripts/smoke.sh does (`.members // .`).
      const rows = Array.isArray(raw) ? raw : ((raw as { members?: unknown[] } | null)?.members ?? []);
      return rows.flatMap((row) => {
        const record = (row ?? {}) as Record<string, unknown>;
        if (record.principalType !== "user" || record.status !== "active" || typeof record.principalId !== "string") return [];
        return [{ userId: record.principalId, role: typeof record.membershipRole === "string" ? record.membershipRole.toLowerCase() : null }];
      });
    },
    async listProjectFolders(companyId) {
      const raw = await request<unknown>(`/api/companies/${encodeURIComponent(companyId)}/projects`);
      const rows = Array.isArray(raw) ? raw : ((raw as { projects?: unknown[] } | null)?.projects ?? []);
      return rows.flatMap((row) => {
        const project = (row ?? {}) as Record<string, unknown>;
        const workspaces = Array.isArray(project.workspaces) ? project.workspaces : [];
        return workspaces.flatMap((entry) => {
          const workspace = (entry ?? {}) as Record<string, unknown>;
          if (typeof workspace.cwd !== "string" || workspace.cwd.length === 0) return [];
          return [{ projectId: String(project.id ?? ""), projectName: String(project.name ?? ""), workspaceName: String(workspace.name ?? ""), cwd: workspace.cwd }];
        });
      });
    },
    async installPluginSkills(companyId) {
      const raw = await request<{ data?: { status?: unknown }; apps?: { status?: unknown }; texts?: unknown } | null>(
        "/api/plugins/kyoube.apps/api/skills/install",
        { method: "POST", body: { companyId } },
      );
      const texts = raw?.texts && typeof raw.texts === "object" ? (raw.texts as Record<string, unknown>) : {};
      return {
        data: { status: String(raw?.data?.status ?? "") },
        apps: { status: String(raw?.apps?.status ?? "") },
        texts: Object.fromEntries(Object.entries(texts).filter((entry): entry is [string, string] => typeof entry[1] === "string")),
      };
    },
    async createSkillVersion(companyId, skillId, label) {
      const raw = await request<{ id?: unknown } | null>(
        `/api/companies/${encodeURIComponent(companyId)}/skills/${encodeURIComponent(skillId)}/versions`,
        { method: "POST", body: { label } },
      );
      return { id: String(raw?.id ?? "") };
    },
    async listPlugins() {
      const rows = await request<unknown[]>("/api/plugins");
      return rows.map(toInstalledPlugin);
    },
    async installLocalPlugin(localPath) {
      const raw = await request<unknown>("/api/plugins/install", {
        method: "POST",
        body: { packageName: localPath, isLocalPath: true },
        timeoutMs: longTimeoutMs,
      });
      return toInstalledPlugin(raw);
    },
    async upgradePlugin(pluginId) {
      const raw = await request<unknown>(`/api/plugins/${encodeURIComponent(pluginId)}/upgrade`, {
        method: "POST",
        // The route reads an optional `{ version?: string }`; omitting `version`
        // means "whatever the package path now declares".
        body: {},
        timeoutMs: longTimeoutMs,
      });
      return toInstalledPlugin(raw);
    },
    async uninstallPlugin(pluginId, opts = {}) {
      const query = opts.purge ? "?purge=true" : "";
      await request<unknown>(`/api/plugins/${encodeURIComponent(pluginId)}${query}`, { method: "DELETE" });
    },
    async setUserCompanyAccess(userId, companyIds) {
      await request(`/api/admin/users/${encodeURIComponent(userId)}/company-access`, { method: "PUT", body: { companyIds } });
    },
    async demoteInstanceAdmin(userId) {
      await request(`/api/admin/users/${encodeURIComponent(userId)}/demote-instance-admin`, { method: "POST" });
    },
    createCliAuthChallenge: (input) =>
      request<CliAuthChallenge>("/api/cli-auth/challenges", {
        method: "POST",
        body: { command: input.command, clientName: input.clientName, requestedAccess: "instance_admin_required", requestedCompanyId: null },
      }),
    async getCliAuthChallengeStatus(pollPath, token) {
      const result = await request<{ status: CliAuthStatus }>(`/api${pollPath}?token=${encodeURIComponent(token)}`);
      return result.status;
    },
    async whoAmI(token) {
      const me = await request<{ userId?: string; user?: { id?: string } | null }>("/api/cli-auth/me", { token });
      return { userId: me.userId ?? me.user?.id ?? null };
    },
    async listAdapters() {
      const rows = await request<unknown[]>("/api/adapters");
      return (Array.isArray(rows) ? rows : []).map((row) => {
        const record = (row ?? {}) as Record<string, unknown>;
        return {
          type: String(record.type ?? ""),
          packageName: typeof record.packageName === "string" ? record.packageName : undefined,
          version: typeof record.version === "string" ? record.version : undefined,
          isLocalPath: record.isLocalPath === true,
          source: typeof record.source === "string" ? record.source : undefined,
          disabled: typeof record.disabled === "boolean" ? record.disabled : undefined,
        };
      });
    },
    async installLocalAdapter(localPath) {
      const raw = await request<Record<string, unknown>>("/api/adapters/install", {
        method: "POST",
        body: { packageName: localPath, isLocalPath: true },
      });
      return {
        type: String(raw?.type ?? ""),
        packageName: typeof raw?.packageName === "string" ? raw.packageName : undefined,
        version: typeof raw?.version === "string" ? raw.version : undefined,
        isLocalPath: true,
      };
    },
  };
}

function safeJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}
