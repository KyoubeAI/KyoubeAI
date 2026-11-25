#!/usr/bin/env node
// Prints the action names the core's authorization decision knows, as the sorted JSON array that
// tests/fixtures/core-actions-<core version>.json holds. tests/decide.spec.ts fails on any name in
// that file which src/decide.ts neither covers (COVERED_ACTIONS) nor leaves to the core on purpose
// (UNCOVERED_BY_DESIGN), and lists the ones still to judge (UNCLASSIFIED).
//
// An action name is every string literal in the file shaped like one, `area:verb` in lower case
// (`issue:read`, `agents:suggest-changes`). That takes in the core's permission keys the file names
// too: its AuthorizationAction type is PermissionKey | <the named actions>, so each is an action.
//
// At a core bump, run it on the new core's file (version as in ARG KYOUBE_CORE_VERSION):
//
//   docker run --rm --entrypoint cat ghcr.io/paperclipai/paperclip:<version> \
//     /app/server/dist/services/authorization.js > /tmp/authorization.js
//   node packages/visibility/scripts/extract-core-actions.mjs /tmp/authorization.js \
//     > packages/visibility/tests/fixtures/core-actions-<version>.json
//
// then delete the old fixture and judge every name the test reports.

import { readFile } from "node:fs/promises";

const file = process.argv[2];
if (!file) {
  console.error("usage: extract-core-actions.mjs <path to server/dist/services/authorization.js>");
  process.exit(2);
}
const source = await readFile(file, "utf8");
const names = new Set();
for (const match of source.matchAll(/(["'`])([a-z][a-z0-9_]*:[a-z][a-z0-9_-]*)\1/g)) names.add(match[2]);
if (names.size === 0) {
  console.error(`extract-core-actions: no action names in ${file}`);
  process.exit(1);
}
process.stdout.write(`${JSON.stringify([...names].sort(), null, 2)}\n`);
