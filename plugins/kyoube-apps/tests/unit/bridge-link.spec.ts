import type { KyoubeRequest } from "@kyoube/app-sdk";
import { describe, expect, it } from "vitest";
import { APP_BUDGET, createAppGuard, handleAppMessage, routeAppRequest, type AppBridgeCallbacks, type StopReason } from "../../src/ui/apps/bridge.js";
import type { CleanLink } from "../../src/ui/apps/link-rules.js";

const NONCE = "TESTnonce_0123456789-x";
const ORIGIN = "https://kyoube.acme.test";

function request(method: string, params: Record<string, unknown>, id = "1"): KyoubeRequest {
  return { kyoube: 1, id, method, params, nonce: NONCE } as unknown as KyoubeRequest;
}

describe("routing ui.openLink", () => {
  it("routes a good request with the normalised address and nothing else", () => {
    expect(routeAppRequest(request("ui.openLink", { url: "https://KyoubeAI.com", extra: 1 }), ORIGIN))
      .toEqual({ kind: "openLink", link: { url: "https://kyoubeai.com/", host: "kyoubeai.com", sameOrigin: false } });
    expect(routeAppRequest(request("ui.openLink", { url: "/acme/data" }), ORIGIN)).toMatchObject({ kind: "openLink", link: { url: `${ORIGIN}/acme/data`, sameOrigin: true } });
  });

  it("refuses a bad address as invalid", () => {
    for (const url of [undefined, "javascript:alert(1)", "//evil.example", "http://example.com/"]) {
      expect(routeAppRequest(request("ui.openLink", { url }), ORIGIN)).toMatchObject({ kind: "reject", code: "invalid" });
    }
  });
});

function frame(overrides: Partial<AppBridgeCallbacks> = {}, clock = { at: 1_000 }) {
  const posted: Array<Record<string, unknown>> = [];
  const target = { postMessage: (message: unknown) => { posted.push(message as Record<string, unknown>); } };
  const opened: CleanLink[] = [];
  const stops: StopReason[] = [];
  const guard = createAppGuard(NONCE, { onStop: (reason) => { stops.push(reason); }, now: () => clock.at });
  const callbacks: AppBridgeCallbacks = {
    context: () => ({}),
    onData: async () => ({ rows: [] }),
    onToast: () => {},
    onOpenApp: () => {},
    pageOrigin: ORIGIN,
    onOpenLink: async (link) => { opened.push(link); },
    isLive: () => stops.length === 0,
    guard,
    ...overrides,
  };
  const send = (data: unknown) => handleAppMessage({ source: target, data }, target, callbacks);
  return { posted, opened, stops, send, clock };
}

const open = (id: string, url = "https://kyoubeai.com/") => request("ui.openLink", { url }, id);

describe("handling ui.openLink", () => {
  it("hands the checked address to the runner and answers null", async () => {
    const f = frame();
    await f.send(open("l1"));
    expect(f.opened).toEqual([{ url: "https://kyoubeai.com/", host: "kyoubeai.com", sameOrigin: false }]);
    expect(f.posted).toEqual([{ kyoube: 1, id: "l1", result: null }]);
  });

  it("answers disabled where the runner cannot open links", async () => {
    const f = frame({ onOpenLink: undefined });
    await f.send(open("l1"));
    expect(f.posted[0]).toMatchObject({ id: "l1", error: { code: "disabled" } });
  });

  it("passes the runner's refusal on with its code", async () => {
    const f = frame({ onOpenLink: async () => { throw new Error("declined: the viewer did not open the link"); } });
    await f.send(open("l1"));
    expect(f.posted[0]).toMatchObject({ id: "l1", error: { code: "declined", message: "declined: the viewer did not open the link" } });
  });

  it("charges an invalid address a request but not a link", async () => {
    const f = frame();
    for (let i = 0; i < 8; i += 1) await f.send(open(`bad${i}`, "javascript:1"));
    await f.send(open("good"));
    expect(f.opened).toHaveLength(1);
  });

  it(`opens ${APP_BUDGET.links} per window and refuses the next with limit`, async () => {
    expect(APP_BUDGET.links).toBe(5);
    const f = frame();
    for (let i = 0; i < 6; i += 1) await f.send(open(`l${i}`));
    expect(f.opened).toHaveLength(5);
    expect(f.posted.at(-1)).toMatchObject({ id: "l5", error: { code: "limit", message: "limit: too many links" } });
    f.clock.at += APP_BUDGET.windowMs;
    await f.send(open("later"));
    expect(f.opened).toHaveLength(6);
  });

  it("counts each link inside the 60 requests", async () => {
    const f = frame();
    for (let i = 0; i < APP_BUDGET.requests - 1; i += 1) await f.send(request("data.count", { table: "t" }, `d${i}`));
    await f.send(open("last"));
    await f.send(open("over"));
    expect(f.opened).toHaveLength(1);
    expect(f.posted.at(-1)).toMatchObject({ id: "over", error: { code: "limit", message: "limit: too many requests" } });
  });
});
