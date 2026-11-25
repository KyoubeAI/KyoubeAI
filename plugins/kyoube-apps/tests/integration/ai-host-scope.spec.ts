// tests/integration/ai-host-scope.spec.ts
import { afterEach, describe, expect, it } from "vitest";
import { countCells, listAiColumns } from "../../src/decisions/cells.js";
import { createHostScope } from "../host-scope.js";
import { aiFixture, OWNER } from "./ai-fixture.js";

/**
 * The fill outside a request, against the host's invocation-scope gate (tests/host-scope.ts): the
 * job runs with no invocation, and a fill an action starts outlives that action's invocation.
 */
const C = "99999999-9999-4999-8999-999999999999";
const KEY = { type: "secret_ref", secretId: "11111111-1111-4111-8111-111111111111", version: "latest" };
const PROVIDER = { decisionsProvider: "typesafe", decisionsModel: "jev-1.13.0", decisionsApiKey: KEY };

let close: (() => Promise<void>) | null = null;
afterEach(async () => { await close?.(); close = null; });

async function setup(host: ReturnType<typeof createHostScope>) {
  const logs: string[] = [];
  const fixture = await aiFixture(C, "ai-host-scope.spec.ts", { host, log: (message) => void logs.push(message) });
  close = () => fixture.db.close();
  return { ...fixture, logs };
}

async function refunds(f: Awaited<ReturnType<typeof setup>>) {
  const { rows } = await f.data.query(C, OWNER, "tickets", { orderBy: [{ field: "subject" }] });
  return rows.map((row) => [row.subject, row.refund]);
}

describe("filling AI columns outside a request", () => {
  it("leaves the rows of a company with no stored settings untouched, without an error per row", async () => {
    const host = createHostScope();
    const f = await setup(host);
    await f.data.insert(C, OWNER, "tickets", [{ subject: "please refund me" }, { subject: "thanks" }]);
    await host.invoke(C, () => f.addRefund());
    await f.ai.idle(C);
    // The job, every five minutes: the host answers it only for companies with stored plugin settings,
    // and logs each refusal at error level, so the plugin asks about this company once, not each run.
    const asked = host.calls("config.get", C);
    for (let run = 0; run < 3; run++) {
      expect(await host.outside(() => f.ai.runJob())).toEqual([{ companyId: C, decided: 0, review: 0, failed: 0, stoppedBy: "disabled" }]);
    }
    expect(host.calls("config.get", C) - asked).toBeLessThanOrEqual(1);
    const [ref] = await listAiColumns(f.db.pool, C);
    expect((await countCells(f.db.pool, [ref!.fieldId])).get(ref!.fieldId)).toEqual({ auto: 0, review: 0, manual: 0, error: 0 });
    expect(await refunds(f)).toEqual([["please refund me", null], ["thanks", null]]);
    expect(f.calls).toEqual([]);
    expect(f.logs).toEqual([]);
  });

  it("fills a configured company's column after the action that started the fill has returned, and from the job", async () => {
    const host = createHostScope();
    host.store(C, PROVIDER);
    const f = await setup(host);
    await f.data.insert(C, OWNER, "tickets", [{ subject: "please refund me" }, { subject: "thanks" }]);
    // The person adds the column; the fill it starts runs on after their action has answered.
    await host.invoke(C, () => f.addRefund());
    await f.ai.idle(C);
    expect(await refunds(f)).toEqual([["please refund me", true], ["thanks", false]]);
    expect(f.activity.map((event) => event.summary)).toEqual(["Kyoube asked 1 question(s) on 2 row(s): 2 auto, 0 review (jev-1.13.0)"]);
    await f.data.insert(C, OWNER, "tickets", [{ subject: "refund again" }]);
    expect((await host.outside(() => f.ai.runJob())).map((report) => report.decided)).toEqual([1]);
    expect(f.logs).toEqual([]);
  });
});
