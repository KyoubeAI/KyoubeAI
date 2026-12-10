import { DataError } from "../data/errors.js";

/**
 * An app's category (docs/apps.md): one per app or none, stored on the app row and never in a
 * version, so a change needs no publish. This file must not import manifest.ts, which imports it
 * for the manifest's `category` error.
 */

/** The most characters a category may have after cleaning: what fits a chip on a phone. */
export const MAX_CATEGORY = 32;

/** The error for a manifest that carries a `category` key. */
export const CATEGORY_IN_MANIFEST = "category is not part of the manifest: pass it as category next to the manifest when you create the app, or set it with apps_set_category (POST /apps/{slug}/category)";
/** The error for an update that carries a top-level `category`. */
export const CATEGORY_NOT_IN_UPDATE = "an update does not change the category: set it with apps_set_category (POST /apps/{slug}/category)";

/** C0 and C1 control characters, which are left once whitespace has been collapsed. */
const CONTROL_CHARACTERS = /[\u0000-\u001f\u007f-\u009f]/;

/**
 * The category to store for `raw`, or null for none. Runs of whitespace become one space and the
 * ends are trimmed; an empty value, null and "Other" in any case (the shelf of apps without a
 * category) all clear it. Length is counted in characters (code points), not UTF-16 units.
 */
export function cleanCategory(raw: unknown): string | null {
  if (raw === null) return null;
  if (typeof raw !== "string") throw new DataError("invalid", "category must be a string or null");
  const value = raw.replace(/\s+/g, " ").trim();
  if (CONTROL_CHARACTERS.test(value)) throw new DataError("invalid", "category must not contain control characters");
  if (value === "" || value.toLowerCase() === "other") return null;
  if ([...value].length > MAX_CATEGORY) throw new DataError("invalid", `category must be at most ${MAX_CATEGORY} characters`);
  return value;
}

/**
 * `value` as the company already spells it: a category one of its live apps uses that is equal
 * ignoring case wins, so "sales" is stored as "Sales" and spellings that differ only in case
 * cannot pile up. Otherwise `value` itself.
 */
export function canonicalCategory(value: string, existing: readonly string[]): string {
  const key = value.toLowerCase();
  return existing.find((category) => category.toLowerCase() === key) ?? value;
}
