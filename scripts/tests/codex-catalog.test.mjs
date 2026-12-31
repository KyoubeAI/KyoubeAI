import { test } from "node:test";
import assert from "node:assert/strict";
import { catalogRefresh, mergeModels } from "../../docker/system/codex-catalog.mjs";

const core = [{ id: "gpt-6.2-sol", label: "Sol" }, { id: "codex-mini-latest", label: "Codex Mini" }];
const astra = { slug: "gpt-6.3-astra", visibility: "list" };
test("extends the picker with visible CLI models, retaining existing labels and legacy choices", () => {
  const models = mergeModels({ models: [astra, astra, { ...astra, slug: "gpt-6.2-sol" },
    { slug: "hidden", visibility: "hide" }, { slug: "missing" }, { ...astra, slug: "invalid slug" },
  ] }, core);
  assert.deepEqual(models, [{ id: astra.slug, label: astra.slug }, ...core]);
  assert.throws(() => mergeModels({ models: [] }, core));
});

test("updates on a binary switch, handles rollback and does no work on an unchanged CLI", async () => {
  const other = { claude_local: [{ id: "custom" }] };
  const env = { PAPERCLIP_ADAPTER_MODELS: JSON.stringify(other) };
  let binary = "core";
  let calls = 0;
  const refresh = catalogRefresh({ env, resolve: async () => binary, log() {},
    async read(bin) {
      calls++;
      if (bin === "broken") throw Error("missing executable");
      return bin === "core" ? core : [{ id: astra.slug }, ...core];
    },
  });
  const value = () => JSON.parse(env.PAPERCLIP_ADAPTER_MODELS);
  await refresh();
  await refresh();
  assert.equal(calls, 1);
  assert.deepEqual(value(), { ...other, codex_local: core });
  binary = "auto";
  await refresh();
  assert.equal(value().codex_local[0].id, astra.slug);
  binary = "core";
  await refresh();
  assert.deepEqual(value().codex_local, core);
  binary = "broken";
  await refresh();
  assert.deepEqual(value(), other);
  binary = "auto";
  await refresh();
  assert.equal(value().codex_local[0].id, astra.slug);
});

test("preserves operator model lists and ignores an outdated discovery result", async () => {
  const env = { PAPERCLIP_ADAPTER_MODELS: JSON.stringify({ codex_local: core }) };
  assert.equal(catalogRefresh({ env }), null);
  delete env.PAPERCLIP_ADAPTER_MODELS;
  let bin = "auto";
  await catalogRefresh({ env, resolve: async () => bin, read: async () => { bin = "core"; return core; } })();
  assert.equal(env.PAPERCLIP_ADAPTER_MODELS, undefined);
});
