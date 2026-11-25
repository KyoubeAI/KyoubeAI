#!/usr/bin/env node
// Prints the action names the core's authorization decision knows, as the sorted JSON array that
// tests/fixtures/core-actions-<core version>.json holds. tests/decide.spec.ts fails on any name in
// that file which src/decide.ts neither covers (COVERED_ACTIONS) nor leaves to the core on purpose
// (UNCOVERED_BY_DESIGN), and lists the ones still to judge (UNCLASSIFIED).
//
// The core's AuthorizationAction type is `PermissionKey | <named actions>`, so the names come from
// two files: every string literal in authorization.js shaped like an action, `area:verb` in lower
// case (`issue:read`, `agents:suggest-changes`), and every entry of PERMISSION_KEYS in the shared
// package's constants.js (a permission key the decision is asked about, through `canUser` for one,
// need not appear in authorization.js at all).
//
// At a core bump, run it on the new core's files (version as in ARG KYOUBE_CORE_VERSION):
//
//   docker run --rm --entrypoint cat ghcr.io/paperclipai/paperclip:<version> \
//     /app/server/dist/services/authorization.js > /tmp/authorization.js
//   docker run --rm --entrypoint cat ghcr.io/paperclipai/paperclip:<version> \
//     /app/packages/shared/dist/constants.js > /tmp/constants.js
//   node packages/visibility/scripts/extract-core-actions.mjs /tmp/authorization.js /tmp/constants.js \
//     > packages/visibility/tests/fixtures/core-actions-<version>.json
//
// then delete the old fixture and judge every name the test reports. Record the new core's task
// search score bands too, by hand, in tests/fixtures/core-search-scores-<version>.json (from
// taskSearchScore in server/dist/services/task-search.js and COMPANY_SEARCH_MAX_TOKENS in
// packages/shared/dist/validators/search.js); the search filter's LITERAL_TASK_SCORE_FLOOR relies on them.

import { readFile } from "node:fs/promises";

const [authorizationFile, constantsFile] = process.argv.slice(2);
if (!authorizationFile || !constantsFile) {
  console.error("usage: extract-core-actions.mjs <server/dist/services/authorization.js> <packages/shared/dist/constants.js>");
  process.exit(2);
}
const ACTION = /(["'`])([a-z][a-z0-9_]*:[a-z][a-z0-9_-]*)\1/g;
const names = new Set();
for (const match of (await readFile(authorizationFile, "utf8")).matchAll(ACTION)) names.add(match[2]);
if (names.size === 0) {
  console.error(`extract-core-actions: no action names in ${authorizationFile}`);
  process.exit(1);
}
const keys = /export const PERMISSION_KEYS = \[([^\]]*)\]/.exec(await readFile(constantsFile, "utf8"))?.[1];
const permissionKeys = keys === undefined ? [] : [...keys.matchAll(ACTION)].map((match) => match[2]);
if (permissionKeys.length === 0) {
  console.error(`extract-core-actions: no PERMISSION_KEYS in ${constantsFile}`);
  process.exit(1);
}
for (const key of permissionKeys) names.add(key);
process.stdout.write(`${JSON.stringify([...names].sort(), null, 2)}\n`);
