import { ensureStyles } from "@kyoube/plugin-kit/ui";

/**
 * The Apps page's look, injected once: the host's compiled Tailwind lacks these classes and drops
 * unknown ones without a word (see ../phone.ts). Every colour reads a theme token with a light
 * fallback, so dark mode follows the theme. Tiles and the category menu's dots take their category's
 * tint from [data-tint], and a "Most used" card fades from that tint towards the card colour. The
 * open-app bar's tile uses these rules too.
 */
const CARD = "var(--card, #fff)";
const BG = "var(--background, #fff)";
const BORDER = "var(--border, #e8e8eb)";
const INPUT = "var(--input, #e4e4e7)";
const FG = "var(--foreground, #18181b)";
const MUTED = "var(--muted-foreground, #6b6b74)";
const ACCENT = "var(--kyoube-accent, #0f766e)";
const RING = "var(--ring, #0f766e)";
const FIELD = `color-mix(in oklab, var(--muted, #f4f4f5) 60%, ${CARD})`;
const SOFT = `color-mix(in oklab, ${FG} 30%, ${MUTED})`;

const TILES: Record<string, string> = { teal: "#d3efe9", sky: "#d9e9f5", violet: "#e7ddfa", amber: "#f6e4cc", rose: "#f8dce2", zinc: "#e9e9ec" };
const tile = (t: string) => `var(--kyoube-tile-${t}, ${TILES[t]})`;
const tintRules = Object.keys(TILES)
  .map((t) => [
    `.ka-tile[data-tint="${t}"], .ka-dot[data-tint="${t}"] { background: ${tile(t)}; }`,
    `.ka-card[data-tint="${t}"] { background: linear-gradient(160deg, ${tile(t)}, color-mix(in oklab, ${tile(t)} 25%, ${CARD})); }`,
  ].join("\n"))
  .join("\n");

