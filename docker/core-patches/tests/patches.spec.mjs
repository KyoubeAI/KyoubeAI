import { execFile } from "node:child_process";
import { cp, mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MESSAGES as ASK_MESSAGES } from "../ask-level.mjs";
import { applyPatches, applyToText, countMatches, coreVersionHint, expandGlob } from "../lib.mjs";
import { CORE_VERSION, PATCHES, ROUTE_GATE_FALLBACK, ROUTE_GATE_PATHS, SKIP_HARNESS_LABEL, VISIBILITY_SEARCH_CANDIDATES } from "../patches.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const APPLY = path.join(HERE, "..", "apply.mjs");
const DOCKERFILE = path.join(HERE, "..", "..", "Dockerfile");

// Excerpts of core 2026.916.1's minified UI, copied verbatim. The pi parser
// lives in a code-split chunk (AiConnectionCredentialStep-DHV6zd1f.js); the
// onboarding wizard was then in the main bundle (index-5zyW-AFc.js), and is a
// chunk of its own since 2026.1117.0 (WIZARD_2026_1207_0 below).

// The agent_end through message_end branches of the pi transcript parser, then
// the head of tool_execution_start, so the patterns are proven to anchor on
// their own branch alone.
const PI_HANDLER_2026_916_1 =
  'if(r==="agent_end"){const s=[],o=n.messages;if(o&&o.length>0){const a=o[o.length-1];if(a?.role==="assistant"){const l=a.content,{text:c,thinking:u}=gn(l);u&&s.push({kind:"thinking",ts:t,text:u}),c&&s.push({kind:"assistant",ts:t,text:c});const d=hn(a.usage);if(d){const m=d.inputTokens??d.input??0,p=d.outputTokens??d.output??0,h=d.cacheRead??d.cachedInputTokens??0,x=hn(d.cost)?.total??d.costUsd??0;(m>0||p>0)&&s.push({kind:"result",ts:t,text:"Run completed",inputTokens:m,outputTokens:p,cachedTokens:h,costUsd:x,subtype:"end",isError:!1,errors:[]})}}}return s.length===0&&s.push({kind:"system",ts:t,text:"✅ Pi agent finished"}),s}' +
  'if(r==="turn_start")return[];' +
  'if(r==="turn_end"){const s=hn(n.message),o=n.toolResults,a=[];if(s){const l=s.content,{text:c,thinking:u}=gn(l);u&&a.push({kind:"thinking",ts:t,text:u}),c&&a.push({kind:"assistant",ts:t,text:c})}if(o)for(const l of o){const c=tt(l.toolCallId,`tool-${Date.now()}`),u=l.content,d=l.isError===!0;let m;typeof u=="string"?m=u:Array.isArray(u)?m=gn(u).text||JSON.stringify(u):m=JSON.stringify(u);const p=Ur.get(c),h=tt(l.toolName,p?.toolName||"tool");a.push({kind:"tool_result",ts:t,toolUseId:c,toolName:h,content:m,isError:d}),Ur.delete(c)}return a}' +
  'if(r==="message_start")return[];if(r==="message_update"){const s=hn(n.assistantMessageEvent);if(s){const o=tt(s.type);if(o==="thinking_delta"){const a=tt(s.delta);if(a)return[{kind:"thinking",ts:t,text:a,delta:!0}]}if(o==="text_delta"){const a=tt(s.delta);if(a)return[{kind:"assistant",ts:t,text:a,delta:!0}]}if(o==="thinking_end"){const a=tt(s.content);if(a)return[{kind:"thinking",ts:t,text:a}]}if(o==="text_end"){const a=tt(s.content);if(a)return[{kind:"assistant",ts:t,text:a}]}}return[]}' +
  'if(r==="message_end"){const s=hn(n.message);if(s){const o=s.content,{text:a,thinking:l}=gn(o),c=[];return l&&c.push({kind:"thinking",ts:t,text:l}),a&&c.push({kind:"assistant",ts:t,text:a}),c}return[]}' +
  'if(r==="tool_execution_start"){return[{kind:"tool_call",ts:t,name:"x"}]}';

// The last branch of the Hermes transcript parser (the same chunk): thinking,
// errors, and every other line as agent text.
const HERMES_TAIL_2026_916_1 =
  'return sw(n)?[{kind:"thinking",ts:t,text:n.replace(/^💭\\s*/,"")}]:n.startsWith("Error:")||n.startsWith("ERROR:")||n.startsWith("Traceback")?[{kind:"stderr",ts:t,text:n}]:[{kind:"assistant",ts:t,text:n}]';

// The Hermes runner's quiet switch, packages/adapters/hermes/src/server/execute.ts
// (TypeScript source: the server runs the adapters' src through tsx).
const HERMES_QUIET_2026_916_1 =
  '  // Use -Q (quiet) to get clean output: just response + session_id line\n' +
  '  const useQuiet = cfgBoolean(config.quiet) === true; // default false\n' +
  '  const args: string[] = ["chat", "-q", prompt];\n' +
  '  if (useQuiet) args.push("-Q");\n';

// Upstream PR #12016's version of that line.
const HERMES_QUIET_UPSTREAM_FIX = '  const useQuiet = cfgBoolean(config.quiet) !== false;\n';

// The first-run wizard of core 2026.1207.0, the whole chunk verbatim
// (ui/dist/assets/OnboardingWizard-SJ_vIIG2.js): every onboarding-skip-harness-*
// patch changes it, and the four are proven together on it below.
const WIZARD_2026_1207_0_CHUNK = "OnboardingWizard-SJ_vIIG2.js";
const WIZARD_2026_1207_0 = await readFile(path.join(HERE, "fixtures", "onboarding-wizard-2026.1207.0.js"), "utf8");

// Excerpts of that chunk, verbatim (a test finds each in it exactly once).
// The Connect step's primary action (`handleConnectStepPrimary`, `Jt`).
const CONNECT_PRIMARY_2026_1207_0 =
  'function Jt(){if(We){Et(!1),Rt(e=>e+1),L(null);return}if(!Pr){if(fn){qe({stage:"retried",provider:v??t,adapterType:t,phase:m,companyId:n}),In(null),_r(null),xr(null),Re.current=null,Kn(!1),J("loading"),fn();return}if((m==="ready"||m==="waiting")&&St){St();return}if(m==="ready"&&ye){eo();return}if(Wt.runPrimary()){const e=Fn?.kind==="retry"?"retried":Fn?.kind==="open_sign_in"?"auth_link_opened":null;e&&qe({stage:e,provider:v??t,adapterType:t,phase:m,companyId:n});return}m!=="connecting"&&(Kr||(f==="api"&&Xi({provider:v??t,adapterType:t,usedSavedKey:!!V,companyId:n}),ga(null),Qr()))}}';

// The subscription sign-in inside the hire handler (`handleGiveHeartbeat`, `Qr`).
const LOCAL_LOGIN_2026_1207_0 =
  'if(f!=="api"&&kn&&v&&!W()&&!te&&!F.storedLogin.data){const T=await ge.connect();if(!u())return;Me.current={companyId:n,binding:{provider:v,method:"subscription",mode:"responsible_user"},grantId:T.grantId}}';

// The environment-test gate further down the same handler.
const ENV_GATE_2026_1207_0 =
  'if($a){const T=(!Ro({adapterType:t,runner:k,savedAgentId:_,environment:Ee})&&oe&&Nt.current===xn&&!na(oe)?oe:null)??await to(an,xn,u,(Oe,X,Un)=>{an=Oe,S={adapters:X,environmentId:Un}},w);if(!T||!u())return;if(na(T)){const Oe=t==="codex_local"&&T.adapterType==="paperclip_runner"?T.checks.find(X=>X.level==="error")?.message:void 0;L(Oe||(T.status==="fail"?ve?"Paperclip couldn\'t finish connecting this agent. Try connecting again.":"The environment test failed. Fix the reported checks before you hire this agent.":"No working authentication was found. Fix the reported checks before you hire this agent."));return}}';

// What the Connect step's footer offers (`resolveOnboardingConnectCta`, `ic`). While a Claude or Codex
// subscription sign-in drives the step (the sign-in card shows its own Sign in, code box and Retry), the
// footer is passive: "Next", disabled.
const CONNECT_CTA_2026_1207_0 =
  'function ic(a){return a.setupError?{label:"Retry",icon:"arrow",disabled:!1}:a.retryLogin?{label:"Retry sign-in",icon:"arrow",disabled:!1}:a.localLoginAction?.kind==="connecting"||a.connectPhase==="connecting"?{label:"Connecting…",icon:"spinner",disabled:!0}:a.passiveSubscriptionFooter?{label:"Next",icon:"arrow",disabled:!0}:a.connectProgress?{label:a.adapterEnvLoading?"Testing…":a.connectProgress,icon:"spinner",disabled:!0}:(a.connectPhase==="ready"||a.connectPhase==="waiting")&&a.hasSubmitLoginCode?{label:"Submit code",icon:"arrow",disabled:!1}:a.connectPhase==="waiting"?{label:a.adapterType==="codex_local"?"Waiting for auth…":"Waiting for code…",icon:"spinner",disabled:!0}:a.connectPhase!=="ready"?{label:"Next",icon:"arrow",disabled:!0}:a.connectStepNeedsLogin?{label:`Sign in to ${a.connectSourceLabel}`,icon:"none",disabled:!a.connectAuthUrl}:a.localLoginAction?{label:a.localLoginAction.label,icon:a.localLoginAction.icon,disabled:a.localLoginAction.disabled}:{label:"Connect",icon:"arrow",disabled:a.connectDisabled}}';

// The wizard's error line followed by its footer navigation: two array children of the step body.
const ERROR_AND_FOOTER_2026_1207_0 =
  'oo&&(0,r.jsx)("div",{className:"mt-3",children:(0,r.jsx)("p",{className:"text-xs text-destructive",children:oo})}),' +
  '(Gr||l===1)&&(0,r.jsx)(Ms,{compact:l===4&&!!Ja&&Qt,onBack:l===4&&m!=="idle"?Li:rl({currentStep:l,entryStep:He})?()=>Br(Bi(l),"back_button"):void 0,primaryLabel:l===1?"Continue":l===5?"Get started":l===4?Yt.label:re?"Start chatting":"Next",primaryIcon:l===4?Yt.icon:void 0,loadingLabel:l===1?"Creating...":l===3&&re?"Starting...":l===4?"Connecting":"Launching...",loading:l===4?!1:l===3?re&&tt:M,primaryDisabled:l===1?!Pe.trim()||M:l===3?!H.trim()||re&&(tt||M):l===4?Yt.disabled||M:M||ao,onPrimary:s(()=>{l===1?(Hn({step:"name_org",via:"button",companyId:n}),$r()):l===3?(Hn({step:"create_agent",via:"button",companyId:n}),re?kt({launchToChat:!0}):Q(4)):l===4?(Hn({step:"connect_model",via:"button",companyId:n}),Jt()):no()},"onPrimary")})';

// Core 2026.1207.0's server/dist/auth/better-auth.js, whole and verbatim:
//   docker run --rm --entrypoint cat ghcr.io/paperclipai/paperclip:2026.1207.0 /app/server/dist/auth/better-auth.js > tests/fixtures/better-auth-2026.1207.0.js
// Since 2026.1207.0 its authConfig has a databaseHooks block of its own (account.create.before,
// the legacy account issuer), right before emailAndPassword.
const BETTER_AUTH_2026_1207_0 = await readFile(path.join(HERE, "fixtures", "better-auth-2026.1207.0.js"), "utf8");

const patch = (id) => PATCHES.find((entry) => entry.id === id);
const piPatch = patch("pi-transcript-non-assistant-messages");
const primaryPatch = patch("onboarding-skip-harness-primary");
const loginPatch = patch("onboarding-skip-harness-login");
const gatePatch = patch("onboarding-skip-harness-gate");
const buttonPatch = patch("onboarding-skip-harness-button");
const signInPatch = patch("onboarding-skip-harness-signin");
const piAgentEndPatch = patch("pi-transcript-once-agent-end");
const piTurnEndPatch = patch("pi-transcript-once-turn-end");
const piStreamPatch = patch("pi-transcript-once-stream");
const hermesQuietPatch = patch("hermes-quiet-default");
const hermesLinesPatch = patch("hermes-transcript-one-message");

/**
 * A main-bundle fragment carrying the pi and Hermes parsers the declared patches target, once
 * each. The wizard the onboarding patches target is a chunk of its own (WIZARD_2026_1207_0).
 */
const FULL_BUNDLE_2026_916_1 =
  `const x=1;function vw(r,n,t){${PI_HANDLER_2026_916_1}}function hw(n,t){${HERMES_TAIL_2026_916_1}}`;

function declaredSafely(entry) {
  expect(entry).toBeDefined();
  expect(entry.upstream).toContain("github.com/paperclipai/paperclip");
  expect(entry.expect).toBe(1);
  expect(entry.pattern.flags).toContain("g");
}

/** Runs the (patched or unpatched) pi handler as the parser would, with the minified helpers stubbed. */
function runPiHandler(code, message) {
  const hn = (value) => (typeof value === "object" && value !== null && !Array.isArray(value) ? value : null);
  const tt = (value, fallback = "") => (typeof value === "string" ? value : fallback);
  const gn = (content) => ({ text: content.filter((c) => c.type === "text").map((c) => c.text).join(""), thinking: "" });
  const fn = new Function("r", "n", "t", "hn", "tt", "gn", `${code};return "fell-through"`);
  return fn("message_end", { message }, "2026-09-24T00:00:00Z", hn, tt, gn);
}

describe("pi-transcript-non-assistant-messages", () => {
  it("is declared with the safety fields every patch needs", () => declaredSafely(piPatch));

  it("looks in every chunk, since the parser moved out of the main bundle", () => {
    expect(piPatch.files).toEqual(["ui/dist/assets/*.js"]);
  });

  it("matches the 2026.916.1 handler exactly once, whatever the minifier called the identifiers", () => {
    const { count, text } = applyToText(PI_HANDLER_2026_916_1, piPatch);
    expect(count).toBe(1);
    expect(text).toContain('if(r==="message_end"){const s=hn(n.message);if(s&&s.role!=="assistant")return[];if(s){');
    const renamed = PI_HANDLER_2026_916_1.replaceAll("hn(", "Qx(").replaceAll("const s=", "const Z=").replaceAll("if(s){", "if(Z){").replaceAll("s.content", "Z.content");
    expect(applyToText(renamed, piPatch).count).toBe(1);
  });

  it("does not match again once applied, so a core that already carries the fix fails the build", () => {
    const once = applyToText(PI_HANDLER_2026_916_1, piPatch).text;
    expect(applyToText(once, piPatch).count).toBe(0);
  });

  it("keeps the assistant's text and drops the wake prompt and tool results — proven by running the patched code", () => {
    const text = (s) => [{ type: "text", text: s }];
    const before = PI_HANDLER_2026_916_1;
    const after = applyToText(before, piPatch).text;
    expect(runPiHandler(before, { role: "user", content: text("## KyoubeAI Resume Delta") })).toEqual([{ kind: "assistant", ts: "2026-09-24T00:00:00Z", text: "## KyoubeAI Resume Delta" }]);
    expect(runPiHandler(before, { role: "toolResult", content: text("=== doc revisions ===") })).toHaveLength(1);
    expect(runPiHandler(after, { role: "user", content: text("## KyoubeAI Resume Delta") })).toEqual([]);
    expect(runPiHandler(after, { role: "toolResult", content: text("=== doc revisions ===") })).toEqual([]);
    expect(runPiHandler(after, { role: "assistant", content: text("Done — the pack is sent.") })).toEqual([{ kind: "assistant", ts: "2026-09-24T00:00:00Z", text: "Done — the pack is sent." }]);
    expect(runPiHandler(after, null)).toEqual([]);
  });
});

/** The pi patches in the order patches.mjs applies them, starting from the one already shipped. */
const PI_PATCHES = () => [piPatch, piAgentEndPatch, piTurnEndPatch, piStreamPatch];

function applyAll(text, patches) {
  return patches.reduce((current, entry) => {
    const { text: next, count } = applyToText(current, entry);
    expect(count, entry.id).toBe(1);
    return next;
  }, text);
}

/**
 * Feeds a pi event stream through the (patched or unpatched) handler, merging
 * deltas the way the UI's transcript builder does (appendTranscriptEntry), and
 * returns the entries the task chat would get.
 */
function runPiStream(code, events) {
  const hn = (value) => (typeof value === "object" && value !== null && !Array.isArray(value) ? value : null);
  const tt = (value, fallback = "") => (typeof value === "string" ? value : fallback);
  const gn = (content) => ({
    text: content.filter((c) => c.type === "text").map((c) => c.text).join(""),
    thinking: content.filter((c) => c.type === "thinking").map((c) => c.thinking).join(""),
  });
  const handler = new Function("hn", "tt", "gn", "Ur", `return (r,n,t)=>{${code};return[{kind:"stdout",ts:t,text:"?"}]}`)(hn, tt, gn, new Map());
  const entries = [];
  for (const event of events) {
    for (const entry of handler(event.type, event, "2026-10-07T00:00:00Z")) {
      const last = entries[entries.length - 1];
      if ((entry.kind === "assistant" || entry.kind === "thinking") && entry.delta && last?.kind === entry.kind && last.delta) {
        last.text += entry.text;
      } else {
        entries.push({ ...entry });
      }
    }
  }
  return entries;
}

/** One assistant message as pi 0.87 streams it: thinking, then text, each as deltas then whole again. */
function piMessage({ thinking, text, toolCall }) {
  const content = [
    ...(thinking ? [{ type: "thinking", thinking }] : []),
    ...(text ? [{ type: "text", text }] : []),
  ];
  const half = (s) => [s.slice(0, Math.ceil(s.length / 2)), s.slice(Math.ceil(s.length / 2))];
  const message = { role: "assistant", content };
  return [
    { type: "turn_start" },
    { type: "message_start", message: { role: "assistant", content: [] } },
    ...(thinking ? [
      ...half(thinking).map((delta) => ({ type: "message_update", assistantMessageEvent: { type: "thinking_delta", delta } })),
      { type: "message_update", assistantMessageEvent: { type: "thinking_end", content: thinking } },
    ] : []),
    ...(text ? [
      ...half(text).map((delta) => ({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta } })),
      { type: "message_update", assistantMessageEvent: { type: "text_end", content: text } },
    ] : []),
    { type: "message_end", message },
    ...(toolCall ? [
      { type: "tool_execution_start", toolCallId: toolCall, toolName: "bash", args: {} },
      { type: "message_start", message: { role: "toolResult", content: [{ type: "text", text: "exit 0" }] } },
      { type: "message_end", message: { role: "toolResult", content: [{ type: "text", text: "exit 0" }] } },
    ] : []),
    { type: "turn_end", message, toolResults: toolCall ? [{ toolCallId: toolCall, toolName: "bash", content: "exit 0" }] : [] },
  ];
}

const PI_RUN = [
  { type: "agent_start" },
  { type: "message_start", message: { role: "user", content: [{ type: "text", text: "## KyoubeAI Resume Delta" }] } },
  { type: "message_end", message: { role: "user", content: [{ type: "text", text: "## KyoubeAI Resume Delta" }] } },
  ...piMessage({ thinking: "Check the revision first.", text: "The board accepted the pack. Now I post it.", toolCall: "call-1" }),
  ...piMessage({ thinking: "Sent. Close the issue.", text: "## BAP-56 — posted and done\n\n- sent 16:06Z" }),
  { type: "agent_end", messages: [{ role: "assistant", content: [{ type: "text", text: "## BAP-56 — posted and done\n\n- sent 16:06Z" }], usage: { input: 10, output: 5 } }] },
];

const texts = (entries, kind) => entries.filter((entry) => entry.kind === kind).map((entry) => entry.text);

describe("pi-transcript-once-*", () => {
  it("are declared with the safety fields every patch needs, against upstream PR #14320", () => {
    for (const entry of [piAgentEndPatch, piTurnEndPatch, piStreamPatch]) {
      declaredSafely(entry);
      expect(entry.upstream).toBe("https://github.com/paperclipai/paperclip/pull/14320");
      expect(entry.files).toEqual(["ui/dist/assets/*.js"]);
    }
  });

  it("are listed after pi-transcript-non-assistant-messages, and the stream patch keeps its role guard either way", () => {
    const ids = PATCHES.map((entry) => entry.id);
    expect(ids.indexOf(piStreamPatch.id)).toBeGreaterThan(ids.indexOf(piPatch.id));
    // a --dry-run applies every patch to the core as shipped
    expect(applyToText(PI_HANDLER_2026_916_1, piStreamPatch).count).toBe(1);
    expect(applyToText(PI_HANDLER_2026_916_1, piStreamPatch).text).not.toContain('role!=="assistant"');
    expect(applyAll(PI_HANDLER_2026_916_1, PI_PATCHES())).toContain('if(s&&s.role!=="assistant")return[];if(s&&!Ur.kyoubeStreamed){');
  });

  it("each match the 2026.916.1 parser exactly once, whatever the minifier called the identifiers", () => {
    applyAll(PI_HANDLER_2026_916_1, PI_PATCHES());
    const renamed = PI_HANDLER_2026_916_1.replaceAll("hn(", "Qx(").replaceAll("tt(", "$k(").replaceAll("gn(", "Zz(").replaceAll("Ur.", "$m.");
    applyAll(renamed, PI_PATCHES());
  });

  it("do not match again once applied", () => {
    const once = applyAll(PI_HANDLER_2026_916_1, PI_PATCHES());
    for (const entry of PI_PATCHES()) expect(applyToText(once, entry).count, entry.id).toBe(0);
  });

  it("show every message and thinking block once, the tool call and its result once each — proven by running the patched code", () => {
    const before = runPiStream(applyAll(PI_HANDLER_2026_916_1, [piPatch]), PI_RUN);
    // what the task chat showed: the reply four times, the last one five
    expect(texts(before, "assistant").filter((text) => text.startsWith("The board"))).toHaveLength(4);
    expect(texts(before, "assistant").filter((text) => text.startsWith("## BAP-56"))).toHaveLength(5);

    const after = runPiStream(applyAll(PI_HANDLER_2026_916_1, PI_PATCHES()), PI_RUN);
    expect(texts(after, "assistant")).toEqual(["The board accepted the pack. Now I post it.", "## BAP-56 — posted and done\n\n- sent 16:06Z"]);
    expect(texts(after, "thinking")).toEqual(["Check the revision first.", "Sent. Close the issue."]);
    expect(after.filter((entry) => entry.kind === "tool_call")).toHaveLength(1);
    expect(after.find((entry) => entry.kind === "tool_result")).toMatchObject({ toolUseId: "call-1", content: "exit 0" });
    // agent_end still reports the run's usage
    expect(after.find((entry) => entry.kind === "result")).toMatchObject({ inputTokens: 10, outputTokens: 5 });
  });

  it("still shows a message that did not stream, from message_end", () => {
    const message = { role: "assistant", content: [{ type: "text", text: "No deltas for this one." }] };
    const events = [{ type: "message_start", message }, { type: "message_end", message }, { type: "turn_end", message, toolResults: [] }];
    expect(texts(runPiStream(applyAll(PI_HANDLER_2026_916_1, PI_PATCHES()), events), "assistant")).toEqual(["No deltas for this one."]);
  });
});

