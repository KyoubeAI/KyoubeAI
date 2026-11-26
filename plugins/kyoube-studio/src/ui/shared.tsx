import { useEffect, useMemo, useRef, type ReactNode } from "react";
import { useHostContext, useHostLocation, useHostNavigation, usePluginData, type HostNavigation } from "@paperclipai/plugin-sdk/ui";
import { characterFor } from "../characters.js";
import type { AgentState } from "../model.js";
import { Icon, type IconName } from "./icons.js";
import { MAX_RETRY_AFTER_MS } from "./board-api.js";

/** At most this many intervals between reads while they keep failing. */
const MAX_BACKOFF_TICKS = 4;

/** How the last read went, for `usePoll`. */
export interface PollHealth {
  /** It failed. */
  failing?: boolean;
  /** How long the server asked to be left alone after it failed (its Retry-After), when it said: at most MAX_RETRY_AFTER_MS is waited, and a value that is not a finite, positive number is none. */
  retryAfterMs?: number | null;
}

/**
 * Calls `tick` every `intervalMs` (never at 0 or less), skipping while the tab is hidden, and once as
 * soon as it is shown again if a tick was skipped, counting the next interval from that read. A read
 * that failed is tried again at the next interval; while reads keep failing it waits two intervals,
 * then four, and every interval again once one succeeds, and never sooner than the server's
 * Retry-After, of which it waits a minute at most. Another `resetKey` (the company, say) starts the
 * count again.
 */
export function usePoll(tick: () => void, intervalMs: number, health: PollHealth = {}, resetKey = ""): void {
  const latest = useRef(tick);
  latest.current = tick;
  const last = useRef(health);
  last.current = health;
  useEffect(() => {
    if (intervalMs <= 0) return;
    const hidden = () => typeof document !== "undefined" && document.visibilityState === "hidden";
    // Too soon after a failed read for the server's Retry-After (bounded, so no answer stops the poll).
    const asked = () => {
      const ms = last.current.failing ? last.current.retryAfterMs ?? 0 : 0;
      return Number.isFinite(ms) && ms > 0 ? Math.min(ms, MAX_RETRY_AFTER_MS) : 0;
    };
    let missed = false;
    // Intervals since the last read, intervals to wait between reads, failed reads in a row, and when the last read was made.
    let since = 0;
    let wait = 1;
    let streak = 0;
    let readAt = Date.now();
    const read = () => { since = 0; readAt = Date.now(); latest.current(); };
    const onTick = () => {
      if (hidden()) { missed = true; return; }
      since += 1;
      // One interval after a read its answer is in.
      if (since === 1) {
        streak = last.current.failing ? streak + 1 : 0;
        wait = Math.max(streak < 2 ? 1 : Math.min(2 ** (streak - 1), MAX_BACKOFF_TICKS), Math.ceil(asked() / intervalMs));
      }
      if (since >= wait) read();
    };
    let id = setInterval(onTick, intervalMs);
    const shown = () => {
      if (hidden() || !missed) return;
      missed = false;
      if (Date.now() - readAt < asked()) return;
      read();
      // A tab shown just before a tick must not read again a moment later.
      clearInterval(id);
      id = setInterval(onTick, intervalMs);
    };
    if (typeof document !== "undefined") document.addEventListener("visibilitychange", shown);
    return () => {
      clearInterval(id);
      if (typeof document !== "undefined") document.removeEventListener("visibilitychange", shown);
    };
  }, [intervalMs, resetKey]);
}

/**
 * `usePluginData` with a poll, keeping the last good answer on screen while a
 * refresh is in flight (the hook reports `data: null` during it) and skipping
 * polls while the tab is hidden.
 */
export function usePolledData<T>(key: string, params: Record<string, unknown>, intervalMs: number) {
  const result = usePluginData<T>(key, params);
  // The last good answer is kept per request: moving to another agent must
  // not show the previous one's data while the new read is in flight.
  const requestKey = `${key}:${JSON.stringify(params)}`;
  const last = useRef<{ key: string; data: T | null }>({ key: requestKey, data: null });
  if (last.current.key !== requestKey) last.current = { key: requestKey, data: null };
  if (result.data) last.current.data = result.data;
  const refresh = useRef(result.refresh);
  refresh.current = result.refresh;
  // The host's bridge reports no Retry-After (its error carries a code and a message), and retries
  // a transient failure itself before reporting one.
  usePoll(() => refresh.current(), intervalMs, { failing: result.error != null }, requestKey);
  const kept = last.current.data;
  return { data: result.data ?? kept, loading: result.loading && kept === null, error: result.error, refresh: () => refresh.current() };
}

