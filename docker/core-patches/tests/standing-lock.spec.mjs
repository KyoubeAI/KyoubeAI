// The standing lock (docker/core-patches/standing-lock.json) lists what a core update must keep: every
// standing feature, its entries and the files they change, its smoke steps, the four build transforms
// and the theme's rules, anchors and sections. These tests hold patches.mjs, the theme, the Dockerfile
// and scripts/smoke.sh to it, so a core update that drops or moves a feature fails here until the lock
// is edited too, which is a reviewed change (CONTRIBUTING.md, "Updating the core").
import { existsSync } from "node:fs";
import { readFile, readdir } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { PATCHES } from "../patches.mjs";
import { TEXT_RULES } from "../../theme/rules.mjs";
import { ANCHORS, SECTIONS } from "../../theme/anchors.mjs";
import { specsNaming } from "../register.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, "../../..");
// KYOUBE_LOCK_PATH points the tests at a scratch copy of the lock, to prove each one fails.
const LOCK_PATH = process.env.KYOUBE_LOCK_PATH ?? path.join(HERE, "..", "standing-lock.json");
const LOCK_NAME = "docker/core-patches/standing-lock.json";
const lock = JSON.parse(await readFile(LOCK_PATH, "utf8"));

const KEEP = "redo it for this core; never delete it. Removing a feature needs the owner's OK and a `retired` line with the reason";

const OWN_SPECS = new Set(["standing-lock.spec.mjs", "register.spec.mjs"]);
const specTexts = await Promise.all(
  (await readdir(HERE)).filter((name) => name.endsWith(".spec.mjs") && !OWN_SPECS.has(name)).sort()
    .map(async (name) => [name, await readFile(path.join(HERE, name), "utf8")]),
);

const lockedEntries = lock.features.flatMap(({ feature, entries }) => Object.entries(entries).map(([id, files]) => ({ id, feature, files })));
const standing = PATCHES.filter((entry) => entry.standing);

const escape = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
/** Whether scripts/smoke.sh runs `title` as a step: a `step "<title>"` line of its own, not commented out. */
function hasStep(smoke, title) {
  return new RegExp(`^[ \\t]*step "${escape(title)}"[ \\t]*$`, "m").test(smoke);
}
/**
 * Whether docker/Dockerfile runs the transform at `source` (docker/<dir>/<file>, shipped under /opt/kyoube)
 * as the first command of a RUN instruction, for real: not `--dry-run`, not `--no-verify`, and with no
 * `||` or `;` in the instruction, so its failure still stops the build.
 */
