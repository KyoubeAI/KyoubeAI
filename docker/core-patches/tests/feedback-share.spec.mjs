import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { createServer } from "node:http";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { gunzipSync } from "node:zlib";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { applyToText, countMatches } from "../lib.mjs";
import { PATCHES } from "../patches.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const DOCKERFILE = path.join(HERE, "..", "..", "Dockerfile");

// Core 2026.1117.0 (ghcr.io/paperclipai/paperclip:2026.1117.0), byte-exact, nothing edited. The two
// server files are whole; each button component is a slice of the issue page's UI chunk, regenerated with
//   docker run --rm --entrypoint sh ghcr.io/paperclipai/paperclip:2026.1117.0 -c 'dd if=/app/<file> bs=1 skip=<offset> count=<length> status=none' > tests/fixtures/<name>
// The first test checks each one's sha256, so a hand edit is noticed.
const FIXTURES = {
  // The feedback service: saveIssueVote (:1555-1766) decides whether a vote is shared (:1583), and the
  // delivery worker's flushPendingFeedbackTraces (:1451-1554) uploads what is queued (:1521).
  service: { name: "feedback-2026.1117.0.js", file: "server/dist/services/feedback.js", offset: 0, length: 77848, sha256: "696cc056238ebdca718b16346632958f8f0f2e3986ad9180ed5bf667cc56231b" },
  // The upload client index.js builds for the service (:690-692): POST <url>/feedback-traces, the URL
  // from PAPERCLIP_FEEDBACK_EXPORT_BACKEND_URL or, unset, https://telemetry.paperclip.ing (:3).
  client: { name: "feedback-share-client-2026.1117.0.js", file: "server/dist/services/feedback-share-client.js", offset: 0, length: 2597, sha256: "8cbd7c68dfa8aba6ef4a2a2993e39dd65ac5291dc1ef1236d47b3999b4918a97" },
  // IssueChatFeedbackButtons$1: the buttons under an agent's chat bubble (AgentBubbleActionRow,
  // TaskChatBubbleActions); Board chat passes it sharingPreference "prompt" whatever the setting.
  bubble: { name: "feedback-buttons-bubble-2026.1117.0.js", file: "ui/dist/assets/issue-detail-CUoL7H--.js", offset: 1136966, length: 3805, sha256: "b53f68c0217c089369d0cde89dfdcf8336babd12bfaec89f53b78288985ac0be" },
  // IssueChatFeedbackButtons: the buttons under an agent's message in a task's thread.
  thread: { name: "feedback-buttons-thread-2026.1117.0.js", file: "ui/dist/assets/issue-detail-CUoL7H--.js", offset: 1997369, length: 3814, sha256: "432b3312685d8d557351ebc84e525fb51c4318333cebd45fcaae34e3479de513" },
  // OutputFeedbackButtons: Helpful / Needs work under a document revision an agent wrote.
  document: { name: "feedback-buttons-document-2026.1117.0.js", file: "ui/dist/assets/issue-detail-CUoL7H--.js", offset: 2271549, length: 4007, sha256: "266969685d8e2f56b6154a2d5b90b607f673ba92f6e622e278f2dcf24043319d" },
};
const text = async ({ name }) => readFile(path.join(HERE, "fixtures", name), "utf8");
const SERVICE = await text(FIXTURES.service);
const CLIENT = await text(FIXTURES.client);
const BUTTONS = {
  bubble: { source: await text(FIXTURES.bubble), name: "_F", param: "t" },
  thread: { source: await text(FIXTURES.thread), name: "xNe", param: "t" },
  document: { source: await text(FIXTURES.document), name: "tIe", param: "s" },
};

const MARKER = "kyoube-feedback-share";
const STANDING = "KyoubeAI privacy: feedback votes stay on the instance";
const vote = PATCHES.find((patch) => patch.id === "feedback-share-off-vote");
const upload = PATCHES.find((patch) => patch.id === "feedback-share-off-upload");
const ui = PATCHES.find((patch) => patch.id === "feedback-share-off-ui");
const patched = (source, entry) => applyToText(source, entry).text;

// ── The feedback service, run as the core ships it ──────────────────────────────────────────────
// feedback.js with its import lines dropped and every imported name given a stand-in: drizzle's
// operators and tables over an in-memory database, the shared settings helpers as the core has them,
// and the redaction helpers reduced to what a vote on a short comment needs. Everything else (the
// vote, the trace it queues, the worker's flush, the upload client index.js hands the service) is
// the core's own code, patched or not.

