// tests/unit/helpers/ui-host.ts
//
// A fake of the host's plugin bridge for the UI specs that need the host's real behaviour where it
// matters: `usePluginData` here refetches on exactly the host's key, `JSON.stringify(params,
// Object.keys(params).sort())` (the second argument is an allowlist of top-level key names, so a
// nested key that is not also a top-level name is dropped), and every action records the company
// the host had selected when it was called.
import { useEffect, useState } from "react";

export type BridgeGlobal = typeof globalThis & { __paperclipPluginBridge__?: { sdkUi?: Record<string, unknown> }; IS_REACT_ACT_ENVIRONMENT?: boolean };

export interface ActionCall { action: string; params: Record<string, unknown>; companyId: string }
export interface DataCall { name: string; key: string; params: Record<string, unknown>; companyId: string }

export interface FakeHost {
  /** The company the host has selected; change it, then re-render the page with the new context. */
  companyId: string;
  actionCalls: ActionCall[];
  dataCalls: DataCall[];
  toasts: Array<{ title: string; tone: string }>;
  /** What each action answers (default: `{}`). */
  actions: Record<string, (params: Record<string, unknown>) => unknown>;
  /** What each data key answers (default: null). */
  data: Record<string, (params: Record<string, unknown>) => unknown>;
  pathname: string;
  navigations: string[];
  install(): void;
  uninstall(): void;
  context(): { companyId: string; companyPrefix: string; projectId: null; entityId: null; entityType: null; userId: string };
}

/** The host's refetch key for a data call. */
export const hostKey = (name: string, params: Record<string, unknown> | undefined): string => `${name}:${JSON.stringify(params ?? {}, Object.keys(params ?? {}).sort())}`;

export function createFakeHost(companyId = "c1"): FakeHost {
  const host: FakeHost = {
    companyId,
    actionCalls: [],
    dataCalls: [],
    toasts: [],
    actions: {},
    data: {},
    pathname: "/acme/app-artifact",
    navigations: [],
    context: () => ({ companyId: host.companyId, companyPrefix: "acme", projectId: null, entityId: null, entityType: null, userId: "u1" }),
    install() {
      (globalThis as BridgeGlobal).IS_REACT_ACT_ENVIRONMENT = true;
      (globalThis as BridgeGlobal).__paperclipPluginBridge__ = {
        sdkUi: {
          useHostContext: () => host.context(),
          useHostLocation: () => ({ pathname: host.pathname, search: "", hash: "" }),
          useHostNavigation: () => ({ resolveHref: (to: string) => `/acme${to}`, navigate: (to: string) => { host.navigations.push(to); }, linkProps: (to: string) => ({ href: `/acme${to}`, onClick: () => {} }) }),
          usePluginToast: () => (toast: { title: string; tone: string }) => { host.toasts.push(toast); return null; },
          usePluginAction: (action: string) => async (params: Record<string, unknown> = {}) => {
            host.actionCalls.push({ action, params, companyId: host.companyId });
            return (host.actions[action] ?? (() => ({})))(params);
          },
          usePluginData: (name: string, params: Record<string, unknown> = {}) => {
            const key = hostKey(name, params);
            const [state, setState] = useState<{ key: string; data: unknown } | null>(null);
            const [tick, setTick] = useState(0);
            useEffect(() => {
              let cancelled = false;
              host.dataCalls.push({ name, key, params, companyId: host.companyId });
              Promise.resolve((host.data[name] ?? (() => null))(params)).then((data) => { if (!cancelled) setState({ key, data }); });
              return () => { cancelled = true; };
            }, [key, tick]);
            const current = state && state.key === key ? state : null;
            return { data: state ? state.data : null, loading: current === null, error: null, refresh: () => setTick((value) => value + 1) };
          },
        },
      };
    },
    uninstall() { delete (globalThis as BridgeGlobal).__paperclipPluginBridge__; },
  };
  return host;
}
