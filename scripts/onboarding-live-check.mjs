#!/usr/bin/env node
/**
 * Proves the first-run wizard's escape hatch works in a real browser against
 * a running KyoubeAI: docker/core-patches adds "Skip for now" to the wizard's
 * Connect step, under its error or under its subscription sign-in, and
 * pressing it hires the agent without a signed-in harness.
 *
 *   node scripts/onboarding-live-check.mjs <base-url> <email> <password> <board-token>
 *
 * It creates its own agentless company ("Onboarding Check"), whose dashboard
 * opens the wizard at the agent step; names the agent; and picks the Claude
 * subscription tile, after checking that the tile list offers no skip
 * (nobody has chosen a harness there). Since core 2026.1207.0 the tile starts
 * the subscription sign-in at once, and the step waits on it with a passive,
 * disabled footer and no error; nobody is signed in on a fresh instance, so
 * the skip must be there while the sign-in waits. The check presses it and
 * expects the wizard's final step and one agent on the chosen claude_local.
 * It leaves that company and its agent behind, so run it against a throwaway
 * stack such as the smoke's, never against a real instance.
 * Exit 0 on success, 1 on a failure, 2 when no Chrome is available.
 * Screenshots go to STUDIO_SHOTS_DIR when it is set: the Connect step with the
 * skip (onboarding-connect.png) and the final step (onboarding-skipped.png).
 */
import { boardApi, requireChrome, shot, withSignedInPage } from "./lib/check-kit.mjs";

const SKIP_LABEL = "Skip for now and connect the harness later from the Terminal page";
const AGENT_NAME = "Onboarding Check Agent";

const [baseArg, email, password, boardToken] = process.argv.slice(2);
const base = (baseArg ?? "").replace(/\/+$/, "");
const api = boardApi(base, boardToken);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
/** Whether the wizard shows the skip control, visible and enabled. */
const skipShown = `[...document.querySelectorAll('[data-testid="onboarding-wizard"] button')].some((b) => b.getClientRects().length > 0 && !b.disabled && b.textContent.trim() === ${JSON.stringify(SKIP_LABEL)})`;

/** Clicks the first visible, enabled button in the wizard whose text is `label` (or starts with it, for a tile). */
function clickButton(label, { prefix = false } = {}) {
  return `(() => {
    const wizard = document.querySelector('[data-testid="onboarding-wizard"]');
    const matches = (text) => ${prefix ? "text.startsWith" : "text ==="}(${JSON.stringify(label)});
    const button = wizard && [...wizard.querySelectorAll("button")].find((b) => b.getClientRects().length > 0 && !b.disabled && matches(b.textContent.trim()));
    if (!button) return false;
    button.click();
    return true;
  })()`;
}

async function main() {
  if (!base || !email || !password || !boardToken) {
    console.log("usage: onboarding-live-check.mjs <base-url> <email> <password> <board-token>");
    return 1;
  }
  const { chrome, exitCode } = requireChrome("onboarding live check", { live: true });
  if (!chrome) return exitCode;
  const problems = [];
  const company = await api("/api/companies", { method: "POST", body: { name: "Onboarding Check" } });
  try {
    await withSignedInPage(chrome, { base, email, password }, async ({ page }) => {
      try {
        // An agentless company's dashboard opens the wizard at the agent step.
        await page.goto(`${base}/${company.issuePrefix}/dashboard`);
        await page.waitForFunction(`!!document.querySelector('[data-testid="onboarding-wizard"] input')`, { timeoutMs: 30_000 });
        await page.evaluate(`(() => {
          const input = [...document.querySelectorAll('[data-testid="onboarding-wizard"] input')].find((i) => i.getClientRects().length > 0);
          Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set.call(input, ${JSON.stringify(AGENT_NAME)});
          input.dispatchEvent(new Event("input", { bubbles: true }));
        })()`);
        await page.waitForFunction(clickButton("Next"), { timeoutMs: 10_000 });
        // Connect a model. On the tile list nobody has chosen a harness yet, so there is nothing to skip.
        await page.waitForFunction(`[...document.querySelectorAll('[data-testid="onboarding-wizard"] button')].some((b) => b.getClientRects().length > 0 && b.textContent.trim().startsWith("Claude"))`, { timeoutMs: 15_000 });
        await sleep(1000);
        if (await page.evaluate(skipShown)) problems.push(`the Connect step's tile list showed "${SKIP_LABEL}" before a subscription was chosen`);
        // The Claude subscription tile starts the sign-in at once.
        await page.waitForFunction(clickButton("Claude", { prefix: true }), { timeoutMs: 15_000 });
        try {
          await page.waitForFunction(skipShown, { timeoutMs: 45_000 });
          // For the screenshot: the sign-in card's own Sign in (or Retry sign in) beside the skip, when it comes.
          await page.waitForFunction(`[...document.querySelectorAll('[data-testid="onboarding-wizard"] button')].some((b) => b.getClientRects().length > 0 && /^(Retry )?Sign in$/.test(b.textContent.trim()))`, { timeoutMs: 30_000 }).catch(() => {});
        } catch {
          const step = await page.evaluate(`(document.querySelector('[data-testid="onboarding-wizard"]')?.innerText ?? "").replace(/\\s+/g, " ").slice(0, 400)`).catch(() => "");
          problems.push(`the Connect step showed no enabled "${SKIP_LABEL}" control while the subscription sign-in waited (the step read: ${step})`);
        }
        await shot(page, "onboarding-connect.png");
        if (problems.length === 0) {
          await page.waitForFunction(clickButton(SKIP_LABEL), { timeoutMs: 5_000 });
          try {
            await page.waitForFunction(`(document.querySelector('[data-testid="onboarding-wizard"]')?.innerText ?? "").includes("is ready to work")`, { timeoutMs: 45_000 });
          } catch {
            problems.push("pressing Skip did not reach the wizard's final step");
          }
          await shot(page, "onboarding-skipped.png");
          const agents = await api(`/api/companies/${company.id}/agents`);
          const hired = agents.filter((agent) => agent.name === AGENT_NAME);
          if (hired.length !== 1) problems.push(`expected one agent named "${AGENT_NAME}" after the skip, found ${hired.length}`);
          else if (hired[0].adapterType !== "claude_local") {
            // Core 2026.1207.0 puts a new Claude agent on its native runner whenever that adapter is on. KyoubeAI
            // keeps the runner on and new agents on the CLI adapters with the standing core patch
            // new-agents-default-to-cli-adapters, so a paperclip_runner here means the image runs without it.
            problems.push(`the skipped hire used ${hired[0].adapterType}, not the chosen claude_local`
              + (hired[0].adapterType === "paperclip_runner"
                ? ": the core chose its native runner for a new agent. Check the standing core patch new-agents-default-to-cli-adapters: its marker kyoube-cli-adapter-default in /app/server/dist/services/agent-runner-selection.js, and the build log's core-patches report"
                : ""));
          }
        }
      } catch (error) {
        problems.push(error instanceof Error ? error.message : String(error));
        // A failure screenshot is a help, not a finding: one that cannot be taken is not reported.
        await shot(page, "onboarding-failure.png").catch(() => {});
      }
    });
  } catch (error) {
    problems.push(error instanceof Error ? error.message : String(error));
  }
  if (problems.length === 0) {
    console.log(`onboarding-live-check: ${base} lets a new company skip the harness sign-in and still hire its first agent`);
    return 0;
  }
  console.log("onboarding-live-check: FAIL");
  for (const problem of problems) console.log(`  ${problem}`);
  return 1;
}

process.exit(await main());