const NAME = Symbol("table");
const TABLE_NAMES = ["agents", "companies", "companySkills", "costEvents", "documentRevisions", "documents", "feedbackExports", "feedbackVotes", "heartbeatRunEvents", "heartbeatRuns", "instanceSettings", "issueComments", "issueDocuments", "issues"];
const table = (name) => new Proxy({}, { get: (_, key) => (key === NAME ? name : { table: name, column: key }) });
const TABLES = Object.fromEntries(TABLE_NAMES.map((name) => [name, table(name)]));
const isColumn = (value) => value !== null && typeof value === "object" && typeof value.column === "string" && typeof value.table === "string";
const read = (row, value) => (isColumn(value) ? row[value.column] : value);
// packages/db/src/schema/feedback_exports.ts, the columns getTableColumns(feedbackExports) gives.
const EXPORT_COLUMNS = ["id", "companyId", "feedbackVoteId", "issueId", "projectId", "authorUserId", "targetType", "targetId", "vote", "status", "destination", "exportId", "consentVersion", "schemaVersion", "bundleVersion", "payloadVersion", "payloadDigest", "payloadSnapshot", "targetSummary", "redactionSummary", "attemptCount", "lastAttemptedAt", "exportedAt", "failureReason", "createdAt", "updatedAt"];
const DRIZZLE = {
  eq: (a, b) => (row) => read(row, a) === read(row, b),
  ne: (a, b) => (row) => read(row, a) !== read(row, b),
  gte: (a, b) => (row) => read(row, a) >= read(row, b),
  lte: (a, b) => (row) => read(row, a) <= read(row, b),
  isNull: (a) => (row) => read(row, a) == null,
  and: (...predicates) => (row) => predicates.filter(Boolean).every((predicate) => predicate(row)),
  or: (...predicates) => (row) => predicates.filter(Boolean).some((predicate) => predicate(row)),
  asc: () => null,
  desc: () => null,
  getTableColumns: (columns) => Object.fromEntries(EXPORT_COLUMNS.map((column) => [column, columns[column]])),
};

/** An in-memory database answering the query chains feedback.js builds; joins are not followed. */
function fakeDb(seed) {
  const rows = Object.fromEntries(TABLE_NAMES.map((name) => [name, (seed[name] ?? []).map((row) => ({ ...row }))]));
  const writes = [];
  let next = 0;
  const project = (row, name, projection) => (projection
    ? Object.fromEntries(Object.entries(projection).map(([key, column]) => [key, isColumn(column) && column.table === name ? row[column.column] : undefined]))
    : { ...row });
  function run(q) {
    const name = q.table[NAME];
    const all = rows[name];
    if (q.kind === "select") {
      return all.filter((row) => !q.where || q.where(row)).slice(0, q.limit ?? Infinity).map((row) => project(row, name, q.projection));
    }
    if (q.kind === "update") {
      const hits = all.filter((row) => !q.where || q.where(row));
      for (const row of hits) Object.assign(row, q.set);
      writes.push({ kind: "update", table: name, set: q.set, ids: hits.map((row) => row.id) });
      return [];
    }
    const target = q.conflict ? [q.conflict.target].flat().map((column) => column.column) : [];
    const existing = target.length > 0 ? all.find((row) => target.every((column) => row[column] === q.values[column])) : undefined;
    let row = existing;
    if (existing) Object.assign(existing, q.conflict.set);
    else all.push((row = { id: `${name}-${++next}`, attemptCount: 0, createdAt: new Date(), ...q.values }));
    writes.push({ kind: "insert", table: name, values: q.values });
    return [{ ...row }];
  }
  function query(q) {
    const chain = {
      from(from) { q.table = from; return chain; },
      innerJoin() { return chain; },
      leftJoin() { return chain; },
      where(predicate) { q.where = predicate; return chain; },
      orderBy() { return chain; },
      limit(count) { q.limit = count; return chain; },
      values(values) { q.values = values; return chain; },
      set(set) { q.set = set; return chain; },
      onConflictDoUpdate(conflict) { q.conflict = conflict; return chain; },
      returning() { return chain; },
      then(resolve, reject) { return Promise.resolve().then(() => run(q)).then(resolve, reject); },
    };
    return chain;
  }
  const db = {
    rows,
    writes,
    transaction: async (body) => body(db),
    select: (projection) => query({ kind: "select", projection }),
    insert: (into) => query({ kind: "insert", table: into }),
    update: (into) => query({ kind: "update", table: into }),
  };
  return db;
}

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}
const SCHEMA_DEFAULTS = { censorUsernameInLogs: false, feedbackDataSharingPreference: "prompt" };
const unreachable = (name) => () => { throw new Error(`not reached in these votes: ${name}`); };

