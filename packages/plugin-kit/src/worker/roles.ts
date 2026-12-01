export interface AccessMemberRow {
  principalType: string;
  principalId: string;
  status: string;
  membershipRole: string | null;
}

export interface AccessMembersLike {
  list(input: { companyId: string }): Promise<AccessMemberRow[]>;
}

interface CacheEntry {
  fetchedAt: number;
  roles: Map<string, string>; // userId -> role
}

/**
 * The caller's company role (lower case), from the host's members API: active human members only,
 * cached for 30 s per company. A plain read takes the cached answer; a fresh read (`resolveFresh`,
 * or `resolveRole` with `fresh`) asks the host again and refreshes the cache for later readers, so
 * a demotion or removal cannot be outrun by a warm cache where that matters (rulings P4-R13 and
 * P4-R36). Concurrent reads of one company share one listing, and a failed listing is not cached.
 * A plugin that refuses by role adds its own `assertAllowed` (Terminal, Files), which throws its own error.
 */
export class RoleResolver {
  private readonly cache = new Map<string, CacheEntry | Promise<CacheEntry>>();
  private readonly cacheMs: number;
  private readonly now: () => number;

  constructor(private readonly members: AccessMembersLike, opts: { cacheMs?: number; now?: () => number } = {}) {
    this.cacheMs = opts.cacheMs ?? 30_000;
    this.now = opts.now ?? (() => Date.now());
  }

  async resolveRole(companyId: string, userId: string, opts: { fresh?: boolean } = {}): Promise<string | null> {
    const entry = opts.fresh ? await this.fetchAndCache(companyId) : await this.load(companyId);
    return entry.roles.get(userId) ?? null;
  }

  /** The caller's role read straight from the host, ignoring the cache window (and refreshing it for later readers). */
  async resolveFresh(companyId: string, userId: string): Promise<string | null> {
    return this.resolveRole(companyId, userId, { fresh: true });
  }

  invalidate(companyId?: string): void {
    if (companyId) this.cache.delete(companyId);
    else this.cache.clear();
  }

  private async load(companyId: string): Promise<CacheEntry> {
    const cached = this.cache.get(companyId);
    if (cached instanceof Promise) return cached;
    if (cached && this.now() - cached.fetchedAt < this.cacheMs) return cached;
    const pending = this.fetchAndCache(companyId);
    this.cache.set(companyId, pending);
    return pending;
  }

  private async fetchAndCache(companyId: string): Promise<CacheEntry> {
    try {
      const rows = await this.members.list({ companyId });
      const roles = new Map<string, string>();
      for (const row of rows) {
        if (row.principalType !== "user" || row.status !== "active" || !row.membershipRole) continue;
        roles.set(row.principalId, row.membershipRole.toLowerCase());
      }
      const entry = { fetchedAt: this.now(), roles };
      this.cache.set(companyId, entry);
      return entry;
    } catch (err) {
      this.cache.delete(companyId);
      throw err;
    }
  }
}

/** The roles groups and the agent rules never restrict, in any case: they are the people who manage them. */
export function isManagerRole(role: string | null | undefined): boolean {
  const value = (role ?? "").toLowerCase();
  return value === "owner" || value === "admin";
}
