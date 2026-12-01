// The child process a run starts: agy with the prompt on stdin, its output captured (the last 4 MiB
// of each stream) and streamed to the run log, stopped on timeout or abort with its whole process group.
import { spawn, type ChildProcess } from "node:child_process";
import { INSTALL_HINT } from "./constants.js";
import type { AdapterSpawnMeta } from "./types.js";

const MAX_CAPTURE_BYTES = 4 * 1024 * 1024;

/** Keeps the last `cap` characters written to it, joining once when read. */
function createCappedCollector(cap = MAX_CAPTURE_BYTES) {
  const chunks: string[] = [];
  let length = 0;
  return {
    push(chunk: string) {
      chunks.push(chunk);
      length += chunk.length;
      // Whole chunks that can no longer be part of the last `cap` characters go.
      while (chunks.length > 1 && length - chunks[0]!.length >= cap) {
        length -= chunks.shift()!.length;
      }
    },
    text(): string {
      const joined = chunks.join("");
      return joined.length > cap ? joined.slice(joined.length - cap) : joined;
    },
  };
}

export interface RunProcessResult {
  exitCode: number | null;
  signal: string | null;
  timedOut: boolean;
  stdout: string;
  stderr: string;
  pid: number | null;
  startedAt: string | null;
}

function signalProcessGroup(child: ChildProcess, processGroupId: number | null, sig: NodeJS.Signals) {
  if (process.platform !== "win32" && processGroupId && processGroupId > 0) {
    try {
      process.kill(-processGroupId, sig);
      return;
    } catch {
      // fall through
    }
  }
  if (!child.killed) {
    try {
      child.kill(sig);
    } catch {
      // ignore
    }
  }
}

export async function runChildProcess(
  command: string,
  args: string[],
  opts: {
    cwd: string;
    env: Record<string, string>;
    /** Written to the child's stdin, which is then closed; without it stdin is ignored. */
    stdin?: string;
    timeoutSec: number;
    graceSec: number;
    signal?: AbortSignal;
    onLog: (stream: "stdout" | "stderr", chunk: string) => Promise<void>;
    onSpawn?: (meta: AdapterSpawnMeta) => Promise<void>;
  },
): Promise<RunProcessResult> {
  return new Promise<RunProcessResult>((resolve, reject) => {
    const child = spawn(command, args, {
      cwd: opts.cwd,
      env: opts.env,
      detached: process.platform !== "win32",
      stdio: [opts.stdin === undefined ? "ignore" : "pipe", "pipe", "pipe"],
    });
    if (opts.stdin !== undefined && child.stdin) {
      // A child that exits without reading stdin closes the pipe; its exit code tells the story.
      child.stdin.on("error", () => {});
      child.stdin.end(opts.stdin);
    }

    const startedAt = new Date().toISOString();
    const processGroupId =
      process.platform !== "win32" && typeof child.pid === "number" && child.pid > 0
        ? child.pid
        : null;

    if (typeof child.pid === "number" && child.pid > 0 && opts.onSpawn) {
      void Promise.resolve(
        opts.onSpawn({
          pid: child.pid,
          processGroupId,
          startedAt,
        }),
      ).catch(() => {});
    }

    let timedOut = false;
    const stdoutCapture = createCappedCollector();
    const stderrCapture = createCappedCollector();
    // Decoding in the stream keeps a character split across two chunks whole.
    child.stdout?.setEncoding("utf8");
    child.stderr?.setEncoding("utf8");
    let logChain = Promise.resolve();
    let killTimer: ReturnType<typeof setTimeout> | null = null;

    const terminate = () => {
      // A second stop (the timeout after an abort, say) must not orphan the first kill timer.
      if (killTimer) return;
      signalProcessGroup(child, processGroupId, "SIGTERM");
      killTimer = setTimeout(
        () => {
          signalProcessGroup(child, processGroupId, "SIGKILL");
        },
        Math.max(1, opts.graceSec) * 1000,
      );
    };

    const timeoutTimer =
      opts.timeoutSec > 0
        ? setTimeout(() => {
            timedOut = true;
            terminate();
          }, opts.timeoutSec * 1000)
        : null;

    const onAbort = () => {
      terminate();
    };
    if (opts.signal) {
      if (opts.signal.aborted) {
        terminate();
      } else {
        opts.signal.addEventListener("abort", onAbort, { once: true });
      }
    }

    child.stdout?.on("data", (chunk: unknown) => {
      const text = String(chunk);
      stdoutCapture.push(text);
      logChain = logChain.then(() => opts.onLog("stdout", text)).catch(() => {});
    });

    child.stderr?.on("data", (chunk: unknown) => {
      const text = String(chunk);
      stderrCapture.push(text);
      logChain = logChain.then(() => opts.onLog("stderr", text)).catch(() => {});
    });

    child.on("error", (err: Error) => {
      if (timeoutTimer) clearTimeout(timeoutTimer);
      if (killTimer) clearTimeout(killTimer);
      opts.signal?.removeEventListener("abort", onAbort);
      const errno = (err as NodeJS.ErrnoException).code;
      const msg =
        errno === "ENOENT"
          ? `Antigravity CLI is not installed ("${command}" is not on PATH). ${INSTALL_HINT}`
          : `Failed to start command "${command}" in "${opts.cwd}": ${err.message}`;
      reject(new Error(msg));
    });

    child.on("close", (code: number | null, sig: NodeJS.Signals | null) => {
      if (timeoutTimer) clearTimeout(timeoutTimer);
      if (killTimer) clearTimeout(killTimer);
      opts.signal?.removeEventListener("abort", onAbort);
      void logChain.finally(() => {
        resolve({
          exitCode: code,
          signal: sig,
          timedOut,
          stdout: stdoutCapture.text(),
          stderr: stderrCapture.text(),
          pid: child.pid ?? null,
          startedAt,
        });
      });
    });
  });
}