/** feedback.js as a function of its imports; returns the core's feedbackService and what it notified. */
function loadService(source, { operatorDefaults = null } = {}) {
  const notified = [];
  const standIns = {
    ...DRIZZLE,
    ...TABLES,
    notifyDeliveryWork: async (_tx, queue) => { notified.push(queue); },
    DELIVERY_QUEUES: { feedback: "feedback" },
    readFile: unreachable("readFile"),
    readdir: unreachable("readdir"),
    path,
    readPaperclipSkillSyncPreference: unreachable("readPaperclipSkillSyncPreference"),
    claudeConfigDir: unreachable("claudeConfigDir"),
    parseClaudeStreamJson: unreachable("parseClaudeStreamJson"),
    codexHomeDir: unreachable("codexHomeDir"),
    parseCodexJsonl: unreachable("parseCodexJsonl"),
    parseOpenCodeJsonl: unreachable("parseOpenCodeJsonl"),
    // packages/shared/dist/types/feedback.js:6.
    DEFAULT_FEEDBACK_DATA_SHARING_TERMS_VERSION: "feedback-data-sharing-v1",
    // packages/shared/dist/setting-defaults.js:81-95, for its one defaultable field.
    applyOperatorGeneralDefaults: (general, defaults) => {
      const value = defaults?.feedbackDataSharingPreference;
      if (value === undefined || general.feedbackDataSharingPreference !== SCHEMA_DEFAULTS.feedbackDataSharingPreference || value === general.feedbackDataSharingPreference) return general;
      return { ...general, feedbackDataSharingPreference: value };
    },
    instanceGeneralSettingsSchema: {
      strip: () => ({ safeParse: (raw) => ({ success: true, data: { ...SCHEMA_DEFAULTS, ...raw } }) }),
      parse: () => ({ ...SCHEMA_DEFAULTS }),
    },
    resolveHomeAwarePath: unreachable("resolveHomeAwarePath"),
    resolvePaperclipInstanceRoot: unreachable("resolvePaperclipInstanceRoot"),
    notFound: (message) => new HttpError(404, message),
    unprocessable: (message) => new HttpError(422, message),
    agentInstructionsBundleMode: unreachable("agentInstructionsBundleMode"),
    agentInstructionsService: () => ({}),
    // services/feedback-redaction.js:79-87; nothing in these votes is redacted.
    createFeedbackRedactionState: () => ({ redactedFields: new Set(), truncatedFields: new Set(), omittedFields: new Set(), notes: new Set(), counts: new Map() }),
    finalizeFeedbackRedactionSummary: (state) => ({ notes: [...state.notes].sort(), omittedFields: [...state.omittedFields].sort() }),
    sanitizeFeedbackText: (input, _state, _field, maxLength) => String(input ?? "").slice(0, maxLength ?? Infinity),
    sanitizeFeedbackValue: (value) => value,
    sha256Digest: (value) => createHash("sha256").update(JSON.stringify(value)).digest("hex"),
    getRunLogStore: unreachable("getRunLogStore"),
    isRunLogStoreType: unreachable("isRunLogStoreType"),
    isObjectJournalBusyError: unreachable("isObjectJournalBusyError"),
    recoverSettledNativeRunLog: unreachable("recoverSettledNativeRunLog"),
    getOperatorSettingDefaults: () => operatorDefaults,
  };
  const imports = [...source.matchAll(/^import (?:\{([^}]*)\}|(\w+)) from "[^"]+";$/gm)]
    .flatMap(([, names, single]) => (single ? [single] : names.split(",").map((name) => name.trim()).filter(Boolean)));
  const missing = imports.filter((name) => !(name in standIns));
  if (missing.length > 0) throw new Error(`feedback.js imports names with no stand-in: ${missing.join(", ")}`);
  const body = source.replace(/^import [^\n]*;$/gm, "").replace(/^export /gm, "");
  const names = Object.keys(standIns);
  const { feedbackService } = new Function(...names, `"use strict";\n${body}\nreturn { feedbackService };`)(...names.map((name) => standIns[name]));
  return { feedbackService, notified };
}

