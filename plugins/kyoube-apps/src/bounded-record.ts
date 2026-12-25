import { z } from "zod";

/**
 * A named set of entries, refused as one problem when it has more than `max`, before any entry is
 * looked at. A plain `z.record` checks every entry first and keeps a problem for each bad one: a
 * million of them in one request took the worker a gigabyte. A list says the same with `z.array(…).max(n)`,
 * which zod itself checks first since 4.6.6 (scripts/check-pins.sh holds that version).
 * `tests/unit/bounded-input.spec.ts` fails for a list or a set that states no size.
 */
export function boundedRecord<V extends z.ZodType>(key: z.ZodType<string, string>, value: V, max: number, message: string) {
  return z.preprocess((raw, ctx) => {
    if (typeof raw === "object" && raw !== null && !Array.isArray(raw) && Object.keys(raw).length > max) ctx.addIssue({ code: "custom", message });
    return raw;
  }, z.record(key, value));
}