/** The company-scoped params every Studio data call sends, stable across renders. */
export function useCompanyParams(): Record<string, unknown> {
  const host = useHostContext();
  return useMemo(() => ({ companyId: host.companyId, userId: host.userId }), [host.companyId, host.userId]);
}

/**
 * `useHostNavigation()`, with links that keep the company. The core's Dashboard
 * renders its widgets with only `{ companyId }` as context (pages/Dashboard.tsx,
 * core 2026.916), so `companyPrefix` is null there and the host leaves
 * `/team/<agent>` as it is: the core then reads "team" as a company and answers
 * "Organization not found". On a company page the URL's first segment is the
 * company's prefix, so the link gets it from there.
 */
export function useCompanyNavigation(): HostNavigation {
  const navigation = useHostNavigation();
  const host = useHostContext();
  const location = useHostLocation();
  const segments = location.pathname.split("/").filter(Boolean);
  const prefix = !host.companyPrefix && segments.length > 1 ? segments[0]! : null;
  return useMemo(() => {
    if (!prefix) return navigation;
    const withPrefix = (to: string) => (to.startsWith("/") && !to.startsWith("//") && !to.startsWith(`/${prefix}/`) ? `/${prefix}${to}` : to);
    return {
      resolveHref: (to) => navigation.resolveHref(withPrefix(to)),
      navigate: (to, options) => navigation.navigate(withPrefix(to), options),
      linkProps: (to, options) => navigation.linkProps(withPrefix(to), options),
    };
  }, [navigation, prefix]);
}

/** True when `href` (a full company-prefixed link) is the current page or a page under it. */
export function isActivePath(pathname: string, href: string | undefined): boolean {
  if (!href) return false;
  const target = href.split(/[?#]/)[0]!.replace(/\/+$/, "");
  const here = pathname.replace(/\/+$/, "");
  return here === target || here.startsWith(`${target}/`);
}

export function Avatar({ icon, name, size, state }: { icon: string | null; name: string; size: number; state?: AgentState }) {
  const character = useMemo(() => characterFor(icon, name), [icon, name]);
  return (
    <span className="ks-avatar" data-tint={character.tint} style={{ width: size, height: size }}>
      <span className="ks-avatar-art" dangerouslySetInnerHTML={{ __html: character.svg }} />
      {state ? <span className="ks-dot" data-state={state} /> : null}
    </span>
  );
}

// The core's own sidebar-row classes (SidebarNavItem), so a Kyoube link sits
// in the sidebar pixel for pixel like the core's. They exist in the core's
// stylesheet because the core renders them itself.
const NAV_BASE = "flex items-center gap-2.5 mx-2 rounded-lg px-2 py-1.5 pointer-coarse:py-1 text-(length:--text-compact) font-medium transition-colors";
const NAV_IDLE = "text-foreground/80 hover:bg-accent/50 hover:text-foreground";
const NAV_ACTIVE = "bg-accent text-foreground";

/** A sidebar link that looks and behaves like the core's, marked for the theme with `data-kyoube-nav`. */
export function SidebarLink({ to, icon, label, navId, trailing }: { to: string; icon: IconName; label: string; navId: string; trailing?: ReactNode }) {
  const navigation = useHostNavigation();
  const location = useHostLocation();
  const props = navigation.linkProps(to);
  const active = isActivePath(location.pathname, props.href);
  return (
    <a {...props} data-kyoube-nav={navId} aria-current={active ? "page" : undefined} className={`${NAV_BASE} ${active ? NAV_ACTIVE : NAV_IDLE}`}>
      <span className="relative shrink-0"><Icon name={icon} /></span>
      <span className="kyoube-nav-text min-w-0 flex-1 truncate">{label}</span>
      {trailing}
    </a>
  );
}
