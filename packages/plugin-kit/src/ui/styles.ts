/** Adds `css` to the host document once, as the style element `id`; safe to call from every component, and a no-op without a document. */
export function ensureStyles(id: string, css: string, doc: Document | undefined = typeof document === "undefined" ? undefined : document): void {
  if (!doc || doc.getElementById(id)) return;
  const style = doc.createElement("style");
  style.id = id;
  style.textContent = css;
  doc.head.appendChild(style);
}
