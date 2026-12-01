/** Calls of one key run one after another; see `createSerialized`. */
export type Serialized = <T>(key: string, run: () => Promise<T>) => Promise<T>;

/**
 * A new `serialized(key, run)`: each call runs once every earlier call with the same key has
 * settled, so a read-change-write of one key's state never interleaves with another. A plugin makes
 * one per instance, in its own closure: never a module-level one, which two instances in one
 * process would share.
 */
export function createSerialized(): Serialized {
  const lastCall = new Map<string, Promise<unknown>>();
  return <T>(key: string, run: () => Promise<T>): Promise<T> => {
    const result = (lastCall.get(key) ?? Promise.resolve()).then(run);
    // A failed call must not break the chain for the next one; its own caller still sees the error.
    lastCall.set(key, result.catch(() => undefined));
    return result;
  };
}

/** Runs `fn` over `items`, at most `limit` at a time, keeping the results in order. */
export async function mapLimit<T, R>(items: T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const out = new Array<R>(items.length);
  let next = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const index = next;
      next += 1;
      out[index] = await fn(items[index]!);
    }
  });
  await Promise.all(workers);
  return out;
}
