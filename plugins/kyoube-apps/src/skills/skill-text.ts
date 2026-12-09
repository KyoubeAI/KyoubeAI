// No relative imports: scripts/skill-text-hashes.mjs loads this file directly with Node's type stripping.
import { createHash } from "node:crypto";

/** Front matter fields the core writes itself when it installs a plugin's skill (`withManagedSkillKey`). */
const CORE_WRITTEN = /^["']?(key|name|slug)["']?\s*:/;

/**
 * A skill's `SKILL.md` as this plugin wrote it, whatever the core did to it on install: the
 * core sets `key`, `name` and `slug` in the front matter to its own values, and line ends may be
 * CRLF. Everything else, in the front matter or the body, is kept, so any edit made after the
 * install still shows.
 */
export function normalizeSkillText(markdown: string): string {
  const text = markdown.replace(/\r\n/g, "\n");
  const block = /^---\n([\s\S]*?)\n---\n?([\s\S]*)$/.exec(text);
  if (!block) return text.trim();
  const kept: string[] = [];
  let continuation = false;
  for (const line of block[1]!.split("\n")) {
    if (CORE_WRITTEN.test(line)) {
      continuation = true;
      continue;
    }
    // A field's value can run on over indented lines; those of a dropped field go with it.
    if (continuation && /^(?:\s|$)/.test(line)) continue;
    continuation = false;
    kept.push(line);
  }
  return `---\n${kept.join("\n")}\n---\n${block[2]}`.trim();
}

/** The SHA-256 (hex) of a skill text as {@link normalizeSkillText} reads it. */
export function skillTextHash(markdown: string): string {
  return createHash("sha256").update(normalizeSkillText(markdown)).digest("hex");
}
