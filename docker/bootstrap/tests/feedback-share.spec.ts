import { readFileSync } from "node:fs";
import type pg from "pg";
import { describe, expect, it } from "vitest";
import { formatCheck } from "../src/commands/doctor.js";
import {
  FEEDBACK_SHARE_MARKER, FEEDBACK_SHARE_PATCHED, FEEDBACK_SHARING_SQL, FEEDBACK_UPLOADS_SQL, feedbackSharingCheck, feedbackSharingDoctorCheck, readFeedbackSharing,
} from "../src/feedback-share.js";

const SERVICE = "/app/server/dist/services/feedback.js";
const CLIENT = "/app/server/dist/services/feedback-share-client.js";
const OFF = "off (KyoubeAI core patch): votes stay on this instance";
const SINCE = "SECURITY.md, \"Feedback votes stay on the instance\"";

/** The served files as the image builds them: the marker once in each. */
const patched = async (file: string) => `const x = 1; /* ${FEEDBACK_SHARE_MARKER} (SECURITY.md) */ ${file}`;
const unpatched = async () => "const sharedWithLabs = input.allowSharing === true;";

describe("feedback sharing doctor line", () => {
  it("counts the marker in the two server files the standing patches change, once each, as the Dockerfile does", () => {
    expect(FEEDBACK_SHARE_MARKER).toBe("kyoube-feedback-share");
    expect(FEEDBACK_SHARE_PATCHED).toEqual([{ path: SERVICE, count: 1 }, { path: CLIENT, count: 1 }]);
  });

  it("is ok when the patches are in and nothing was stored or uploaded", async () => {
    const check = await feedbackSharingCheck({ state: { preference: null, uploaded: 0 }, readText: patched });
    expect(check).toEqual({ name: "feedback sharing", ok: true, detail: `${OFF}; stored preference: none; no vote recorded as uploaded` });
    expect(formatCheck(check)).toBe(`ok   feedback sharing     ${OFF}; stored preference: none; no vote recorded as uploaded`);
  });

  it("is ok and names the stored value when it is not allowed or prompt", async () => {
    for (const preference of ["not_allowed", "prompt"]) {
      expect(await feedbackSharingCheck({ state: { preference, uploaded: 0 }, readText: patched })).toEqual({
        name: "feedback sharing", ok: true, detail: `${OFF}; stored preference: ${preference}; no vote recorded as uploaded`,
      });
    }
  });

  it("warns, naming the stored value, when someone had answered Always allow: votes were uploaded before this version", async () => {
    const check = await feedbackSharingCheck({ state: { preference: "allowed", uploaded: 0 }, readText: patched });
    expect(check).toEqual({
      name: "feedback sharing", ok: true, warn: true,
      detail: `${OFF}; stored preference: allowed (someone answered "Always allow" under an earlier version: votes cast since then were uploaded to the upstream core's vendor with the agent's run log and session transcript; ${SINCE}); no vote recorded as uploaded`,
    });
    expect(formatCheck(check)).toMatch(/^WARN feedback sharing     off \(KyoubeAI core patch\)/);
  });

  it("warns with the count, as a floor, when votes are recorded as uploaded, whatever the stored value is now", async () => {
    const check = await feedbackSharingCheck({ state: { preference: "not_allowed", uploaded: 3 }, readText: patched });
    expect(check).toEqual({
      name: "feedback sharing", ok: true, warn: true,
      detail: `${OFF}; stored preference: not_allowed; at least 3 votes were uploaded by an earlier version, with the agent's run log and session transcript (${SINCE})`,
    });
    const both = await feedbackSharingCheck({ state: { preference: "allowed", uploaded: 1 }, readText: patched });
    expect(both).toMatchObject({ ok: true, warn: true });
    expect(both.detail).toContain("stored preference: allowed (someone answered");
    expect(both.detail).toMatch(/; at least 1 vote was uploaded by an earlier version$/);
  });

  it("fails, naming each file, when a marker is missing from the served server code, whatever the database says", async () => {
    const one = await feedbackSharingCheck({ state: { preference: null, uploaded: 0 }, readText: async (file) => (file === CLIENT ? unpatched() : patched(file)) });
    expect(one).toEqual({
      name: "feedback sharing", ok: false,
      detail: `${CLIENT} has 0 ${FEEDBACK_SHARE_MARKER} markers, expected 1: the core patches did not apply, so a vote can upload the agent's run log and session transcript to the upstream core's vendor; rebuild the image; stored preference: none; no vote recorded as uploaded`,
    });
    expect(formatCheck(one)).toMatch(/^FAIL feedback sharing     /);
    const none = await feedbackSharingCheck({ state: null, readText: async () => null });
    expect(none.ok).toBe(false);
    expect(none.detail).toBe(`${SERVICE} has 0 ${FEEDBACK_SHARE_MARKER} markers, expected 1, ${CLIENT} has 0 ${FEEDBACK_SHARE_MARKER} markers, expected 1: the core patches did not apply, so a vote can upload the agent's run log and session transcript to the upstream core's vendor; rebuild the image; stored preference unavailable (the core database cannot be read)`);
    const twice = await feedbackSharingCheck({ state: null, readText: async (file) => `${await patched(file)} ${FEEDBACK_SHARE_MARKER}` });
    expect(twice.ok).toBe(false);
    expect(twice.detail).toContain(`${SERVICE} has 2 ${FEEDBACK_SHARE_MARKER} markers, expected 1`);
  });

  describe("feedbackSharingDoctorCheck", () => {
    it("reads the stored preference and the uploads from the core database URL", async () => {
      const urls: string[] = [];
      const check = await feedbackSharingDoctorCheck({ DATABASE_URL: "postgres://core/db" }, {
        read: async (url) => { urls.push(url); return { preference: "allowed", uploaded: 2 }; },
        readText: patched,
      });
      expect(urls).toEqual(["postgres://core/db"]);
      expect(check).toMatchObject({ name: "feedback sharing", ok: true, warn: true });
      expect(check.detail).toContain("stored preference: allowed");
      expect(check.detail).toContain("at least 2 votes were uploaded");
    });

    it("stays ok, with the stored preference unavailable, when the database cannot be read", async () => {
      let calls = 0;
      const check = await feedbackSharingDoctorCheck({ DATABASE_URL: "postgres://core/db" }, {
        read: async () => { calls += 1; throw new Error("connect ECONNREFUSED"); },
        readText: patched,
      });
      expect(calls).toBe(1);
      expect(check).toEqual({ name: "feedback sharing", ok: true, detail: `${OFF}; stored preference unavailable (the core database cannot be read)` });
    });

    it("stays ok, with the stored preference unavailable, when DATABASE_URL is not set", async () => {
      let calls = 0;
      const check = await feedbackSharingDoctorCheck({}, { read: async () => { calls += 1; return { preference: null, uploaded: 0 }; }, readText: patched });
      expect(calls).toBe(0);
      expect(check).toEqual({ name: "feedback sharing", ok: true, detail: `${OFF}; stored preference unavailable (the core database cannot be read)` });
    });

    it("still fails when a marker is missing and the database cannot be read", async () => {
      const check = await feedbackSharingDoctorCheck({}, { readText: unpatched });
      expect(check).toMatchObject({ name: "feedback sharing", ok: false });
    });
  });

  describe("readFeedbackSharing", () => {
    function fakePool(rows: unknown[]) {
      const queries: string[] = [];
      let ended = false;
      const pool = {
        query: async (sql: string) => { queries.push(sql); return { rows }; },
        end: async () => { ended = true; },
        on: () => pool,
      } as unknown as pg.Pool;
      return { pool, queries, ended: () => ended };
    }

    it("reads the instance's stored preference and counts the traces the core marked as uploaded, in one query", async () => {
      const { pool, queries, ended } = fakePool([{ preference: "allowed", uploaded: 4 }]);
      expect(await readFeedbackSharing("postgres://core/db", () => pool)).toEqual({ preference: "allowed", uploaded: 4 });
      expect(queries).toEqual([FEEDBACK_SHARING_SQL]);
      expect(ended()).toBe(true);
      expect(FEEDBACK_SHARING_SQL).toContain("FROM instance_settings WHERE singleton_key = 'default'");
      expect(FEEDBACK_SHARING_SQL).toContain("general->>'feedbackDataSharingPreference'");
      // A later vote on the same message rewrites the trace's status (sent becomes local_only under the
      // patches), but only a successful upload writes exported_at and nothing clears it
      // (docker/core-patches/tests/feedback-share.spec.mjs runs the core's own code for this).
      expect(FEEDBACK_SHARING_SQL).toContain("FROM feedback_exports WHERE exported_at IS NOT NULL");
      expect(FEEDBACK_SHARING_SQL).not.toContain("status");
    });

    it("lists the uploads by task and time with the query SECURITY.md and docs/operations.md give operators", () => {
      expect(FEEDBACK_UPLOADS_SQL).toBe("SELECT issue_id, exported_at FROM feedback_exports WHERE exported_at IS NOT NULL ORDER BY exported_at");
      for (const doc of ["../../../SECURITY.md", "../../../docs/operations.md"]) {
        expect(readFileSync(new URL(doc, import.meta.url), "utf8"), doc).toContain(FEEDBACK_UPLOADS_SQL);
      }
    });

    it("gives no stored preference when the settings row or the key is missing", async () => {
      expect(await readFeedbackSharing("postgres://core/db", () => fakePool([{ preference: null, uploaded: 0 }]).pool)).toEqual({ preference: null, uploaded: 0 });
    });
  });
});