const CSS = String.raw`
/* The store is the containing block of a card's ⋯ menu, which so escapes the phone's swipe row. */
.ka-store { --ka-more: 28px; position: relative; display: flex; flex-direction: column; min-width: 0; padding: 24px; color: ${FG}; }
.ka-top { display: flex; align-items: flex-end; justify-content: space-between; gap: 16px; margin-bottom: 18px; }
.ka-title { min-width: 0; }
.ka-title h1 { margin: 0; font-family: var(--kyoube-font-display, Georgia, "Times New Roman", serif); font-weight: 400; font-size: 36px; line-height: 1; letter-spacing: -0.01em; color: ${FG}; }
.ka-count { margin-top: 6px; font-size: 13px; color: ${MUTED}; }
.ka-search { width: 230px; max-width: 100%; padding: 8px 14px; border: 1px solid ${INPUT}; border-radius: 999px; background: ${FIELD}; color: ${FG}; font: inherit; font-size: 13px; }
.ka-search::placeholder { color: ${MUTED}; }
.ka-search-toggle { display: none; flex: none; align-items: center; justify-content: center; width: 44px; height: 44px; padding: 0; border: 1px solid ${INPUT}; border-radius: 999px; background: ${FIELD}; color: ${MUTED}; cursor: pointer; }
.ka-search-toggle[aria-expanded="true"] { color: ${FG}; border-color: color-mix(in oklab, ${FG} 30%, ${INPUT}); }
.ka-search-toggle svg { width: 18px; height: 18px; }

.ka-chips { display: flex; flex-wrap: wrap; gap: 6px; margin-bottom: 6px; }
.ka-chip { display: inline-flex; align-items: center; gap: 4px; max-width: 200px; padding: 5px 12px; border: 1px solid ${BORDER}; border-radius: 999px; background: ${CARD}; color: ${FG}; font: inherit; font-size: 12.5px; line-height: 1.4; white-space: nowrap; cursor: pointer; }
.ka-chip:hover { border-color: color-mix(in oklab, ${FG} 25%, ${BORDER}); }
.ka-chip-label { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.ka-chip-count { flex: none; color: ${MUTED}; }
.ka-chip[aria-pressed="true"] { background: ${FG}; border-color: ${FG}; color: ${BG}; }
.ka-chip[aria-pressed="true"] .ka-chip-count { color: color-mix(in oklab, ${BG} 70%, ${FG}); }

.ka-head { display: flex; align-items: baseline; justify-content: space-between; gap: 12px; margin: 24px 0 8px; }
.ka-head h2 { margin: 0; min-width: 0; font-size: 15px; font-weight: 600; line-height: 1.3; overflow-wrap: anywhere; color: ${FG}; }
.ka-head-note { flex: none; font-size: 12.5px; color: ${MUTED}; }
.ka-empty { margin: 24px 0 0; font-size: 14px; color: ${MUTED}; }

.ka-item { position: relative; display: flex; align-items: center; min-width: 0; }
.ka-tile { flex: none; display: flex; align-items: center; justify-content: center; width: 48px; height: 48px; border-radius: 13px; font-size: 24px; line-height: 1; box-shadow: inset 0 0 0 1px color-mix(in oklab, ${FG} 5%, transparent); }
.ka-mid { flex: 1; min-width: 0; display: flex; flex-direction: column; gap: 2px; }
.ka-name { font-size: 14px; font-weight: 600; line-height: 1.35; overflow-wrap: anywhere; }
.ka-desc { font-size: 12.5px; line-height: 1.45; color: ${SOFT}; display: -webkit-box; -webkit-box-orient: vertical; -webkit-line-clamp: 1; overflow: hidden; }
.ka-uses { font-size: 12px; line-height: 1.4; color: ${MUTED}; overflow-wrap: anywhere; }
.ka-badge { display: inline-block; margin-left: 6px; padding: 1px 7px; border-radius: 6px; font-size: 11px; font-weight: 600; line-height: 1.5; vertical-align: 1px; white-space: nowrap; background: ${tile("amber")}; color: ${FG}; }
.ka-opens { flex: none; font-size: 12px; color: ${SOFT}; white-space: nowrap; }
.ka-opens[data-zero] { color: ${MUTED}; }
.ka-opens-phone { display: none; }
.ka-sr { position: absolute; width: 1px; height: 1px; margin: -1px; padding: 0; overflow: hidden; clip: rect(0 0 0 0); white-space: nowrap; border: 0; }

.ka-feat { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 12px; }
/* A card's ⋯ sits over its top-right corner, by sharing the card's grid cell rather than by
   positioning, so the card's menu takes its containing block from .ka-store. */
.ka-feat > .ka-item { position: static; display: grid; align-items: stretch; }
.ka-feat > .ka-item > * { grid-area: 1 / 1; }
.ka-feat .ka-actions { justify-self: end; align-self: start; margin: 10px; }
.ka-card { flex: 1; min-width: 0; display: flex; flex-direction: column; gap: 10px; min-height: 168px; padding: 16px; border-radius: 16px; color: ${FG}; text-decoration: none; box-shadow: inset 0 0 0 1px color-mix(in oklab, ${FG} 6%, transparent); }
.ka-item:hover > .ka-card { box-shadow: inset 0 0 0 1px color-mix(in oklab, ${FG} 20%, transparent); }
.ka-card .ka-tile { width: 56px; height: 56px; border-radius: 15px; font-size: 28px; background: ${CARD}; box-shadow: var(--kyoube-shadow, 0 1px 2px rgb(24 24 27 / .05)); }
.ka-card .ka-desc { -webkit-line-clamp: 2; }
.ka-card-title { display: flex; flex-direction: column; min-width: 0; }
.ka-cat { font-size: 11.5px; font-weight: 500; color: ${ACCENT}; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.ka-trend { display: inline-flex; align-items: center; gap: 5px; margin-top: auto; font-size: 12px; color: ${SOFT}; white-space: nowrap; }
.ka-trend svg { flex: none; width: 13px; height: 13px; }

/* The rows reach 8px past the headings so a hovered row's background lines its tile up with them. */
.ka-rows { display: grid; grid-template-columns: minmax(0, 1fr); column-gap: 12px; margin: 0 -8px; }
.ka-rows > .ka-item { border-bottom: 1px solid color-mix(in oklab, ${BORDER} 70%, transparent); }
.ka-row { flex: 1; min-width: 0; display: flex; align-items: center; gap: 12px; margin: 1px 0; padding: 9px 8px; border-radius: 10px; color: ${FG}; text-decoration: none; }
.ka-item:hover > .ka-row { background: color-mix(in oklab, ${FG} 4%, transparent); }
/* A row's ⋯ sits in the row's own right padding, so the hovered row holds it. */
.ka-rows .ka-actions { position: absolute; top: 50%; right: 8px; margin-top: calc(var(--ka-more) / -2); }
.ka-rows > .ka-item[data-actions] > .ka-row { padding-right: calc(var(--ka-more) + 16px); }

/* An editor's ⋯ button: shown on hover or focus, always on a touch screen. */
.ka-more { display: flex; align-items: center; justify-content: center; width: var(--ka-more); height: var(--ka-more); padding: 0; border: 1px solid ${BORDER}; border-radius: 8px; background: ${CARD}; color: ${MUTED}; cursor: pointer; opacity: 0; }
.ka-more svg { width: 16px; height: 16px; }
.ka-more:hover, .ka-more[aria-expanded="true"] { color: ${FG}; border-color: color-mix(in oklab, ${FG} 25%, ${BORDER}); }
.ka-item:hover .ka-more, .ka-item:focus-within .ka-more, .ka-more[aria-expanded="true"] { opacity: 1; }

/* The category menu hangs from its ⋯ button, right edges lined up: it keeps its static position, just under the button. */
.ka-menu { position: absolute; z-index: 30; box-sizing: border-box; width: 240px; margin: 4px 0 0 calc(var(--ka-more) - 240px); padding: 8px; border: 1px solid ${INPUT}; border-radius: 12px; background: ${CARD}; color: ${FG}; box-shadow: 0 10px 30px rgb(24 24 27 / .14); font-size: 13px; line-height: 1.4; text-align: left; }
.ka-menu-label { margin: 2px 6px 6px; font-size: 12px; color: ${MUTED}; }
.ka-menu-list { display: flex; flex-direction: column; gap: 1px; max-height: 280px; overflow-y: auto; }
.ka-menu-item { display: flex; align-items: center; gap: 8px; width: 100%; min-height: 32px; margin: 0; padding: 6px 8px; border: 0; border-radius: 7px; background: transparent; color: inherit; font: inherit; text-align: left; cursor: pointer; }
.ka-menu-item:hover { background: color-mix(in oklab, ${FG} 5%, transparent); }
.ka-menu-item[aria-checked="true"] { background: color-mix(in oklab, ${ACCENT} 12%, ${CARD}); color: ${ACCENT}; font-weight: 600; }
.ka-menu-item[aria-disabled="true"] { opacity: .55; cursor: default; }
.ka-menu-name { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.ka-menu-check { flex: none; width: 14px; height: 14px; }
.ka-dot { flex: none; width: 10px; height: 10px; border-radius: 3px; box-shadow: inset 0 0 0 1px color-mix(in oklab, ${FG} 12%, transparent); }
.ka-menu-sep { height: 1px; margin: 5px 4px; background: color-mix(in oklab, ${BORDER} 80%, transparent); }
.ka-menu-remove { color: ${SOFT}; }
.ka-menu-new { color: ${ACCENT}; }
.ka-menu-field { box-sizing: border-box; width: 100%; margin-top: 6px; padding: 7px 10px; border: 1px solid ${INPUT}; border-radius: 8px; background: ${FIELD}; color: ${FG}; font: inherit; font-size: 13px; }
.ka-menu-error { margin: 8px 6px 2px; font-size: 12.5px; line-height: 1.4; color: var(--destructive, #b91c1c); overflow-wrap: anywhere; }

/* The open-app bar's tile: the app's icon on its category's tint. */
.ka-bar-tile { width: 28px; height: 28px; border-radius: 8px; font-size: 16px; }

.ka-chip:focus-visible, .ka-search-toggle:focus-visible, .ka-row:focus-visible, .ka-card:focus-visible, .ka-more:focus-visible { outline: 2px solid ${RING}; outline-offset: 2px; }
.ka-search:focus-visible, .ka-menu-field:focus-visible { outline: 2px solid ${RING}; outline-offset: 1px; }
/* The menu's list scrolls, which would clip a ring drawn outside an item. */
.ka-menu-item:focus-visible { outline: 2px solid ${RING}; outline-offset: -2px; }
${tintRules}

@media (min-width: 900px) {
  .ka-rows { grid-template-columns: repeat(2, minmax(0, 1fr)); }
}

@media (hover: none) {
  .ka-store { --ka-more: 36px; }
  .ka-more { opacity: 1; }
}

@media (max-width: 639px) {
  .ka-store { padding: 16px 16px 96px; }
  .ka-top { align-items: center; flex-wrap: wrap; gap: 12px; }
  .ka-title h1 { font-size: 30px; }
  .ka-search-toggle { display: inline-flex; }
  .ka-search { display: none; order: 3; flex: 1 0 100%; width: 100%; min-height: 44px; font-size: 16px; }
  .ka-search[data-open] { display: block; }
  /* A scroller clips at its padding box: 4px of block padding (given back by the margin) holds a focus ring. */
  .ka-chips { flex-wrap: nowrap; overflow-x: auto; padding: 4px 16px; margin: -4px -16px 2px; scrollbar-width: none; }
  .ka-chip { flex: none; min-height: 36px; }
  .ka-feat { display: flex; gap: 10px; overflow-x: auto; scroll-snap-type: x mandatory; scroll-padding-left: 4px; padding: 4px 16px 4px 4px; margin: -4px -16px -4px -4px; scrollbar-width: none; }
  .ka-feat > .ka-item { flex: 0 0 78%; scroll-snap-align: start; }
  /* A card's menu is laid out as if the swipe row were not scrolled, so here it keeps only the
     height of its ⋯ and lines up with the page's right edge, near where a snapped card's ⋯ sits. */
  .ka-feat .ka-menu { right: 16px; margin-left: 0; }
  .ka-card { min-height: 150px; }
  .ka-opens-wide { display: none; }
  .ka-opens-phone { display: inline; }
  .ka-row { min-height: 44px; }
  .ka-menu-field { font-size: 16px; }
}
`;

export function ensureGalleryStyles(): void {
  ensureStyles("kyoube-apps-gallery", CSS);
}