/** The upload client module, written to a file and imported, as index.js imports it (without its source map line). */
const clientDir = await mkdtemp(path.join(tmpdir(), "core-patches-feedback-share-"));
let clients = 0;
async function importClient(source) {
  const at = path.join(clientDir, `feedback-share-client-${++clients}.mjs`);
  await writeFile(at, source.replace(/\n\/\/# sourceMappingURL=\S+$/, "\n"));
  return import(pathToFileURL(at).href);
}

// The export backend these tests point the client at: a listener on 127.0.0.1 that records each request.
// No request in this file may leave this machine: fetch is wrapped to refuse any other host.
const sink = { url: "", received: [], server: null };
const realFetch = globalThis.fetch;
beforeAll(async () => {
  sink.server = createServer((req, res) => {
    let body = "";
    req.on("data", (chunk) => { body += chunk; });
    req.on("end", () => {
      sink.received.push({ method: req.method, url: req.url, body });
      res.writeHead(201, { "content-type": "application/json" });
      res.end(JSON.stringify({ objectKey: "received" }));
    });
  });
  await new Promise((resolve) => sink.server.listen(0, "127.0.0.1", resolve));
  sink.url = `http://127.0.0.1:${sink.server.address().port}`;
  globalThis.fetch = (url, init) => {
    if (new URL(url).hostname !== "127.0.0.1") throw new Error(`refused a request off this machine: ${url}`);
    return realFetch(url, init);
  };
});
afterAll(async () => {
  globalThis.fetch = realFetch;
  await new Promise((resolve) => sink.server.close(resolve));
  await rm(clientDir, { recursive: true, force: true });
});

const C = "11111111-1111-4111-8111-111111111111";
const I = "22222222-2222-4222-8222-222222222222";
const COMMENT = "33333333-3333-4333-8333-333333333333";
const AGENT = "44444444-4444-4444-8444-444444444444";
const QUEUED = { companyId: C, issueId: I, feedbackVoteId: "vote-before", authorUserId: "u-earlier", targetType: "issue_comment", targetId: COMMENT, vote: "up", destination: "paperclip_labs_feedback_v1", exportId: "export-before", payloadSnapshot: { target: { createdByRunId: null } }, targetSummary: null, redactionSummary: null, lastAttemptedAt: null, exportedAt: null, failureReason: null };

/** One company with a task, an agent's comment on it, the instance settings row and any traces. */
function seed({ stored, traces = [] } = {}) {
  return {
    issues: [{ id: I, companyId: C, projectId: null, identifier: "KYO-1", title: "Plan the launch", description: "" }],
    issueComments: [{ id: COMMENT, issueId: I, companyId: C, authorAgentId: AGENT, authorUserId: null, authorType: "agent", presentation: null, metadata: null, createdByRunId: null, body: "Here is the plan.", deletedAt: null, createdAt: new Date("2026-11-30T10:00:00Z") }],
    companies: [{ id: C, feedbackDataSharingEnabled: false, feedbackDataSharingTermsVersion: null }],
    instanceSettings: [{ id: "settings", singletonKey: "default", general: stored === undefined ? {} : { feedbackDataSharingPreference: stored } }],
    feedbackExports: traces.map((trace, index) => ({ id: `trace-before-${index + 1}`, attemptCount: 0, createdAt: new Date("2026-11-01T10:00:00Z"), ...QUEUED, ...trace })),
  };
}

/** An instance as index.js wires it: the service with the client built from the instance's config. */
async function instance({ service, client, stored, traces, operatorDefaults }) {
  const db = fakeDb(seed({ stored, traces }));
  const { feedbackService, notified } = loadService(service, { operatorDefaults });
  const { createFeedbackTraceShareClientFromConfig } = await importClient(client);
  // PAPERCLIP_FEEDBACK_EXPORT_BACKEND_URL pointed at the listener (server/dist/config.js:80-85).
  const shareClient = createFeedbackTraceShareClientFromConfig({ feedbackExportBackendUrl: sink.url });
  return { db, notified, shareClient, svc: feedbackService(db, { shareClient }) };
}
// kyoube doctor's queries over the core database (docker/bootstrap/src/feedback-share.ts), run here over the
// rows the real core code leaves. Only the two shapes those queries use are read, and only a column IS NOT
// NULL or equal to a literal; anything else throws, so a changed query cannot pass unread.
const { FEEDBACK_SHARING_SQL, FEEDBACK_UPLOADS_SQL } = await import("../../bootstrap/src/feedback-share.ts");
const camel = (column) => column.replace(/_([a-z])/g, (_, letter) => letter.toUpperCase());
function sqlWhere(predicate) {
  const notNull = /^(\w+) IS NOT NULL$/.exec(predicate);
  if (notNull) return (row) => row[camel(notNull[1])] !== null && row[camel(notNull[1])] !== undefined;
  const equals = /^(\w+) = '([^']*)'$/.exec(predicate);
  if (equals) return (row) => row[camel(equals[1])] === equals[2];
  throw new Error(`a predicate this test does not read: ${predicate}`);
}
function doctorUploadCount(sql, rows) {
  const count = /\(SELECT count\(\*\)::int FROM feedback_exports WHERE (.+?)\) AS \w+/.exec(sql);
  if (!count) throw new Error(`no count over feedback_exports in: ${sql}`);
  return rows.filter(sqlWhere(count[1])).length;
}
function feedbackExportsListing(sql, rows) {
  const list = /^SELECT ([\w, ]+) FROM feedback_exports WHERE (.+?) ORDER BY (\w+)$/.exec(sql ?? "");
  if (!list) throw new Error(`not a listing of feedback_exports: ${sql}`);
  const columns = list[1].split(", ");
  const order = camel(list[3]);
  return rows.filter(sqlWhere(list[2])).sort((a, b) => a[order] - b[order]).map((row) => Object.fromEntries(columns.map((column) => [column, row[camel(column)]])));
}

const cast = (svc, allowSharing) => svc.saveIssueVote({ issueId: I, targetType: "issue_comment", targetId: COMMENT, vote: "up", authorUserId: "u-viewer", allowSharing });
const traceOf = (db, voteId) => db.rows.feedbackExports.find((row) => row.feedbackVoteId === voteId);
const companyWrites = (db) => db.writes.filter((write) => write.table === "companies");
const settled = () => new Promise((resolve) => setImmediate(resolve));