describe("hermes-quiet-default", () => {
  it("is declared with the safety fields every patch needs, against upstream PR #12016", () => {
    declaredSafely(hermesQuietPatch);
    expect(hermesQuietPatch.upstream).toBe("https://github.com/paperclipai/paperclip/pull/12016");
    expect(hermesQuietPatch.files).toEqual(["packages/adapters/hermes/src/server/execute.ts"]);
  });

  it("makes an unset Quiet output quiet and keeps an explicit choice — proven by running the patched line", () => {
    const patched = applyToText(HERMES_QUIET_2026_916_1, hermesQuietPatch);
    expect(patched.count).toBe(1);
    const expression = /const useQuiet = (.*?);/.exec(patched.text)[1];
    const useQuiet = (quiet) => new Function("config", "cfgBoolean", `return ${expression};`)(
      { quiet }, (v) => (typeof v === "boolean" ? v : undefined));
    expect(useQuiet(undefined)).toBe(true);
    expect(useQuiet(true)).toBe(true);
    expect(useQuiet(false)).toBe(false);
    expect(useQuiet("no")).toBe(true);
  });

  it("does not match again once applied, and recognises upstream's own fix only", () => {
    const once = applyToText(HERMES_QUIET_2026_916_1, hermesQuietPatch).text;
    expect(applyToText(once, hermesQuietPatch).count).toBe(0);
    expect(countMatches(once, hermesQuietPatch.upstreamFix)).toBe(0);
    expect(countMatches(HERMES_QUIET_2026_916_1, hermesQuietPatch.upstreamFix)).toBe(0);
    expect(countMatches(HERMES_QUIET_UPSTREAM_FIX, hermesQuietPatch.upstreamFix)).toBe(1);
  });
});

/** Feeds Hermes stdout lines through the (patched or unpatched) parser tail, merging deltas as the UI does. */
function runHermesLines(code, lines) {
  const sw = (line) => line.includes("💭");
  const parse = new Function("sw", `return (n,t)=>{${code}}`)(sw);
  const entries = [];
  for (const line of lines) {
    for (const entry of parse(line, "2026-10-07T00:00:00Z")) {
      const last = entries[entries.length - 1];
      if (entry.kind === "assistant" && entry.delta && last?.kind === "assistant" && last.delta) last.text += entry.text;
      else entries.push({ ...entry });
    }
  }
  return entries;
}

describe("hermes-transcript-one-message", () => {
  it("is declared with the safety fields every patch needs", () => {
    declaredSafely(hermesLinesPatch);
    expect(hermesLinesPatch.files).toEqual(["ui/dist/assets/*.js"]);
  });

  it("matches the 2026.916.1 parser exactly once, whatever the minifier called the identifiers, and not again once applied", () => {
    const once = applyToText(HERMES_TAIL_2026_916_1, hermesLinesPatch);
    expect(once.count).toBe(1);
    expect(applyToText(once.text, hermesLinesPatch).count).toBe(0);
    const renamed = HERMES_TAIL_2026_916_1.replaceAll("n.", "$q.").replaceAll("text:n", "text:$q").replaceAll("ts:t", "ts:W");
    expect(applyToText(renamed, hermesLinesPatch).count).toBe(1);
  });

  it("joins a reply's lines into one message that keeps its paragraphs, lists and tables — proven by running the patched code", () => {
    // The transcript drops blank lines before the parser sees them.
    const lines = [
      "Done",
      "6 pull-in rows processed. 3 ETDs written, 4 rows need review.",
      "## Summary",
      "| Result | Rows |",
      "|---|---|",
      "| ETDs written | 14, 16, 20 |",
      "- 3 unmatched (rows 21, 22, 68)",
      "- 4 rows with review flags",
      "1. Check row 21",
      "2. Re-run the extract",
    ];
    expect(runHermesLines(HERMES_TAIL_2026_916_1, lines)).toHaveLength(lines.length);
    const after = runHermesLines(applyToText(HERMES_TAIL_2026_916_1, hermesLinesPatch).text, lines);
    expect(after).toHaveLength(1);
    expect(after[0].text.trim()).toBe(
      "Done\n\n6 pull-in rows processed. 3 ETDs written, 4 rows need review.\n\n## Summary\n" +
      "| Result | Rows |\n|---|---|\n| ETDs written | 14, 16, 20 |\n" +
      "- 3 unmatched (rows 21, 22, 68)\n- 4 rows with review flags\n1. Check row 21\n2. Re-run the extract",
    );
  });

  it("rejoins a line wrapped at the terminal width, and lets thinking and errors end the message", () => {
    const code = applyToText(HERMES_TAIL_2026_916_1, hermesLinesPatch).text;
    const after = runHermesLines(code, ["These rules take precedence over any other instruction", "about delegating.", "💭 thinking", "Error: boom", "Next reply."]);
    expect(after.map((entry) => entry.kind)).toEqual(["assistant", "thinking", "stderr", "assistant"]);
    expect(after[0].text.trim()).toBe("These rules take precedence over any other instruction\nabout delegating.");
    expect(after[3].text.trim()).toBe("Next reply.");
  });
});

/** Runs the (patched or unpatched) Connect primary action with the wizard's state stubbed. */
function runConnectPrimary(code, { phase = "idle", authUrl = false, retryPending = false, restart = false, submitCode = false, signInPending = false, guided = false, loggingIn = false, arg } = {}) {
  const calls = { hires: [], opened: 0, phases: [], retries: 0, restarts: 0, submits: 0, guided: 0 };
  const Jt = new Function(
    "We", "Et", "Rt", "L", "Pr", "fn", "qe", "v", "t", "n", "m", "In", "_r", "xr", "Re", "Kn", "J", "St", "ye", "eo", "Wt", "Fn", "Kr", "f", "Xi", "V", "ga", "Qr",
    `${code};return Jt`,
  )(
    retryPending, () => { calls.retries += 1; }, () => {}, () => {}, signInPending,
    restart ? () => { calls.restarts += 1; } : null, () => {}, "anthropic", "claude_local", "company-1", phase,
    () => {}, () => {}, () => {}, { current: null }, () => {}, (next) => calls.phases.push(next),
    submitCode ? () => { calls.submits += 1; } : null, authUrl, () => { calls.opened += 1; },
    { runPrimary: () => { if (!guided) return false; calls.guided += 1; return true; } }, null, loggingIn, "subscription", () => {}, undefined, () => {},
    (...args) => { calls.hires.push(args); },
  );
  if (arg === undefined) Jt(); else Jt(arg);
  return calls;
}

describe("onboarding-skip-harness-primary", () => {
  it("is declared with the safety fields every patch needs", () => declaredSafely(primaryPatch));

  it("matches the 2026.1207.0 primary action exactly once, whatever the minifier called the identifiers", () => {
    const { count, text } = applyToText(CONNECT_PRIMARY_2026_1207_0, primaryPatch);
    expect(count).toBe(1);
    expect(text).toBe(CONNECT_PRIMARY_2026_1207_0.replace("function Jt(){", "function Jt(){if(arguments[0]===!0){Qr(!0);return}"));
    const renamed = CONNECT_PRIMARY_2026_1207_0.replaceAll("We", "$q").replaceAll("fn", "Zz").replaceAll("St", "S$").replaceAll("m===", "$m===").replaceAll("m!==", "$m!==").replaceAll("const e=", "const Ee=").replaceAll("e&&", "Ee&&").replaceAll("stage:e,", "stage:Ee,").replaceAll("Qr()", "Yy()").replaceAll("Jt", "Aa");
    expect(applyToText(renamed, primaryPatch).count).toBe(1);
  });

  it("does not match again once applied", () => {
    const once = applyToText(CONNECT_PRIMARY_2026_1207_0, primaryPatch).text;
    expect(applyToText(once, primaryPatch).count).toBe(0);
  });

  it("hands an explicit `true` straight to the hire handler, whatever the step is doing, and otherwise behaves as before — proven by running the patched code", () => {
    const after = applyToText(CONNECT_PRIMARY_2026_1207_0, primaryPatch).text;
    const states = [{}, { phase: "ready", authUrl: true }, { phase: "waiting", submitCode: true }, { phase: "connecting" }, { retryPending: true }, { restart: true }, { signInPending: true }, { guided: true }, { loggingIn: true }];
    // The skip goes to the hire, even mid sign-in, while a code is awaited, a retry is pending or the sign-in is not ready.
    for (const state of states) {
      expect(runConnectPrimary(after, { ...state, arg: true }), JSON.stringify(state)).toEqual({ hires: [[true]], opened: 0, phases: [], retries: 0, restarts: 0, submits: 0, guided: 0 });
    }
    // No argument, or a click event: upstream's behaviour, unchanged (unpatched, `true` is ignored too).
    for (const state of states) {
      for (const arg of [undefined, { type: "click" }]) {
        expect(runConnectPrimary(after, { ...state, arg }), JSON.stringify(state)).toEqual(runConnectPrimary(CONNECT_PRIMARY_2026_1207_0, { ...state, arg }));
      }
      expect(runConnectPrimary(CONNECT_PRIMARY_2026_1207_0, { ...state, arg: true })).toEqual(runConnectPrimary(CONNECT_PRIMARY_2026_1207_0, state));
    }
    expect(runConnectPrimary(after, {}).hires).toEqual([[]]);
    expect(runConnectPrimary(after, { phase: "ready", authUrl: true })).toMatchObject({ hires: [], opened: 1 });
    expect(runConnectPrimary(after, { phase: "waiting", submitCode: true })).toMatchObject({ hires: [], submits: 1 });
    expect(runConnectPrimary(after, { retryPending: true })).toMatchObject({ hires: [], retries: 1 });
    expect(runConnectPrimary(after, { restart: true })).toMatchObject({ hires: [], restarts: 1, phases: ["loading"] });
    expect(runConnectPrimary(after, { guided: true })).toMatchObject({ hires: [], guided: 1 });
    expect(runConnectPrimary(after, { signInPending: true }).hires).toEqual([]);
    expect(runConnectPrimary(after, { phase: "connecting" }).hires).toEqual([]);
    expect(runConnectPrimary(after, { loggingIn: true }).hires).toEqual([]);
  });
});

/** Runs the (patched or unpatched) sign-in block inside a plain async function, as the hire handler holds it. */
async function runLocalLogin(code, { mode = "subscription", signIn = "fails", arg } = {}) {
  const calls = { connects: 0 };
  const Me = { current: null };
  const fn = new Function(
    "f", "kn", "v", "W", "te", "F", "ge", "u", "Me", "n",
    `return async function Qr(){${code}return "hired"}`,
  )(
    mode, true, "anthropic", () => undefined, undefined, { storedLogin: { data: null } },
    {
      connect: async () => {
        calls.connects += 1;
        if (signIn === "fails") throw new Error("Sign-in ended before the account was connected. Start sign-in again.");
        return { grantId: "grant-1" };
      },
    },
    () => true, Me, "company-1",
  );
  let outcome;
  try { outcome = arg === undefined ? await fn() : await fn(arg); } catch (error) { outcome = `threw: ${error.message}`; }
  return { ...calls, outcome, bound: Me.current?.grantId ?? null };
}

describe("onboarding-skip-harness-login", () => {
  it("is declared with the safety fields every patch needs", () => declaredSafely(loginPatch));

  it("matches the 2026.1207.0 sign-in block exactly once, whatever the minifier called the identifiers", () => {
    const { count, text } = applyToText(LOCAL_LOGIN_2026_1207_0, loginPatch);
    expect(count).toBe(1);
    expect(text).toBe(LOCAL_LOGIN_2026_1207_0.replace('if(f!=="api"', 'if(arguments[0]!==!0&&f!=="api"'));
    const renamed = LOCAL_LOGIN_2026_1207_0.replaceAll("f!==", "$k!==").replaceAll("ge.", "Ww.").replaceAll("F.", "Uu.").replaceAll("T.grantId", "$g.grantId").replaceAll("const T=", "const $g=").replaceAll("v&&", "Dd&&").replaceAll("provider:v", "provider:Dd");
    expect(applyToText(renamed, loginPatch).count).toBe(1);
  });

  it("does not match again once applied", () => {
    const once = applyToText(LOCAL_LOGIN_2026_1207_0, loginPatch).text;
    expect(applyToText(once, loginPatch).count).toBe(0);
  });

  it("skips the sign-in only on an explicit `true` — proven by running the patched code", async () => {
    const after = applyToText(LOCAL_LOGIN_2026_1207_0, loginPatch).text;
    const blocked = await runLocalLogin(LOCAL_LOGIN_2026_1207_0);
    expect(blocked).toEqual({ connects: 1, outcome: "threw: Sign-in ended before the account was connected. Start sign-in again.", bound: null });
    expect(await runLocalLogin(after)).toEqual(blocked);
    expect(await runLocalLogin(after, { arg: { type: "click" } })).toEqual(blocked);
    expect(await runLocalLogin(after, { arg: true })).toEqual({ connects: 0, outcome: "hired", bound: null });
    // A sign-in that works still binds the subscription it connected.
    expect(await runLocalLogin(after, { signIn: "works" })).toEqual({ connects: 1, outcome: "hired", bound: "grant-1" });
    // An API key never signs in, skip or not.
    expect(await runLocalLogin(after, { mode: "api" })).toEqual({ connects: 0, outcome: "hired", bound: null });
  });
});

/** Runs the (patched or unpatched) environment gate inside a plain async function, as the hire handler holds it. */
async function runEnvGate(code, { envResult, arg } = {}) {
  const calls = { probes: 0, errors: [] };
  const blocks = (result) => result.status === "fail" || result.authMissing === true;
  const fn = new Function(
    "$a", "Ro", "t", "k", "_", "Ee", "oe", "Nt", "xn", "na", "to", "an", "u", "S", "w", "L", "ve",
    `return async function Qr(){${code}return "hired"}`,
  )(
    true, () => false, "claude_local", "auto", null, undefined, null, { current: false }, false, blocks,
    async () => { calls.probes += 1; return envResult; }, {}, () => true, undefined, undefined, (message) => calls.errors.push(message), false,
  );
  const outcome = arg === undefined ? await fn() : await fn(arg);
  return { ...calls, outcome };
}

describe("onboarding-skip-harness-gate", () => {
  it("is declared with the safety fields every patch needs", () => declaredSafely(gatePatch));

  it("matches the 2026.1207.0 gate exactly once, whatever the minifier called the identifiers", () => {
    const { count, text } = applyToText(ENV_GATE_2026_1207_0, gatePatch);
    expect(count).toBe(1);
    // Only the condition changes; upstream's probe and its messages are kept.
    expect(text).toBe(ENV_GATE_2026_1207_0.replace("if($a){", "if($a&&arguments[0]!==!0){"));
    const renamed = ENV_GATE_2026_1207_0.replaceAll("$a", "Ff").replaceAll("const T=", "const Tt=").replaceAll("(T)", "(Tt)").replaceAll("!T||", "!Tt||").replaceAll("T.", "Tt.").replaceAll("na(", "N$(").replaceAll("L(Oe", "Ll(Oe").replaceAll("u())", "Uu())");
    expect(applyToText(renamed, gatePatch).count).toBe(1);
  });

  it("does not match again once applied", () => {
    const once = applyToText(ENV_GATE_2026_1207_0, gatePatch).text;
    expect(applyToText(once, gatePatch).count).toBe(0);
  });

  it("still blocks a failed probe, and skips the probe only on an explicit `true` — proven by running the patched code", async () => {
    const after = applyToText(ENV_GATE_2026_1207_0, gatePatch).text;
    const fail = { status: "fail", checks: [] };
    const before = await runEnvGate(ENV_GATE_2026_1207_0, { envResult: fail });
    expect(before).toEqual({ probes: 1, errors: ["The environment test failed. Fix the reported checks before you hire this agent."], outcome: undefined });
    expect(await runEnvGate(after, { envResult: fail })).toEqual(before);
    expect(await runEnvGate(after, { envResult: fail, arg: { type: "click" } })).toEqual(before);
    expect(await runEnvGate(after, { envResult: { status: "warn", authMissing: true, checks: [] } })).toEqual({ probes: 1, errors: ["No working authentication was found. Fix the reported checks before you hire this agent."], outcome: undefined });
    expect(await runEnvGate(after, { envResult: fail, arg: true })).toEqual({ probes: 0, errors: [], outcome: "hired" });
    expect(await runEnvGate(after, { envResult: { status: "pass", checks: [] } })).toEqual({ probes: 1, errors: [], outcome: "hired" });
  });
});

/**
 * Evaluates the (patched or unpatched) error+footer children with the wizard's render scope stubbed.
 * `footer` is what the Connect step's footer offers (`Yt`, from resolveOnboardingConnectCta).
 */
function renderErrorAndFooter(code, { step, error, loading = false, footer = { label: "Connect", icon: "arrow", disabled: false } }) {
  const r = { jsx: (type, props) => ({ type, props }) };
  const primaryCalls = [];
  const fn = new Function(
    "r", "oo", "Gr", "Ms", "Ja", "Qt", "m", "Li", "rl", "He", "Br", "Bi", "l", "Yt", "re", "tt", "M", "Pe", "H", "ao", "s", "Hn", "n", "$r", "kt", "Q", "Jt", "no",
    `return [${code}]`,
  );
  const children = fn(
    r, error, true, "FooterNav", false, false, "idle", () => {}, () => true, 3, () => {}, (n) => n - 1, step,
    footer, false, false, loading, { trim: () => "Co" }, { trim: () => "Ada" }, false,
    (fn) => fn, () => {}, "company-1", () => {}, () => {}, () => {}, (...args) => { primaryCalls.push(args); }, () => {},
  );
  return { children, primaryCalls };
}

/** The one stretch of text `after` adds to `before`, or null when `after` is not `before` with a single insertion. */
function insertion(before, after) {
  let start = 0;
  while (start < before.length && before[start] === after[start]) start += 1;
  let end = 0;
  while (end < before.length - start && before[before.length - 1 - end] === after[after.length - 1 - end]) end += 1;
  return start + end === before.length && after.length > before.length ? after.slice(start, after.length - end) : null;
}

/** Runs a resolveOnboardingConnectCta cut from the wizard (or the excerpt) on `state`. */
function connectCta(source, state) {
  return new Function(`return (${source})`)()(state);
}

// The footer states of the Connect step that matter here, and whether the skip belongs in them. The footer is
// passive whenever the subscription method is on, from the tile list on; a sign-in exists only once a tile is
// chosen: while it is prepared (loading), shows its Sign in, code box or Retry sign in (ready), or waits
// (waiting). On the tile list (idle), while a chosen tile collapses or the step goes back to the tiles (unwind*),
// the person has not chosen a harness to skip, and every state ahead of the passive branch has an action of its own.
const CTA_STATES = {
  passive: { skip: true, state: { passiveSubscriptionFooter: true, connectPhase: "ready" } },
  passiveWhileLoading: { skip: true, state: { passiveSubscriptionFooter: true, connectPhase: "loading" } },
  passiveWhileWaiting: { skip: true, state: { passiveSubscriptionFooter: true, connectPhase: "waiting" } },
  tileList: { skip: false, state: { passiveSubscriptionFooter: true, connectPhase: "idle" } },
  tileCollapsing: { skip: false, state: { passiveSubscriptionFooter: true, connectPhase: "collapsing" } },
  backToTiles: { skip: false, state: { passiveSubscriptionFooter: true, connectPhase: "unwindRow" } },
  setupError: { skip: false, state: { setupError: true, passiveSubscriptionFooter: true, connectPhase: "ready" } },
  retryLogin: { skip: false, state: { retryLogin: true, connectPhase: "ready" } },
  connecting: { skip: false, state: { passiveSubscriptionFooter: true, connectPhase: "connecting" } },
  apiKey: { skip: false, state: { connectPhase: "ready", connectDisabled: false } },
  notReady: { skip: false, state: { connectPhase: "loading" } },
};

describe("onboarding-skip-harness-signin", () => {
  it("is declared with the safety fields every patch needs", () => declaredSafely(signInPatch));

  it("matches the 2026.1207.0 footer function exactly once, whatever the minifier called its argument", () => {
    const { count, text } = applyToText(CONNECT_CTA_2026_1207_0, signInPatch);
    expect(count).toBe(1);
    expect(text).toContain('a.passiveSubscriptionFooter?{label:"Next",icon:"arrow",disabled:!0,kyoubeSkipHarness:a.connectPhase==="loading"||a.connectPhase==="ready"||a.connectPhase==="waiting"}');
    expect(applyToText(CONNECT_CTA_2026_1207_0.replaceAll("a.", "Ze.").replace("function ic(a)", "function $q(Ze)"), signInPatch).count).toBe(1);
  });

  it("does not match again once applied, and only inserts the mark", () => {
    const once = applyToText(CONNECT_CTA_2026_1207_0, signInPatch).text;
    expect(applyToText(once, signInPatch).count).toBe(0);
    expect(insertion(CONNECT_CTA_2026_1207_0, once)).toBe(',kyoubeSkipHarness:a.connectPhase==="loading"||a.connectPhase==="ready"||a.connectPhase==="waiting"');
  });

  it("marks the passive footer while a chosen subscription's sign-in exists, and nothing else — the unpatched function marks nothing (the hole) — proven by running both", () => {
    const after = applyToText(CONNECT_CTA_2026_1207_0, signInPatch).text;
    for (const [name, { skip, state }] of Object.entries(CTA_STATES)) {
      const before = connectCta(CONNECT_CTA_2026_1207_0, state);
      expect(before.kyoubeSkipHarness, name).toBeUndefined();
      const patched = connectCta(after, state);
      // The footer the person sees is unchanged in every state.
      expect({ label: patched.label, icon: patched.icon, disabled: patched.disabled }, name).toEqual(before);
      expect(!!patched.kyoubeSkipHarness, name).toBe(skip);
    }
  });
});

