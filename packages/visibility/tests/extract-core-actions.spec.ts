import { execFile } from "node:child_process";
import { mkdtemp, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { describe, expect, it } from "vitest";

const run = promisify(execFile);
const SCRIPT = fileURLToPath(new URL("../scripts/extract-core-actions.mjs", import.meta.url));

async function files(authorization: string, constants: string): Promise<[string, string]> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "vis-actions-"));
  const pair: [string, string] = [path.join(dir, "authorization.js"), path.join(dir, "constants.js")];
  await writeFile(pair[0], authorization);
  await writeFile(pair[1], constants);
  return pair;
}

describe("extract-core-actions", () => {
  it("lists the decision's own action names and every permission key, sorted and once each", async () => {
    const [authorization, constants] = await files(
      'decide({ action: "issue:read" }); const x = "runtime:manage"; if (a === "issue:read") {} "not an action"; "Upper:case";',
      'export const ROLES = ["owner:x"];\nexport const PERMISSION_KEYS = [\n    "tools:use",\n    "issue:read",\n    "agents:suggest-changes",\n];\n',
    );
    const { stdout } = await run(process.execPath, [SCRIPT, authorization, constants]);
    expect(JSON.parse(stdout)).toEqual(["agents:suggest-changes", "issue:read", "runtime:manage", "tools:use"]);
  });
  it("adds the action names of each further file: core 2026.1117.0's decision asks the connection-management actions authorization.js imports", async () => {
    // services/connection-management-policy.js (2026.1117.0) names connections:audit and connections:runtime, which authorization.js never spells out.
    const [authorization, constants] = await files('if (isConnectionManagementAction(input.action)) {} "issue:read"', 'export const PERMISSION_KEYS = ["tools:use"];\n');
    const policy = path.join(path.dirname(authorization), "connection-management-policy.js");
    await writeFile(policy, 'export const CONNECTION_MANAGEMENT_PERMISSIONS = {\n    "connections:read": "tools:manage_connections",\n    "connections:audit": "tools:view_audit",\n};\n');
    const { stdout } = await run(process.execPath, [SCRIPT, authorization, constants, policy]);
    expect(JSON.parse(stdout)).toEqual(["connections:audit", "connections:read", "issue:read", "tools:manage_connections", "tools:use", "tools:view_audit"]);
    const empty = path.join(path.dirname(authorization), "empty.js");
    await writeFile(empty, "nothing here");
    await expect(run(process.execPath, [SCRIPT, authorization, constants, empty])).rejects.toMatchObject({ code: 1 });
  });
  it("refuses without the constants file, or when either file names nothing", async () => {
    const [authorization, constants] = await files('"issue:read"', "export const OTHER = [];\n");
    await expect(run(process.execPath, [SCRIPT, authorization])).rejects.toMatchObject({ code: 2 });
    await expect(run(process.execPath, [SCRIPT, authorization, constants])).rejects.toMatchObject({ code: 1 });
    const [empty] = await files("nothing here", 'export const PERMISSION_KEYS = ["tools:use"];\n');
    await expect(run(process.execPath, [SCRIPT, empty, constants])).rejects.toMatchObject({ code: 1 });
  });
});
