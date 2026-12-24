import { execFile } from "node:child_process";
import { paperclipRunnerSupportsPlatform } from "@paperclipai/shared";
async function detectLocalRunnerTarget() {
    const target = {
        driver: "local", platform: process.platform, architecture: process.arch,
    };
    if (target.platform !== "linux")
        return target;
    target.libc = "unknown";
    try {
        const stdout = await new Promise((resolve, reject) => {
            execFile("getconf", ["GNU_LIBC_VERSION"], {
                encoding: "utf8", timeout: 1_000, killSignal: "SIGKILL", maxBuffer: 1_024,
            }, (error, output) => error ? reject(error) : resolve(output));
        });
        const version = /^glibc\s+(\d+\.\d+(?:\.\d+)?)$/.exec(stdout.trim())?.[1];
        if (version) {
            target.libc = "glibc";
            target.glibcVersion = version;
        }
    }
    catch { }
    return target;
}
const localTarget = await detectLocalRunnerTarget();
export function localAgentRunnerTarget() {
    return { ...localTarget };
}
export function localPaperclipRunnerSupported() {
    const target = localAgentRunnerTarget();
    return paperclipRunnerSupportsPlatform("codex_local", target.platform, target.architecture, target.libc, target.glibcVersion);
}
//# sourceMappingURL=agent-runner-platform.js.map