describe("feedback-share-off", () => {
  it("runs on the core 2026.1117.0 files recorded above, unedited", async () => {
    for (const fixture of Object.values(FIXTURES)) {
      const bytes = await readFile(path.join(HERE, "fixtures", fixture.name));
      expect(bytes.length, fixture.name).toBe(fixture.length);
      expect(createHash("sha256").update(bytes).digest("hex"), fixture.name).toBe(fixture.sha256);
    }
  });

  it("is three standing KyoubeAI entries sharing one marker", () => {
    for (const entry of [vote, upload, ui]) {
      expect(entry, "entry declared").toBeDefined();
      expect(entry.standing).toBe(STANDING);
      expect(entry.upstream).toBeUndefined();
      expect(entry.upstreamFix).toBeUndefined();
    }
  });

  it("vote: answers no to the one sharing decision of a vote, once, in feedback.js, and nothing else in the file changes", () => {
    expect(vote.files).toEqual(["server/dist/services/feedback.js"]);
    expect(vote.expect).toBe(1);
    expect(countMatches(SERVICE, vote.pattern)).toBe(1);
    const { text: after, count } = applyToText(SERVICE, vote);
    expect(count).toBe(1);
    expect(after.split(MARKER).length - 1).toBe(1);
    expect(countMatches(after, vote.pattern)).toBe(0);
    expect(after).toContain(`            const normalizedReason = normalizeReason(input.vote, input.reason);\n            /* ${MARKER} (SECURITY.md) */ const sharedWithLabs = false;\n            let consentEnabledNow = false;\n`);
    // The request's answer was read in that one place; nothing reads it now.
    expect(SERVICE.split("input.allowSharing").length - 1).toBe(1);
    expect(after).not.toContain("input.allowSharing");
    expect(after.replace(`/* ${MARKER} (SECURITY.md) */ const sharedWithLabs = false;`, "const sharedWithLabs = input.allowSharing === true;")).toBe(SERVICE);
  });

  it("upload: the client factory returns no client, once, in feedback-share-client.js, and nothing else in the file changes", () => {
    expect(upload.files).toEqual(["server/dist/services/feedback-share-client.js"]);
    expect(upload.expect).toBe(1);
    expect(countMatches(CLIENT, upload.pattern)).toBe(1);
    const { text: after, count } = applyToText(CLIENT, upload);
    expect(count).toBe(1);
    expect(after.split(MARKER).length - 1).toBe(1);
    expect(countMatches(after, upload.pattern)).toBe(0);
    expect(after).toContain(`export function createFeedbackTraceShareClientFromConfig(config) {\n    /* ${MARKER} (SECURITY.md) */ return null;\n    const baseUrl = `);
    expect(after.replace(`    /* ${MARKER} (SECURITY.md) */ return null;\n`, "")).toBe(CLIENT);
  });

  it("ui: each of the three feedback button components treats the preference as not allowed, once each, and nothing else changes", () => {
    expect(ui.files).toEqual(["ui/dist/assets/*.js"]);
    expect(ui.expect).toBe(3);
    for (const [label, { source, param }] of Object.entries(BUTTONS)) {
      expect(countMatches(source, ui.pattern), label).toBe(1);
      const { text: after, count } = applyToText(source, ui);
      expect(count, label).toBe(1);
      expect(after.split(MARKER).length - 1, label).toBe(1);
      expect(countMatches(after, ui.pattern), label).toBe(0);
      const inserted = `/* ${MARKER} (SECURITY.md) */${param}="not_allowed";`;
      expect(after, label).toMatch(new RegExp(`^function [\\w$]+\\(\\{[^)]*\\}\\)\\{${inserted.replace(/[*/()]/g, "\\$&")}const\\[`));
      expect(after.replace(inserted, ""), label).toBe(source);
    }
  });

  it("the core alone: a vote with sharing allowed is queued, the worker uploads it with the run's context, and a first answer turns sharing on for the whole instance", async () => {
    // What this file's other tests are measured against: the same calls on the unpatched files send.
    const allowed = await instance({ service: SERVICE, client: CLIENT, stored: "allowed" });
    const before = sink.received.length;
    const { vote: saved } = await cast(allowed.svc, true);
    expect(saved.sharedWithLabs).toBe(true);
    expect(traceOf(allowed.db, saved.id)).toMatchObject({ status: "pending", destination: "paperclip_labs_feedback_v1" });
    expect(traceOf(allowed.db, saved.id).payloadSnapshot.bundle).not.toBeNull();
    expect(allowed.notified).toEqual(["feedback"]);
    expect(companyWrites(allowed.db)).toHaveLength(1);
    expect(await allowed.svc.hasPendingFeedbackTraces()).toBe(true);
    expect(await allowed.svc.flushPendingFeedbackTraces()).toEqual({ attempted: 1, sent: 1, failed: 0 });
    const posts = sink.received.slice(before);
    expect(posts.map(({ method, url }) => [method, url])).toEqual([["POST", "/feedback-traces"]]);
    const envelope = JSON.parse(posts[0].body);
    const uploaded = JSON.parse(gunzipSync(Buffer.from(envelope.payload, "base64")).toString("utf8"));
    expect(uploaded.bundle).toMatchObject({ companyId: C, issueId: I, envelope: { vote: "up", authorUserId: "u-viewer", destination: "paperclip_labs_feedback_v1" }, surface: { summary: { excerpt: "Here is the plan." } } });
    expect(traceOf(allowed.db, saved.id).status).toBe("sent");

    // Nothing stored yet ("prompt"): the first person to answer "Always allow" sets it for everyone.
    const first = await instance({ service: SERVICE, client: CLIENT });
    const result = await cast(first.svc, true);
    expect(result.persistedSharingPreference).toBe("allowed");
    expect(first.db.rows.instanceSettings[0].general.feedbackDataSharingPreference).toBe("allowed");
  });

  it("patched, a vote with sharing allowed stored and asked for is saved locally: nothing queued, no consent recorded, the worker not woken, no run context gathered", async () => {
    const { db, svc, notified } = await instance({ service: patched(SERVICE, vote), client: patched(CLIENT, upload), stored: "allowed" });
    const before = sink.received.length;
    const result = await cast(svc, true);
    expect(result).toMatchObject({ consentEnabledNow: false, persistedSharingPreference: null, sharingEnabled: false });
    expect(result.vote).toMatchObject({ vote: "up", sharedWithLabs: false, sharedAt: null, consentVersion: null });
    expect(db.rows.feedbackVotes).toHaveLength(1);
    expect(traceOf(db, result.vote.id)).toMatchObject({ status: "local_only", destination: null, exportId: null, consentVersion: null });
    expect(traceOf(db, result.vote.id).payloadSnapshot).toMatchObject({ exportEligible: false, bundle: null });
    expect(notified).toEqual([]);
    expect(companyWrites(db)).toEqual([]);
    // The stored answer is left as it is; the doctor reports it.
    expect(db.rows.instanceSettings[0].general.feedbackDataSharingPreference).toBe("allowed");
    expect(await svc.hasPendingFeedbackTraces()).toBe(false);
    expect(await svc.flushPendingFeedbackTraces()).toEqual({ attempted: 0, sent: 0, failed: 0 });
    await settled();
    expect(sink.received.slice(before)).toEqual([]);
  });

  it("patched, a trace queued before the upgrade is never sent: the worker marks it failed once, keeps the row and stops; one that had failed is never retried", async () => {
    const { db, svc } = await instance({
      service: patched(SERVICE, vote),
      client: patched(CLIENT, upload),
      stored: "allowed",
      traces: [{ status: "pending" }, { feedbackVoteId: "vote-failed", status: "failed", attemptCount: 3, failureReason: "fetch failed" }],
    });
    const before = sink.received.length;
    expect(await svc.hasPendingFeedbackTraces()).toBe(true);
    expect(await svc.flushPendingFeedbackTraces()).toEqual({ attempted: 1, sent: 0, failed: 1 });
    expect(db.rows.feedbackExports).toEqual([
      expect.objectContaining({ id: "trace-before-1", status: "failed", attemptCount: 1, failureReason: "Feedback export backend is not configured", exportedAt: null }),
      expect.objectContaining({ id: "trace-before-2", status: "failed", attemptCount: 3, failureReason: "fetch failed" }),
    ]);
    // Nothing is pending, so the delivery worker does not reschedule itself.
    expect(await svc.hasPendingFeedbackTraces()).toBe(false);
    expect(await svc.flushPendingFeedbackTraces()).toEqual({ attempted: 0, sent: 0, failed: 0 });
    await settled();
    expect(sink.received.slice(before)).toEqual([]);
  });

  it("patched, a vote uploaded before the update stays counted and listed by kyoube doctor's queries when it is voted again or changed; a trace never sent is in neither", async () => {
    // Before the update: the core alone, with "allowed" stored, uploads the vote.
    const before = await instance({ service: SERVICE, client: CLIENT, stored: "allowed" });
    const { vote: first } = await cast(before.svc, true);
    expect(await before.svc.flushPendingFeedbackTraces()).toEqual({ attempted: 1, sent: 1, failed: 0 });
    const uploaded = { ...traceOf(before.db, first.id) };
    expect(uploaded).toMatchObject({ status: "sent", attemptCount: 1 });
    expect(uploaded.exportedAt).toBeInstanceOf(Date);
    // After it: the patched files over the same database, as index.js wires them.
    const { feedbackService } = loadService(patched(SERVICE, vote));
    const { createFeedbackTraceShareClientFromConfig } = await importClient(patched(CLIENT, upload));
    const after = feedbackService(before.db, { shareClient: createFeedbackTraceShareClientFromConfig({ feedbackExportBackendUrl: sink.url }) });
    const received = sink.received.length;
    // The same person votes again on the same agent message, then changes the vote.
    await cast(after, true);
    const { vote: changed } = await after.saveIssueVote({ issueId: I, targetType: "issue_comment", targetId: COMMENT, vote: "down", reason: "Too long", authorUserId: "u-viewer", allowSharing: true });
    expect(changed.id).toBe(first.id);
    expect(changed).toMatchObject({ vote: "down", sharedWithLabs: false, sharedAt: null });
    // The core rewrites the trace on the vote's id: the status that said it was sent is gone...
    const row = traceOf(before.db, first.id);
    expect(row).toMatchObject({ status: "local_only", destination: null, vote: "down", attemptCount: 1 });
    expect(row.payloadSnapshot).toMatchObject({ bundle: null });
    // ...but not the moment it was uploaded, which only a successful upload writes (feedback.js:1528).
    expect(row.exportedAt).toBe(uploaded.exportedAt);
    // A trace an earlier version queued and never sent: the patched worker fails it, and it gets no such moment.
    before.db.rows.feedbackExports.push({ id: "trace-queued", attemptCount: 0, createdAt: new Date("2026-11-02T10:00:00Z"), ...QUEUED, feedbackVoteId: "vote-queued", status: "pending" });
    expect(await after.flushPendingFeedbackTraces()).toEqual({ attempted: 1, sent: 0, failed: 1 });
    expect(before.db.rows.feedbackExports.find((trace) => trace.id === "trace-queued")).toMatchObject({ status: "failed", exportedAt: null });
    await settled();
    expect(sink.received.slice(received)).toEqual([]);
    // What kyoube doctor counts, and the listing SECURITY.md and docs/operations.md give, over these rows.
    const rows = before.db.rows.feedbackExports;
    expect(rows).toHaveLength(2);
    expect(doctorUploadCount(FEEDBACK_SHARING_SQL, rows)).toBe(1);
    expect(feedbackExportsListing(FEEDBACK_UPLOADS_SQL, rows)).toEqual([{ issue_id: I, exported_at: uploaded.exportedAt }]);
  });

  it("patched, a first answer of allow sent straight to the API stores not allowed; with KyoubeAI's operator default nothing is stored", async () => {
    const first = await instance({ service: patched(SERVICE, vote), client: patched(CLIENT, upload) });
    const result = await cast(first.svc, true);
    expect(result.persistedSharingPreference).toBe("not_allowed");
    expect(first.db.rows.instanceSettings[0].general.feedbackDataSharingPreference).toBe("not_allowed");
    expect(traceOf(first.db, result.vote.id).status).toBe("local_only");

    const defaulted = await instance({ service: patched(SERVICE, vote), client: patched(CLIENT, upload), operatorDefaults: { feedbackDataSharingPreference: "not_allowed" } });
    const quiet = await cast(defaulted.svc, true);
    expect(quiet.persistedSharingPreference).toBeNull();
    expect(defaulted.db.rows.instanceSettings[0].general).toEqual({});
    expect(traceOf(defaulted.db, quiet.vote.id).status).toBe("local_only");
  });

  it("patched, the client factory builds no client whatever the configuration, so no export URL turns the upload back on", async () => {
    const { createFeedbackTraceShareClientFromConfig } = await importClient(patched(CLIENT, upload));
    for (const config of [{}, { feedbackExportBackendUrl: sink.url }, { feedbackExportBackendUrl: sink.url, feedbackExportBackendToken: "token" }]) {
      expect(createFeedbackTraceShareClientFromConfig(config)).toBeNull();
    }
    // The core alone builds one for the same configuration.
    const core = await importClient(CLIENT);
    expect(typeof core.createFeedbackTraceShareClientFromConfig({ feedbackExportBackendUrl: sink.url }).uploadTraceBundle).toBe("function");
  });

  it("still parses, and the Dockerfile counts the markers in both server files and the UI, checks they parse and that the served client builds none", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "core-patches-feedback-share-check-"));
    try {
      for (const [name, source] of [["feedback.mjs", patched(SERVICE, vote)], ["feedback-share-client.mjs", patched(CLIENT, upload)]]) {
        const at = path.join(dir, name);
        await writeFile(at, source);
        await promisify(execFile)(process.execPath, ["--check", at]);
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
    const dockerfile = await readFile(DOCKERFILE, "utf8");
    expect(dockerfile).toContain(
      `RUN test "$(grep -c '${MARKER}' /app/server/dist/services/feedback.js)" -eq 1 \\\n` +
      ` && test "$(grep -c '${MARKER}' /app/server/dist/services/feedback-share-client.js)" -eq 1 \\\n` +
      ` && test "$(grep -o '${MARKER}' /app/ui/dist/assets/*.js | wc -l)" -eq 3 \\\n` +
      " && cd /app/server && node --check dist/services/feedback.js \\\n" +
      " && node --check dist/services/feedback-share-client.js \\\n" +
      ` && gosu node node --input-type=module -e 'const m = await import("/app/server/dist/services/feedback-share-client.js"); if (m.createFeedbackTraceShareClientFromConfig({ feedbackExportBackendUrl: "http://127.0.0.1:9" }) !== null) process.exit(1); console.log("feedback share off ok")'`,
    );
  });
});

