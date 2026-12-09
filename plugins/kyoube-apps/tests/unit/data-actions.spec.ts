import { describe, expect, it } from "vitest";
import type { PluginContext } from "@paperclipai/plugin-sdk";
import type { PluginPerformActionContext } from "@paperclipai/plugin-sdk/protocol";
import { actionRegistrar } from "../../src/action-runtime.js";
import { registerDataActions } from "../../src/data/actions.js";
import { DataError } from "../../src/data/errors.js";
import type { SkillInstaller } from "../../src/skills/install.js";
import { createStubService } from "../stub-service.js";

/**
 * The Data pages' actions and reads take their params through the data tools' own schemas (the
 * same ones the agent tools and the REST bodies parse), so a param of the wrong type is refused as
 * `invalid`, naming the param, before the service is reached.
 */

const COMPANY = "11111111-1111-4111-8111-111111111111";
const OTHER = "22222222-2222-4222-8222-222222222222";
const ROW = "33333333-3333-4333-8333-333333333333";
const PERSON = { kind: "user", id: "user-1", runId: null };

type Handler = (params: Record<string, unknown>, context?: PluginPerformActionContext) => Promise<unknown>;

function setup() {
  const actions = new Map<string, Handler>();
  const reads = new Map<string, Handler>();
  const ctx = {
    actions: { register: (key: string, fn: Handler) => actions.set(key, fn) },
    data: { register: (key: string, fn: Handler) => reads.set(key, fn) },
    agents: { list: async () => [] },
  } as unknown as PluginContext;
  const stub = createStubService();
  const skills: SkillInstaller = { install: async () => ({}), installAndRefresh: async () => ({}), ensureOnce: async () => undefined, installed: new Set() };
  registerDataActions(ctx, actionRegistrar(ctx), { dataService: stub.service, skills });
  const context: PluginPerformActionContext = { actor: { type: "user", userId: "user-1", agentId: null, runId: null, companyId: COMPANY }, companyId: COMPANY };
  const act = (key: string, params: Record<string, unknown>) => actions.get(key)!({ companyId: COMPANY, ...params }, context);
  const read = (key: string, params: Record<string, unknown>) => reads.get(key)!({ companyId: COMPANY, userId: "user-1", ...params });
  return { act, read, calls: stub.calls };
}

async function refusal(promise: Promise<unknown>): Promise<{ code: string; message: string }> {
  const error = await promise.then(() => null, (caught: unknown) => caught);
  expect(error).toBeInstanceOf(DataError);
  return { code: (error as DataError).code, message: (error as DataError).message };
}

describe("data actions and reads", () => {
  it("refuses a companyId that is not the one the host authorised, in Apps' own words", async () => {
    const { act, calls } = setup();
    expect(await refusal(act("data.insert", { companyId: OTHER, table: "contacts", rows: [{ name: "Ada" }] }))).toEqual({
      code: "invalid", message: "invalid: companyId does not match the authorised company",
    });
    expect(calls).toEqual([]);
  });

  it("refuses an orderBy that is not a list as invalid, before the service", async () => {
    const { read, calls } = setup();
    expect(await refusal(read("data.rows", { table: "contacts", orderBy: "x" }))).toEqual({
      code: "invalid", message: "invalid: orderBy Invalid input: expected array, received string",
    });
    expect(calls).toEqual([]);
  });

  it("refuses a displayName that is not a string as invalid, before the service", async () => {
    const { act, calls } = setup();
    expect(await refusal(act("data.update_field", { table: "contacts", field: "name", displayName: 5 }))).toEqual({
      code: "invalid", message: "invalid: displayName Invalid input: expected string, received number",
    });
    expect(await refusal(act("data.create_table", { name: "contacts", displayName: 5, fields: [] }))).toEqual({
      code: "invalid", message: "invalid: displayName Invalid input: expected string, received number",
    });
    expect(calls).toEqual([]);
  });

  it("passes the parsed params on, and none of the host's own keys", async () => {
    const { act, read, calls } = setup();
    const where = { field: "name", op: "contains", value: "a" };
    await read("data.rows", { table: "contacts", q: "a", where, orderBy: [{ field: "created_at", direction: "desc" }], limit: 25, offset: 50 });
    await read("data.count", { table: "contacts", q: "a", where });
    await act("data.create_table", { name: "contacts", description: null, fields: [{ name: "name", kind: "text" }] });
    await act("data.add_field", { table: "contacts", field: { name: "email", kind: "email" } });
    await act("data.update_field", { table: "contacts", field: "name", displayName: "Name", required: true });
    await act("data.rename_table", { table: "contacts", newName: "people" });
    await act("data.insert", { table: "contacts", rows: [{ name: "Ada" }] });
    await act("data.update", { table: "contacts", ids: [ROW], patch: { name: "Grace" } });
    await act("data.delete", { table: "contacts", where });
    expect(calls).toEqual([
      { method: "query", args: [COMPANY, PERSON, "contacts", { where, orderBy: [{ field: "created_at", direction: "desc" }], limit: 25, offset: 50 }] },
      { method: "count", args: [COMPANY, PERSON, "contacts", where] },
      { method: "createTable", args: [COMPANY, PERSON, { name: "contacts", description: null, fields: [{ name: "name", kind: "text" }] }] },
      { method: "addField", args: [COMPANY, PERSON, "contacts", { name: "email", kind: "email" }] },
      { method: "updateField", args: [COMPANY, PERSON, "contacts", "name", { displayName: "Name", required: true }] },
      { method: "renameTable", args: [COMPANY, PERSON, "contacts", "people", undefined] },
      { method: "insert", args: [COMPANY, PERSON, "contacts", [{ name: "Ada" }]] },
      { method: "update", args: [COMPANY, PERSON, "contacts", { ids: [ROW] }, { name: "Grace" }, undefined, undefined] },
      { method: "delete", args: [COMPANY, PERSON, "contacts", { where }, undefined, undefined] },
    ]);
  });

  it("refuses what the data tools refuse: a table with no field list, more rows than a call takes", async () => {
    const { act, calls } = setup();
    expect(await refusal(act("data.create_table", { name: "contacts" }))).toEqual({
      code: "invalid", message: "invalid: fields Invalid input: expected array, received undefined",
    });
    expect(await refusal(act("data.insert", { table: "contacts", rows: Array.from({ length: 501 }, () => ({})) }))).toEqual({
      code: "invalid", message: "invalid: rows Too big: expected array to have <=500 items",
    });
    expect(await refusal(act("data.update", { table: "contacts", ids: [ROW] }))).toEqual({
      code: "invalid", message: "invalid: patch Invalid input: expected record, received undefined",
    });
    expect(calls).toEqual([]);
  });
});
