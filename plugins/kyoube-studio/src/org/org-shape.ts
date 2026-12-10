import type { OrgNode } from "./org-types.js";

/** Sizes inside a team box: the card, the list's indent, the gaps, the box's padding and the tally row under the lead's card. */
export const SHAPE = { card: { w: 224, h: 64 }, indent: 28, rowGap: 8, branchGap: 24, levelGap: 44, pad: 16, tallyRow: 26, labelClear: 8 } as const;

export interface ShapeRect { x: number; y: number; w: number; h: number }
/** A card's top-left; every card is `SHAPE.card` in size. */
export interface ShapeCard { id: string; x: number; y: number }
/** One manager and report pair, from the manager's card to the report's card, by horizontal and vertical segments. */
export interface ShapeLine { from: string; to: string; points: [number, number][] }
/** `cards` in drawing order: the manager, each branch's subtree left to right, then the list. `cardX` is the manager's card's x. */
export interface Shape { cards: ShapeCard[]; lines: ShapeLine[]; cardX: number; w: number; h: number }
/** `w` is the box's width and `h` runs from the lead card's top to the box's bottom; `label` is the tally row under the lead's card. */
export interface TeamShape extends Shape { box: ShapeRect; label: ShapeRect }

const { card: C, indent, rowGap, branchGap, levelGap, pad, tallyRow, labelClear } = SHAPE;

const moved = (s: Shape, dx: number, dy: number): Pick<Shape, "cards" | "lines"> => ({
  cards: s.cards.map((c) => ({ id: c.id, x: c.x + dx, y: c.y + dy })),
  lines: s.lines.map((l) => ({ from: l.from, to: l.to, points: l.points.map(([x, y]): [number, number] => [x + dx, y + dy]) })),
});

/** People who manage nobody, stacked from `top` in a column whose left edge is x; each line runs through `via`, then down the column's rail into the card's left side. */
function stack(managerId: string, people: OrgNode["list"], x: number, top: number, via: [number, number][]): Pick<Shape, "cards" | "lines"> {
  const cards = people.map((a, i) => ({ id: a.id, x: x + indent, y: top + i * (C.h + rowGap) }));
  const lines = cards.map((c): ShapeLine => {
    const mid = c.y + C.h / 2;
    return { from: managerId, to: c.id, points: [...via, [x + indent / 2, mid], [x + indent, mid]] };
  });
  return { cards, lines };
}

/** A manager and everyone under them. Origin: the subtree's top-left; the manager's card top is y = 0. `below` is extra space between the manager's card and their people. */
export function shapeOf(node: OrgNode, below = 0): Shape {
  const id = node.agent.id;
  if (node.branches.length === 0) {
    if (node.list.length === 0) return { cards: [{ id, x: 0, y: 0 }], lines: [], cardX: 0, w: C.w, h: C.h };
    const s = stack(id, node.list, 0, C.h + below + rowGap, [[indent / 2, C.h]]);
    return { cards: [{ id, x: 0, y: 0 }, ...s.cards], lines: s.lines, cardX: 0, w: indent + C.w, h: s.cards.at(-1)!.y + C.h };
  }

  const blocks = node.branches.map((b) => shapeOf(b));
  // The list is one more block at the right-hand end: a column with its people stacked from the row's top.
  const column = node.list.length > 0 ? [{ w: indent + C.w, h: node.list.length * (C.h + rowGap) - rowGap }] : [];
  const row = [...blocks, ...column];
  const rowW = row.reduce((sum, b) => sum + b.w, 0) + branchGap * (row.length - 1);
  const w = Math.max(C.w, rowW);
  // A manager with one branch and no list sits straight over that branch's card, so the line between them is one drop.
  const straight = blocks.length === 1 && column.length === 0;
  const cardX = straight ? (w - rowW) / 2 + blocks[0]!.cardX : (w - C.w) / 2;
  const mx = cardX + C.w / 2;
  const barY = C.h + below + levelGap / 2;
  const rowTop = C.h + below + levelGap;

  const cards: ShapeCard[] = [{ id, x: cardX, y: 0 }];
  const lines: ShapeLine[] = [];
  let x = (w - rowW) / 2;
  blocks.forEach((b, i) => {
    const m = moved(b, x, rowTop);
    const cx = x + b.cardX + C.w / 2;
    cards.push(...m.cards);
    const points: [number, number][] = straight ? [[mx, C.h], [cx, rowTop]] : [[mx, C.h], [mx, barY], [cx, barY], [cx, rowTop]];
    lines.push({ from: id, to: node.branches[i]!.agent.id, points }, ...m.lines);
    x += b.w + branchGap;
  });
  const s = stack(id, node.list, x, rowTop, [[mx, C.h], [mx, barY], [x + indent / 2, barY]]);
  cards.push(...s.cards);
  lines.push(...s.lines);
  return { cards, lines, cardX, w, h: rowTop + Math.max(...row.map((b) => b.h)) };
}

/** A team box. Origin: x = 0 is the box's left edge, y = 0 is the lead card's top. The box's top edge runs behind the lead card's middle; folded, the box holds only the chip row under the card. */
export function teamShape(lead: OrgNode, collapsed: boolean): TeamShape {
  const label = (x: number, w: number): ShapeRect => ({ x, y: C.h, w, h: tallyRow });
  if (collapsed) {
    const box = { x: 0, y: C.h / 2, w: C.w + 2 * pad, h: C.h / 2 + tallyRow + pad / 2 };
    return { cards: [{ id: lead.agent.id, x: pad, y: 0 }], lines: [], cardX: pad, w: box.w, h: box.y + box.h, box, label: label(pad, C.w) };
  }
  const s = shapeOf(lead, tallyRow);
  const box = { x: 0, y: C.h / 2, w: s.w + 2 * pad, h: s.h + pad - C.h / 2 };
  const cardX = pad + s.cardX;
  // A list-shaped team's tally starts right of the rail; a branch-shaped team's ends clear of the drop from the lead's centre.
  const tally = lead.branches.length === 0 ? label(pad + indent, box.w - 2 * pad - indent) : label(pad, Math.max(0, cardX + C.w / 2 - labelClear - pad));
  return { ...moved(s, pad, 0), cardX, w: box.w, h: box.y + box.h, box, label: tally };
}