describe("feedback sharing in the image's environment", () => {
  /** The value an ENV instruction gives `key`, as Docker reads it: one quoted or bare word. */
  function envValue(dockerfile, key) {
    const hits = [...dockerfile.matchAll(new RegExp(`^(?:ENV|    ) *${key}=('[^']*'|"(?:[^"\\\\]|\\\\.)*"|\\S+)`, "gm"))];
    expect(hits, key).toHaveLength(1);
    const word = hits[0][1];
    return word.startsWith("'") ? word.slice(1, -1) : word.startsWith('"') ? JSON.parse(word) : word;
  }

  it("defaults the preference to not allowed and hides the setting, for every installation on update", async () => {
    const dockerfile = await readFile(DOCKERFILE, "utf8");
    // The core parses PAPERCLIP_SETTING_DEFAULTS as a JSON object at boot and refuses to start on a
    // malformed one (packages/shared/dist/setting-defaults.js:40-71, server/dist/index.js:675-687);
    // feedbackDataSharingPreference is its one defaultable field.
    expect(JSON.parse(envValue(dockerfile, "PAPERCLIP_SETTING_DEFAULTS"))).toEqual({ feedbackDataSharingPreference: "not_allowed" });
    // A key of the core's settings-visibility registry: the settings page leaves out the AI feedback
    // sharing section and the API refuses to change it (settings_operator_managed).
    expect(envValue(dockerfile, "PAPERCLIP_HIDDEN_SETTINGS")).toBe("instance.general.feedbackDataSharingPreference");
    // In the image's own ENV, beside the telemetry switches, so every container started from it has
    // them: nothing in docker-compose.yml, the entrypoint or kyoube write-config sets either.
    const block = dockerfile.slice(dockerfile.indexOf("ENV DO_NOT_TRACK=1"));
    expect(block).toMatch(/^ENV DO_NOT_TRACK=1 \\\n {4}DISABLE_TELEMETRY=1 \\\n {4}PAPERCLIP_SETTING_DEFAULTS='[^'\n]+' \\\n {4}PAPERCLIP_HIDDEN_SETTINGS=\S+\n/);
    for (const file of ["docker-compose.yml", "docker/entrypoint.sh"]) {
      const source = await readFile(path.join(HERE, "..", "..", "..", file), "utf8");
      expect(source, file).not.toMatch(/PAPERCLIP_SETTING_DEFAULTS|PAPERCLIP_HIDDEN_SETTINGS/);
    }
  });
});

