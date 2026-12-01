export type DataErrorCode =
  | "invalid" | "forbidden" | "not_found" | "conflict" | "limit"
  // Typed decisions (docs/decisions.md).
  | "disabled" | "budget_exceeded" | "too_large" | "provider_rejected" | "provider_unavailable" | "timeout"
  // The guardrail on risky agent actions.
  | "held" | "rejected_by_person" | "guardrail_context_required";

/**
 * Facts a caller needs to act on an error — ids, never data. A held action, for instance, has to
 * tell the agent which confirmation card to wait for. Every surface that answers a caller passes
 * these through, so nothing that could carry row contents may ever go in here.
 */
export type DataErrorDetails = Record<string, string | number | boolean | null>;

export class DataError extends Error {
  readonly code: DataErrorCode;
  readonly details: DataErrorDetails | undefined;
  /**
   * The error this one was mapped from, when there was one. It is for operator logs only —
   * `message` is the whole caller-visible contract (ruling P4-R15 scrubs it), and nothing that
   * answers a request, a tool call, or an app may read this.
   */
  constructor(code: DataErrorCode, message: string, options?: { cause?: unknown; details?: DataErrorDetails }) {
    super(`${code}: ${message}`, options?.cause !== undefined ? { cause: options.cause } : undefined);
    this.name = "DataError";
    this.code = code;
    this.details = options?.details;
  }
}

/**
 * Ruling P4-R15: what a mapped error is allowed to say about *which* thing failed — the
 * constraint or column the driver names, and nothing else. `error.detail` is never used: for a
 * unique violation it is "Key (email)=(ada@example.com) already exists.", and for a check or
 * not-null violation it is the whole failing row, so quoting it would put row contents into a
 * caller-visible message (and, through it, into a tool result an agent may repeat). Constraint
 * and column names are schema, not data. The raw error still reaches the operator log untouched
 * (see tool-runtime.ts) — that is not the activity log.
 */
function namedSubject(error: object): string {
  const { constraint, column } = error as { constraint?: unknown; column?: unknown };
  if (typeof constraint === "string" && constraint.length > 0) return ` (constraint "${constraint}")`;
  if (typeof column === "string" && column.length > 0) return ` (column "${column}")`;
  return "";
}

export interface MapPgErrorOptions {
  /**
   * The statement is the caller's own text (`sql_select`). A class-42 error (syntax error or access
   * rule violation, such as a column missing from GROUP BY) is then a mistake in that text, and the
   * driver's message is what lets its author fix it: it names the author's own SQL, identifiers and
   * types, never a row's value. A refusal by the database (42501) stays `forbidden`.
   */
  authoredSql?: boolean;
  /**
   * With `authoredSql`, the most columns the statement may select, stated when it selects more
   * (54011, which names Postgres' own limit of 1,664 entries, not the caller's): `sql_select`'s
   * wrapper adds columns of its own after the caller's.
   */
  maxColumns?: number;
}

/**
 * Maps a raw `pg` driver error (identified by its Postgres SQLSTATE `code`) to
 * the matching `DataError`, or returns null when the error isn't a recognised
 * Postgres error (including when it's already a `DataError`, whose `code` is
 * never one of these 5-character SQLSTATEs) so callers can rethrow it unchanged.
 */
export function mapPgError(error: unknown, opts: MapPgErrorOptions = {}): DataError | null {
  if (typeof error !== "object" || error === null) return null;
  const code = "code" in error ? (error as { code?: unknown }).code : undefined;
  if (typeof code !== "string") return null;
  const subject = namedSubject(error);
  // The raw driver error rides along as `cause` for the operator log only; no caller-facing
  // surface reads it (they all answer with `message`).
  const as = (code2: DataErrorCode, message: string): DataError => new DataError(code2, message, { cause: error });
  if (opts.authoredSql && code.startsWith("42") && code !== "42501") {
    const message = (error as { message?: unknown }).message;
    return as("invalid", typeof message === "string" && message.length > 0 ? message : "the statement is not valid SQL");
  }
  // sql_select's statement always goes in the extended protocol (1.19.0), so params that do not
  // match its $n come back as the server's bind-count error, which names two counts and no value.
  if (opts.authoredSql && code === "08P01") {
    const message = (error as { message?: unknown }).message;
    if (typeof message === "string" && /^bind message supplies \d+ parameters?, but prepared statement "" requires \d+$/.test(message)) return as("invalid", message);
  }
  if (opts.authoredSql && code === "54011") {
    const most = opts.maxColumns === undefined ? "" : `; sql_select answers at most ${opts.maxColumns.toLocaleString("en-US")}`;
    return as("invalid", `the statement selects too many columns${most}`);
  }
  // Class 22, data exception: a value the column or expression cannot take (22P02 text that is not
  // a uuid or number, an impossible date, an integer out of range, a division by zero). The
  // driver's message quotes the value, so the caller hears fixed text.
  if (code.startsWith("22")) return as("invalid", `invalid value${subject}`);
  switch (code) {
    case "23505": // unique_violation
    case "42P07": // duplicate_table (also raised for a duplicate index/view/sequence name)
    case "42710": // duplicate_object (a constraint name already taken — see renameTable's
                  // constraint renames, where two names can collide at 63 characters)
      return as("conflict", `already exists${subject}`);
    case "23514": // check_violation
    case "23502": // not_null_violation
    case "23503": // foreign_key_violation
      return as("invalid", `invalid value${subject}`);
    case "42703": // undefined_column
    case "42P01": // undefined_table
    case "42704": // undefined_object (a constraint or other named object that is not there)
      return as("not_found", `not found${subject}`);
    case "57014": // query_canceled (statement timeout, or an explicit pg_cancel_backend)
      return as("limit", "the query exceeded its time limit");
    case "42501": // insufficient_privilege
      return as("forbidden", "the database refused this operation");
    default:
      return null;
  }
}
