// scripts/tests/fake-chrome.mjs
// A stand-in for the Chrome binary that scripts/lib/cdp.mjs's launchChrome starts, for its tests and
// the browser checks' dry runs. It writes its pid, the --user-data-dir it was given and its arguments
// to $FAKE_CHROME_STATE, then behaves as $FAKE_CHROME_MODE says:
//   serve (the default)  serves a fake DevTools socket and reports it, as Chrome does, on stderr
//   silent               never reports an endpoint
//   exit                 exits 1 at once
//   refuse               reports an endpoint that nothing listens on
//   pages                serves a DevTools socket that answers what Page.open sends and Network.setCookie,
//                        refuses every other command with an error, and appends each command's method and
//                        params to $FAKE_CHROME_LOG (one JSON line each)
//   dump                 prints the file $FAKE_CHROME_DOM, as `--dump-dom` prints a page's DOM, and exits 0
// Every mode but exit and dump stays alive until it is killed.
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import { answeringPageOpen, startFakeCdp } from "./fake-cdp.mjs";

const profile = process.argv.find((arg) => arg.startsWith("--user-data-dir="))?.slice("--user-data-dir=".length) ?? null;
if (process.env.FAKE_CHROME_STATE) writeFileSync(process.env.FAKE_CHROME_STATE, JSON.stringify({ pid: process.pid, profile, args: process.argv.slice(2) }));

const mode = process.env.FAKE_CHROME_MODE ?? "serve";
if (mode === "exit") process.exit(1);
if (mode === "dump") {
  writeFileSync(1, readFileSync(process.env.FAKE_CHROME_DOM));
  process.exit(0);
}
setInterval(() => {}, 60_000);
if (mode === "serve") {
  const fake = await startFakeCdp();
  process.stderr.write(`\nDevTools listening on ${fake.url}\n`);
} else if (mode === "pages") {
  const answer = answeringPageOpen((message, connection) => {
    if (message.method === "Network.setCookie") connection.reply({ id: message.id, result: { success: true } });
    else connection.reply({ id: message.id, error: { code: -32601, message: `the fake Chrome does not do ${message.method}` } });
  });
  const fake = await startFakeCdp({
    onCommand: (message, connection) => {
      if (process.env.FAKE_CHROME_LOG) appendFileSync(process.env.FAKE_CHROME_LOG, `${JSON.stringify({ method: message.method, params: message.params })}\n`);
      answer(message, connection);
    },
  });
  process.stderr.write(`\nDevTools listening on ${fake.url}\n`);
} else if (mode === "refuse") {
  process.stderr.write("\nDevTools listening on ws://127.0.0.1:9/devtools/browser/nobody\n");
}
