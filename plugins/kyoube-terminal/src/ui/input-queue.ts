/**
 * Keystrokes reach the shell in the order they were typed. Each `terminal.input` call is a
 * separate request, and two requests in flight can land in either order, so the queue keeps at
 * most one in flight and sends everything typed meanwhile as one next call.
 *
 * A rejected send is reported once through `onError`; that data and whatever was queued behind
 * it are dropped, never re-sent out of order, and later input is accepted again. After
 * `dispose()` nothing more is sent. No React or DOM here, so it is tested on its own.
 */
export function createInputQueue(
  send: (data: string) => Promise<void>,
  onError: (e: unknown) => void,
): { push(data: string): void; dispose(): void } {
  let queued = "";
  let inFlight = false;
  let disposed = false;

  function pump(): void {
    if (disposed || inFlight || queued.length === 0) return;
    const data = queued;
    queued = "";
    inFlight = true;
    let sent: Promise<void>;
    try {
      sent = send(data);
    } catch (error) {
      sent = Promise.reject(error);
    }
    sent.then(
      () => {
        inFlight = false;
        pump();
      },
      (error: unknown) => {
        inFlight = false;
        queued = "";
        if (!disposed) onError(error);
      },
    );
  }

  return {
    push(data) {
      if (disposed || data.length === 0) return;
      queued += data;
      pump();
    },
    dispose() {
      disposed = true;
      queued = "";
    },
  };
}

/** True when the terminal's size differs from the last one sent (or none was sent yet). */
export function resizeChanged(last: { cols: number; rows: number } | null, cols: number, rows: number): boolean {
  return last === null || last.cols !== cols || last.rows !== rows;
}
