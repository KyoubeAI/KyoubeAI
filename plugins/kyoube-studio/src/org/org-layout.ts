import { SHAPE, teamShape } from "./org-shape.js";
import type { OrgPanel, OrgTree } from "./org-types.js";

export interface Rect { x: number; y: number; w: number; h: number }
export interface CardBox extends Rect { id: string; size: "head" | "team"; panelId: string | null }
/** `label` is the chevron row: a team's tally under its lead's card, an office's name and tally, or a folded box's chip. */
export interface PanelBox extends Rect { id: string; collapsed: boolean; label: Rect }
/** An SVG path of straight segments ("M x y L x y ..."). `to` is an agent id, or a folded office's panel id for the line into its chip. */
export interface Connector { from: string; to: string; path: string }
export interface OrgLayout {
  cards: Map<string, CardBox>;
  panels: Map<string, PanelBox>;
  connectors: Connector[];
  shelf: Rect | null;
  bounds: Rect;
}

export const SIZES = {
  head: { w: 248, h: 92 },
  team: SHAPE.card,
  indent: SHAPE.indent,
  pad: SHAPE.pad,
  header: 40,
  tallyRow: SHAPE.tallyRow,
  rowGap: SHAPE.rowGap,
  branchGap: SHAPE.branchGap,
  levelGap: SHAPE.levelGap,
  panelGap: 24,
  tierGap: 64,
  maxRowWidth: 1680,
} as const;

type Pt = [number, number];

/** The path through the points, skipping any point that repeats the one before, so no leg has zero length. */
const pathOf = (pts: Pt[]) =>
  pts.filter(([x, y], i) => i === 0 || x !== pts[i - 1]![0] || y !== pts[i - 1]![1]).map(([x, y], i) => `${i === 0 ? "M" : "L"} ${x} ${y}`).join(" ");