// ── The vote buttons, rendered with a stand-in React ────────────────────────────────────────────
// Each component is the core's own function from the slice; React's hooks record what the component
// asks to change, and a click calls its handler as React would. The dialog asking to share opens
// when a vote is held back in its state ({ vote }) instead of being sent.

const UI_NAMES = ["Mr", "ia", "Pr", "Fs", "U", "ea", "ta", "fa", "Wr", "ha", "Dl", "_b", "yS"];
function render({ source, name }, props) {
  const states = [];
  const React = { useState: (initial) => [initial, (value) => states.push(value)], useEffect: () => {} };
  const element = (type, elementProps) => ({ type, props: elementProps });
  const runtime = { jsx: element, jsxs: element, Fragment: "Fragment" };
  const component = new Function("p", "n", "a", "q", ...UI_NAMES, `"use strict";\n${source}\nreturn ${name};`)(
    React, runtime, (fn) => fn, (...classes) => classes.filter(Boolean).join(" "), ...UI_NAMES,
  );
  return { tree: component(props), states };
}
const words = (node) => (typeof node === "string" ? node : Array.isArray(node) ? node.map(words).join("") : node?.props ? words(node.props.children) : "");
function find(node, predicate) {
  if (!node || typeof node !== "object") return null;
  if (Array.isArray(node)) {
    for (const child of node) {
      const hit = find(child, predicate);
      if (hit) return hit;
    }
    return null;
  }
  if (node.props && predicate(node)) return node;
  return node.props ? find(node.props.children, predicate) : null;
}
const button = (tree, label) => find(tree, (node) => typeof node.props.onClick === "function" && (node.props["aria-label"] === label || words(node) === label));