describe("onboarding-skip-harness-button", () => {
  it("is declared with the safety fields every patch needs", () => declaredSafely(buttonPatch));

  it("matches the 2026.1207.0 error line and footer exactly once, whatever the minifier called the identifiers", () => {
    const { count, text } = applyToText(ERROR_AND_FOOTER_2026_1207_0, buttonPatch);
    expect(count).toBe(1);
    expect(text).toContain('l===4&&(oo||Yt.kyoubeSkipHarness)&&(0,r.jsx)("div",{className:"mt-2"');
    expect(text).toContain("disabled:M,onClick:()=>Jt(!0)");
    // The footer call is re-emitted untouched.
    expect(text).toContain(ERROR_AND_FOOTER_2026_1207_0.slice(ERROR_AND_FOOTER_2026_1207_0.indexOf("(Gr||")));
    const renamed = ERROR_AND_FOOTER_2026_1207_0.replaceAll("oo", "$e").replaceAll("(0,r.jsx)", "(0,Kt.jsx)").replaceAll("Jt()", "Qq()").replaceAll("l===", "St===").replaceAll("currentStep:l", "currentStep:St").replaceAll("Bi(l)", "Bi(St)").replaceAll("||M", "||$b").replaceAll(":M,", ":$b,").replaceAll("Yt.", "Zq.");
    expect(applyToText(renamed, buttonPatch).count).toBe(1);
    expect(applyToText(renamed, buttonPatch).text).toContain("St===4&&($e||Zq.kyoubeSkipHarness)&&");
  });

  it("does not match again once applied", () => {
    const once = applyToText(ERROR_AND_FOOTER_2026_1207_0, buttonPatch).text;
    expect(applyToText(once, buttonPatch).count).toBe(0);
  });

  it("renders the skip control only on step 4 under an error, and it calls the primary action with `true` — proven by running the patched code", () => {
    const after = applyToText(ERROR_AND_FOOTER_2026_1207_0, buttonPatch).text;
    const message = "No working authentication was found. Fix the reported checks before you hire this agent.";
    const before = renderErrorAndFooter(ERROR_AND_FOOTER_2026_1207_0, { step: 4, error: message });
    expect(before.children).toHaveLength(2);
    expect(before.children[1].type).toBe("FooterNav");

    const shown = renderErrorAndFooter(after, { step: 4, error: message });
    expect(shown.children).toHaveLength(3);
    expect(shown.children[0].props.children.props.children).toBe(message);
    const button = shown.children[1].props.children;
    expect(button.type).toBe("button");
    expect(button.props.type).toBe("button");
    expect(button.props.children).toBe(SKIP_HARNESS_LABEL);
    expect(button.props.disabled).toBe(false);
    button.props.onClick();
    expect(shown.primaryCalls).toEqual([[true]]);
    expect(shown.children[2].type).toBe("FooterNav");
    expect(shown.children[2].props.primaryLabel).toBe("Connect");
    // The footer's own Connect button still calls the primary action with nothing.
    shown.children[2].props.onPrimary();
    expect(shown.primaryCalls).toEqual([[true], []]);

    // Any other step, or no error: the slot is falsy, so React renders nothing there.
    expect(renderErrorAndFooter(after, { step: 3, error: message }).children[1]).toBeFalsy();
    expect(renderErrorAndFooter(after, { step: 5, error: message }).children[1]).toBeFalsy();
    expect(renderErrorAndFooter(after, { step: 4, error: null }).children[0]).toBeFalsy();
    expect(renderErrorAndFooter(after, { step: 4, error: null }).children[1]).toBeFalsy();
    // While a hire is in flight the control is disabled.
    expect(renderErrorAndFooter(after, { step: 4, error: message, loading: true }).children[1].props.children.props.disabled).toBe(true);
  });

  it("also renders the skip control on step 4 while a subscription sign-in drives the step, with no error — the unpatched footer shows none there (the hole)", () => {
    const after = applyToText(ERROR_AND_FOOTER_2026_1207_0, buttonPatch).text;
    const signIn = { label: "Next", icon: "arrow", disabled: true, kyoubeSkipHarness: true };
    // Unpatched: with no error the wizard draws no skip, whatever the sign-in is doing.
    const hole = renderErrorAndFooter(ERROR_AND_FOOTER_2026_1207_0, { step: 4, error: null, footer: signIn });
    expect(hole.children).toHaveLength(2);
    expect(hole.children[0]).toBeFalsy();
    expect(hole.children[1].type).toBe("FooterNav");

    const shown = renderErrorAndFooter(after, { step: 4, error: null, footer: signIn });
    expect(shown.children).toHaveLength(3);
    expect(shown.children[0]).toBeFalsy();
    const button = shown.children[1].props.children;
    expect(button.type).toBe("button");
    expect(button.props.children).toBe(SKIP_HARNESS_LABEL);
    expect(button.props.disabled).toBe(false);
    button.props.onClick();
    expect(shown.primaryCalls).toEqual([[true]]);
    expect(shown.children[2].props.primaryLabel).toBe("Next");
    expect(shown.children[2].props.primaryDisabled).toBe(true);
    // The same sign-in with an error line: one control, under the error.
    const failed = renderErrorAndFooter(after, { step: 4, error: "Sign-in failed.", footer: signIn });
    expect(failed.children[1].props.children.props.children).toBe(SKIP_HARNESS_LABEL);
    // Not on another step, not for a footer that offers its own action, and disabled while a hire is in flight.
    expect(renderErrorAndFooter(after, { step: 3, error: null, footer: signIn }).children[1]).toBeFalsy();
    expect(renderErrorAndFooter(after, { step: 4, error: null, footer: { label: "Connect", icon: "arrow", disabled: false } }).children[1]).toBeFalsy();
    expect(renderErrorAndFooter(after, { step: 4, error: null, footer: { label: "Next", icon: "arrow", disabled: true } }).children[1]).toBeFalsy();
    expect(renderErrorAndFooter(after, { step: 4, error: null, footer: signIn, loading: true }).children[1].props.children.props.disabled).toBe(true);
  });

  it("only inserts the control: the error line and the footer call stay as they were", () => {
    const after = applyToText(ERROR_AND_FOOTER_2026_1207_0, buttonPatch).text;
    const added = insertion(ERROR_AND_FOOTER_2026_1207_0, after);
    expect(added).toMatch(/^l===4&&\(oo\|\|Yt\.kyoubeSkipHarness\)&&\(0,r\.jsx\)\("div",\{className:"mt-2",children:\(0,r\.jsx\)\("button",/);
    expect(added).toContain(JSON.stringify(SKIP_HARNESS_LABEL));
  });
});

/**
 * A function of the 2026.1207.0 wizard as the bundle declares it, found by the name esbuild's
 * keepNames gives it (`s(<id>,"<name>")` right after the declaration).
 */
function wizardFunction(text, name) {
  const naming = new RegExp(`[\\w$]+\\(([\\w$]+),"${name}"\\)`).exec(text);
  const id = naming[1];
  let start = text.lastIndexOf(`function ${id}(`, naming.index);
  if (text.slice(start - "async ".length, start) === "async ") start -= "async ".length;
  return { id, source: text.slice(start, naming.index) };
}

/** Evaluates a function cut from the wizard, with every name it reads from the component taken from `scope` (a name missing there throws). */
function inWizardScope(source, scope) {
  return new Function("scope", `with (scope) { return (${source}); }`)(new Proxy(scope, { has: (target, key) => key in target }));
}

/** The wizard's state for a subscription hire of a Claude agent whose sign-in fails, and records of what the hire did. */
function hireScope(calls, { signIn = true, envResult = { status: "fail", checks: [] } } = {}) {
  return {
    s: (fn) => fn, n: "company-1", xe: true, _: null, _a: true, Ot: { current: new Map() }, v: "anthropic", Tt: { current: null },
    xa: "selection", bn: true, Je: { current: null }, et: { current: 0 }, t: "claude_local", k: "auto", Nr: { current: 0 },
    at: { current: null }, de: () => true, ka: { current: 1 }, Rr: 1, yn: { current: false }, G: (busy) => calls.busy.push(busy),
    L: (message) => message && calls.errors.push(message), f: "subscription", V: undefined, Ae: "", kn: signIn, W: () => undefined,
    te: undefined, F: { storedLogin: { data: null } },
    ge: { connect: async () => { calls.connects += 1; throw new Error("Sign-in ended before the account was connected. Start sign-in again."); } },
    Me: { current: null }, Ki: async () => {},
    $: { getClaudeOAuthTokenStatus: async () => null, list: async () => [], hire: async (_companyId, body) => { calls.hires.push(body.adapterType); return { agent: { id: "agent-1" } }; } },
    Y: (type) => type, ct: () => ({}), lc: () => false, ma: () => {}, $a: true, Ro: () => false, Ee: undefined, oe: null,
    Nt: { current: false }, na: (result) => result.status === "fail", to: async () => { calls.probes += 1; return envResult; }, ve: false,
    se: "general", H: "Ada", Cn: {}, Nn: { current: Promise.resolve() }, q: null, j: null, ze: {}, Hr: () => ({}), wr: () => {},
    b: { invalidateQueries: () => {}, setQueryData: () => {} },
    N: { agents: { list: () => [], detail: () => [] }, approvals: { list: () => [] }, adapters: { availability: () => [] } },
    Q: (step) => calls.steps.push(step), mn: () => {}, lt: false, Re: { current: null }, In: () => {}, J: () => {}, Le: () => {},
  };
}

describe("onboarding-skip-harness-* on the 2026.1207.0 wizard", () => {
  const ids = PATCHES.map((entry) => entry.id).filter((id) => id.startsWith("onboarding-skip-harness-"));
  const patchWizard = () => ids.reduce((text, id) => {
    const result = applyToText(text, patch(id));
    expect(result.count, id).toBe(1);
    return result.text;
  }, WIZARD_2026_1207_0);

  it("holds every excerpt above verbatim, once", () => {
    for (const excerpt of [CONNECT_PRIMARY_2026_1207_0, LOCAL_LOGIN_2026_1207_0, ENV_GATE_2026_1207_0, CONNECT_CTA_2026_1207_0, ERROR_AND_FOOTER_2026_1207_0]) {
      expect(WIZARD_2026_1207_0.split(excerpt)).toHaveLength(2);
    }
  });

  it("takes each of the five patches exactly once, in order, and the patched chunk still parses", async () => {
    expect(ids).toEqual(["onboarding-skip-harness-primary", "onboarding-skip-harness-login", "onboarding-skip-harness-gate", "onboarding-skip-harness-signin", "onboarding-skip-harness-button"]);
    const patched = patchWizard();
    for (const id of ids) expect(applyToText(patched, patch(id)).count, id).toBe(0);
    const dir = await mkdtemp(path.join(tmpdir(), "core-patches-wizard-"));
    try {
      const file = path.join(dir, "wizard.mjs");
      await writeFile(file, patched);
      await expect(promisify(execFile)(process.execPath, ["--check", file])).resolves.toBeDefined();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("the skip control calls the Connect step's primary action, which hands `true` to the hire handler — proven by running the patched wizard's own functions", () => {
    const patched = patchWizard();
    const primary = wizardFunction(patched, "handleConnectStepPrimary");
    const hire = wizardFunction(patched, "handleGiveHeartbeat");
    expect(patched).toContain(`onClick:()=>${primary.id}(!0),children:${JSON.stringify(SKIP_HARNESS_LABEL)}`);
    // Mid sign-in, with the authorization link ready: the skip still goes to the hire.
    const handed = [];
    const noop = () => {};
    const state = {
      We: false, Et: noop, Rt: noop, L: noop, Pr: false, fn: null, qe: noop, v: "anthropic", t: "claude_local", n: "company-1", m: "ready",
      In: noop, _r: noop, xr: noop, Re: { current: null }, Kn: noop, J: noop, St: null, ye: true, eo: () => handed.push("opened the sign-in link"),
      Wt: { runPrimary: () => false }, Fn: null, Kr: false, f: "subscription", Xi: noop, V: undefined, ga: noop, [hire.id]: (...args) => handed.push(args),
    };
    inWizardScope(primary.source, state)(true);
    expect(handed).toEqual([[true]]);
    inWizardScope(primary.source, state)();
    expect(handed).toEqual([[true], "opened the sign-in link"]);
    // While the subscription sign-in is not ready the core's action does nothing; the skip still hires.
    const pending = { ...state, Pr: true };
    inWizardScope(primary.source, pending)();
    expect(handed).toEqual([[true], "opened the sign-in link"]);
    inWizardScope(primary.source, pending)(true);
    expect(handed).toEqual([[true], "opened the sign-in link", [true]]);
  });

  it("while a subscription sign-in drives the Connect step, the wizard's own footer function marks it and the skip control reads that mark", () => {
    const patched = patchWizard();
    const cta = wizardFunction(patched, "resolveOnboardingConnectCta");
    const footerOf = (source, state) => connectCta(source, state);
    // The unpatched wizard leaves the sign-in states unmarked, and the skip control is drawn only under an error.
    expect(footerOf(wizardFunction(WIZARD_2026_1207_0, "resolveOnboardingConnectCta").source, CTA_STATES.passive.state).kyoubeSkipHarness).toBeUndefined();
    expect(WIZARD_2026_1207_0).not.toContain(SKIP_HARNESS_LABEL);
    expect(footerOf(cta.source, CTA_STATES.passive.state)).toEqual({ label: "Next", icon: "arrow", disabled: true, kyoubeSkipHarness: true });
    expect(footerOf(cta.source, CTA_STATES.tileList.state).kyoubeSkipHarness).toBe(false);
    expect(footerOf(cta.source, CTA_STATES.connecting.state).kyoubeSkipHarness).toBeUndefined();
    // The footer state the skip control reads is the one the wizard computes with that function.
    const footerVar = /,([\w$]+)=([\w$]+)\(\{passiveSubscriptionFooter:/.exec(patched);
    expect(footerVar[2]).toBe(cta.id);
    expect(patched).toContain(`l===4&&(oo||${footerVar[1]}.kyoubeSkipHarness)&&`);
  });

  it("the hire handler hires without the sign-in and the environment test only on `true` — proven by running the patched wizard's own handler", async () => {
    const hireOf = (text) => wizardFunction(text, "handleGiveHeartbeat").source;
    const run = async (source, arg, options) => {
      const calls = { connects: 0, probes: 0, hires: [], steps: [], errors: [], busy: [] };
      const handler = inWizardScope(source, hireScope(calls, options));
      await (arg === undefined ? handler() : handler(arg));
      return calls;
    };
    const patched = hireOf(patchWizard());
    const unpatched = hireOf(WIZARD_2026_1207_0);
    const failedSignIn = { connects: 1, probes: 0, hires: [], steps: [], errors: ["Sign-in ended before the account was connected. Start sign-in again."], busy: [true, false] };
    const hired = { connects: 0, probes: 0, hires: ["claude_local"], steps: [5], errors: [], busy: [true, false] };
    // Where the server offers the sign-in, a failed one stops the hire, unless skipped.
    expect(await run(unpatched)).toEqual(failedSignIn);
    expect(await run(unpatched, true)).toEqual(failedSignIn);
    expect(await run(patched)).toEqual(failedSignIn);
    expect(await run(patched, { type: "click" })).toEqual(failedSignIn);
    expect(await run(patched, true)).toEqual(hired);
    // Where it does not (an authenticated instance exposed publicly), the environment test stops it, unless skipped.
    const failedTest = { connects: 0, probes: 1, hires: [], steps: [], errors: ["The environment test failed. Fix the reported checks before you hire this agent."], busy: [true, false] };
    expect(await run(unpatched, true, { signIn: false })).toEqual(failedTest);
    expect(await run(patched, undefined, { signIn: false })).toEqual(failedTest);
    expect(await run(patched, true, { signIn: false })).toEqual(hired);
    // A passing test hires as before.
    expect(await run(patched, undefined, { signIn: false, envResult: { status: "pass", checks: [] } })).toEqual({ ...hired, probes: 1 });
  });
});

/**
 * Writes every file the declared patches target: excerpts (2026.916.1 and later, named by core)
 * holding each targeted region once, and verbatim files where a test has one.
 */
async function writeFullCore(root) {
  await mkdir(path.join(root, "ui", "dist", "assets"), { recursive: true });
  await mkdir(path.join(root, "server", "dist", "services"), { recursive: true });
  await writeFile(path.join(root, "ui/dist/assets/index-5zyW-AFc.js"), FULL_BUNDLE_2026_916_1);
  await writeFile(path.join(root, "ui/dist/assets", WIZARD_2026_1207_0_CHUNK), WIZARD_2026_1207_0);
  await writeFile(path.join(root, "server/dist/services/issue-thread-interactions.js"), INTERACTION_CREATE_2026_1012_0);
  await writeFile(path.join(root, "server/dist/services/authorization.js"), AUTHZ_BOARD_2026_1117_0);
  await writeFile(path.join(root, "server/dist/app.js"), APP_API_2026_1117_0);
  // The role defaults and the invitation grants the operator-*-no-agent-setup patches change, verbatim
  // (tests/operator-setup.spec.mjs); the defaults fixture is the one company-delete.spec.mjs records.
  await writeFile(path.join(root, "server/dist/services/company-member-roles.js"), await readFile(path.join(HERE, "fixtures", "company-delete-member-roles-2026.1117.0.js"), "utf8"));
  await writeFile(path.join(root, "server/dist/services/invite-grants.js"), await readFile(path.join(HERE, "fixtures", "operator-invite-grants-2026.1117.0.js"), "utf8"));
  // The member update operator-role-change-grants changes, verbatim (tests/operator-setup.spec.mjs).
  await writeFile(path.join(root, "server/dist/services/access.js"), await readFile(path.join(HERE, "fixtures", "operator-update-member-2026.1117.0.js"), "utf8"));
  // The start-up backfill's first lines operator-setup-cleanup changes, verbatim (tests/operator-setup.spec.mjs).
  await writeFile(path.join(root, "server/dist/services/principal-access-compatibility.js"), await readFile(path.join(HERE, "fixtures", "operator-cleanup-backfill-2026.1117.0.js"), "utf8"));
  // The hire and join approvals (with the agent's grants at join) and the plugin host's decision the approval patches
  // change, verbatim (tests/operator-approvals.spec.mjs); routes/access.js begins with the invitation's creation
  // agent-invite-needs-agents-create changes, verbatim (tests/operator-invites.spec.mjs), in the file's order.
  await mkdir(path.join(root, "server", "dist", "routes"), { recursive: true });
  await writeFile(path.join(root, "server/dist/routes/approvals.js"), await readFile(path.join(HERE, "fixtures", "operator-approvals-routes-2026.1117.0.js"), "utf8"));
  await writeFile(
    path.join(root, "server/dist/routes/access.js"),
    (await readFile(path.join(HERE, "fixtures", "operator-invite-create-2026.1117.0.js"), "utf8")) +
      (await readFile(path.join(HERE, "fixtures", "operator-agent-join-approve-2026.1117.0.js"), "utf8")),
  );
  await writeFile(path.join(root, "server/dist/services/plugin-host-services.js"), await readFile(path.join(HERE, "fixtures", "operator-plugin-approvals-2026.1117.0.js"), "utf8"));
  await mkdir(path.join(root, "server", "dist", "realtime"), { recursive: true });
  await writeFile(path.join(root, "server/dist/realtime/live-events-ws.js"), LIVE_WS_SEND_2026_1207_0);
  await mkdir(path.join(root, "server", "dist", "auth"), { recursive: true });
  await writeFile(path.join(root, "server/dist/auth/better-auth.js"), BETTER_AUTH_2026_1207_0);
  await mkdir(path.join(root, "server", "dist", "routes"), { recursive: true });
  await writeFile(path.join(root, "server/dist/routes/issues.js"), CHAT_OPEN_2026_1005_0 + CHAT_MESSAGE_2026_1005_0 + SEARCH_ROUTES_2026_1117_0 + CREATE_ROUTE_2026_1117_0 + CHILD_ROUTE_2026_1117_0 + PLAN_ROUTE_2026_1117_0);
  // The Inbox routes visibility-attention-filter changes, verbatim (tests/visibility-attention.spec.mjs).
  await writeFile(path.join(root, "server/dist/routes/attention.js"), await readFile(path.join(HERE, "fixtures", "visibility-attention-routes-2026.1207.0.js"), "utf8"));
  // The company routes visibility-import-check changes, verbatim (tests/visibility-import.spec.mjs).
  await writeFile(path.join(root, "server/dist/routes/companies.js"), await readFile(path.join(HERE, "fixtures", "visibility-import-routes-2026.1117.0.js"), "utf8"));
  // The import service importBundle the import-agent-update-hook and import-skill-changes-need-skills-create entries
  // change, verbatim (tests/operator-import.spec.mjs).
  await mkdir(path.join(root, "server", "dist", "services"), { recursive: true });
  await writeFile(path.join(root, "server/dist/services/company-portability.js"), await readFile(path.join(HERE, "fixtures", "operator-import-portability-2026.1117.0.js"), "utf8"));
  // The plugin tool route tool-execute-agents-only changes, verbatim (tests/tool-execute.spec.mjs).
  await writeFile(path.join(root, "server/dist/routes/plugins.js"), await readFile(path.join(HERE, "fixtures", "tool-execute-route-2026.1117.0.js"), "utf8"));
  // The agents' MCP gateway call mcp-tool-result-structured-content changes, then the tool gateway session
  // route tool-session-agents-only changes, both verbatim (tests/tool-result.spec.mjs, tests/tool-session.spec.mjs).
  await writeFile(path.join(root, "server/dist/routes/tool-gateway.js"),
    await readFile(path.join(HERE, "fixtures", "tool-result-call-2026.1207.0.js"), "utf8") + (await readFile(path.join(HERE, "fixtures", "tool-session-route-2026.1117.0.js"), "utf8")));
  // The skills mutation check skill-changes-need-skills-create changes, verbatim (tests/operator-skills.spec.mjs).
  await writeFile(path.join(root, "server/dist/routes/company-skills.js"), await readFile(path.join(HERE, "fixtures", "operator-skills-route-2026.1117.0.js"), "utf8"));
  // The connected apps' skill review mcp-skill-review-needs-skills-create changes, verbatim (tests/operator-skills.spec.mjs).
  await writeFile(path.join(root, "server/dist/routes/mcp-skills.js"), await readFile(path.join(HERE, "fixtures", "operator-mcp-skills-routes-2026.1207.0.js"), "utf8"));
  // The onboarding seed route onboarding-seed-agent-setup changes, verbatim (tests/operator-onboarding.spec.mjs).
  await writeFile(path.join(root, "server/dist/routes/onboarding-seed.js"), await readFile(path.join(HERE, "fixtures", "operator-onboarding-route-2026.1117.0.js"), "utf8"));
  // The agent key route agent-key-admins-only changes, verbatim (tests/agent-key.spec.mjs).
  await writeFile(path.join(root, "server/dist/routes/agents.js"), await readFile(path.join(HERE, "fixtures", "agent-key-route-2026.1207.0.js"), "utf8"));
  // The agent connection and the CLI sign-in agent-key-connect-admins-only changes, verbatim (tests/agent-key-connect.spec.mjs).
  await writeFile(path.join(root, "server/dist/services/headless-identity.js"), await readFile(path.join(HERE, "fixtures", "agent-key-connect-headless-2026.1207.0.js"), "utf8"));
  await writeFile(path.join(root, "server/dist/services/board-auth.js"), await readFile(path.join(HERE, "fixtures", "agent-key-connect-cli-2026.1207.0.js"), "utf8"));
  // The core's look at the machine as it starts, which runner-start-probe-waits changes, whole (tests/runner-start-probe.spec.mjs).
  await mkdir(path.join(root, "server/dist/lib"), { recursive: true });
  await writeFile(path.join(root, "server/dist/lib/agent-runner-platform.js"), await readFile(path.join(HERE, "fixtures", "agent-runner-platform-2026.1207.0.js"), "utf8"));
  // The runner choice new-agents-default-to-cli-adapters changes, verbatim (tests/cli-adapter-default.spec.mjs).
  await writeFile(path.join(root, "server/dist/services/agent-runner-selection.js"), await readFile(path.join(HERE, "fixtures", "agent-runner-selection-2026.1207.0.js"), "utf8"));
  await mkdir(path.join(root, "packages", "adapters", "hermes", "src", "server"), { recursive: true });
  await writeFile(path.join(root, "packages/adapters/hermes/src/server/execute.ts"), HERMES_QUIET_2026_916_1);
  // The Claude sign-in files the setup-token-* patches change, verbatim (tests/setup-token.spec.mjs).
  await mkdir(path.join(root, "packages", "adapters", "claude-local", "src", "server"), { recursive: true });
  for (const [name, target] of [
    ["setup-token-parse-2026.1207.0.ts", "packages/adapters/claude-local/src/server/setup-token-parse.ts"],
    ["setup-token-runner-2026.1207.0.ts", "packages/adapters/claude-local/src/server/setup-token-runner.ts"],
    ["local-ai-browser-login-2026.1207.0.js", "server/dist/services/local-ai-browser-login.js"],
  ]) {
    await writeFile(path.join(root, target), await readFile(path.join(HERE, "fixtures", name), "utf8"));
  }
  // The public MCP files the mcp-* patches change, verbatim (tests/mcp-endpoint.spec.mjs). Its
  // app.js is the whole 2026.1207.0 file, which also holds the visibility gate's anchor, so it
  // replaces the visibility excerpt written above.
  await cp(path.join(HERE, "fixtures", "mcp-2026.1207.0"), root, { recursive: true });
  // The New task dialog's upload helper (new-task-files-message), a byte-exact slice of the 2026.1117.0
  // main bundle (provenance in tests/task-files.spec.mjs), under that bundle's name.
  await writeFile(path.join(root, "ui/dist/assets/index-Pg4ABd_i.js"), await readFile(path.join(HERE, "fixtures", "new-task-dialog-2026.1117.0.js"), "utf8"));
  // The feedback service and upload client the feedback-share-off-* patches change, verbatim, and the
  // three vote button components, byte-exact slices of the issue page's chunk, under that chunk's
  // name (tests/feedback-share.spec.mjs).
  for (const [name, target] of [
    ["feedback-2026.1117.0.js", "server/dist/services/feedback.js"],
    ["feedback-share-client-2026.1117.0.js", "server/dist/services/feedback-share-client.js"],
  ]) {
    await writeFile(path.join(root, target), await readFile(path.join(HERE, "fixtures", name), "utf8"));
  }
  const buttons = await Promise.all(["bubble", "thread", "document"].map((part) => readFile(path.join(HERE, "fixtures", `feedback-buttons-${part}-2026.1117.0.js`), "utf8")));
  await writeFile(path.join(root, "ui/dist/assets/issue-detail-CUoL7H--.js"), buttons.join("\n"));
}

const licenseImportPatch = patch("license-seat-limit-import");
const licenseHookPatch = patch("license-seat-limit-hook");
const ENFORCE_BUILT = path.join(HERE, "..", "..", "..", "packages", "license", "dist", "enforce.mjs");

/** A standing patch: no upstream to wait for, so no upstream link and no upstreamFix. */
function declaredStanding(entry) {
  expect(entry).toBeDefined();
  expect(entry.standing).toMatch(/licensing/i);
  expect(entry.upstream).toBeUndefined();
  expect(entry.upstreamFix).toBeUndefined();
  expect(entry.expect).toBe(1);
  expect(entry.pattern.flags).toContain("g");
}

/**
 * Runs the patched hook as the core would, with the core's db, its user table
 * and Better Auth's APIError stood in for, and the module path pointed at the
 * real built enforce.mjs (or at `modulePath`).
 */
async function patchedHooks(count, modulePath = ENFORCE_BUILT) {
  const patched = applyToText(applyToText(BETTER_AUTH_2026_1207_0, licenseImportPatch).text, licenseHookPatch).text;
  // The authConfig's whole databaseHooks block: ours and the core's hooks, as the core's object holds them.
  const objectText = /\n( *)databaseHooks: (\{\n[\s\S]*?\n\1\}),\n\1emailAndPassword: \{/.exec(patched)?.[2];
  if (!objectText) throw new Error("no databaseHooks block in the patched module");
  const source = objectText.replace("/opt/kyoube/license/enforce.mjs", pathToFileURL(modulePath).href);
  const authUsers = { table: "user" };
  class FakeAPIError extends Error {
    constructor(status, body) { super(body.message); this.status = status; this.body = body; }
  }
  const db = { $count: async (table) => { if (table !== authUsers) throw new Error("counted the wrong table"); return count; } };
  // The core's own helper, from the same module.
  const legacyAccountIssuerForCreate = (account) => (typeof account.issuer === "string" && account.issuer.trim() ? account.issuer : account.providerId === "credential" ? "local:credential" : null);
  // vitest's runner rejects a dynamic import() inside `new Function`
  // (ERR_VM_DYNAMIC_IMPORT_CALLBACK_MISSING), so the hook object goes through a real module.
  const file = path.join(HERE, `.hook-under-test-${process.pid}-${Math.random().toString(36).slice(2)}.mjs`);
  await writeFile(file, `export default (db, authUsers, KyoubeLicenseAPIError, legacyAccountIssuerForCreate) => (${source});\n`);
  try {
    const { default: build } = await import(pathToFileURL(file).href);
    return build(db, authUsers, FakeAPIError, legacyAccountIssuerForCreate);
  } finally {
    await rm(file, { force: true });
  }
}

async function runPatchedHook(count, modulePath = ENFORCE_BUILT) {
  return (await patchedHooks(count, modulePath)).user.create.before();
}

describe("license-seat-limit-import", () => {
  it("is declared as a standing licensing patch", () => declaredStanding(licenseImportPatch));
  it("adds Better Auth's APIError once, right after the betterAuth import, and not again", () => {
    const { count, text } = applyToText(BETTER_AUTH_2026_1207_0, licenseImportPatch);
    expect(count).toBe(1);
    expect(text).toContain('import { betterAuth } from "better-auth";\nimport { APIError as KyoubeLicenseAPIError } from "better-auth/api";\n');
    expect(applyToText(text, licenseImportPatch).count).toBe(0);
  });
});

describe("license-seat-limit-hook", () => {
  it("is declared as a standing licensing patch", () => declaredStanding(licenseHookPatch));
  it("adds the user.create.before hook once, inside the core's own databaseHooks block, with the marker", () => {
    const { count, text } = applyToText(BETTER_AUTH_2026_1207_0, licenseHookPatch);
    expect(count).toBe(1);
    expect(text).toContain("        databaseHooks: {\n            user: { create: { before: async () => {");
    expect(text).toContain("kyoube-license-seat-limit");
    expect(text).toContain('import("/opt/kyoube/license/enforce.mjs")');
    expect(applyToText(text, licenseHookPatch).count).toBe(0);
  });
  // A second databaseHooks key in the object literal would replace the first: ours the core's
  // account hook, or the core's ours. The image build and kyoube doctor both refuse a second one.
  it("leaves the module one databaseHooks block, and the core's account hook in it", async () => {
    const { text } = applyToText(BETTER_AUTH_2026_1207_0, licenseHookPatch);
    expect(text.split("databaseHooks")).toHaveLength(2);
    expect(text.split("data: { ...account, issuer: legacyAccountIssuerForCreate(account) },")).toHaveLength(2);
    const hooks = await patchedHooks(4);
    expect(Object.keys(hooks)).toEqual(["user", "account"]);
    await expect(hooks.account.create.before({ providerId: "credential", accountId: "a" })).resolves.toEqual({ data: { providerId: "credential", accountId: "a", issuer: "local:credential" } });
  });
  it("does not match a databaseHooks block that is not the core's 2026.1207.0 one, such as one that already has a user hook", () => {
    const withUser = BETTER_AUTH_2026_1207_0.replace("        databaseHooks: {\n            account: {", "        databaseHooks: {\n            user: { create: { before: async () => {} } },\n            account: {");
    expect(withUser).not.toBe(BETTER_AUTH_2026_1207_0);
    expect(applyToText(withUser, licenseHookPatch).count).toBe(0);
  });
  // These run the real dist/enforce.mjs (`pnpm test` builds it first). Its folder,
  // /kyoubeai/kyoube, doesn't exist outside the container, so this is the free tier.
  it("lets an account in below the limit", async () => {
    await expect(runPatchedHook(4)).resolves.toBeUndefined();
  });
  it("refuses at the limit with 400 SEAT_LIMIT_REACHED and the spec's message", async () => {
    await expect(runPatchedHook(5)).rejects.toMatchObject({ status: "BAD_REQUEST", body: { code: "SEAT_LIMIT_REACHED", message: expect.stringContaining("(5 of 5)") } });
  });
  it("fails closed with 500 LICENSE_CHECK_FAILED when enforce.mjs can't be loaded", async () => {
    await expect(runPatchedHook(0, path.join(HERE, "no-such-enforce.mjs"))).rejects.toMatchObject({ status: "INTERNAL_SERVER_ERROR", body: { code: "LICENSE_CHECK_FAILED" } });
  });
});

describe("a standing patch that stops matching", () => {
  let root;
  beforeEach(async () => { root = await mkdtemp(path.join(tmpdir(), "core-patches-standing-")); });
  afterEach(async () => { await rm(root, { recursive: true, force: true }); });
  it("tells the build to redo it for this core, never to delete it", async () => {
    await mkdir(path.join(root, "server", "dist", "auth"), { recursive: true });
    await writeFile(path.join(root, "server/dist/auth/better-auth.js"), "export const moved = true;\n");
    const error = await applyPatches(root, [licenseHookPatch]).catch((caught) => caught);
    expect(error.message).toMatch(/"license-seat-limit-hook" matched 0 time\(s\)/);
    expect(error.message).toMatch(/standing KyoubeAI patch \(KyoubeAI licensing: the user limit\): redo it for this core; never delete it/);
    expect(error.message).not.toMatch(/delete the patch/);
  });
});

describe("an upstream-fix marker", () => {
  // A patch with a marker for the upstream fix, and one file per test case.
  const marked = {
    id: "marked",
    upstream: "https://github.com/paperclipai/paperclip/commit/0000000",
    files: ["server/dist/x.js"],
    pattern: /buggy\(\)/g,
    replacement: "fixed()",
    expect: 1,
    upstreamFix: /upstreamFixed\(\)/g,
  };
  let root;
  const write = async (text) => {
    await mkdir(path.join(root, "server", "dist"), { recursive: true });
    await writeFile(path.join(root, "server/dist/x.js"), text);
  };
  beforeEach(async () => { root = await mkdtemp(path.join(tmpdir(), "core-patches-marker-")); });
  afterEach(async () => { await rm(root, { recursive: true, force: true }); });

  it("skips the patch when the pattern matches nothing and the marker matches exactly once", async () => {
    await write("a(); upstreamFixed(); b();");
    const report = await applyPatches(root, [marked]);
    expect(report).toEqual([{ id: "marked", matched: 0, expect: 1, files: [], skipped: "already fixed upstream" }]);
    expect(await readFile(path.join(root, "server/dist/x.js"), "utf8")).toBe("a(); upstreamFixed(); b();");
  });

  it("fails when neither the pattern nor the marker matches", async () => {
    await write("a(); b();");
    await expect(applyPatches(root, [marked])).rejects.toThrow(/"marked" matched 0 time\(s\).*its upstream fix matched 0 time\(s\)/);
  });

  it("fails when the marker matches more than once", async () => {
    await write("upstreamFixed(); upstreamFixed();");
    await expect(applyPatches(root, [marked])).rejects.toThrow(/"marked" matched 0 time\(s\).*its upstream fix matched 2 time\(s\)/);
  });

  it("still applies the patch where the pattern matches, whatever the marker says", async () => {
    await write("buggy(); upstreamFixed();");
    const report = await applyPatches(root, [marked]);
    expect(report).toEqual([{ id: "marked", matched: 1, expect: 1, files: ["server/dist/x.js"] }]);
    expect(await readFile(path.join(root, "server/dist/x.js"), "utf8")).toBe("fixed(); upstreamFixed();");
  });

  it("a core that carries upstream PR #12016 builds: hermes-quiet-default is skipped and logged, the rest still apply", async () => {
    await writeFullCore(root);
    const fixed = HERMES_QUIET_2026_916_1.replace(/  const useQuiet = .*\n/, HERMES_QUIET_UPSTREAM_FIX);
    await writeFile(path.join(root, "packages/adapters/hermes/src/server/execute.ts"), fixed);
    const { stdout } = await promisify(execFile)(process.execPath, [APPLY, "--root", root, "--report", "--dry-run"]);
    expect(stdout).toContain("core-patches: hermes-quiet-default: already fixed upstream");
    const report = await applyPatches(root, PATCHES);
    expect(report.find((entry) => entry.id === hermesQuietPatch.id)).toMatchObject({ skipped: "already fixed upstream" });
    expect(report.filter((entry) => !entry.skipped).map((entry) => entry.matched)).toEqual(PATCHES.filter((entry) => entry !== hermesQuietPatch).map((entry) => entry.expect));
    expect(await readFile(path.join(root, "packages/adapters/hermes/src/server/execute.ts"), "utf8")).toBe(fixed);
  });
});

describe("applyPatches", () => {
  let root;
  beforeEach(async () => {
    root = await mkdtemp(path.join(tmpdir(), "core-patches-"));
    await mkdir(path.join(root, "ui", "dist", "assets"), { recursive: true });
  });
  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  it("expands a single-star glob in the basename", async () => {
    await writeFile(path.join(root, "ui/dist/assets/index-AAAA.js"), "");
    await writeFile(path.join(root, "ui/dist/assets/index-AAAA.js.map"), "");
    await writeFile(path.join(root, "ui/dist/assets/other-BBBB.js"), "");
    expect((await expandGlob(root, "ui/dist/assets/index-*.js")).map((f) => path.basename(f))).toEqual(["index-AAAA.js"]);
    expect((await expandGlob(root, "ui/dist/assets/*.js")).map((f) => path.basename(f))).toEqual(["index-AAAA.js", "other-BBBB.js"]);
    expect(await expandGlob(root, "nope/*.js")).toEqual([]);
  });

  it("rewrites the bundle in place and reports it", async () => {
    const file = path.join(root, "ui/dist/assets/index-5zyW-AFc.js");
    await writeFullCore(root);
    const report = await applyPatches(root, PATCHES);
    expect(report.map((entry) => entry.matched)).toEqual(PATCHES.map((entry) => entry.expect));
    for (const id of ["onboarding-skip-harness-primary", "onboarding-skip-harness-login", "onboarding-skip-harness-gate", "onboarding-skip-harness-signin", "onboarding-skip-harness-button"]) {
      expect(report.find((entry) => entry.id === id).files, id).toEqual([`ui/dist/assets/${WIZARD_2026_1207_0_CHUNK}`]);
    }
    expect(await readFile(file, "utf8")).toContain('.role!=="assistant")return[]');
    const wizard = await readFile(path.join(root, "ui/dist/assets", WIZARD_2026_1207_0_CHUNK), "utf8");
    expect(wizard).toContain("arguments[0]!==!0");
    expect(wizard).toContain(SKIP_HARNESS_LABEL);
    expect(await readFile(path.join(root, "packages/adapters/hermes/src/server/execute.ts"), "utf8")).toContain("cfgBoolean(config.quiet) ?? true");
    const auth = await readFile(path.join(root, "server/dist/auth/better-auth.js"), "utf8");
    expect(auth).toContain("KyoubeLicenseAPIError");
    expect(auth).toContain("kyoube-license-seat-limit");
  });

  it("finds the pi parser in a code-split chunk", async () => {
    await writeFullCore(root);
    await writeFile(path.join(root, "ui/dist/assets/index-5zyW-AFc.js"), FULL_BUNDLE_2026_916_1.replace(PI_HANDLER_2026_916_1, ""));
    await writeFile(path.join(root, "ui/dist/assets/AiConnectionCredentialStep-DHV6zd1f.js"), PI_HANDLER_2026_916_1);
    const report = await applyPatches(root, PATCHES);
    expect(report.find((entry) => entry.id === piPatch.id).files).toEqual(["ui/dist/assets/AiConnectionCredentialStep-DHV6zd1f.js"]);
  });

  it("fails — without writing — when a patch matches zero times or more than declared", async () => {
    const file = path.join(root, "ui/dist/assets/index-5zyW-AFc.js");
    await writeFullCore(root);
    await writeFile(file, "nothing here");
    await expect(applyPatches(root, PATCHES)).rejects.toThrow(/matched 0 time\(s\).*expected 1/);
    await writeFile(file, FULL_BUNDLE_2026_916_1 + FULL_BUNDLE_2026_916_1);
    await expect(applyPatches(root, PATCHES)).rejects.toThrow(/matched 2 time\(s\).*expected 1/);
    // A core whose transcript parsers still match but whose wizard changed
    // still fails the build on the wizard, so it cannot ship half a fix.
    await writeFile(file, FULL_BUNDLE_2026_916_1);
    await writeFile(path.join(root, "ui/dist/assets", WIZARD_2026_1207_0_CHUNK), "a wizard upstream rewrote");
    await expect(applyPatches(root, PATCHES)).rejects.toThrow(/onboarding-skip-harness-primary.*matched 0 time\(s\)/);
  });

  it("dry-run reports without touching the file", async () => {
    const file = path.join(root, "ui/dist/assets/index-5zyW-AFc.js");
    await writeFullCore(root);
    const report = await applyPatches(root, PATCHES, { dryRun: true });
    expect(report.map((entry) => entry.matched)).toEqual(PATCHES.map((entry) => entry.expect));
    expect(await readFile(file, "utf8")).toBe(FULL_BUNDLE_2026_916_1);
    expect(await readFile(path.join(root, "ui/dist/assets", WIZARD_2026_1207_0_CHUNK), "utf8")).toBe(WIZARD_2026_1207_0);
  });

  it("dry-run matches each patch against the text the patches before it would have written", async () => {
    // As the mcp-bridge-* entries anchor on names mcp-tool-names renames.
    const file = path.join(root, "ui/dist/assets/index-AAAA.js");
    await writeFile(file, "const a = 1;");
    const rename = { id: "rename", files: ["ui/dist/assets/index-*.js"], pattern: /\ba = /g, replacement: "b = ", expect: 1, standing: "test" };
    const build = { id: "build-on-rename", files: ["ui/dist/assets/index-*.js"], pattern: /\bb = 1/g, replacement: "b = 2", expect: 1, standing: "test" };
    const report = await applyPatches(root, [rename, build], { dryRun: true });
    expect(report.map((entry) => [entry.id, entry.matched])).toEqual([["rename", 1], ["build-on-rename", 1]]);
    expect(await readFile(file, "utf8")).toBe("const a = 1;");
  });
});

describe("the core the patches are written for", () => {
  let root;
  beforeEach(async () => {
    root = await mkdtemp(path.join(tmpdir(), "core-patches-"));
    await mkdir(path.join(root, "ui", "dist", "assets"), { recursive: true });
  });
  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  /** Runs apply.mjs as the Dockerfile does and returns its exit code and output. */
  async function runApply(args) {
    try {
      const { stdout, stderr } = await promisify(execFile)(process.execPath, [APPLY, "--root", root, ...args]);
      return { code: 0, stdout, stderr };
    } catch (error) {
      return { code: error.code, stdout: error.stdout, stderr: error.stderr };
    }
  }

  it("is the core the Dockerfile pins", async () => {
    const dockerfile = await readFile(DOCKERFILE, "utf8");
    expect(dockerfile).toMatch(new RegExp(`^ARG KYOUBE_CORE_VERSION=${CORE_VERSION.replaceAll(".", "\\.")}$`, "m"));
  });

  it("says nothing extra when the build uses that core, or does not say which core it uses", () => {
    expect(coreVersionHint(CORE_VERSION, CORE_VERSION)).toBeNull();
    expect(coreVersionHint(null, CORE_VERSION)).toBeNull();
    expect(coreVersionHint("", CORE_VERSION)).toBeNull();
  });

  it("names both cores and the .env line to change when they differ", () => {
    const hint = coreVersionHint("2026.831.1", "2026.916.1");
    expect(hint).toContain("core 2026.831.1");
    expect(hint).toContain("core 2026.916.1");
    expect(hint).toContain("KYOUBE_CORE_VERSION");
    expect(hint).toContain(".env");
  });

  it("leads a failed build with the core mismatch, before the patch error", async () => {
    await writeFile(path.join(root, "ui/dist/assets/index-OLD.js"), "an older core's bundle");
    const { code, stderr } = await runApply(["--report", "--core-version", "2026.831.1"]);
    expect(code).toBe(1);
    const lines = stderr.trim().split("\n");
    expect(lines[0]).toContain(`core 2026.831.1, but this KyoubeAI release is made for core ${CORE_VERSION}`);
    expect(lines[1]).toMatch(/core patch ".*" matched 0 time\(s\)/);
  });

  it("fails exactly as before on the pinned core", async () => {
    await writeFile(path.join(root, "ui/dist/assets/index-OLD.js"), "a bundle upstream changed");
    const { code, stderr } = await runApply(["--report", "--core-version", CORE_VERSION]);
    expect(code).toBe(1);
    expect(stderr.trim().split("\n")).toHaveLength(1);
    expect(stderr).not.toContain(".env");
  });

  it("still builds on another core whose code the patches match, with a note", async () => {
    await writeFullCore(root);
    const { code, stdout, stderr } = await runApply(["--report", "--core-version", "beta"]);
    expect(code).toBe(0);
    expect(stdout).toContain("applied 1/1");
    expect(stderr).toContain(`built on core beta; these patches are written for core ${CORE_VERSION}`);
  });
});

const chatOpenPatch = patch("groups-chat-open-assign-check");
const chatMessagePatch = patch("groups-chat-message-assign-check");

function declaredStandingGroups(entry) {
  expect(entry).toBeDefined();
  expect(entry.standing).toMatch(/user groups/i);
  expect(entry.upstream).toBeUndefined();
  expect(entry.upstreamFix).toBeUndefined();
  expect(entry.expect).toBe(1);
  expect(entry.pattern.flags).toContain("g");
  expect(entry.files).toEqual(["server/dist/routes/issues.js"]);
}

describe("groups-chat-open-assign-check", () => {
  it("is declared as a standing user-groups patch", () => declaredStandingGroups(chatOpenPatch));
  it("checks assignment before a chat with a protected agent is created, once", () => {
    const { count, text } = applyToText(CHAT_OPEN_2026_1005_0, chatOpenPatch);
    expect(count).toBe(1);
    expect(text).toContain("kyoube-groups-chat");
    expect(text.indexOf("const agent = resolved.agent;")).toBeLessThan(text.indexOf("assertCanAssignTasks(req, companyId, { assigneeAgentId: agent.id })"));
    expect(text.indexOf("assertCanAssignTasks(req, companyId, { assigneeAgentId: agent.id })")).toBeLessThan(text.indexOf("svc.create(companyId, {"));
    expect(text).toContain('agent.permissions?.authorizationPolicy?.assignmentPolicy?.mode === "protected"');
    expect(applyToText(text, chatOpenPatch).count).toBe(0);
  });
});

describe("groups-chat-message-assign-check", () => {
  it("is declared as a standing user-groups patch", () => declaredStandingGroups(chatMessagePatch));
  it("checks assignment before a message to a protected agent's chat, once", () => {
    const { count, text } = applyToText(CHAT_MESSAGE_2026_1005_0, chatMessagePatch);
    expect(count).toBe(1);
    expect(text).toContain("kyoube-groups-chat");
    expect(text).toContain("assertCanAssignTasks(req, issue.companyId, { assigneeAgentId: issue.conversationAgentId })");
    expect(applyToText(text, chatMessagePatch).count).toBe(0);
  });
});

// Excerpts of core 2026.1005.0's server/dist/routes/issues.js, copied verbatim:
// the Agent Chat open route and the start of the issue-comment route.
const CHAT_OPEN_2026_1005_0 =
  "                throw notFound(\"Agent not found\");\n" +
  "            const agent = resolved.agent;\n" +
  "            const existing = await svc.getConversation(companyId, agent.id, req.actor.userId);\n" +
  "            if (existing && !(await assertIssueReadAllowed(req, res, existing)))\n" +
  "                return;\n" +
  "            if (existing || method === \"get\") {\n" +
  "                res.json(existing);\n" +
  "                return;\n" +
  "            }\n" +
  "            const issue = await svc.create(companyId, {\n" +
  "                title: `Chat with ${agent.name}`, assigneeAgentId: agent.id,\n" +
  "                conversationAgentId: agent.id, conversationUserId: req.actor.userId,\n" +
  "                conversationState: \"waiting\", status: \"in_review\", createdByUserId: req.actor.userId,\n" +
  "            });\n";

const CHAT_MESSAGE_2026_1005_0 =
  "    router.post(\"/issues/:id/comments\", validate(addIssueCommentSchema), async (req, res) => {\n" +
  "        const id = req.params.id;\n" +
  "        const issue = await getAccessibleResource(req, res, svc.getById(id), \"Issue not found\");\n" +
  "        if (!issue)\n" +
  "            return;\n" +
  "        if (issue.conversationAgentId && req.actor.type === \"board\") {\n" +
  "            if (!(await instanceSettings.getExperimental()).enableAgentChat)\n" +
  "                throw notFound(\"Agent Chat is disabled\");\n" +
  "            if (!req.actor.userId)\n" +
  "                throw forbidden(\"Board user access required\");\n" +
  "            if (req.actor.userId !== issue.conversationUserId)\n" +
  "                throw forbidden(\"Only the conversation owner can send messages or start a new session\");\n" +
  "            if (!req.body.clientRequestId)\n";

// Excerpt of core 2026.1012.0's server/dist/services/issue-thread-interactions.js,
// copied verbatim: create() applies the company cap, then builds the card.
const INTERACTION_CREATE_2026_1012_0 =
  "            const policy = resolveInteractionPolicy({\n" +
  "                kind: data.kind,\n" +
  "                requested: data.resolverPolicy,\n" +
  "                governance,\n" +
  "                hasToolAction: data.kind === \"request_confirmation\" &&\n" +
  "                    data.payload.toolAction !== undefined,\n" +
  "                hasSecretProposal: data.kind === \"request_confirmation\" &&\n" +
  "                    data.payload.secretProposal !== undefined,\n" +
  "            });\n" +
  "            const normalizedData = {\n" +
  "                ...data,\n" +
  "                resolverPolicy: policy.requestedResolverPolicy,\n" +
  "            };\n";

const askLevelPatch = patch("agent-questions-ask-level");
const ASK_LEVEL_MODULE = path.join(HERE, "..", "ask-level.mjs");

/**
 * Runs the patched excerpt as the core would: the core's db, tables, drizzle
 * operators and unprocessable stood in for, the cap already applied
 * (human_only), and the module path pointed at the real ask-level.mjs (or at
 * `modulePath`). Returns the policy and normalizedData the core would store.
 */
async function runPatchedCreate({ actor = { agentId: "r" }, data = { kind: "ask_user_questions", addresseeAgentId: "m", payload: {} }, env, modulePath = ASK_LEVEL_MODULE } = {}) {
  const patched = applyToText(INTERACTION_CREATE_2026_1012_0, askLevelPatch).text.replace("/opt/kyoube/core-patches/ask-level.mjs", pathToFileURL(modulePath).href);
  const agents = { name: "agents" };
  const issueThreadInteractions = { name: "cards" };
  const rows = { agents: [
    { id: "m", name: "Manager", reportsTo: null, status: "idle", metadata: null },
    { id: "r", name: "Report", reportsTo: "m", status: "idle", metadata: null },
    { id: "p", name: "Peer", reportsTo: null, status: "idle", metadata: null },
  ], cards: [] };
  const db = { select: () => ({ from: (table) => ({ where: async () => rows[table.name] }) }) };
  const unprocessable = (message, details) => Object.assign(new Error(message), { status: 422, details });
  const resolveInteractionPolicy = () => ({ requestedResolverPolicy: "human_only", effectiveResolverPolicy: "human_only", resolverPolicyProvenance: "inherited", effectiveResolverPolicySource: "company_cap" });
  const previous = process.env.KYOUBE_AGENT_RULES;
  if (env === undefined) delete process.env.KYOUBE_AGENT_RULES;
  else process.env.KYOUBE_AGENT_RULES = env;
  try {
    // As runPatchedHook does: vitest's runner rejects a dynamic import() inside
    // `new Function`/AsyncFunction (ERR_VM_DYNAMIC_IMPORT_CALLBACK_MISSING), so
    // the patched excerpt goes through a real module.
    const file = path.join(HERE, `.hook-under-test-${process.pid}-${Math.random().toString(36).slice(2)}.mjs`);
    await writeFile(file, `export default async (db, agents, issueThreadInteractions, and, eq, isNotNull, unprocessable, resolveInteractionPolicy, governance, issue, actor, data) => {\n${patched}\nreturn { policy, normalizedData };\n};\n`);
    try {
      const { default: run } = await import(pathToFileURL(file).href);
      return await run(db, agents, issueThreadInteractions, () => ({}), () => ({}), () => ({}), unprocessable, resolveInteractionPolicy, {}, { id: "i1", companyId: "c1" }, actor, data);
    } finally {
      await rm(file, { force: true });
    }
  } finally {
    if (previous === undefined) delete process.env.KYOUBE_AGENT_RULES;
    else process.env.KYOUBE_AGENT_RULES = previous;
  }
}

describe("agent-questions-ask-level", () => {
  it("is declared as a standing agent-rules patch on the interactions service", () => {
    expect(askLevelPatch).toBeDefined();
    expect(askLevelPatch.standing).toMatch(/agent working rules/i);
    expect(askLevelPatch.upstream).toBeUndefined();
    expect(askLevelPatch.upstreamFix).toBeUndefined();
    expect(askLevelPatch.expect).toBe(1);
    expect(askLevelPatch.pattern.flags).toContain("g");
    expect(askLevelPatch.files).toEqual(["server/dist/services/issue-thread-interactions.js"]);
  });

  it("inserts the check once, after the cap is applied and before the card is built", () => {
    const { count, text } = applyToText(INTERACTION_CREATE_2026_1012_0, askLevelPatch);
    expect(count).toBe(1);
    expect(text.indexOf("const policy = resolveInteractionPolicy({")).toBeLessThan(text.indexOf("kyoube-ask-level"));
    expect(text.indexOf("kyoube-ask-level")).toBeLessThan(text.indexOf("const normalizedData = {"));
    expect(text).toContain('import("/opt/kyoube/core-patches/ask-level.mjs")');
    expect(applyToText(text, askLevelPatch).count).toBe(0);
  });

  it("carries the module's own check-failed message in its fallback", () => {
    expect(askLevelPatch.replacement).toContain(JSON.stringify(ASK_MESSAGES.checkFailed));
  });

  it("lets a question to an agent in the asker's line through, answerable by that agent", async () => {
    const { policy, normalizedData } = await runPatchedCreate();
    expect(policy.effectiveResolverPolicy).toBe("not_creator");
    expect(normalizedData.resolverPolicy).toBe("not_creator");
  });

  it("refuses a question to an agent outside the asker's line with the module's code", async () => {
    await expect(runPatchedCreate({ data: { kind: "ask_user_questions", addresseeAgentId: "p", payload: {} } })).rejects.toMatchObject({ status: 422, details: { code: "kyoube_ask_outside_line" } });
  });

  it("never loads the module for anything else, so those cards stay people-only", async () => {
    const missing = path.join(HERE, "no-such-module.mjs");
    for (const input of [
      { actor: { agentId: null, userId: "u1" } },
      { data: { kind: "ask_user_questions", addresseeAgentId: null, payload: {} } },
      { data: { kind: "ask_user_questions", addresseeUserId: "u1", payload: {} } },
      { data: { kind: "request_confirmation", addresseeAgentId: "m", payload: {} } },
    ]) {
      const { policy } = await runPatchedCreate({ ...input, modulePath: missing });
      expect(policy.effectiveResolverPolicy).toBe("human_only");
    }
  });

  it("skips the module when KYOUBE_AGENT_RULES is OFF, in any case or spacing", async () => {
    const missing = path.join(HERE, "no-such-module.mjs");
    for (const env of ["off", "OFF", " Off ", "off\n"]) {
      const { policy } = await runPatchedCreate({ env, modulePath: missing });
      expect(policy.effectiveResolverPolicy).toBe("human_only");
    }
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    await expect(runPatchedCreate({ env: "on", modulePath: missing })).rejects.toMatchObject({ details: { code: "kyoube_ask_check_failed" } });
    error.mockRestore();
  });

  it("refuses an agent-to-agent question when the module cannot be loaded (fail closed)", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    await expect(runPatchedCreate({ modulePath: path.join(HERE, "no-such-module.mjs") })).rejects.toMatchObject({ message: ASK_MESSAGES.checkFailed, status: 422, details: { code: "kyoube_ask_check_failed" } });
    error.mockRestore();
  });

  it("is shipped and checked by the Dockerfile", async () => {
    const dockerfile = await readFile(DOCKERFILE, "utf8");
    expect(dockerfile).toMatch(/^COPY --chown=node:node docker\/core-patches\/apply\.mjs docker\/core-patches\/lib\.mjs docker\/core-patches\/patches\.mjs docker\/core-patches\/ask-level\.mjs docker\/core-patches\/setup-token-screen\.mjs docker\/core-patches\/mcp-bridge\.mjs docker\/core-patches\/operator-setup\.mjs \/opt\/kyoube\/core-patches\/$/m);
    expect(dockerfile).toContain("grep -q 'kyoube-ask-level' /app/server/dist/services/issue-thread-interactions.js");
    expect(dockerfile).toContain('import("/opt/kyoube/core-patches/ask-level.mjs")');
  });
});

// Excerpts of the core's server/dist, copied verbatim from the pristine image
// (ghcr.io/paperclipai/paperclip:<version>). Each is whole statements, so the
// parse test can compile it inside a function, with at least ten lines either
// side of its anchor wherever the code has them.

// services/authorization.js lines 1501-1590 of core 2026.1117.0, the board branch of
// decideBase, verbatim (`sed -n '1501,1590p'`): the cloud-tenant member allows, the
// unauthenticated deny, the connection-management rule (new in 2026.1117.0), then the
// board task assignment rule. The visibility check goes between the deny and the
// connection-management rule, so it still runs right after the deny.
const AUTHZ_BOARD_2026_1117_0 = await readFile(path.join(HERE, "fixtures", "visibility-authorization-board-2026.1117.0.js"), "utf8");

// realtime/live-events-ws.js lines 173-379 of core 2026.1207.0, verbatim (`sed -n
// '173,379p'`): the ping loop and the connection handler. Each company event goes
// through the core's delivery queue (realtime/live-event-delivery.js, below), whose
// `authorize` runs the core's own privacy check (visibleEvent) with the queue's
// shared reads (new in 2026.1207.0) and whose `decorate` adds `toastEligible`
// before it sends.
const LIVE_WS_SEND_2026_1207_0 = await readFile(path.join(HERE, "fixtures", "visibility-live-events-ws-2026.1207.0.js"), "utf8");

// realtime/live-event-delivery.js of core 2026.1207.0, the whole file verbatim: the
// queue the connection handler sends through, and sharedDeliveryRead, the reads one
// batch of events shares. The live-events tests run the patched handler on it, with
// its one import pointed at a stand-in.
const LIVE_DELIVERY_2026_1207_0 = await readFile(path.join(HERE, "fixtures", "live-event-delivery-2026.1207.0.js"), "utf8");

// routes/issues.js lines 5786-5871 (core 2026.1117.0, verbatim; unchanged since
// 2026.1023.0, lines 5534-5617 there): the search/extract route and the company
// search route, whole. Both refuse a company-scope denial with the same 403
// text, and extract ends in its own `res.json(result)`, so each route is the
// context that proves the other's anchor is left alone: one fixture serves
// both search patches.
const SEARCH_ROUTES_2026_1117_0 =
  "    router.get(\"/companies/:companyId/search/extract\", async (req, res) => {\n" +
  "        const companyId = req.params.companyId;\n" +
  "        assertCompanyAccess(req, companyId);\n" +
  "        const companyScopeDecision = await access.decide({\n" +
  "            actor: req.actor,\n" +
  "            action: \"company_scope:read\",\n" +
  "            resource: { type: \"company\", companyId },\n" +
  "        });\n" +
  "        if (!companyScopeDecision.allowed) {\n" +
  "            res.status(403).json({\n" +
  "                error: \"Company search is outside this actor's authorization boundary\",\n" +
  "            });\n" +
  "            return;\n" +
  "        }\n" +
  "        const parsedQuery = companySearchExtractQuerySchema.safeParse(req.query);\n" +
  "        if (!parsedQuery.success) {\n" +
  "            res.status(400).json({\n" +
  "                error: parsedQuery.error.issues[0]?.message ??\n" +
  "                    \"Invalid extract search query\",\n" +
  "            });\n" +
  "            return;\n" +
  "        }\n" +
  "        const rateLimit = searchRateLimiter.consume(companySearchRateLimitActor(req, companyId));\n" +
  "        res.setHeader(\"X-RateLimit-Limit\", String(rateLimit.limit));\n" +
  "        res.setHeader(\"X-RateLimit-Remaining\", String(rateLimit.remaining));\n" +
  "        if (!rateLimit.allowed) {\n" +
  "            res.setHeader(\"Retry-After\", String(rateLimit.retryAfterSeconds));\n" +
  "            res.status(429).json({\n" +
  "                error: \"Search rate limit exceeded\",\n" +
  "                retryAfterSeconds: rateLimit.retryAfterSeconds,\n" +
  "            });\n" +
  "            return;\n" +
  "        }\n" +
  "        const result = await getSearchService().extract(companyId, parsedQuery.data, {\n" +
  "            issueReadCondition: await issueReadSqlCondition(db, req.actor),\n" +
  "        });\n" +
  "        res.json(result);\n" +
  "    });\n" +
  "    router.get(\"/companies/:companyId/search\", async (req, res) => {\n" +
  "        const companyId = req.params.companyId;\n" +
  "        assertCompanyAccess(req, companyId);\n" +
  "        const companyScopeDecision = await access.decide({\n" +
  "            actor: req.actor,\n" +
  "            action: \"company_scope:read\",\n" +
  "            resource: { type: \"company\", companyId },\n" +
  "        });\n" +
  "        if (!companyScopeDecision.allowed) {\n" +
  "            res.status(403).json({\n" +
  "                error: \"Company search is outside this actor's authorization boundary\",\n" +
  "            });\n" +
  "            return;\n" +
  "        }\n" +
  "        const parsedQuery = companySearchQuerySchema.safeParse(req.query);\n" +
  "        if (!parsedQuery.success) {\n" +
  "            res.status(400).json({\n" +
  "                error: parsedQuery.error.issues[0]?.message ?? \"Invalid search query\",\n" +
  "            });\n" +
  "            return;\n" +
  "        }\n" +
  "        let query = parsedQuery.data;\n" +
  "        if (query.assigneeUserId === \"me\") {\n" +
  "            if (req.actor.type !== \"board\" || !req.actor.userId) {\n" +
  "                res\n" +
  "                    .status(403)\n" +
  "                    .json({ error: \"assigneeUserId=me requires board authentication\" });\n" +
  "                return;\n" +
  "            }\n" +
  "            query = { ...query, assigneeUserId: req.actor.userId };\n" +
  "        }\n" +
  "        const rateLimit = searchRateLimiter.consume(companySearchRateLimitActor(req, companyId));\n" +
  "        res.setHeader(\"X-RateLimit-Limit\", String(rateLimit.limit));\n" +
  "        res.setHeader(\"X-RateLimit-Remaining\", String(rateLimit.remaining));\n" +
  "        if (!rateLimit.allowed) {\n" +
  "            res.setHeader(\"Retry-After\", String(rateLimit.retryAfterSeconds));\n" +
  "            res.status(429).json({\n" +
  "                error: \"Search rate limit exceeded\",\n" +
  "                retryAfterSeconds: rateLimit.retryAfterSeconds,\n" +
  "            });\n" +
  "            return;\n" +
  "        }\n" +
  "        const result = await getSearchService().search(companyId, query, {\n" +
  "            issueReadCondition: await issueReadSqlCondition(db, req.actor),\n" +
  "            projectReadCondition: await projectReadSqlCondition(db, req.actor),\n" +
  "        });\n" +
  "        res.json(result);\n" +
  "    });\n";

const SEARCH_SCOPE_2026_1117_0 = SEARCH_ROUTES_2026_1117_0;
const SEARCH_RESULT_2026_1117_0 = SEARCH_ROUTES_2026_1117_0;

const VISIBILITY_MODULE = "/opt/kyoube/visibility/decide.mjs";

/** A response that, as Express's does, refuses a header or a body once a reply has gone. */
function fakeResponse() {
  const res = { statusCode: 200, headers: {}, body: undefined, sent: false };
  const unsent = () => {
    if (res.sent) throw new Error("Cannot set headers after they are sent to the client");
  };
  res.status = (code) => { res.statusCode = code; return res; };
  res.setHeader = (name, value) => { unsent(); res.headers[name] = value; };
  res.json = (body) => { unsent(); res.body = body; res.sent = true; return res; };
  return res;
}

/**
 * Runs both search routes, with both search patches applied, as the core would:
 * access.decide answers company_scope:read with `scope` and issue:read for the
 * task "visible" only, the search service finds "visible" and "hidden", and the
 * module path points at a stand-in filterSearchResults that reads the candidates
 * through fetchCandidates, asks access.decide about each task and answers with
 * the request it was handed (or at no file, with `moduleMissing`). Returns the
 * response, every decision and every search asked for, and the actor the route
 * was called with.
 */
/** A person's search request as the core's validator hands it on (packages/shared/dist/validators/search.js). */
const SEARCH_REQUEST = { q: "Big  Plan", scope: "all", sort: "relevance", limit: 20, offset: 0 };

async function runPatchedSearch({ scope, route = "/companies/:companyId/search", moduleMissing = false }) {
  const stamp = `${process.pid}-${Math.random().toString(36).slice(2)}`;
  const moduleFile = path.join(HERE, `.visibility-under-test-${stamp}.mjs`);
  const routesFile = path.join(HERE, `.hook-under-test-${stamp}.mjs`);
  const patched = ["visibility-search-scope", "visibility-search-filter"]
    .reduce((text, id) => applyToText(text, PATCHES.find((entry) => entry.id === id)).text, SEARCH_ROUTES_2026_1117_0)
    .replace(VISIBILITY_MODULE, pathToFileURL(moduleFile).href);
  if (!moduleMissing) {
    await writeFile(moduleFile,
      "export async function filterSearchResults({ companyId, request, fetchCandidates, decide }) {\n" +
      "  const candidates = await fetchCandidates();\n" +
      "  const results = [];\n" +
      '  for (const item of candidates.results) if ((await decide("issue:read", { type: "issue", companyId, issueId: item.id })).allowed) results.push(item);\n' +
      "  return { request, results, countsByType: { issue: results.length } };\n" +
      "}\n");
  }
  // As runPatchedHook does: the patched routes go through a real module.
  await writeFile(routesFile, `export default (router, access, assertCompanyAccess, companySearchQuerySchema, companySearchExtractQuerySchema, searchRateLimiter, companySearchRateLimitActor, getSearchService, db, issueReadSqlCondition, projectReadSqlCondition) => {\n${patched}};\n`);
  try {
    const { default: register } = await import(pathToFileURL(routesFile).href);
    const handlers = new Map();
    const decisions = [];
    const access = {
      decide: async ({ actor, action, resource }) => {
        decisions.push({ actor, action, resource });
        return action === "company_scope:read" ? scope : { allowed: action === "issue:read" && resource.issueId === "visible" };
      },
    };
    const schema = { safeParse: (query) => ({ success: true, data: query }) };
    // The core's answer (services/company-search.js): its counts, facets, hint and paging cover the
    // tasks, one of them ("typo") a fuzzy match in the 1000 band.
    const found = {
      query: "x", normalizedQuery: "x", scope: "all", sort: "relevance", limit: 20, offset: 0,
      results: [{ id: "visible", type: "issue", score: 2010 }, { id: "hidden", type: "issue", score: 2010 }, { id: "typo", type: "issue", score: 1010 }],
      countsByType: { issue: 2 },
      filterOptionCounts: { status: { todo: 2 }, projectId: { "p-hidden": 1 } },
      zeroResults: { unfilteredTotal: 2, loosenSuggestions: [] },
      hasMore: true,
    };
    const searches = [];
    const service = {
      search: async (companyId, query, conditions) => {
        searches.push([companyId, query, conditions]);
        return found;
      },
      extract: async () => found,
    };
    const limiter = { consume: () => ({ allowed: true, limit: 60, remaining: 59 }) };
    const issueRead = async (_db, actor) => ({ issueReadFor: actor.userId });
    const projectRead = async (_db, actor) => ({ projectReadFor: actor.userId });
    register({ get: (at, handler) => handlers.set(at, handler) }, access, () => {}, schema, schema, limiter, () => "actor", () => service, {}, issueRead, projectRead);
    const actor = { type: "board", userId: "u1" };
    const res = fakeResponse();
    await handlers.get(route)({ params: { companyId: "c1" }, query: SEARCH_REQUEST, actor }, res);
    return { res, decisions, searches, actor };
  } finally {
    await rm(routesFile, { force: true });
    await rm(moduleFile, { force: true });
  }
}

describe("visibility patches", () => {
  const byId = (id) => PATCHES.find((patch) => patch.id === id);
  it("anchors once each on the four core sites and inserts the marker and module path", () => {
    for (const [id, excerpt, file] of [
      ["visibility-board-decide", AUTHZ_BOARD_2026_1117_0, "server/dist/services/authorization.js"],
      ["visibility-live-events", LIVE_WS_SEND_2026_1207_0, "server/dist/realtime/live-events-ws.js"],
      ["visibility-search-scope", SEARCH_SCOPE_2026_1117_0, "server/dist/routes/issues.js"],
      ["visibility-search-filter", SEARCH_RESULT_2026_1117_0, "server/dist/routes/issues.js"],
    ]) {
      const patch = byId(id);
      expect(patch.standing).toContain("work-object visibility");
      expect(patch.upstream).toBeUndefined();
      expect(patch.expect).toBe(1);
      expect(patch.files).toEqual([file]);
      expect(countMatches(excerpt, patch.pattern)).toBe(1);
      const { text, count } = applyToText(excerpt, patch);
      expect(count).toBe(1);
      expect(text).toContain("/* kyoube-visibility (docs/groups.md) */");
      // The scope patch only lets a visibility denial reach the result; the filter patch loads the module.
      if (id !== "visibility-search-scope") expect(text).toContain('"/opt/kyoube/visibility/decide.mjs"');
      expect(countMatches(text, patch.pattern)).toBe(0); // a second apply matches nothing
    }
  });
  it("the board patch runs right after the unauthenticated deny, before the connection-management and task assignment rules", () => {
    const { text } = applyToText(AUTHZ_BOARD_2026_1117_0, byId("visibility-board-decide"));
    expect(text.indexOf("Board user id is required.")).toBeLessThan(text.indexOf("kyoube-visibility"));
    // Nothing of the core's runs between the deny and the check.
    expect(text).toContain('                    explanation: "Board user id is required.",\n                });\n            }\n            /* kyoube-visibility (docs/groups.md) */ {');
    expect(text.indexOf("kyoube-visibility")).toBeLessThan(text.indexOf('if (isConnectionManagementAction(input.action) && input.resource.type === "connection_management") {'));
    expect(text.indexOf("kyoube-visibility")).toBeLessThan(text.indexOf("if (taskAssignmentAction) {"));
    expect(text).toContain("deny_kyoube_visibility_unavailable");
    expect(text).toContain("helpers: { getActiveMembership, db, tables: { issues }, ops: { and, eq, inArray, sql } }");
  });
  it("the patched board decision refuses operators without the module, keeps owners on the core's rules, and logs once a minute", async () => {
    const stamp = `${process.pid}-${Math.random().toString(36).slice(2)}`;
    const file = path.join(HERE, `.board-under-test-${stamp}.mjs`);
    const patched = applyToText(AUTHZ_BOARD_2026_1117_0, byId("visibility-board-decide")).text.replace(VISIBILITY_MODULE, pathToFileURL(path.join(HERE, `no-such-module-${stamp}.mjs`)).href);
    await writeFile(file,
      "export default async ({ input, companyId, getActiveMembership, deny, allow, db, issues, and, eq, inArray, sql, isConnectionManagementAction, decidePrincipalGrant, permissionKey, taskAssignmentAction, assignmentTargetIsInCompany, requestedAssignmentPolicy, denyForAssignmentPolicyIfNeeded }) => {\n" +
      `let taskAssignmentPolicyEffect;\n${patched}return { reached: "the core's own rules" };\n};\n`);
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    delete globalThis.__kyoubeVisibilityLastLog;
    try {
      const { default: decide } = await import(pathToFileURL(file).href);
      const ask = (role, action = "issue:read") => decide({
        input: { actor: { type: "board", userId: "u1", source: "session" }, action, resource: { type: "issue", companyId: "c1", issueId: "t1" } },
        companyId: "c1",
        getActiveMembership: async () => ({ membershipRole: role }),
        deny: (denied) => ({ allowed: false, ...denied }),
        allow: (allowed) => ({ allowed: true, ...allowed }),
        db: {}, issues: {}, and: () => ({}), eq: () => ({}), inArray: () => ({}), sql: () => ({}),
        // Past the check, the core's next two rules (connection management, task assignment) apply to none of these actions.
        isConnectionManagementAction: () => false, taskAssignmentAction: false,
      });
      for (let i = 0; i < 2; i += 1) expect(await ask("operator")).toMatchObject({ allowed: false, reason: "deny_kyoube_visibility_unavailable" });
      expect(await ask("owner")).toEqual({ reached: "the core's own rules" });
      expect(await ask("operator", "agent:read")).toEqual({ reached: "the core's own rules" });
      // The audits and agent commentary are refused like company scope.
      for (const action of ["company_scope:read", "audit:view_agent_actions", "tools:view_audit", "connections:audit", "commentary:view"]) {
        expect(await ask("operator", action), action).toMatchObject({ allowed: false, reason: "deny_kyoube_visibility_unavailable" });
        expect(await ask("owner", action), action).toEqual({ reached: "the core's own rules" });
      }
      expect(error).toHaveBeenCalledTimes(1);
      expect(error).toHaveBeenCalledWith("[kyoube] visibility module unavailable", expect.anything());
      // A minute on, it says so again.
      globalThis.__kyoubeVisibilityLastLog -= 60_001;
      await ask("operator");
      expect(error).toHaveBeenCalledTimes(2);
    } finally {
      error.mockRestore();
      delete globalThis.__kyoubeVisibilityLastLog;
      await rm(file, { force: true });
    }
  });
  it("the live-events patch filters what the core's own check lets through, on the core's delivery queue", () => {
    const { text } = applyToText(LIVE_WS_SEND_2026_1207_0, byId("visibility-live-events"));
    // The filter is set up once per socket, before the core makes the socket's delivery queue and subscribes.
    expect(text.indexOf("const kyoubeFilter = ")).toBeLessThan(text.indexOf("const delivery = createLiveEventDelivery("));
    expect(text.indexOf("const delivery = createLiveEventDelivery(")).toBeLessThan(text.indexOf("const unsubscribe = subscribeCompanyLiveEvents"));
    expect(text).toContain('context.actorType === "board"');
    // It runs on what the core's own check lets through, before the core's run-event redaction and
    // before `decorate` (toastEligible) and the send.
    // The queue's shared reads go to the core's check as they came.
    expect(text).toContain(
      "        const delivery = createLiveEventDelivery({ socket, authorize: async (event, reads) => {\n" +
        "                const kyoubeVisible = await visibleEvent(event, reads);\n" +
        "                const visible = kyoubeVisible && kyoubeFilter ? await (await kyoubeFilter)(kyoubeVisible) : kyoubeVisible;\n" +
        "                if (!visible || visible.type !== \"heartbeat.run.event\")\n" +
        "                    return visible;\n",
    );
    // The core's failure logging stays as it is.
    expect(text).toContain('onError: err => logger.warn({ err, companyId: context.companyId }, "live event authorization failed"),');
  });
  /**
   * Opens one socket on the patched connection handler, as the core would, with the module path
   * pointed at a stand-in liveEventFilter (marks what it filtered, or rejects with `filterRejects`)
   * or at no file (`moduleMissing`). The core's own check (visibleEvent) runs on a stand-in
   * database that finds the person's membership and the agent's key, and the socket sends through
   * the core's own delivery queue (LIVE_DELIVERY_2026_1207_0, its idle-work import stood in for),
   * whose `decorate` adds `toastEligible` (stood in: false). Resolves to the subscribed listener,
   * what the socket sent, what the core's logger was told and the shared reads the core's check
   * handed its subtask hints (recentSubtaskParents, stood in: no hints).
   */
  async function runPatchedLive({ actorType = "board", moduleMissing = false, filterRejects = false, send } = {}) {
    const stamp = `${process.pid}-${Math.random().toString(36).slice(2)}`;
    const moduleFile = path.join(HERE, `.live-visibility-under-test-${stamp}.mjs`);
    const handlerFile = path.join(HERE, `.live-under-test-${stamp}.mjs`);
    const deliveryFile = path.join(HERE, `.live-delivery-under-test-${stamp}.mjs`);
    const idleFile = path.join(HERE, `.live-idle-under-test-${stamp}.mjs`);
    const excerpt = LIVE_WS_SEND_2026_1207_0.slice(LIVE_WS_SEND_2026_1207_0.indexOf('    wss.on("connection"'));
    const patched = applyToText(excerpt, byId("visibility-live-events")).text.replace(VISIBILITY_MODULE, pathToFileURL(moduleFile).href);
    if (!moduleMissing) {
      await writeFile(moduleFile, filterRejects
        ? "export function liveEventFilter() { return async () => { throw new Error(\"filter broke\"); }; }\n"
        : "export function liveEventFilter({ userId }) { return async (event) => ({ ...event, payload: {}, filteredFor: userId }); }\n");
    }
    const idleImport = 'import { beginIdleTrackedWork } from "../services/task-admission.js";';
    expect(LIVE_DELIVERY_2026_1207_0.split(idleImport)).toHaveLength(2);
    await writeFile(idleFile, "export function beginIdleTrackedWork() { return () => {}; }\n");
    // The stand-in copy drops the trailing source-map comment, whose map is not beside it.
    await writeFile(deliveryFile, LIVE_DELIVERY_2026_1207_0.replace(idleImport, `import { beginIdleTrackedWork } from ${JSON.stringify(pathToFileURL(idleFile).href)};`).replace(/\n\/\/# sourceMappingURL=\S+\s*$/, "\n"));
    await writeFile(handlerFile,
      `import { createLiveEventDelivery, sharedDeliveryRead } from ${JSON.stringify(pathToFileURL(deliveryFile).href)};\n` +
      "export default ({ wss, subscribeCompanyLiveEvents, cleanupByClient, aliveByClient, logger, db, opts, instanceUserRoles, companyMemberships, agentApiKeys, heartbeatRuns, issues, projects, and, eq, isNull, authorizationService, readActivityIdentity, issueActivityChangesTaskIdentity, canActorReadCase, getHeartbeatRunReadDecisions, skillAccessService, redactRunEvent, taskToastEligible, recentSubtaskParents }) => {\n" + patched + "};\n");
    try {
      const { default: register } = await import(pathToFileURL(handlerFile).href);
      let onConnection;
      let listener;
      const sent = [];
      const warnings = [];
      const reads = [];
      register({
        wss: { on: (_name, handler) => { onConnection = handler; } },
        subscribeCompanyLiveEvents: (_companyId, subscribed) => { listener = subscribed; return () => {}; },
        cleanupByClient: new Map(),
        aliveByClient: new Map(),
        logger: { warn: (...args) => warnings.push(args) },
        db: { select: () => ({ from: () => ({ where: () => ({ limit: async () => [{ id: "row" }] }) }) }) },
        opts: {},
        instanceUserRoles: {}, companyMemberships: {}, agentApiKeys: {}, heartbeatRuns: {}, issues: {}, projects: {},
        and: () => ({}), eq: () => ({}), isNull: () => ({}),
        authorizationService: () => ({ decide: async () => ({ allowed: true }) }),
        readActivityIdentity: async () => ({}),
        issueActivityChangesTaskIdentity: () => false,
        canActorReadCase: async () => true,
        getHeartbeatRunReadDecisions: async (_db, _access, _actor, bindings) => bindings.map(() => true),
        skillAccessService: () => ({ assertSkill: async () => {}, assertSource: async () => {} }),
        redactRunEvent: async (event) => event,
        taskToastEligible: async () => false,
        recentSubtaskParents: async (_db, _actor, _companyId, _payload, shared) => { reads.push(shared); return {}; },
      });
      const socket = { readyState: 1, send: send ?? ((frame, done) => { sent.push(JSON.parse(frame)); done?.(); }), on: () => {}, close: () => {} };
      onConnection(socket, { paperclipUpgradeContext: actorType === "board"
        ? { companyId: "c1", actorType, actorId: "u1", actor: { type: "board", userId: "u1", source: "session" } }
        : { companyId: "c1", actorType, actorId: "a1", apiKeyId: "k1", actor: { type: "agent", agentId: "a1", companyId: "c1", source: "agent_key" } } });
      return { listener, sent, warnings, reads, cleanup: () => Promise.all([moduleFile, deliveryFile, idleFile].map((at) => rm(at, { force: true }))) };
    } finally {
      await rm(handlerFile, { force: true });
    }
  }
  // The core passes plugin events whole to anyone it lets through, so one shows what our filter adds.
  it("the patched live-events listener sends a person the filtered event and an agent what the core sends", async () => {
    const event = { type: "plugin.kyoube-apps.progress", companyId: "c1", createdAt: "t", payload: { title: "secret" } };
    // The core's `decorate` adds toastEligible to every event it sends that is not a run transcript.
    for (const [actorType, expected] of [["board", { ...event, payload: {}, filteredFor: "u1", toastEligible: false }], ["agent", { ...event, toastEligible: false }]]) {
      const live = await runPatchedLive({ actorType });
      try {
        expect(live.listener(event)).toBeUndefined();
        await vi.waitFor(() => expect(live.sent).toEqual([expected]));
        expect(live.warnings).toEqual([]);
      } finally {
        await live.cleanup();
      }
    }
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const missing = await runPatchedLive({ moduleMissing: true });
    try {
      missing.listener(event);
      await vi.waitFor(() => expect(missing.sent).toEqual([{ type: event.type, companyId: "c1", createdAt: "t", payload: {}, toastEligible: false }]));
      expect(error).toHaveBeenCalledWith("[kyoube] visibility module unavailable", expect.anything());
    } finally {
      error.mockRestore();
      await missing.cleanup();
    }
  });
  it("the core's own check still gets the delivery queue's shared reads, and our filter runs on its answer", async () => {
    const event = { type: "activity.logged", companyId: "c1", createdAt: "t", payload: { action: "issue.updated", entityType: "issue", entityId: "i1", details: { title: "secret" } } };
    // What the core's check answers for a task's activity (2026.1207.0): the ids, never the details.
    const core = { ...event, payload: { action: "issue.updated", entityType: "issue", entityId: "i1", taskIdentityChanged: false } };
    for (const [actorType, expected] of [["board", { ...event, payload: {}, filteredFor: "u1", toastEligible: false }], ["agent", { ...core, toastEligible: false }]]) {
      const live = await runPatchedLive({ actorType });
      try {
        live.listener(event);
        await vi.waitFor(() => expect(live.sent).toEqual([expected]));
        expect(live.reads).toHaveLength(1);
        expect(live.reads[0]).toBeInstanceOf(Map);
        expect(live.warnings).toEqual([]);
      } finally {
        await live.cleanup();
      }
    }
  });
  it("a failed filter or send lands in the core's own log and sends nothing", async () => {
    const event = { type: "plugin.kyoube-apps.progress", companyId: "c1", payload: {} };
    for (const options of [{ send: () => { throw new Error("socket gone"); } }, { filterRejects: true }, { actorType: "agent", send: () => { throw new Error("socket gone"); } }]) {
      const live = await runPatchedLive(options);
      try {
        expect(live.listener(event)).toBeUndefined();
        await vi.waitFor(() => expect(live.warnings).toEqual([[{ err: expect.any(Error), companyId: "c1" }, "live event authorization failed"]]));
        expect(live.sent).toEqual([]);
      } finally {
        await live.cleanup();
      }
    }
  });
  it("the search patches keep the 403 for everyone but a visibility denial, and filter that case", () => {
    const scoped = applyToText(SEARCH_SCOPE_2026_1117_0, byId("visibility-search-scope")).text;
    expect(scoped).toContain('/* kyoube-visibility (docs/groups.md) */ if (!companyScopeDecision.allowed && companyScopeDecision.reason !== "deny_kyoube_visibility") {\n            res.status(403).json({');
    // The extract route refuses as before.
    expect(scoped).toContain("        if (!companyScopeDecision.allowed) {\n            res.status(403).json({\n                error: \"Company search is outside this actor's authorization boundary\",\n            });\n            return;\n        }\n        const parsedQuery = companySearchExtractQuerySchema.safeParse(req.query);\n");
    const filtered = applyToText(SEARCH_RESULT_2026_1117_0, byId("visibility-search-filter")).text;
    // A visibility denial skips the core's own search: its one search is the candidate read.
    expect(filtered).toContain(
      '        /* kyoube-visibility (docs/groups.md) */ const kyoubeSearchFiltered = companyScopeDecision.reason === "deny_kyoube_visibility";\n' +
        "        const result = kyoubeSearchFiltered ? null : await getSearchService().search(companyId, query, {\n" +
        "            issueReadCondition: await issueReadSqlCondition(db, req.actor),\n" +
        "            projectReadCondition: await projectReadSqlCondition(db, req.actor),\n" +
        "        });\n" +
        "        res.json(kyoubeSearchFiltered ? await import(",
    );
    expect(filtered).toContain(
      "filterSearchResults({ companyId, request: query, " +
        "fetchCandidates: async () => getSearchService().search(companyId, { ...query, offset: 0, limit: 853 }, {\n" +
        "            issueReadCondition: await issueReadSqlCondition(db, req.actor),\n" +
        "            projectReadCondition: await projectReadSqlCondition(db, req.actor),\n" +
        "        }), " +
        "decide: (action, resource) => access.decide({ actor: req.actor, action, resource }) })",
    );
    expect(filtered).toContain("results: [], countsByType: { issue: 0, comment: 0, document: 0, artifact: 0, agent: 0, project: 0 }, filterOptionCounts: {");
    expect(filtered).toContain(" : result);\n");
    expect(filtered).not.toContain("...result");
    expect(filtered.match(/kyoube-visibility/g)).toHaveLength(1);
    // Applied twice, it changes nothing.
    expect(applyToText(filtered, byId("visibility-search-filter")).text).toBe(filtered);
    // The extract route answers as before.
    expect(filtered).toContain("const result = await getSearchService().extract(companyId, parsedQuery.data, {\n            issueReadCondition: await issueReadSqlCondition(db, req.actor),\n        });\n        res.json(result);\n");
  });
  it("the patched search route filters for a visibility denial and refuses every other denial as before", async () => {
    const open = await runPatchedSearch({ scope: { allowed: true, reason: "allow_company_member" } });
    expect(open.res.statusCode).toBe(200);
    // An unrestricted person gets the core's answer whole, its fuzzy match included.
    expect(open.res.body.results.map((item) => item.id)).toEqual(["visible", "hidden", "typo"]);
    expect(open.decisions.map((decision) => decision.action)).toEqual(["company_scope:read"]);
    // An unrestricted person gets the core's own search, once, and no candidate read.
    const conditions = { issueReadCondition: { issueReadFor: "u1" }, projectReadCondition: { projectReadFor: "u1" } };
    expect(open.searches).toEqual([["c1", SEARCH_REQUEST, conditions]]);
    for (const reason of ["deny_company_boundary", "deny_kyoube_visibility_unavailable"]) {
      const refused = await runPatchedSearch({ scope: { allowed: false, reason } });
      expect(refused.res).toMatchObject({ statusCode: 403, sent: true, headers: {}, body: { error: "Company search is outside this actor's authorization boundary" } });
    }
    const hidden = await runPatchedSearch({ scope: { allowed: false, reason: "deny_kyoube_visibility" } });
    expect(hidden.res.statusCode).toBe(200);
    // What the module answers goes out as it is (here the stand-in's recount, and the request it was handed).
    expect(hidden.res.body).toEqual({ request: SEARCH_REQUEST, results: [{ id: "visible", type: "issue", score: 2010 }], countsByType: { issue: 1 } });
    expect(hidden.decisions.slice(1).map(({ actor, action, resource }) => [actor, action, resource.issueId])).toEqual([[hidden.actor, "issue:read", "visible"], [hidden.actor, "issue:read", "hidden"], [hidden.actor, "issue:read", "typo"]]);
    // One search in all: the candidate read, the core's own search for the same request from its first
    // match at VISIBILITY_SEARCH_CANDIDATES, with the person's read conditions. The core's own search
    // for the page asked is not made.
    expect(hidden.searches).toEqual([["c1", { ...SEARCH_REQUEST, offset: 0, limit: VISIBILITY_SEARCH_CANDIDATES }, conditions]]);
    // 251 tasks, agents and projects and 100 artifacts at most (services/company-search.js and
    // validators/artifact.js in 2026.1023.0), so nothing is cut after the merge.
    expect(VISIBILITY_SEARCH_CANDIDATES).toBe(3 * 251 + 100);
  });
  it("the patched search route finds nothing when the module cannot be loaded, and extract stays refused", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const missing = await runPatchedSearch({ scope: { allowed: false, reason: "deny_kyoube_visibility" }, moduleMissing: true });
    expect(missing.res.statusCode).toBe(200);
    // Only the request is echoed, normalized as the core does: no counts, facets, hint or next page,
    // and no search at all.
    expect(missing.searches).toEqual([]);
    expect(missing.res.body).toEqual({
      query: "Big  Plan", normalizedQuery: "big plan", scope: "all", sort: "relevance", limit: 20, offset: 0,
      results: [],
      countsByType: { issue: 0, comment: 0, document: 0, artifact: 0, agent: 0, project: 0 },
      // Core 2026.1117.0's empty facets (services/company-search.js emptyFilterOptionCounts), displayStatus new among them.
      filterOptionCounts: { status: {}, displayStatus: {}, priority: {}, assigneeAgentId: {}, assigneeUserId: {}, projectId: {}, labelId: {}, updatedWithin: {} },
      zeroResults: null,
      hasMore: false,
    });
    expect(error).toHaveBeenCalledWith("[kyoube] visibility module unavailable", expect.anything());
    error.mockRestore();
    const extract = await runPatchedSearch({ scope: { allowed: false, reason: "deny_kyoube_visibility" }, route: "/companies/:companyId/search/extract" });
    expect(extract.res).toMatchObject({ statusCode: 403, body: { error: "Company search is outside this actor's authorization boundary" } });
  });
  it("every patched excerpt still parses", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "core-patches-visibility-"));
    try {
      const search = applyToText(applyToText(SEARCH_ROUTES_2026_1117_0, byId("visibility-search-scope")).text, byId("visibility-search-filter")).text;
      const excerpts = [
        ["core-authorization", AUTHZ_BOARD_2026_1117_0],
        ["core-live-events", LIVE_WS_SEND_2026_1207_0],
        ["core-search", SEARCH_ROUTES_2026_1117_0],
        ["visibility-board-decide", applyToText(AUTHZ_BOARD_2026_1117_0, byId("visibility-board-decide")).text],
        ["visibility-live-events", applyToText(LIVE_WS_SEND_2026_1207_0, byId("visibility-live-events")).text],
        ["visibility-search-scope", applyToText(SEARCH_SCOPE_2026_1117_0, byId("visibility-search-scope")).text],
        ["visibility-search-filter", applyToText(SEARCH_RESULT_2026_1117_0, byId("visibility-search-filter")).text],
        ["visibility-search-both", search],
      ];
      for (const [name, text] of excerpts) {
        const file = path.join(dir, `${name}.mjs`);
        await writeFile(file, `async function f() {\n${text}}\n`);
        await promisify(execFile)(process.execPath, ["--check", file]);
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

// routes/issues.js lines 9445-9467 (core 2026.1117.0, verbatim), POST /companies/:companyId/issues:
// the assignment scope (its parent the one the core places the task under), the core's assignment
// check (an agent, or an assignee named), then the environment check.
const CREATE_ROUTE_2026_1117_0 =
  "        const createAssignmentScope = {\n" +
  "            projectId: await resolveCreateAssignmentProjectId({ ...createBody, companyId }),\n" +
  "            parentIssueId: parentPlacement.effectiveParentId ?? null,\n" +
  "            assigneeAgentId: createBody.assigneeAgentId ?? null,\n" +
  "            assigneeUserId: rawCreateBody.assigneeUserId ?? null,\n" +
  "        };\n" +
  "        await assertTaskBridgeCreateAllowed(req, companyId, createAssignmentScope);\n" +
  "        if (req.actor.type === \"agent\" ||\n" +
  "            rawCreateBody.assigneeAgentId ||\n" +
  "            rawCreateBody.assigneeUserId) {\n" +
  "            await assertCanAssignTasks(req, companyId, createAssignmentScope);\n" +
  "        }\n" +
  "        await assertIssueEnvironmentSelection(companyId, createBody.executionWorkspaceSettings?.environmentId);\n" +
  "        const executionPolicy = applyActorMonitorScheduledBy(await resolveCreatedIssueExecutionPolicy(req, companyId, createAssignmentScope.projectId, createBody.executionPolicy), actor.actorType);\n" +
  "        await assertCanManageIssueMonitor(access, req, companyId, createBody.assigneeAgentId ?? null, Boolean(executionPolicy?.monitor));\n" +
  "        const issueId = randomUUID();\n" +
  "        const sourceTrust = await sourceTrustForActorWrite({\n" +
  "            id: issueId,\n" +
  "            companyId,\n" +
  "            projectId: createAssignmentScope.projectId,\n" +
  "            executionPolicy,\n" +
  "        }, actor);\n" +
  "        let deduplicationReason = null;\n";

// routes/issues.js lines 9703-9766 (core 2026.1117.0, verbatim), POST /issues/:id/children: the same
// check for a subtask, whose parent lookup checks only the company.
const CHILD_ROUTE_2026_1117_0 =
  "        if (!sanitizedBody)\n" +
  "            return;\n" +
  "        const normalizedAssigneeAgentId = await normalizeIssueAssigneeAgentReference(parent.companyId, sanitizedBody.assigneeAgentId, { actorType: req.actor.type });\n" +
  "        await assertNoAgentDelegationCycle({\n" +
  "            actorType: req.actor.type,\n" +
  "            actorAgentId: req.actor.agentId,\n" +
  "            parentIssueId: parent.id,\n" +
  "            assigneeAgentId: normalizedAssigneeAgentId ?? null,\n" +
  "        });\n" +
  "        const createBody = {\n" +
  "            ...sanitizedBody,\n" +
  "            ...(normalizedAssigneeAgentId !== undefined\n" +
  "                ? { assigneeAgentId: normalizedAssigneeAgentId }\n" +
  "                : {}),\n" +
  "        };\n" +
  "        // Board users nest freely, and watchdog follow-ups are located by parent.\n" +
  "        // Other agents build at most parent → child trees: a child of a child is\n" +
  "        // placed beside it instead (never rejected).\n" +
  "        const childSerializationContext = await resolveWatchdogFollowUpSerializationContext(req, parent);\n" +
  "        const childParentDepthPolicy = req.actor.type === \"board\" ||\n" +
  "            childSerializationContext ||\n" +
  "            (await resolveTaskWatchdogMutationScope(db, req.actor)).kind === \"watchdog\"\n" +
  "            ? \"allow_nested\"\n" +
  "            : \"flatten\";\n" +
  "        const childPlacement = await resolveRouteParentPlacement(parent.companyId, parent.id, childParentDepthPolicy);\n" +
  "        if (req.actor.type === \"agent\" &&\n" +
  "            childPlacement.effectiveParentId &&\n" +
  "            childPlacement.effectiveParentId !== parent.id) {\n" +
  "            const placedParent = await svc.getById(childPlacement.effectiveParentId);\n" +
  "            if (!placedParent ||\n" +
  "                (!isTaskBridgeKeyActor(req) &&\n" +
  "                    !(await assertIssueWriteInfluenceAllowed(req, res, placedParent)))) {\n" +
  "                if (!res.headersSent)\n" +
  "                    res.status(404).json({ error: \"Parent issue not found\" });\n" +
  "                return;\n" +
  "            }\n" +
  "        }\n" +
  "        const childAssignmentScope = {\n" +
  "            projectId: await resolveCreateAssignmentProjectId({ ...createBody, companyId: parent.companyId, parentId: parent.id }),\n" +
  "            parentIssueId: childPlacement.effectiveParentId,\n" +
  "            assigneeAgentId: createBody.assigneeAgentId ?? null,\n" +
  "            assigneeUserId: createBody.assigneeUserId ?? null,\n" +
  "        };\n" +
  "        await assertTaskBridgeCreateAllowed(req, parent.companyId, childAssignmentScope);\n" +
  "        if (req.actor.type === \"agent\" ||\n" +
  "            sanitizedBody.assigneeAgentId ||\n" +
  "            sanitizedBody.assigneeUserId) {\n" +
  "            await assertCanAssignTasks(req, parent.companyId, childAssignmentScope);\n" +
  "        }\n" +
  "        await assertIssueEnvironmentSelection(parent.companyId, createBody.executionWorkspaceSettings?.environmentId);\n" +
  "        const actor = getActorInfo(req);\n" +
  "        const serializationContext = childSerializationContext;\n" +
  "        const currentSerializedChild = serializationContext\n" +
  "            ? await findCurrentSerializedWatchdogChild(parent)\n" +
  "            : null;\n" +
  "        const executionPolicy = applyActorMonitorScheduledBy(await resolveCreatedIssueExecutionPolicy(req, parent.companyId, childAssignmentScope.projectId, createBody.executionPolicy), actor.actorType);\n" +
  "        await assertCanManageIssueMonitor(access, req, parent.companyId, createBody.assigneeAgentId ?? null, Boolean(executionPolicy?.monitor));\n" +
  "        const issueId = randomUUID();\n" +
  "        const sourceTrust = await sourceTrustForActorWrite({\n" +
  "            id: issueId,\n" +
  "            companyId: parent.companyId,\n" +
  "            projectId: childAssignmentScope.projectId,\n" +
  "            executionPolicy,\n" +
  "        }, actor);\n";

// routes/issues.js lines 9899-9957 (core 2026.1117.0, verbatim; unchanged since 2026.1012.0), POST
// /issues/:id/accepted-plan-decompositions: each requested child is checked only when it names an assignee.
const PLAN_ROUTE_2026_1117_0 =
  "        const sourceIssueId = req.params.id;\n" +
  "        const sourceIssue = await getAccessibleResource(req, res, svc.getById(sourceIssueId), \"Issue not found\");\n" +
  "        if (!sourceIssue)\n" +
  "            return;\n" +
  "        if (!(await assertAgentIssueMutationAllowed(req, res, sourceIssue)))\n" +
  "            return;\n" +
  "        const requestedChildren = [];\n" +
  "        for (const child of req.body.children) {\n" +
  "            const sanitizedChild = await sanitizeIssueCreateAttribution(db, req, res, sourceIssue.companyId, child, {\n" +
  "                surface: \"issues.accepted_plan_decomposition\",\n" +
  "                entityId: sourceIssue.id,\n" +
  "            });\n" +
  "            if (!sanitizedChild)\n" +
  "                return;\n" +
  "            const normalizedAssigneeAgentId = await normalizeIssueAssigneeAgentReference(sourceIssue.companyId, sanitizedChild.assigneeAgentId, { actorType: req.actor.type });\n" +
  "            const childBody = {\n" +
  "                ...sanitizedChild,\n" +
  "                ...(normalizedAssigneeAgentId !== undefined\n" +
  "                    ? { assigneeAgentId: normalizedAssigneeAgentId }\n" +
  "                    : {}),\n" +
  "            };\n" +
  "            requestedChildren.push(childBody);\n" +
  "            assertNoAgentHostWorkspaceCommandMutation(req, collectIssueWorkspaceCommandPaths(childBody));\n" +
  "            if (childBody.assigneeAgentId || childBody.assigneeUserId) {\n" +
  "                await assertCanAssignTasks(req, sourceIssue.companyId, {\n" +
  "                    projectId: childBody.projectId ?? sourceIssue.projectId ?? null,\n" +
  "                    parentIssueId: sourceIssue.id,\n" +
  "                    assigneeAgentId: childBody.assigneeAgentId ?? null,\n" +
  "                    assigneeUserId: childBody.assigneeUserId ?? null,\n" +
  "                });\n" +
  "            }\n" +
  "            await assertIssueEnvironmentSelection(sourceIssue.companyId, childBody.executionWorkspaceSettings?.environmentId);\n" +
  "        }\n" +
  "        const actor = getActorInfo(req);\n" +
  "        const normalizedChildren = [];\n" +
  "        for (const child of requestedChildren) {\n" +
  "            const executionPolicy = applyActorMonitorScheduledBy(normalizeIssueExecutionPolicy(child.executionPolicy), actor.actorType);\n" +
  "            await assertCanManageIssueMonitor(access, req, sourceIssue.companyId, child.assigneeAgentId ?? null, Boolean(executionPolicy?.monitor));\n" +
  "            const childIssueId = randomUUID();\n" +
  "            const sourceTrust = await sourceTrustForActorWrite({\n" +
  "                id: childIssueId,\n" +
  "                companyId: sourceIssue.companyId,\n" +
  "                projectId: child.projectId ?? sourceIssue.projectId ?? null,\n" +
  "                executionPolicy,\n" +
  "            }, actor);\n" +
  "            normalizedChildren.push({\n" +
  "                ...child,\n" +
  "                id: childIssueId,\n" +
  "                executionPolicy,\n" +
  "                ...(sourceTrust ? { sourceTrust } : {}),\n" +
  "                createdByAgentId: actor.agentId,\n" +
  "                createdByUserId: actor.actorType === \"user\" ? actor.actorId : null,\n" +
  "                actorRunId: actor.runId,\n" +
  "                actorResponsibleUserId: authenticatedActorResponsibleUserId(req),\n" +
  "                trustExplicitResponsibleUserId: actor.actorType === \"user\",\n" +
  "                actorAgentId: actor.agentId,\n" +
  "                actorUserId: actor.actorType === \"user\" ? actor.actorId : null,\n" +
  "            });\n" +
  "        }\n";

/**
 * Runs `slice` of a create route, patched with entry `id`, as the core would, with the route's
 * helpers stood in for: access.decide answers with `decision` and records the call,
 * assertCanAssignTasks records its call, and reaching the environment check means the route
 * went on to create the task. Resolves to the calls made and what the route threw, if anything.
 */
async function runPatchedCreateCheck(id, slice, { actor, body = {}, decision }) {
  const patched = applyToText(slice, PATCHES.find((entry) => entry.id === id)).text;
  const calls = [];
  const stubs = {
    req: { actor, body: { children: [body] } },
    res: {},
    db: {},
    access: { decide: async (input) => { calls.push(["decide", input]); return decision; } },
    forbidden: (message, details) => Object.assign(new Error(message), { status: 403, details }),
    authorizationDeniedDetails: (denied) => ({ reason: denied.reason }),
    companyId: "c1",
    createBody: body,
    rawCreateBody: body,
    // From core 2026.1117.0 both scopes take the parent the core places the task under
    // (resolveRouteParentPlacement): for a person, the one asked for.
    parentPlacement: { effectiveParentId: body.parentId ?? null },
    childPlacement: { effectiveParentId: "parent" },
    resolveCreateAssignmentProjectId: async (input) => input.projectId ?? null,
    assertTaskBridgeCreateAllowed: async () => {},
    assertCanAssignTasks: async (_req, companyId, scope) => { calls.push(["assertCanAssignTasks", companyId, scope]); },
    assertIssueEnvironmentSelection: async () => { calls.push(["created"]); },
    parent: { id: "parent", companyId: "c1", projectId: null },
    sanitizedBody: body,
    sourceIssue: { id: "source", companyId: "c1", projectId: "p-source" },
    sanitizeIssueCreateAttribution: async (_db, _req, _res, _companyId, child) => child,
    normalizeIssueAssigneeAgentReference: async (_companyId, agentId) => agentId,
    assertNoAgentHostWorkspaceCommandMutation: () => {},
    collectIssueWorkspaceCommandPaths: () => [],
  };
  // As runPatchedCreate does: the patched excerpt goes through a real module.
  const file = path.join(HERE, `.create-check-under-test-${process.pid}-${Math.random().toString(36).slice(2)}.mjs`);
  await writeFile(file, `export default async ({ ${Object.keys(stubs).join(", ")} }) => {\n${patched}\n};\n`);
  try {
    const { default: run } = await import(pathToFileURL(file).href);
    const error = await run(stubs).then(() => null, (thrown) => thrown);
    return { calls, error };
  } finally {
    await rm(file, { force: true });
  }
}

/** The statements of `excerpt` from the line starting with `from` up to the line starting with `to`. */
function statementsBetween(excerpt, from, to) {
  const start = excerpt.indexOf(from);
  const end = excerpt.indexOf(to, start);
  if (start < 0 || end < 0) throw new Error(`no ${from} … ${to} in the excerpt`);
  return excerpt.slice(start, end);
}

describe("visibility create patches", () => {
  const byId = (id) => PATCHES.find((patch) => patch.id === id);
  const SITES = [
    {
      id: "visibility-create-check",
      excerpt: CREATE_ROUTE_2026_1117_0,
      slice: statementsBetween(CREATE_ROUTE_2026_1117_0, "        const createAssignmentScope = {", "        const executionPolicy = "),
      body: { title: "t", projectId: "p-hidden", parentId: "t-hidden" },
      where: { projectId: "p-hidden", parentIssueId: "t-hidden" },
      agentChecked: true,
    },
    {
      id: "visibility-create-child-check",
      excerpt: CHILD_ROUTE_2026_1117_0,
      slice: statementsBetween(CHILD_ROUTE_2026_1117_0, "        const childAssignmentScope = {", "        const actor = getActorInfo(req);"),
      body: { title: "t" },
      where: { projectId: null, parentIssueId: "parent" },
      agentChecked: true,
    },
    {
      id: "visibility-create-plan-check",
      excerpt: PLAN_ROUTE_2026_1117_0,
      slice: statementsBetween(PLAN_ROUTE_2026_1117_0, "        const requestedChildren = [];", "        const actor = getActorInfo(req);"),
      body: { title: "t" },
      where: { projectId: "p-source", parentIssueId: "source" },
      // The core checks an agent's plan children only when one names an assignee.
      agentChecked: false,
    },
  ];
  const person = { type: "board", userId: "u1" };

  it("anchors once each on its own create route, imports nothing, and a second apply matches nothing", () => {
    for (const { id, excerpt } of SITES) {
      const patch = byId(id);
      expect(patch.standing).toContain("work-object visibility");
      expect(patch.upstream).toBeUndefined();
      expect(patch.expect).toBe(1);
      expect(patch.files).toEqual(["server/dist/routes/issues.js"]);
      for (const other of SITES) expect(countMatches(other.excerpt, patch.pattern)).toBe(other.id === id ? 1 : 0);
      const { text, count } = applyToText(excerpt, patch);
      expect(count).toBe(1);
      expect(text).toContain("} /* kyoube-visibility (docs/groups.md) */ else if (req.actor.type === \"board\") {");
      expect(text).not.toContain("/opt/kyoube");
      expect(countMatches(text, patch.pattern)).toBe(0);
    }
  });

  it("refuses a person's unassigned task for a visibility denial, asking the decision about where it goes", async () => {
    for (const { id, slice, body, where } of SITES) {
      for (const reason of ["deny_kyoube_visibility", "deny_kyoube_visibility_unavailable"]) {
        const decision = { allowed: false, reason, explanation: `refused: ${reason}` };
        const { calls, error } = await runPatchedCreateCheck(id, slice, { actor: person, body, decision });
        expect(error, `${id} ${reason}`).toMatchObject({ status: 403, message: `refused: ${reason}`, details: { reason } });
        // One decision, no core assignment check, nothing created.
        expect(calls, id).toEqual([["decide", {
          actor: person,
          action: "tasks:assign",
          resource: { type: "issue", companyId: "c1", issueId: null, ...where, assigneeAgentId: null, assigneeUserId: null },
          scope: expect.objectContaining({ ...where, assigneeAgentId: null, assigneeUserId: null }),
        }]]);
      }
    }
  });

  it("lets every other denial through, so an open company creates as the core does", async () => {
    for (const { id, slice, body } of SITES) {
      for (const decision of [{ allowed: false, reason: "deny_company_boundary", explanation: "no" }, { allowed: false, reason: "deny_missing_grant", explanation: "no" }, { allowed: true }]) {
        const { calls, error } = await runPatchedCreateCheck(id, slice, { actor: person, body, decision });
        expect(error).toBeNull();
        expect(calls.map(([name]) => name), `${id} ${decision.reason}`).toEqual(["decide", "created"]);
      }
    }
  });

  it("leaves an assigned creation and an agent's creation to the core's own check", async () => {
    const decision = { allowed: false, reason: "deny_kyoube_visibility", explanation: "would refuse" };
    for (const { id, slice, body, agentChecked } of SITES) {
      const assigned = await runPatchedCreateCheck(id, slice, { actor: person, body: { ...body, assigneeAgentId: "a1" }, decision });
      expect(assigned.error).toBeNull();
      expect(assigned.calls.map(([name]) => name), id).toEqual(["assertCanAssignTasks", "created"]);
      const byAgent = await runPatchedCreateCheck(id, slice, { actor: { type: "agent", agentId: "a2" }, body, decision });
      expect(byAgent.error).toBeNull();
      expect(byAgent.calls.map(([name]) => name), id).toEqual(agentChecked ? ["assertCanAssignTasks", "created"] : ["created"]);
    }
  });

  it("every patched route still parses", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "core-patches-visibility-create-"));
    try {
      for (const { id, excerpt } of SITES) {
        for (const [name, text] of [[`core-${id}`, excerpt], [id, applyToText(excerpt, byId(id)).text]]) {
          const file = path.join(dir, `${name}.mjs`);
          await writeFile(file, `async function f() {\n${text}}\n`);
          await promisify(execFile)(process.execPath, ["--check", file]);
        }
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

// app.js lines 503-537 (core 2026.1117.0, verbatim), in createApp: the plugin recovery hook, then the
// API router made and its first routes mounted. The gate goes right after the board mutation guard,
// before any task or project route.
const APP_API_2026_1117_0 =
  "    const managedBundledPluginKeys = managedAutoInstallKeys !== null\n" +
  "        ? bundledPluginInstalls.map((install) => install.pluginKey)\n" +
  "        : [];\n" +
  "    let runtimePluginLoader = null;\n" +
  "    // A sibling process can install a managed bundled plugin while this process\n" +
  "    // skips the mid-install row, then finish the row after this process's\n" +
  "    // loadAll() pass. The capabilities route may recover only those managed\n" +
  "    // bundles by starting their ready-but-unstarted worker lazily.\n" +
  "    const recoverManagedBundledPluginWorker = managedAutoInstallKeys !== null\n" +
  "        ? createManagedBundledPluginWorkerRecovery({\n" +
  "            managedBundledPluginKeys,\n" +
  "            workerManager,\n" +
  "            getLoader: () => runtimePluginLoader,\n" +
  "        })\n" +
  "        : undefined;\n" +
  "    // Mount API routes\n" +
  "    const api = Router();\n" +
  "    const agentAvatars = agentAvatarRoutes();\n" +
  "    api.use(agentAvatars.router);\n" +
  "    api.use(boardMutationGuard());\n" +
  "    api.use(\"/health\", health);\n" +
  "    api.use(openApiRoutes());\n" +
  "    api.use(\"/cloud\", cloudRoutes());\n" +
  "    api.use(\"/companies\", companyRoutes(db, opts.storageService));\n" +
  "    api.use(llmRoutes(db));\n" +
  "    api.use(folderRoutes(db));\n" +
  "    api.use(companySkillRoutes(db, { pluginWorkerManager: workerManager }));\n" +
  "    api.use(companySkillPolicyRoutes(db));\n" +
  "    api.use(inboxAgentPolicyRoutes(db));\n" +
  "    api.use(agentCommentaryRoutes(db));\n" +
  "    api.use(agentChatMessageRoutes(db));\n" +
  "    api.use(builtInAgentRoutes(db));\n" +
  "    api.use(summarySlotRoutes(db));\n" +
  "    api.use(statusCardRoutes(db));\n" +
  "    api.use(teamsCatalogRoutes(db));\n";

const GATE_IMPORTS = ["/opt/kyoube/visibility/decide.mjs", "./services/authorization.js", "./services/projects.js", "@paperclipai/db", "drizzle-orm"];

/**
 * Mounts the API router's first routes, patched with `visibility-route-gate`, as createApp would,
 * with each of the gate's imports pointed at a stand-in: the visibility module's routeGate asks the
 * decision about every task the ref names and answers 404 for a visibility denial (or no module, with
 * `moduleMissing`), the authorization service answers with `answer` and records each question, and
 * the database holds `rows`. Resolves to what was mounted, the decisions asked, what the stand-in
 * coreLookups was given, and `request(path, req)`, which runs the gate mounted at `path` and resolves
 * to the response and how often `next` was called.
 */
async function runPatchedGate({ answer = { allowed: true, reason: "allow_company_member" }, rows = [], moduleMissing = false } = {}) {
  const stamp = `${process.pid}-${Math.random().toString(36).slice(2)}`;
  const file = (name) => path.join(HERE, `.gate-${name}-under-test-${stamp}.mjs`);
  const stubs = {
    "/opt/kyoube/visibility/decide.mjs": moduleMissing ? null :
      "export const seen = [];\n" +
      "export const kinds = [];\n" +
      "export function coreLookups(input) { seen.push(input); return { findIssues: async (ref) => input.db.rows.filter((row) => row.id === ref || row.identifier === ref), findProjects: async (ref) => input.db.rows.filter((row) => row.id === ref) }; }\n" +
      "export function routeGate(deps) { return async (kind, req, res, next) => {\n" +
      "  kinds.push(kind);\n" +
      "  const rows = kind === \"issue\" ? await deps.findIssues(req.params.kyoubeRef) : await deps.findProjects(req.params.kyoubeRef, null);\n" +
      "  for (const row of rows) { const d = await deps.decide({ actor: req.actor, action: `${kind}:read`, resource: { type: kind, companyId: row.companyId, [kind === \"issue\" ? \"issueId\" : \"projectId\"]: row.id } });\n" +
      "    if (!d.allowed && (d.reason === \"deny_kyoube_visibility\" || d.reason === \"deny_kyoube_visibility_unavailable\")) { res.status(404).json({ error: \"Issue not found\" }); return; } }\n" +
      "  next(); }; }\n",
    "./services/authorization.js": "export function authorizationService(db) { return { decide: async (input) => db.decide(input) }; }\n",
    "./services/projects.js": "export function projectService(db) { return { resolveByReference: async () => ({ project: null, ambiguous: false }), db }; }\n",
    // Core 2026.1117.0's @paperclipai/db still exports pipelineCases and pipelines (its tables stay), so the stand-in does too: the gate must not hand them on.
    "@paperclipai/db": `export const issues = { name: "issues" }; export const projects = { name: "projects" }; export const toolConnections = { name: "tool_connections" }; export const heartbeatRuns = { name: "heartbeat_runs" }; export const toolInvocations = { name: "tool_invocations" }; export const cases = { name: "cases" }; export const chatEndpoints = { name: "chat_endpoints" }; export const decisions = { name: "decisions" }; export const decisionTargetIssues = { name: "decision_target_issues" }; export const feedbackExports = { name: "feedback_exports" }; export const approvals = { name: "approvals" }; export const routines = { name: "routines" }; export const routineTriggers = { name: "routine_triggers" }; export const statusCards = { name: "status_cards" }; export const agents = { name: "agents" }; export const companySecrets = { name: "company_secrets" }; export const environmentLeases = { name: "environment_leases" }; export const responsibilities = { name: "responsibilities" }; export const responsibilityAreas = { name: "responsibility_areas" }; export const responsibilityDashboardVersions = { name: "responsibility_dashboard_versions" }; export const pipelineCases = { name: "pipeline_cases" }; export const pipelines = { name: "pipelines" };\n`,
    "drizzle-orm": "export const eq = (column, value) => ({ eq: [column, value] }); export const and = (...conditions) => ({ and: conditions });\n",
  };
  const files = Object.fromEntries(GATE_IMPORTS.map((specifier, index) => [specifier, file(`import${index}`)]));
  let patched = applyToText(statementsBetween(APP_API_2026_1117_0, "    const api = Router();", "    api.use(openApiRoutes());"), PATCHES.find((entry) => entry.id === "visibility-route-gate")).text;
  for (const specifier of GATE_IMPORTS) patched = patched.replace(`import(${JSON.stringify(specifier)})`, `import(${JSON.stringify(pathToFileURL(files[specifier]).href)})`);
  const appFile = file("app");
  for (const specifier of GATE_IMPORTS) if (stubs[specifier] !== null) await writeFile(files[specifier], stubs[specifier]);
  await writeFile(appFile, `export default (db, Router, agentAvatarRoutes, boardMutationGuard, health) => {\n${patched}return api;\n};\n`);
  try {
    const { default: mount } = await import(pathToFileURL(appFile).href);
    const decisions = [];
    const db = { rows, decide: async (input) => { decisions.push(input); return answer; } };
    const api = { mounted: [], use(...args) { this.mounted.push(args); } };
    mount(db, () => api, () => ({ router: "avatars" }), () => "guard", "health");
    // Runs every gate mounted at `at`, in order, as Express does: the next one only when the one
    // before passed the request on. `nexts` counts how often the last one reached passed it on.
    const request = async (at, req) => {
      const handlers = api.mounted.filter(([where]) => where === at).map(([, handler]) => handler);
      if (handlers.length === 0) throw new Error(`nothing is mounted at ${at}`);
      const res = fakeResponse();
      let nexts = 0;
      for (const handler of handlers) {
        nexts = 0;
        await handler(req, res, () => { nexts += 1; });
        if (nexts === 0) break;
      }
      return { res, nexts };
    };
    // The gate loads on a person's first request; the stand-in module is read back for what it was given.
    const seen = async () => (moduleMissing ? null : (await import(pathToFileURL(files[GATE_IMPORTS[0]]).href)).seen);
    const kinds = async () => (moduleMissing ? null : (await import(pathToFileURL(files[GATE_IMPORTS[0]]).href)).kinds);
    return { api, db, decisions, seen, kinds, request, cleanup: async () => { for (const at of [appFile, ...Object.values(files)]) await rm(at, { force: true }); } };
  } catch (error) {
    for (const at of [appFile, ...Object.values(files)]) await rm(at, { force: true });
    throw error;
  }
}

describe("visibility route gate patch", () => {
  const byId = (id) => PATCHES.find((patch) => patch.id === id);
  const gate = byId("visibility-route-gate");
  const person = { type: "board", userId: "u1" };
  const T = "33333333-3333-4333-8333-333333333333";
  const rows = [{ id: T, identifier: "PAP-17", companyId: "c1" }];
  /** The core's tables the lookups are handed, as the stand-in @paperclipai/db exports them. */
  const ALL_TABLES = Object.fromEntries(
    [["issues", "issues"], ["projects", "projects"], ["toolConnections", "tool_connections"], ["heartbeatRuns", "heartbeat_runs"], ["toolInvocations", "tool_invocations"], ["cases", "cases"], ["chatEndpoints", "chat_endpoints"], ["decisions", "decisions"], ["decisionTargetIssues", "decision_target_issues"], ["feedbackExports", "feedback_exports"], ["approvals", "approvals"], ["routines", "routines"], ["routineTriggers", "routine_triggers"], ["statusCards", "status_cards"], ["agents", "agents"], ["companySecrets", "company_secrets"], ["environmentLeases", "environment_leases"], ["responsibilities", "responsibilities"], ["responsibilityAreas", "responsibility_areas"], ["responsibilityDashboardVersions", "responsibility_dashboard_versions"]].map(([key, name]) => [key, { name }]),
  );
  const runs = [];
  const run = async (options) => {
    const started = await runPatchedGate(options);
    runs.push(started);
    return started;
  };
  beforeEach(() => {
    delete globalThis.__kyoubeVisibilityGateLastLog;
  });
  afterEach(async () => {
    for (const started of runs.splice(0)) await started.cleanup();
  });

  it("anchors once on the board mutation guard, after it and before every route, and a second apply matches nothing", () => {
    expect(gate.standing).toContain("work-object visibility");
    expect(gate.upstream).toBeUndefined();
    expect(gate.expect).toBe(1);
    expect(gate.files).toEqual(["server/dist/app.js"]);
    expect(countMatches(APP_API_2026_1117_0, gate.pattern)).toBe(1);
    const { text, count } = applyToText(APP_API_2026_1117_0, gate);
    expect(count).toBe(1);
    expect(text.split("kyoube-visibility").length - 1).toBe(1);
    expect(text).toContain("    api.use(boardMutationGuard());\n    /* kyoube-visibility (docs/groups.md) */ {");
    expect(text.indexOf("kyoube-visibility")).toBeLessThan(text.indexOf('api.use("/health", health);'));
    for (const specifier of GATE_IMPORTS) expect(text).toContain(`import(${JSON.stringify(specifier)})`);
    for (const [, at] of ROUTE_GATE_PATHS) expect(text).toContain(JSON.stringify(at));
    expect(countMatches(text, gate.pattern)).toBe(0);
  });

  it("mounts the gate on every task and project prefix, the company-wide reads and a run's tool decisions, between the guard and the first route", async () => {
    const { api } = await run();
    expect(api.mounted.map(([first]) => first)).toEqual(["avatars", "guard", ...ROUTE_GATE_PATHS.map(([, at]) => at), "/health"]);
    expect(ROUTE_GATE_PATHS.map(([kind]) => kind)).toEqual(["headless_issue_action", "headless_issue_action", "headless_issue_action", "headless_issue_action", "headless_issue_action", "headless_issue_action", "headless_issue_action", "headless_issue_action", "headless_issue_action", "headless_issue_action", "headless_issue_action", "mcp_app_tool_call", "mcp_app_task", "mcp_app_task", "responsibility_issue", "responsibility_issue", "responsibility_issue", "responsibility_issue", "issue", "issue", "issue", "project", "project", "company", "company", "tool_connection", "tool_run", "case", "chat_endpoint", "company", "company_write", "company", "company", "decision", "company_write", "company_write", "company_write", "company", "company", "feedback_trace", "issue_company", "decision_source", "decision_source", "decision_source", "decision_source", "approval", "company", "company_write", "routine", "routine_trigger", "company", "company_write", "status_card", "company", "company_write", "agent_runtime", "agent_runtime", "run_request", "company_write", "company_write", "company_write", "company", "company_write", "company", "company_write", "company", "company_write", "secret_usage", "company_write", "company", "environment_lease", "environment_lease_list", "company_write", "company", "company", "company_write", "company", "company_write", "company_write", "company_write", "headless_issue_list", "company", "company", "company", "company_write", "company", "company_write", "company", "company_write", "company", "responsibility", "responsibility_area", "responsibility_dashboard_version"]);
  });

  // Core 2026.1207.0's headless task actions, mounted first so they answer before the task gate: a
  // person restricted in the task's company is refused them whatever the ref names.
  const HEADLESS_TASK_PATHS = ["claim", "assign", "handoff", "cancel", "reopen", "dependencies", "ask", "confirm", "approve", "reject", "kv-labels"].map((action) => ["headless_issue_action", `/issues/:kyoubeRef/${action}`, { kyoubeRef: T }]);
  // Core 2026.1207.0's MCP app views and Responsibilities under a task, also mounted before the task gate:
  // the views answer a hidden task as the core answers a missing one, and the Responsibilities refuse a
  // restricted person whatever the ref names.
  const BEFORE_ISSUE_PATHS = [
    ...HEADLESS_TASK_PATHS,
    ["mcp_app_tool_call", "/issues/:kyoubeRef/mcp-app-views/:kyoubeViewRef/tool-calls", { kyoubeRef: T, kyoubeViewRef: T }],
    ["mcp_app_task", "/issues/:kyoubeRef/mcp-app-views", { kyoubeRef: T }],
    ["mcp_app_task", "/issues/:kyoubeRef/tool-call-progress", { kyoubeRef: T }],
    ...["automation-conversation", "automation-proposals", "bar-proposals", "dashboard-changes"].map((prefix) => ["responsibility_issue", `/issues/:kyoubeRef/${prefix}`, { kyoubeRef: T }]),
  ];
  const FIRST_WIDE = BEFORE_ISSUE_PATHS.length + 5;

  // The paths after the headless task actions and the five task and project prefixes, each with the params its gate reads.
  const WIDE_PATHS = [
    ["company", "/companies/:kyoubeCompanyId/artifacts", { kyoubeCompanyId: "c1" }],
    ["company", "/companies/:kyoubeCompanyId/tools/action-requests", { kyoubeCompanyId: "c1" }],
    ["tool_connection", "/tool-connections/:kyoubeRef/activity", { kyoubeRef: T }],
    ["tool_run", "/companies/:kyoubeCompanyId/tools/runs/:kyoubeRef/decisions", { kyoubeCompanyId: "c1", kyoubeRef: T }],
    ["case", "/cases/:kyoubeRef", { kyoubeRef: T }],
    ["chat_endpoint", "/chat-endpoints/:kyoubeRef", { kyoubeRef: T }],
    ["company", "/companies/:kyoubeCompanyId/agents/:kyoubeAgentRef/grok-binding", { kyoubeCompanyId: "c1", kyoubeAgentRef: T }],
    ["company_write", "/companies/:kyoubeCompanyId/observability", { kyoubeCompanyId: "c1" }],
    ["company", "/companies/:kyoubeCompanyId/attention/history", { kyoubeCompanyId: "c1" }],
    ["company", "/companies/:kyoubeCompanyId/decisions", { kyoubeCompanyId: "c1" }],
    ["decision", "/decisions/:kyoubeRef", { kyoubeRef: T }],
    ["company_write", "/companies/:kyoubeCompanyId/export", { kyoubeCompanyId: "c1" }],
    ["company_write", "/companies/:kyoubeCompanyId/exports", { kyoubeCompanyId: "c1" }],
    ["company_write", "/companies/:kyoubeCompanyId/imports", { kyoubeCompanyId: "c1" }],
    ["company", "/companies/:kyoubeCompanyId/decision-training", { kyoubeCompanyId: "c1" }],
    ["company", "/companies/:kyoubeCompanyId/feedback-traces", { kyoubeCompanyId: "c1" }],
    ["feedback_trace", "/feedback-traces/:kyoubeRef", { kyoubeRef: T }],
    ["issue_company", "/issues/:kyoubeRef/decision-receipts", { kyoubeRef: T }],
    ["decision_source", "/companies/:kyoubeCompanyId/decision-triage/:kyoubeSourceKind/:kyoubeRef", { kyoubeCompanyId: "c1", kyoubeSourceKind: "decision", kyoubeRef: T }],
    ["decision_source", "/companies/:kyoubeCompanyId/decision-retention/:kyoubeSourceKind/:kyoubeRef", { kyoubeCompanyId: "c1", kyoubeSourceKind: "decision", kyoubeRef: T }],
    ["decision_source", "/companies/:kyoubeCompanyId/decision-queues/:kyoubeQueueKey/items/:kyoubeSourceKind/:kyoubeRef", { kyoubeCompanyId: "c1", kyoubeQueueKey: "prs", kyoubeSourceKind: "decision", kyoubeRef: T }],
    ["decision_source", "/companies/:kyoubeCompanyId/decision-queues/:kyoubeQueueKey/items", { kyoubeCompanyId: "c1", kyoubeQueueKey: "prs" }],
    ["approval", "/approvals/:kyoubeRef", { kyoubeRef: T }],
    ["company", "/companies/:kyoubeCompanyId/routines", { kyoubeCompanyId: "c1" }],
    ["company_write", "/companies/:kyoubeCompanyId/routines", { kyoubeCompanyId: "c1" }],
    ["routine", "/routines/:kyoubeRef", { kyoubeRef: T }],
    ["routine_trigger", "/routine-triggers/:kyoubeRef", { kyoubeRef: T }],
    ["company", "/companies/:kyoubeCompanyId/status-cards", { kyoubeCompanyId: "c1" }],
    ["company_write", "/companies/:kyoubeCompanyId/status-cards", { kyoubeCompanyId: "c1" }],
    ["status_card", "/status-cards/:kyoubeRef", { kyoubeRef: T }],
    ["company", "/companies/:kyoubeCompanyId/summary-slots", { kyoubeCompanyId: "c1" }],
    ["company_write", "/companies/:kyoubeCompanyId/summary-slots", { kyoubeCompanyId: "c1" }],
    ["agent_runtime", "/agents/:kyoubeRef/task-sessions", { kyoubeRef: T }],
    ["agent_runtime", "/agents/:kyoubeRef/runtime-state", { kyoubeRef: T }],
    ["run_request", "/heartbeat-runs/:kyoubeRef/runtime-requests", { kyoubeRef: T }],
    ["company_write", "/companies/:kyoubeCompanyId/email/send", { kyoubeCompanyId: "c1" }],
    ["company_write", "/companies/:kyoubeCompanyId/skills/browse-project", { kyoubeCompanyId: "c1" }],
    ["company_write", "/companies/:kyoubeCompanyId/skills/scan-projects", { kyoubeCompanyId: "c1" }],
    ["company", "/companies/:kyoubeCompanyId/secret-proposals", { kyoubeCompanyId: "c1" }],
    ["company_write", "/companies/:kyoubeCompanyId/secret-proposals", { kyoubeCompanyId: "c1" }],
    ["company", "/companies/:kyoubeCompanyId/accounting", { kyoubeCompanyId: "c1" }],
    ["company_write", "/companies/:kyoubeCompanyId/accounting", { kyoubeCompanyId: "c1" }],
    ["company", "/companies/:kyoubeCompanyId/skills/:kyoubeSkillRef/test-runs", { kyoubeCompanyId: "c1", kyoubeSkillRef: "s1" }],
    ["company_write", "/companies/:kyoubeCompanyId/skills/:kyoubeSkillRef/test-runs/:kyoubeRunRef", { kyoubeCompanyId: "c1", kyoubeSkillRef: "s1", kyoubeRunRef: T }],
    ["secret_usage", "/secrets/:kyoubeRef/usage", { kyoubeRef: T }],
    ["company_write", "/companies/:kyoubeCompanyId/teams/catalog", { kyoubeCompanyId: "c1" }],
    ["company", "/companies/:kyoubeCompanyId/users/:kyoubeUserSlug/profile", { kyoubeCompanyId: "c1", kyoubeUserSlug: "u1" }],
    ["environment_lease", "/environment-leases/:kyoubeRef", { kyoubeRef: T }],
    ["environment_lease_list", "/environments/:kyoubeRef/leases", { kyoubeRef: T }],
    ["company_write", "/companies/:kyoubeCompanyId/built-in-agents/:kyoubeKey/routines", { kyoubeCompanyId: "c1", kyoubeKey: "summarizer" }],
    // Core 2026.1207.0: the headless API's company-wide reads and writes, the Inbox's run history and the
    // assigned-work invariant, and the headless API's task list.
    ["company", "/companies/:kyoubeCompanyId/events", { kyoubeCompanyId: "c1" }],
    ["company", "/companies/:kyoubeCompanyId/channels", { kyoubeCompanyId: "c1" }],
    ["company_write", "/companies/:kyoubeCompanyId/channels", { kyoubeCompanyId: "c1" }],
    ["company", "/companies/:kyoubeCompanyId/schedules", { kyoubeCompanyId: "c1" }],
    ["company_write", "/companies/:kyoubeCompanyId/schedules", { kyoubeCompanyId: "c1" }],
    ["company_write", "/companies/:kyoubeCompanyId/tasks/claim", { kyoubeCompanyId: "c1" }],
    ["company_write", "/companies/:kyoubeCompanyId/issues/batch", { kyoubeCompanyId: "c1" }],
    ["headless_issue_list", "/companies/:kyoubeCompanyId/issues", { kyoubeCompanyId: "c1" }],
    ["company", "/companies/:kyoubeCompanyId/attention/run-history", { kyoubeCompanyId: "c1" }],
    ["company", "/companies/:kyoubeCompanyId/assigned-work-invariant", { kyoubeCompanyId: "c1" }],
    // Core 2026.1207.0's Responsibilities: the company's reads and writes, one responsibility, one area and
    // one dashboard version.
    ["company", "/companies/:kyoubeCompanyId/responsibilities", { kyoubeCompanyId: "c1" }],
    ["company_write", "/companies/:kyoubeCompanyId/responsibilities", { kyoubeCompanyId: "c1" }],
    ["company", "/companies/:kyoubeCompanyId/responsibility-areas", { kyoubeCompanyId: "c1" }],
    ["company_write", "/companies/:kyoubeCompanyId/responsibility-areas", { kyoubeCompanyId: "c1" }],
    ["company", "/companies/:kyoubeCompanyId/responsibility-dashboard", { kyoubeCompanyId: "c1" }],
    ["company_write", "/companies/:kyoubeCompanyId/responsibility-dashboard", { kyoubeCompanyId: "c1" }],
    ["company", "/companies/:kyoubeCompanyId/responsibility-links", { kyoubeCompanyId: "c1" }],
    ["responsibility", "/responsibilities/:kyoubeRef", { kyoubeRef: T }],
    ["responsibility_area", "/responsibility-areas/:kyoubeRef", { kyoubeRef: T }],
    ["responsibility_dashboard_version", "/responsibility-dashboard-versions/:kyoubeRef", { kyoubeRef: T }],
  ];

  it("gates exactly the reads that show hidden tasks' content, in the one replacement with its one marker", () => {
    expect(ROUTE_GATE_PATHS.slice(0, BEFORE_ISSUE_PATHS.length)).toEqual(BEFORE_ISSUE_PATHS.map(([kind, at]) => [kind, at]));
    expect(ROUTE_GATE_PATHS.slice(BEFORE_ISSUE_PATHS.length, FIRST_WIDE).map(([kind]) => kind)).toEqual(["issue", "issue", "issue", "project", "project"]);
    expect(ROUTE_GATE_PATHS.slice(FIRST_WIDE)).toEqual(WIDE_PATHS.map(([kind, at]) => [kind, at]));
    const { text, count } = applyToText(APP_API_2026_1117_0, gate);
    expect(count).toBe(1);
    expect(text.split("kyoube-visibility").length - 1).toBe(1);
    for (const entry of [...ROUTE_GATE_PATHS.slice(0, BEFORE_ISSUE_PATHS.length), ...ROUTE_GATE_PATHS.slice(FIRST_WIDE)]) expect(text).toContain(JSON.stringify(entry).replaceAll(",", ", "));
  });

  it("hands the gate each path's kind, and the lookups the core's tables and `and`", async () => {
    const { request, seen, kinds } = await run({ rows });
    for (const [at, params] of new Map([...BEFORE_ISSUE_PATHS, ...WIDE_PATHS].map(([, at, params]) => [at, params]))) {
      expect((await request(at, { actor: person, method: "GET", params })).nexts, at).toBe(1);
    }
    expect(await kinds()).toEqual(["headless_issue_action", "headless_issue_action", "headless_issue_action", "headless_issue_action", "headless_issue_action", "headless_issue_action", "headless_issue_action", "headless_issue_action", "headless_issue_action", "headless_issue_action", "headless_issue_action", "mcp_app_tool_call", "mcp_app_task", "mcp_app_task", "responsibility_issue", "responsibility_issue", "responsibility_issue", "responsibility_issue", "company", "company", "tool_connection", "tool_run", "case", "chat_endpoint", "company", "company_write", "company", "company", "decision", "company_write", "company_write", "company_write", "company", "company", "feedback_trace", "issue_company", "decision_source", "decision_source", "decision_source", "decision_source", "approval", "company", "company_write", "routine", "routine_trigger", "company", "company_write", "status_card", "company", "company_write", "agent_runtime", "agent_runtime", "run_request", "company_write", "company_write", "company_write", "company", "company_write", "company", "company_write", "company", "company_write", "secret_usage", "company_write", "company", "environment_lease", "environment_lease_list", "company_write", "company", "company", "company_write", "company", "company_write", "company_write", "company_write", "headless_issue_list", "company", "company", "company", "company_write", "company", "company_write", "company", "company_write", "company", "responsibility", "responsibility_area", "responsibility_dashboard_version"]);
    const [given] = await seen();
    expect(given.tables).toEqual(ALL_TABLES);
    expect(given.ops.and("a", "b")).toEqual({ and: ["a", "b"] });
  });

  it("refuses every person the gated reads, and the writes under them, with the gate's own answer when the module cannot be loaded, and lets agents through", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const { request } = await run({ rows, moduleMissing: true });
      const answers = {
        company: [403, "Company scope is outside this actor's authorization boundary"],
        tool_connection: [403, "Tool connection activity is outside this actor's authorization boundary"],
        tool_run: [404, "Run not found"],
        case: [403, "Case is outside this actor's authorization boundary"],
        chat_endpoint: [403, "Chat endpoint is outside this actor's authorization boundary"],
        company_write: [403, "Company-wide settings are outside this actor's authorization boundary"],
        decision: [404, "Decision not found"],
        decision_source: [404, "Attention source not found"],
        feedback_trace: [404, "Feedback trace not found"],
        issue_company: [403, "Company scope is outside this actor's authorization boundary"],
        approval: [403, "Approvals are outside this actor's authorization boundary"],
        routine: [403, "Routines are outside this actor's authorization boundary"],
        routine_trigger: [403, "Routines are outside this actor's authorization boundary"],
        status_card: [403, "Status cards are outside this actor's authorization boundary"],
        agent_runtime: [403, "Agent runtime state is outside this actor's authorization boundary"],
        run_request: [404, "Heartbeat run not found"],
        secret_usage: [403, "Secret usage is outside this actor's authorization boundary"],
        environment_lease: [404, "Environment lease not found"],
        environment_lease_list: [403, "Environment leases are outside this actor's authorization boundary"],
        headless_issue_list: [403, "Company scope is outside this actor's authorization boundary"],
        headless_issue_action: [403, "Headless task actions are outside this actor's authorization boundary"],
        mcp_app_task: [404, "Task not found"],
        mcp_app_tool_call: [404, "Task not found"],
        responsibility_issue: [403, "Responsibilities are outside this actor's authorization boundary"],
        responsibility: [403, "Responsibilities are outside this actor's authorization boundary"],
        responsibility_area: [403, "Responsibilities are outside this actor's authorization boundary"],
        responsibility_dashboard_version: [403, "Responsibilities are outside this actor's authorization boundary"],
      };
      for (const [, at, params] of [...BEFORE_ISSUE_PATHS, ...WIDE_PATHS]) {
        // The fallback answers without looking at the method: a write is refused as a read is, by the
        // first gate mounted at the path (where `company` and `company_write` share one, `company`).
        const [kind] = [...BEFORE_ISSUE_PATHS, ...WIDE_PATHS].find(([, path]) => path === at);
        for (const method of ["GET", "POST", "DELETE"]) {
          const { res, nexts } = await request(at, { actor: person, method, params });
          expect(res, `${method} ${at}`).toMatchObject({ statusCode: answers[kind][0], sent: true, body: { error: answers[kind][1] } });
          expect(nexts).toBe(0);
        }
        const byAgent = await request(at, { actor: { type: "agent", agentId: "a1" }, method: "GET", params });
        expect([byAgent.res.sent, byAgent.nexts], at).toEqual([false, 1]);
      }
      expect(ROUTE_GATE_FALLBACK).toEqual({ issue: { status: 404, error: "Issue not found" }, project: { status: 404, error: "Project not found" }, ...Object.fromEntries(Object.entries(answers).map(([kind, [status, message]]) => [kind, { status, error: message }])) });
      expect(Object.keys(ROUTE_GATE_FALLBACK).sort()).toEqual([...new Set(ROUTE_GATE_PATHS.map(([kind]) => kind))].sort());
    } finally {
      error.mockRestore();
    }
  });

  it("answers 404 to a person's visibility denial and asks the core's own decision with createApp's database", async () => {
    for (const reason of ["deny_kyoube_visibility", "deny_kyoube_visibility_unavailable"]) {
      const { request, decisions, seen, db } = await run({ rows, answer: { allowed: false, reason } });
      for (const ref of [T, "PAP-17"]) {
        const { res, nexts } = await request("/issues/:kyoubeRef", { actor: person, params: { kyoubeRef: ref } });
        expect(res, `${reason} ${ref}`).toMatchObject({ statusCode: 404, sent: true, body: { error: "Issue not found" } });
        expect(nexts).toBe(0);
      }
      expect(decisions.map(({ actor, action, resource }) => [actor, action, resource.issueId])).toEqual([[person, "issue:read", T], [person, "issue:read", T]]);
      // The lookups get createApp's db, the core's tables, eq and the project resolver, once.
      const given = await seen();
      expect(given).toHaveLength(1);
      expect(given[0].db).toBe(db);
      expect(given[0].tables).toEqual(ALL_TABLES);
      expect(given[0].ops.eq("a", "b")).toEqual({ eq: ["a", "b"] });
      expect(typeof given[0].resolveProjectReference).toBe("function");
    }
  });

  it("passes every other denial, an allow, an unknown ref and an agent on to the core's route", async () => {
    for (const answer of [{ allowed: false, reason: "deny_company_boundary" }, { allowed: false, reason: "deny_missing_grant" }, { allowed: true, reason: "allow_company_member" }]) {
      const { request } = await run({ rows, answer });
      const { res, nexts } = await request("/issues/:kyoubeRef", { actor: person, params: { kyoubeRef: T } });
      expect(res.sent, answer.reason).toBe(false);
      expect(nexts).toBe(1);
    }
    const hidden = { rows, answer: { allowed: false, reason: "deny_kyoube_visibility" } };
    const unknown = await (await run(hidden)).request("/projects/:kyoubeRef", { actor: person, params: { kyoubeRef: "nothing" } });
    expect([unknown.res.sent, unknown.nexts]).toEqual([false, 1]);
    const { request, decisions } = await run(hidden);
    for (const actor of [{ type: "agent", agentId: "a1", companyId: "c1" }, { type: "none" }]) {
      const byAgent = await request("/issues/:kyoubeRef", { actor, params: { kyoubeRef: T } });
      expect([byAgent.res.sent, byAgent.nexts]).toEqual([false, 1]);
    }
    expect(decisions).toEqual([]);
  });

  it("answers 404 to every person and lets agents through when the module cannot be loaded, logging once a minute", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const { request } = await run({ rows, moduleMissing: true });
      for (const [at, kind] of [["/issues/:kyoubeRef", "Issue"], ["/projects/:kyoubeRef", "Project"]]) {
        const { res, nexts } = await request(at, { actor: person, params: { kyoubeRef: T } });
        expect(res).toMatchObject({ statusCode: 404, body: { error: `${kind} not found` } });
        expect(nexts).toBe(0);
      }
      const byAgent = await request("/issues/:kyoubeRef", { actor: { type: "agent", agentId: "a1" }, params: { kyoubeRef: T } });
      expect([byAgent.res.sent, byAgent.nexts]).toEqual([false, 1]);
      expect(error).toHaveBeenCalledTimes(1);
      expect(error).toHaveBeenCalledWith("[kyoube] visibility module unavailable", expect.anything());
    } finally {
      error.mockRestore();
    }
  });

  it("is checked by the Dockerfile: one marker in app.js, which still parses, and a module with the gate", async () => {
    const dockerfile = await readFile(DOCKERFILE, "utf8");
    expect(dockerfile).toContain("test \"$(grep -c 'kyoube-visibility' /app/server/dist/app.js)\" -eq 1");
    expect(dockerfile).toContain("node --check dist/app.js");
    expect(dockerfile).toContain('for (const k of ["decideBoard", "liveEventFilter", "filterSearchResults", "filterAttention", "attentionCard", "routeGate", "coreLookups"])');
  });

  it("still parses", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "core-patches-visibility-gate-"));
    try {
      for (const [name, text] of [["core-app", APP_API_2026_1117_0], ["visibility-route-gate", applyToText(APP_API_2026_1117_0, gate).text]]) {
        const at = path.join(dir, `${name}.mjs`);
        await writeFile(at, `async function f() {\n${text}}\n`);
        await promisify(execFile)(process.execPath, ["--check", at]);
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
