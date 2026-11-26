// scripts/tests/fake-chrome.mjs
// A stand-in for the Chrome binary that scripts/lib/cdp.mjs's launchChrome starts, for its tests.
// It writes its pid and the --user-data-dir it was given to $FAKE_CHROME_STATE, then behaves as
// $FAKE_CHROME_MODE says:
//   serve (the default)  serves a fake DevTools socket and reports it, as Chrome does, on stderr
//   silent               never reports an endpoint
//   exit                 exits 1 at once
//   refuse               reports an endpoint that nothing listens on
// Every mode but exit stays alive until it is killed.
import { writeFileSync } from "node:fs";
import { startFakeCdp } from "./fake-cdp.mjs";

const profile = process.argv.find((arg) => arg.startsWith("--user-data-dir="))?.slice("--user-data-dir=".length) ?? null;
if (process.env.FAKE_CHROME_STATE) writeFileSync(process.env.FAKE_CHROME_STATE, JSON.stringify({ pid: process.pid, profile }));

const mode = process.env.FAKE_CHROME_MODE ?? "serve";
if (mode === "exit") process.exit(1);
setInterval(() => {}, 60_000);
if (mode === "serve") {
  const fake = await startFakeCdp();
  process.stderr.write(`\nDevTools listening on ${fake.url}\n`);
} else if (mode === "refuse") {
  process.stderr.write("\nDevTools listening on ws://127.0.0.1:9/devtools/browser/nobody\n");
}