/** Clicks `label` on the component and returns what it sent to onVote and whether it held the vote for the dialog. */
async function click(component, preference, label) {
  const sent = [];
  const props = { activeVote: null, termsUrl: "https://example.invalid/terms", onVote: async (...args) => { sent.push(args); } };
  if (preference !== undefined) props.sharingPreference = preference;
  const { tree, states } = render(component, props);
  button(tree, label).props.onClick();
  await settled();
  return { sent, held: states.some((value) => value !== null && typeof value === "object" && "vote" in value) };
}

describe("feedback-share-off-ui: what a vote does in the browser", () => {
  const PREFERENCES = ["prompt", "allowed", "not_allowed", undefined];

  it("the core alone: on prompt a vote waits for the sharing dialog; on allowed it is sent with allowSharing", async () => {
    for (const [label, component] of Object.entries(BUTTONS)) {
      expect(await click(component, "prompt", "Helpful"), label).toEqual({ sent: [], held: true });
      expect(await click(component, undefined, "Helpful"), label).toEqual({ sent: [], held: true });
      expect(await click(component, "allowed", "Helpful"), label).toEqual({ sent: [["up", { allowSharing: true }]], held: false });
    }
  });

  it("patched, every vote is sent at once without allowSharing and the dialog never opens, whatever preference the page passes", async () => {
    for (const [label, component] of Object.entries(BUTTONS)) {
      const after = { ...component, source: patched(component.source, ui) };
      for (const preference of PREFERENCES) {
        expect(await click(after, preference, "Helpful"), `${label} ${preference}`).toEqual({ sent: [["up", {}]], held: false });
        expect(await click(after, preference, "Needs work"), `${label} ${preference}`).toEqual({ sent: [["down", {}]], held: false });
      }
    }
  });
});
