/** Bytes as a short human figure: `0 B`, `12 KB`, `1.5 MB`. */
export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return "";
  if (bytes < 1024) return `${bytes} B`;
  const units = ["KB", "MB", "GB"];
  let value = bytes / 1024;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  return `${value < 10 ? value.toFixed(1).replace(/\.0$/, "") : Math.round(value)} ${units[unit]}`;
}

/** A modification time relative to now (`just now`, `5 min ago`, `2 h ago`, `3 d ago`), or the date when older. */
export function formatWhen(mtimeMs: number, now: number = Date.now()): string {
  const seconds = Math.max(0, Math.round((now - mtimeMs) / 1000));
  if (seconds < 45) return "just now";
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `${minutes} min ago`;
  const hours = Math.round(minutes / 60);
  if (hours < 24) return `${hours} h ago`;
  const days = Math.round(hours / 24);
  if (days < 7) return `${days} d ago`;
  return new Date(mtimeMs).toISOString().slice(0, 10);
}

const IMAGE_TYPES: Record<string, string> = {
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
  svg: "image/svg+xml",
  bmp: "image/bmp",
  ico: "image/x-icon",
  avif: "image/avif",
};

export function extensionOf(name: string): string {
  const dot = name.lastIndexOf(".");
  return dot <= 0 ? "" : name.slice(dot + 1).toLowerCase();
}

/** The image MIME type for a file name the browser can show inline, else `null`. */
export function imageTypeOf(name: string): string | null {
  return IMAGE_TYPES[extensionOf(name)] ?? null;
}

/**
 * Whether these bytes (base64, as `files.read` gives them; only the first 12 are decoded) begin as
 * one of the raster images `imageTypeOf` names: PNG, JPEG, GIF, WebP, BMP, ICO or AVIF. A file
 * named like one is read once, as bytes, for its preview; bytes that are not such an image (a text
 * file under that name, an empty file) send it back to being opened as any other file is.
 */
export function startsAsRasterImage(base64: string): boolean {
  let head: string;
  try {
    head = atob(base64.slice(0, 16));
  } catch {
    return false;
  }
  const at = (offset: number, text: string) => head.startsWith(text, offset);
  return at(0, "\x89PNG") || at(0, "\xFF\xD8\xFF") || at(0, "GIF87a") || at(0, "GIF89a")
    || (at(0, "RIFF") && at(8, "WEBP")) || at(0, "BM") || at(0, "\0\0\x01\0")
    || (at(4, "ftyp") && ["avif", "avis", "mif1", "msf1"].some((brand) => at(8, brand)));
}

export function isMarkdown(name: string): boolean {
  const ext = extensionOf(name);
  return ext === "md" || ext === "markdown" || ext === "mdx";
}

/** The breadcrumb segments for a canonical relative path: `[["", "root"], ["a", "a"], ["a/b", "b"]]`. */
export function breadcrumbs(path: string): Array<{ path: string; name: string }> {
  const out: Array<{ path: string; name: string }> = [];
  if (!path) return out;
  let acc = "";
  for (const segment of path.split("/")) {
    acc = acc ? `${acc}/${segment}` : segment;
    out.push({ path: acc, name: segment });
  }
  return out;
}

export function parentOf(path: string): string {
  const index = path.lastIndexOf("/");
  return index === -1 ? "" : path.slice(0, index);
}

export function joinPath(dir: string, name: string): string {
  return dir ? `${dir}/${name}` : name;
}

export type LineEnding = "\n" | "\r\n";

/**
 * The line ending a text file is saved back with: `\r\n` when more of its lines end so than with a
 * bare `\n`. A browser's textarea hands its text back with `\n` only, so the editor works in `\n`
 * and puts this ending back on save. A file with mixed endings is saved with the one most of its
 * lines use, untouched lines included: keeping each line's own ending would mean diffing the edit.
 */
export function lineEndingOf(text: string): LineEnding {
  const crlf = text.match(/\r\n/g)?.length ?? 0;
  const lf = (text.match(/\n/g)?.length ?? 0) - crlf;
  return crlf > lf ? "\r\n" : "\n";
}

/** `text` as the editor holds it: every `\r\n` as `\n`. */
export function toEditorText(text: string): string {
  return text.replace(/\r\n/g, "\n");
}

/** The editor's `\n` text with `ending` put back, for a save. */
export function withLineEnding(text: string, ending: LineEnding): string {
  return ending === "\r\n" ? text.replace(/\n/g, "\r\n") : text;
}

/** Bytes → base64, chunked so a multi-megabyte upload does not blow the argument list of `String.fromCharCode`. */
export function bytesToBase64(bytes: Uint8Array): string {
  let binary = "";
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}
