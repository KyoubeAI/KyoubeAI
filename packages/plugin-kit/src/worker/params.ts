type Params = Record<string, unknown>;

/**
 * Readers for a plugin action's untyped `params`. Each refusal is the plugin's own "invalid" error
 * (`invalid(message)`), so a bad parameter reaches the caller exactly as the plugin reports one.
 */
export interface ParamReaders {
  /** A required, non-empty string. */
  str(params: Params, key: string): string;
  /** An optional string: absent and null mean "not given"; anything else must be a string. */
  optionalStr(params: Params, key: string): string | undefined;
  /** An optional finite number: absent and null mean "not given"; anything else must be one. */
  optionalNumber(params: Params, key: string): number | undefined;
  /** `value` as a whole number held between `min` and `max`; `fallback` when it is absent or null. A numeric string is read as its number. */
  clampInt(value: unknown, key: string, fallback: number, min: number, max: number): number;
  /**
   * The company an action runs in. The host's company scope wins: a caller-supplied `companyId` is
   * only a fallback for a bridge call the host did not scope; when the host did scope the call, a
   * different `params.companyId` is a spoofing attempt, not a fallback, and is rejected outright.
   */
  companyOf(context: { companyId?: string | null }, params: Params): string;
}

export interface ParamReaderOptions {
  /** What `companyOf` says when `params.companyId` is not the host's scope. */
  scopeMismatch?: string;
}

export const SCOPE_MISMATCH_MESSAGE = "companyId does not match the authorized company scope";

export function paramReaders(invalid: (message: string) => Error, options: ParamReaderOptions = {}): ParamReaders {
  const scopeMismatch = options.scopeMismatch ?? SCOPE_MISMATCH_MESSAGE;
  return {
    str(params, key) {
      const value = params[key];
      if (typeof value !== "string" || value.length === 0) throw invalid(`${key} is required`);
      return value;
    },
    optionalStr(params, key) {
      const value = params[key];
      if (value === undefined || value === null) return undefined;
      if (typeof value !== "string") throw invalid(`${key} must be a string`);
      return value;
    },
    optionalNumber(params, key) {
      const value = params[key];
      if (value === undefined || value === null) return undefined;
      if (typeof value !== "number" || !Number.isFinite(value)) throw invalid(`${key} must be a number`);
      return value;
    },
    clampInt(value, key, fallback, min, max) {
      if (value === undefined || value === null) return fallback;
      const n = typeof value === "number" ? value : Number(value);
      if (!Number.isFinite(n)) throw invalid(`${key} must be a number`);
      return Math.min(max, Math.max(min, Math.floor(n)));
    },
    companyOf(context, params) {
      const claimed = typeof params.companyId === "string" && params.companyId.length > 0 ? params.companyId : null;
      if (context.companyId && claimed && claimed !== context.companyId) throw invalid(scopeMismatch);
      const companyId = context.companyId ?? claimed;
      if (!companyId) throw invalid("companyId is required");
      return companyId;
    },
  };
}