function runsTransform(dockerfile, source) {
  const first = new RegExp(`^RUN (?:gosu node )?node ${escape(`/opt/kyoube/${source.replace(/^docker\//, "")}`)}\\b(.*)$`);
  return dockerfile.replace(/\\\n/g, " ").split("\n").some((line) => {
    const rest = first.exec(line)?.[1];
    return rest !== undefined && !/\|\||;|--dry-run|--no-verify/.test(rest);
  });
}

describe("the lock's text checks", () => {
  const RUN = 'RUN gosu node node /opt/kyoube/core-patches/apply.mjs --root /app --report --core-version "${KYOUBE_CORE_VERSION}"';
  it("find a step only on a line of its own that runs it", () => {
    expect(hasStep('step "x"\n', "x")).toBe(true);
    expect(hasStep('if true; then\n  step "x"\nfi\n', "x")).toBe(true);
    expect(hasStep('# step "x"\n', "x")).toBe(false);
    expect(hasStep("echo 'step \"x\"'\n", "x")).toBe(false);
    expect(hasStep('step "x y"\n', "x")).toBe(false);
  });
  it("find a transform only where a RUN instruction runs it first, for real, and lets its failure stop the build", () => {
    expect(runsTransform(`${RUN}\n`, "docker/core-patches/apply.mjs")).toBe(true);
    expect(runsTransform(`${RUN} \\\n && grep -q x /app/a.js \\\n && node --check /app/a.js\n`, "docker/core-patches/apply.mjs")).toBe(true);
    for (const off of [`${RUN} || true`, `${RUN}; true`, `${RUN} --dry-run`, `# ${RUN}`, `RUN echo skip node /opt/kyoube/core-patches/apply.mjs --root /app`,
      `RUN true || gosu node node /opt/kyoube/core-patches/apply.mjs --root /app`, `${RUN} \\\n && grep -q x /app/a.js \\\n || echo failed`]) {
      expect(runsTransform(`${off}\n`, "docker/core-patches/apply.mjs"), off).toBe(false);
    }
    expect(runsTransform("RUN gosu node node /opt/kyoube/rebrand/rebrand.mjs --root /app --no-verify --report\n", "docker/rebrand/rebrand.mjs")).toBe(false);
  });
});

describe("the standing lock", () => {
  it("every locked entry is in patches.mjs, standing for the same feature, on the same files", () => {
    const problems = [];
    const seen = new Set();
    for (const { id, feature, files } of lockedEntries) {
      if (seen.has(id)) problems.push(`${id} is locked twice in ${LOCK_NAME}`);
      seen.add(id);
      const entry = PATCHES.find((each) => each.id === id);
      if (!entry) { problems.push(`${id} (${feature}) is locked in ${LOCK_NAME} but missing from patches.mjs: ${KEEP}`); continue; }
      if (entry.standing !== feature) problems.push(`${id} is locked under "${feature}" but patches.mjs marks it ${entry.standing ? `standing for "${entry.standing}"` : "temporary"}: ${KEEP}`);
      if (JSON.stringify(entry.files) !== JSON.stringify(files)) {
        problems.push(`${id} changes ${JSON.stringify(entry.files)} in patches.mjs but the lock says ${JSON.stringify(files)}: change the lock's files only where the core moved the code`);
      }
    }
    expect(problems).toEqual([]);
  });

  it("every standing entry in patches.mjs is locked under its feature", () => {
    const locked = new Set(lockedEntries.map(({ id }) => id));
    const features = new Set(lock.features.map(({ feature }) => feature));
    const problems = standing.filter(({ id }) => !locked.has(id)).map(({ id, standing: feature }) => (features.has(feature)
      ? `${id} is standing in patches.mjs but not in ${LOCK_NAME}: add it under "${feature}"`
      : `${id} is standing in patches.mjs but not in ${LOCK_NAME}: add its feature "${feature}" with its docs and smoke steps, and the entry under it`));
    expect(problems).toEqual([]);
  });

  it("every standing entry is named by at least one spec in tests/", () => {
    expect(standing.filter(({ id }) => specsNaming(id, specTexts).length === 0).map(({ id }) => `${id} is named by no spec in docker/core-patches/tests`)).toEqual([]);
  });

  it("every locked smoke step is a step in scripts/smoke.sh", async () => {
    const smoke = await readFile(path.join(ROOT, "scripts/smoke.sh"), "utf8");
    const problems = [];
    const check = (owner, titles) => {
      for (const title of titles) if (!hasStep(smoke, title)) problems.push(`${owner}: smoke step "${title}" is not a step in scripts/smoke.sh`);
    };
    for (const { feature, smoke: titles, noSmoke } of lock.features) {
      check(feature, titles);
      if (titles.length === 0 && !noSmoke?.trim()) problems.push(`${feature} has no smoke step and no noSmoke reason`);
    }
    for (const part of ["theme", "rebrand", "pwa"]) {
      check(part, lock[part].smoke);
      if (lock[part].smoke.length === 0) problems.push(`${part} has no smoke step`);
    }
    expect(problems).toEqual([]);
  });

  it("every docs link points to a file that exists", () => {
    const links = [...lock.features.map(({ feature, docs }) => [feature, docs]), ...["theme", "rebrand", "pwa"].map((part) => [part, lock[part].docs])];
    expect(links.filter(([, docs]) => !docs || !existsSync(path.join(ROOT, docs.split("#")[0]))).map(([owner, docs]) => `${owner}: docs ${docs} does not exist`)).toEqual([]);
  });

  it("the Dockerfile runs the four transforms", async () => {
    const dockerfile = await readFile(path.join(ROOT, "docker/Dockerfile"), "utf8");
    const problems = [];
    for (const [name, source] of Object.entries(lock.transforms)) {
      if (!existsSync(path.join(ROOT, source))) problems.push(`${name}: ${source} does not exist`);
      if (!runsTransform(dockerfile, source)) problems.push(`${name}: docker/Dockerfile no longer runs ${source}: ${KEEP}`);
    }
    expect(Object.keys(lock.transforms)).toHaveLength(4);
    expect(problems).toEqual([]);
  });

  it("the theme's rule, anchor and section ids are the locked ones", () => {
    const problems = [];
    for (const [kind, key, current, source] of [
      ["text rule", "textRules", TEXT_RULES, "docker/theme/rules.mjs"],
      ["anchor", "anchors", ANCHORS, "docker/theme/anchors.mjs"],
      ["section", "sections", SECTIONS, "docker/theme/anchors.mjs"],
    ]) {
      const ids = new Set(current.map(({ id }) => id));
      const locked = new Set(lock.theme[key]);
      for (const id of locked) if (!ids.has(id)) problems.push(`theme ${kind} ${id} is locked but gone from ${source}: ${KEEP}`);
      for (const id of ids) if (!locked.has(id)) problems.push(`theme ${kind} ${id} is not in ${LOCK_NAME}: add it to theme.${key}`);
    }
    expect(problems).toEqual([]);
  });

  it("a retired entry is gone and says why", () => {
    const locked = new Set(lockedEntries.map(({ id }) => id));
    const problems = [];
    for (const { id, feature, reason, date } of lock.retired) {
      if (PATCHES.some((entry) => entry.id === id)) problems.push(`${id} is retired but still in patches.mjs`);
      if (locked.has(id)) problems.push(`${id} is retired but still locked under a feature`);
      if (!feature?.trim() || !reason?.trim()) problems.push(`${id} is retired without its feature or reason`);
      if (!/^\d{4}-\d{2}-\d{2}$/.test(date ?? "")) problems.push(`${id} is retired without a date (YYYY-MM-DD)`);
    }
    expect(problems).toEqual([]);
  });
});
