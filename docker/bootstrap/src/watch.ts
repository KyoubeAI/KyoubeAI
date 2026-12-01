/** What one pass of a `--watch` loop tells the loop: `done` ends it, `retry` runs another pass after the interval. */
export type PassOutcome = "done" | "retry";

export interface WatchOptions {
  /** How long the loop waits after a pass that did not end it (one that returned `retry` or threw). */
  intervalMs: number;
  /** One pass. A pass that throws counts as `retry`, and its message goes to `log`. */
  pass: () => Promise<PassOutcome>;
  /**
   * Gets the message of a pass that threw, only when it differs from the last one it got: the same
   * failure every minute is said once. A pass that returns ends that run, so the next failure is
   * said again even when its message is the same.
   */
  log: (line: string) => void;
  /** The wait between passes; tests hand in their own clock. Defaults to a timer. */
  sleep?: (ms: number) => Promise<void>;
}

const timer = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/**
 * The loop under the CLI's `--watch` commands: runs `pass` until it returns `done`, waiting
 * `intervalMs` after every other pass. It catches no signal: the container stops it.
 */
export async function watch(opts: WatchOptions): Promise<void> {
  const sleep = opts.sleep ?? timer;
  let lastFailure: string | null = null;
  for (;;) {
    let outcome: PassOutcome;
    try {
      outcome = await opts.pass();
      lastFailure = null;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (message !== lastFailure) opts.log(message);
      lastFailure = message;
      outcome = "retry";
    }
    if (outcome === "done") return;
    await sleep(opts.intervalMs);
  }
}
