// The Terminal plugin's tests/kyoube-config.spec.ts, with the fields each read requires named, as
// the Terminal and Apps plugins now name theirs.
import { mkdtemp, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { DEFAULT_KYOUBE_CONFIG_PATH, readKyoubeConfig } from "../src/worker/index.js";

const FULL = { version: 1, home: "/kyoubeai", hermesHome: "/kyoubeai/.hermes", dataDatabaseUrl: "postgres://x", publicUrl: "http://localhost:3100", paperclipApiUrl: "http://127.0.0.1:3100", pluginRoot: "/opt/kyoube/plugins", imageVersion: "dev" };

async function configFile(content: string): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "kyoube-cfg-"));
  const file = path.join(dir, "config.json");
  await writeFile(file, content);
  return file;
}

describe("readKyoubeConfig", () => {
  const env = process.env.KYOUBE_CONFIG_PATH;
  afterEach(() => {
    if (env === undefined) delete process.env.KYOUBE_CONFIG_PATH;
    else process.env.KYOUBE_CONFIG_PATH = env;
  });

  it("reads the fields the plugin needs", async () => {
    const file = await configFile(JSON.stringify(FULL));
    expect(await readKyoubeConfig(["home", "hermesHome"], file)).toEqual({ home: "/kyoubeai", hermesHome: "/kyoubeai/.hermes" });
  });

  it("reads all five fields the Apps plugin needs", async () => {
    const file = await configFile(JSON.stringify(FULL));
    expect(await readKyoubeConfig(["home", "hermesHome", "dataDatabaseUrl", "publicUrl", "paperclipApiUrl"], file)).toEqual({
      home: "/kyoubeai",
      hermesHome: "/kyoubeai/.hermes",
      dataDatabaseUrl: "postgres://x",
      publicUrl: "http://localhost:3100",
      paperclipApiUrl: "http://127.0.0.1:3100",
    });
  });

  it("reads a config that has no database or URL fields", async () => {
    const file = await configFile(JSON.stringify({ home: "/kyoubeai", hermesHome: "/kyoubeai/.hermes" }));
    expect(await readKyoubeConfig(["home", "hermesHome"], file)).toEqual({ home: "/kyoubeai", hermesHome: "/kyoubeai/.hermes" });
  });

  it("fails loudly when a field is missing", async () => {
    const file = await configFile(JSON.stringify({ version: 1, home: "/kyoubeai" }));
    await expect(readKyoubeConfig(["home", "hermesHome"], file)).rejects.toThrow("hermesHome");
  });

  it("fails loudly when a field it requires is empty or not a string", async () => {
    await expect(readKyoubeConfig(["home", "dataDatabaseUrl"], await configFile(JSON.stringify({ ...FULL, dataDatabaseUrl: "" })))).rejects.toThrow("is missing dataDatabaseUrl");
    await expect(readKyoubeConfig(["home", "publicUrl"], await configFile(JSON.stringify({ ...FULL, publicUrl: 3100 })))).rejects.toThrow("is missing publicUrl");
  });

  it("names the file when the config is not valid JSON", async () => {
    const file = await configFile("{ \"home\": /kyoubeai }");
    // A bare SyntaxError would not say which file the worker failed to read.
    await expect(readKyoubeConfig(["home"], file)).rejects.toThrow(file);
    await expect(readKyoubeConfig(["home"], file)).rejects.toThrow("not valid JSON");
  });

  it("names the file when the config is not a JSON object", async () => {
    const file = await configFile("[]");
    await expect(readKyoubeConfig(["home"], file)).rejects.toThrow(`kyoube config ${file} is not a JSON object`);
  });

  it("reads KYOUBE_CONFIG_PATH when no file is given, and the image's path otherwise", async () => {
    const file = await configFile(JSON.stringify(FULL));
    process.env.KYOUBE_CONFIG_PATH = file;
    expect(await readKyoubeConfig(["home"])).toEqual({ home: "/kyoubeai" });
    expect(DEFAULT_KYOUBE_CONFIG_PATH).toBe("/kyoubeai/kyoube/config.json");
  });
});
