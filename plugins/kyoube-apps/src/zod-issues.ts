import type { z } from "zod";

/**
 * A failed parse as the plugin words it to a caller: each issue as `<path> <message>`, the path
 * dotted and `root` standing in for an issue about the whole value, joined with "; ". Every route,
 * tool and service that refuses a parse as `invalid` uses it, so they all say it the same way.
 */
export function formatIssues(error: z.ZodError, root: string): string {
  return error.issues.map((issue) => `${issue.path.join(".") || root} ${issue.message}`).join("; ");
}
