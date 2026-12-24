// tests/unit/app-links-publish.spec.ts
//
// Publishing an app that names sites in `links`, with the store and Data replaced: who may publish a
// new site, what the dialog is told, and what a running app is told.
import { describe, expect, it } from "vitest";
import { validateAppManifest } from "../../src/apps/manifest.js";
import { AppService } from "../../src/apps/service.js";
import type { DataActor } from "../../src/data/permissions.js";

const COMPANY = "11111111-1111-4111-8111-111111111111";
const person: DataActor = { kind: "user", id: "u1", runId: null };
const agent: DataActor = { kind: "agent", id: "a1", runId: "r1" };

/** An app with one manifest per version; `published` is the version viewers run, if any. */
function setup(versions: string[][], published: number | null) {
  const records = versions.map((links, index) => ({
    id: `v${index + 1}`, version: index + 1, source: "<html></html>",
    manifest: validateAppManifest({ name: "Links", slug: "links", tables: [], ...(links.length > 0 ? { links } : {}) }),
  }));
  const app = { id: "app1", slug: "links", name: "Links", status: published === null ? "draft" : "published", currentVersion: published, latestVersion: records.length };
  const audits: unknown[] = [];
  const store = {
    get: async () => app,
    getVersion: async (_company: unknown, second: unknown, third?: unknown) => {
      const wanted = third ?? second;
      const number = wanted === "current" ? published : wanted === "latest" ? records.length : wanted;
      return records.find((record) => record.version === number) ?? null;
    },
    setCurrent: async (_company: string, _slug: string, version: number, audit: (value: unknown) => unknown) => {
      audits.push(audit({ ...app, currentVersion: version, status: "published" }));
      return { ...app, currentVersion: version, status: "published" };
    },
    recordOpen: async () => {},
  };
  const data = { levelFor: async () => "schema", scope: async () => {}, describeTable: async () => ({}) };
  const service = new AppService({ pool: {} as never, data: data as never });
  Object.assign(service, { store });
  return { service, audits };
}

describe("publishing an app that names new sites in links", () => {
  it("needs a person, who confirms", async () => {
    const { service, audits } = setup([["kyoubeai.com"]], null);
    await expect(service.publish(COMPANY, agent, "links", 1, { linksConfirmed: true })).rejects.toMatchObject({ code: "forbidden" });
    await expect(service.publish(COMPANY, person, "links", 1)).rejects.toMatchObject({ code: "invalid", message: expect.stringContaining("linksConfirmed: true") });
    await service.publish(COMPANY, person, "links", 1, { linksConfirmed: true });
    expect(JSON.stringify(audits)).toContain('"links":["kyoubeai.com"],"linksConfirmed":true');
  });

  it("holds a widened list and a rollback to a wider one to the same rule", async () => {
    const widened = setup([["kyoubeai.com"], ["kyoubeai.com", "*"]], 1);
    await expect(widened.service.publish(COMPANY, agent, "links", 2)).rejects.toMatchObject({ code: "forbidden" });
    const back = setup([["*.example.com"], ["docs.example.com"]], 2);
    await expect(back.service.rollback(COMPANY, agent, "links", 1)).rejects.toMatchObject({ code: "forbidden" });
    await back.service.rollback(COMPANY, person, "links", 1, { linksConfirmed: true });
  });

  it("lets an agent publish the same, fewer or narrower sites", async () => {
    for (const versions of [[["a.com", "b.com"], ["b.com", "a.com"]], [["a.com"], []], [["*.example.com"], ["docs.example.com"]]]) {
      const { service } = setup(versions, 1);
      await expect(service.publish(COMPANY, agent, "links", 2)).resolves.toMatchObject({ currentVersion: 2 });
    }
  });

  it("tells the dialog each site and which are new", async () => {
    const { service } = setup([["a.com"], ["a.com", "*.b.com"]], 1);
    expect((await service.publishPreview(COMPANY, person, "links", 2)).links).toEqual({ changed: true, list: [{ site: "a.com", added: false }, { site: "*.b.com", added: true }] });
    expect((await service.publishPreview(COMPANY, person, "links", 1)).links).toEqual({ changed: false, list: [{ site: "a.com", added: false }] });
  });

  it("tells a running app, and so the runner, the published version's sites and never a draft's", async () => {
    const { service } = setup([["a.com"], ["*"]], 1);
    expect((await service.runtime(COMPANY, person, "links", "")).context.links).toEqual(["a.com"]);
    const none = setup([[]], 1);
    expect((await none.service.runtime(COMPANY, person, "links", "")).context.links).toEqual([]);
  });
});