export function layoutOrg(tree: OrgTree, collapsed: ReadonlySet<string>): OrgLayout {
  const cards = new Map<string, CardBox>();
  const panels = new Map<string, PanelBox>();
  const connectors: Connector[] = [];
  const { head, team, indent, pad, header, rowGap, panelGap, tierGap, maxRowWidth } = SIZES;

  /** An office's box: its people stacked right of the rail, or just the header row when folded. */
  const officeBox = (p: OrgPanel, shut: boolean) =>
    shut ? { w: 2 * pad + team.w, h: header } : { w: 2 * pad + indent + team.w, h: header + p.people.length * (team.h + rowGap) - rowGap + pad };

  /** A box's room in a row: its width, and its height from the row's top, where the lead cards' tops are. Every box's top edge is half a card below that. */
  const measure = (p: OrgPanel): { w: number; h: number } => {
    if (p.lead) return teamShape(p.lead, collapsed.has(p.id));
    const box = officeBox(p, collapsed.has(p.id));
    return { w: box.w, h: team.h / 2 + box.h };
  };

  /** Place one box with its left edge at x and the row's top at `top`, with its cards and the lines inside it; returns the box. */
  const place = (p: OrgPanel, x: number, top: number): PanelBox => {
    const shut = collapsed.has(p.id);
    const card = (id: string, cx: number, cy: number) => cards.set(id, { id, x: cx, y: cy, w: team.w, h: team.h, size: "team", panelId: p.id });
    let box: PanelBox;
    if (p.lead) {
      const s = teamShape(p.lead, shut);
      const at = (r: Rect): Rect => ({ x: x + r.x, y: top + r.y, w: r.w, h: r.h });
      box = { id: p.id, ...at(s.box), collapsed: shut, label: at(s.label) };
      for (const c of s.cards) card(c.id, x + c.x, top + c.y);
      for (const l of s.lines) connectors.push({ from: l.from, to: l.to, path: pathOf(l.points.map(([px, py]): Pt => [x + px, top + py])) });
    } else {
      const y = top + team.h / 2;
      box = { id: p.id, x, y, ...officeBox(p, shut), collapsed: shut, label: { x: x + pad + (shut ? 0 : indent), y, w: team.w, h: header } };
      if (!shut) p.people.forEach((a, i) => card(a.id, x + pad + indent, y + header + i * (team.h + rowGap)));
    }
    panels.set(p.id, box);
    return box;
  };

  /** Flow boxes left to right from x0, the first row's top at y0, wrapping past maxRowWidth; the next row's top is tierGap under the lowest box. Returns the rows and the lowest box's bottom. */
  const flow = (list: OrgPanel[], x0: number, y0: number): { rows: PanelBox[][]; bottom: number } => {
    const rows: PanelBox[][] = [];
    let x = x0;
    let top = y0;
    let bottom = y0;
    let current: PanelBox[] = [];
    for (const p of list) {
      const m = measure(p);
      if (current.length > 0 && x - x0 + m.w > maxRowWidth) {
        rows.push(current);
        current = [];
        top = bottom + tierGap;
        x = x0;
      }
      current.push(place(p, x, top));
      x += m.w + panelGap;
      bottom = Math.max(bottom, top + m.h);
    }
    if (current.length > 0) rows.push(current);
    return { rows, bottom };
  };

  let cursorX = 0;
  let bottom = 0;
  for (const h of tree.heads) {
    // Measure first so the head can be centred over the first row.
    const widths = h.panels.map((p) => measure(p).w);
    const rowWidth = (from: number) => {
      let w = 0;
      let n = 0;
      for (let i = from; i < widths.length; i++) {
        const next = w + (n > 0 ? panelGap : 0) + widths[i]!;
        if (n > 0 && next > maxRowWidth) break;
        w = next;
        n++;
      }
      return w;
    };
    const firstRow = rowWidth(0);
    const rel = firstRow / 2 - head.w / 2;
    const shift = Math.max(0, -rel);
    const headBox: CardBox = { id: h.agent.id, x: cursorX + rel + shift, y: 0, w: head.w, h: head.h, size: "head", panelId: null };
    cards.set(h.agent.id, headBox);
    const { rows, bottom: groupBottom } = flow(h.panels, cursorX + shift, head.h + tierGap);
    const hx = headBox.x + head.w / 2;
    const hb = headBox.y + head.h;
    const groupRight = Math.max(headBox.x + head.w, ...rows.flat().map((b) => b.x + b.w));
    // Lines to wrapped rows run down the clear channel just right of the group, then along the gap above their row.
    const channelX = groupRight + panelGap / 2;
    const firstGapY = head.h + tierGap / 2;
    const drop = (box: PanelBox, tx: number): Pt[] => {
      // The bar halfway down the gap above the box's row, whose top is half a card above the box.
      const midY = box.y - team.h / 2 - tierGap / 2;
      const lead: Pt[] = rows[0]!.includes(box) ? [[hx, hb], [hx, midY]] : [[hx, hb], [hx, firstGapY], [channelX, firstGapY], [channelX, midY]];
      return [...lead, [tx, midY]];
    };
    for (const p of h.panels) {
      const box = panels.get(p.id)!;
      const railX = box.x + pad + indent / 2;
      if (p.lead) {
        const lead = cards.get(p.owner.id)!;
        const lx = lead.x + lead.w / 2;
        connectors.push({ from: h.agent.id, to: lead.id, path: pathOf([...drop(box, lx), [lx, lead.y]]) });
      } else if (box.collapsed) {
        connectors.push({ from: h.agent.id, to: p.id, path: pathOf([...drop(box, railX), [railX, box.y]]) });
      } else {
        for (const agent of p.people) {
          const c = cards.get(agent.id)!;
          const cy = c.y + c.h / 2;
          connectors.push({ from: h.agent.id, to: c.id, path: pathOf([...drop(box, railX), [railX, cy], [c.x, cy]]) });
        }
      }
    }
    cursorX = groupRight + panelGap;
    bottom = Math.max(bottom, groupBottom);
  }

  if (tree.teams.length > 0) {
    const y0 = tree.heads.length > 0 ? bottom + tierGap : 0;
    bottom = flow(tree.teams, 0, y0).bottom;
  }

  let shelf: Rect | null = null;
  if (tree.shelf.length > 0) {
    const y0 = cards.size > 0 || panels.size > 0 ? bottom + tierGap : 0;
    const cols = Math.max(1, Math.floor((maxRowWidth + rowGap) / (team.w + rowGap)));
    tree.shelf.forEach((a, i) => {
      const col = i % cols;
      const row = Math.floor(i / cols);
      cards.set(a.id, { id: a.id, x: col * (team.w + rowGap), y: y0 + header + row * (team.h + rowGap), w: team.w, h: team.h, size: "team", panelId: null });
    });
    const usedCols = Math.min(cols, tree.shelf.length);
    const rowsN = Math.ceil(tree.shelf.length / cols);
    shelf = { x: 0, y: y0, w: usedCols * team.w + (usedCols - 1) * rowGap, h: header + rowsN * team.h + (rowsN - 1) * rowGap };
  }

  const boxes: Rect[] = [...cards.values(), ...panels.values(), ...(shelf ? [shelf] : [])];
  const x1 = Math.min(0, ...boxes.map((b) => b.x));
  const y1 = Math.min(0, ...boxes.map((b) => b.y));
  const bounds: Rect = boxes.length === 0
    ? { x: 0, y: 0, w: 0, h: 0 }
    : { x: x1, y: y1, w: Math.max(...boxes.map((b) => b.x + b.w)) - x1, h: Math.max(...boxes.map((b) => b.y + b.h)) - y1 };
  return { cards, panels, connectors, shelf, bounds };
}
