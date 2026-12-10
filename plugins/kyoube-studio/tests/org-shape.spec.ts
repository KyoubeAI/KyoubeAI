import { describe, expect, it } from "vitest";
import { shapeOf, teamShape, type Shape, type ShapeCard, type ShapeLine, type ShapeRect } from "../src/org/org-shape.js";
import { buildOrgTree } from "../src/org/org-tree.js";
import type { OrgNode } from "../src/org/org-types.js";
import { FIVE_ROOTS, INDUSTRIAL, ONE_ROOT_DEEP, org } from "./org-fixtures.js";

type Pt = [number, number];

const segments = (line: ShapeLine): [Pt, Pt][] => line.points.slice(1).map((p, i) => [line.points[i]!, p]);
/** True when the segment passes through the rect's interior shrunk by 1 px. Segments are horizontal or vertical, so their bounds are the segment. */
const hits = ([[x1, y1], [x2, y2]]: [Pt, Pt], r: ShapeRect) =>
  Math.max(x1, x2) > r.x + 1 && Math.min(x1, x2) < r.x + r.w - 1 && Math.max(y1, y2) > r.y + 1 && Math.min(y1, y2) < r.y + r.h - 1;
const cardRect = (c: ShapeCard): ShapeRect => ({ x: c.x, y: c.y, w: 224, h: 64 });
const cardOf = (s: Shape, id: string) => s.cards.find((c) => c.id === id)!;
/** The line's points without any that repeats the one before. */
const distinct = (l: ShapeLine) => l.points.filter(([x, y], i) => i === 0 || x !== l.points[i - 1]![0] || y !== l.points[i - 1]![1]);
/** The team led by `l` under the root `r` of these rows. */
const teamOf = (rows: Parameters<typeof org>[0]) => buildOrgTree(org(rows)).heads[0]!.panels.find((p) => p.id === "team:l")!.lead!;
const CHAIN: Parameters<typeof org>[0] = [["r", "Root", null], ["l", "L", "r"], ["c1", "C1", "l"], ["c2", "C2", "c1"], ["c3", "C3", "c2"], ["c4", "C4", "c3"], ["c5", "C5", "c4"], ["c6", "C6", "c5"]];
const SINGLE: Parameters<typeof org>[0] = [["r", "Root", null], ["l", "Lead", "r"], ["s", "Sub", "l"], ["s1", "Sub One", "s"]];

/** Every "line from:to crosses card" where a line passes through a card other than its two ends. */
const crossings = (s: Shape) =>
  s.lines.flatMap((l) =>
    s.cards
      .filter((c) => c.id !== l.from && c.id !== l.to && segments(l).some((seg) => hits(seg, cardRect(c))))
      .map((c) => `${l.from}:${l.to} crosses ${c.id}`),
  );

/** Every manager and report pair under the node, and the ids of the reports who are branches. */
function pairsOf(n: OrgNode): { pairs: string[]; branchIds: Set<string> } {
  const pairs: string[] = [];
  const branchIds = new Set<string>();
  const walk = (m: OrgNode) => {
    for (const b of m.branches) {
      pairs.push(`${m.agent.id}:${b.agent.id}`);
      branchIds.add(b.agent.id);
      walk(b);
    }
    for (const a of m.list) pairs.push(`${m.agent.id}:${a.id}`);
  };
  walk(n);
  return { pairs, branchIds };
}

const industrial = buildOrgTree(INDUSTRIAL);
const pat = industrial.heads[0]!.panels.find((p) => p.id === "team:pat")!.lead!;
const ana = pat.branches[0]!;
const lou = buildOrgTree(FIVE_ROOTS).teams.find((p) => p.id === "team:lou")!.lead!;

describe("the shape of one team box", () => {
  it("lays a list under its manager", () => {
    const s = shapeOf(ana, 0);
    expect(s.cards).toEqual([{ id: "ana", x: 0, y: 0 }, { id: "ana1", x: 28, y: 72 }, { id: "ana2", x: 28, y: 144 }]);
    expect(s.cardX).toBe(0);
    expect(s.w).toBe(252);
    expect(s.h).toBe(208);
  });

  it("centres a manager over their branches, with the list at the right-hand end", () => {
    const s = shapeOf(pat, 0);
    const [a, b, c] = ["ana", "bo", "cy"].map((id) => cardOf(s, id));
    for (const card of [a, b, c]) expect(card!.y).toBe(108);
    expect(a!.x).toBeLessThan(b!.x);
    expect(b!.x).toBeLessThan(c!.x);
    const proto = cardOf(s, "proto");
    expect(proto.y).toBe(108);
    expect(Math.max(...s.cards.filter((k) => k.id !== "proto").map((k) => k.x))).toBeLessThan(proto.x);
    expect(cardOf(s, "pat").x).toBe((s.w - 224) / 2);
    expect(s.cardX).toBe((s.w - 224) / 2);
  });

  it("draws one line per pair, from the manager's card to the report's card, with straight segments", () => {
    const s = shapeOf(pat, 0);
    const { pairs, branchIds } = pairsOf(pat);
    expect(s.lines.length).toBe(10);
    expect(s.lines.map((l) => `${l.from}:${l.to}`).sort()).toEqual([...pairs].sort());
    for (const l of s.lines) {
      const from = cardOf(s, l.from);
      const to = cardOf(s, l.to);
      const [fx, fy] = l.points[0]!;
      const [tx, ty] = l.points.at(-1)!;
      expect(fy).toBe(from.y + 64);
      expect(fx).toBeGreaterThanOrEqual(from.x);
      expect(fx).toBeLessThanOrEqual(from.x + 224);
      if (branchIds.has(l.to)) {
        expect(ty).toBe(to.y);
        expect(tx).toBeGreaterThanOrEqual(to.x);
        expect(tx).toBeLessThanOrEqual(to.x + 224);
      } else {
        expect(tx).toBe(to.x);
        expect(ty).toBeGreaterThanOrEqual(to.y);
        expect(ty).toBeLessThanOrEqual(to.y + 64);
      }
      for (const [[x1, y1], [x2, y2]] of segments(l)) expect(x1 === x2 || y1 === y2).toBe(true);
    }
  });

  it("puts cards in drawing order", () => {
    expect(shapeOf(pat, 0).cards.map((c) => c.id)).toEqual(["pat", "ana", "ana1", "ana2", "bo", "bo1", "bo2", "cy", "cy1", "cy2", "proto"]);
  });

  it("no line passes through a card other than its two ends", () => {
    const t1 = buildOrgTree(ONE_ROOT_DEEP).heads[0]!.panels.find((p) => p.id === "team:t1")!.lead!;
    for (const s of [shapeOf(pat, 0), shapeOf(t1, 0)]) {
      expect(s.lines.length).toBe(s.cards.length - 1);
      expect(crossings(s)).toEqual([]);
    }
  });

  it("a seven-level chain stays below each manager", () => {
    const tree = buildOrgTree(org(CHAIN));
    const lead = tree.heads[0]!.panels.find((p) => p.id === "team:l")!.lead!;
    for (const s of [shapeOf(lead), teamShape(lead, false)]) {
      expect(s.cards.map((c) => c.id)).toEqual(["l", "c1", "c2", "c3", "c4", "c5", "c6"]);
      for (const c of s.cards.slice(1)) expect(c.y).toBeGreaterThanOrEqual(cardOf(s, tree.managerOf.get(c.id)!).y + 64);
      expect(crossings(s)).toEqual([]);
    }
  });

  it("teamShape puts the lead on the box's top edge", () => {
    for (const lead of [pat, lou]) {
      for (const folded of [false, true]) {
        const t = teamShape(lead, folded);
        expect(t.cards[0]).toMatchObject({ id: lead.agent.id, y: 0 });
        expect(t.box.y).toBe(32);
        expect(t.box.y + t.box.h).toBeGreaterThan(64);
        expect(t.h).toBe(t.box.y + t.box.h);
        expect(t.w).toBe(t.box.w);
      }
    }
  });

  it("draws a manager with one branch and no list straight over that branch, so the line between them is one vertical", () => {
    for (const lead of [teamOf(CHAIN), teamOf(SINGLE)]) {
      for (const s of [shapeOf(lead), teamShape(lead, false)]) {
        const single: OrgNode[] = [];
        const walk = (n: OrgNode) => {
          if (n.branches.length === 1 && n.list.length === 0) single.push(n);
          n.branches.forEach(walk);
        };
        walk(lead);
        expect(single.length).toBeGreaterThan(0);
        for (const m of single) {
          const b = m.branches[0]!.agent.id;
          expect(cardOf(s, m.agent.id).x, `${m.agent.id} over ${b}`).toBe(cardOf(s, b).x);
          const line = s.lines.find((l) => l.from === m.agent.id && l.to === b)!;
          const pts = distinct(line);
          expect(pts, `${m.agent.id}:${b}`).toHaveLength(2);
          expect(pts[0]![0]).toBe(pts[1]![0]);
        }
        expect(crossings(s)).toEqual([]);
        for (const c of s.cards) expect(c.x + 224).toBeLessThanOrEqual(s.w);
      }
    }
  });

  it("keeps the tally row clear of every line for a single-branch lead", () => {
    const t = teamShape(teamOf(SINGLE), false);
    expect(t.lines.flatMap(segments).filter((seg) => hits(seg, t.label))).toEqual([]);
    expect(t.label.w).toBe(104);
    expect(t.label.h).toBe(26);
    expect(t.label.x + t.label.w).toBeLessThanOrEqual(cardOf(t, "l").x + 112 - 8);
  });

  it("keeps the tally row clear in a list-shaped team", () => {
    const t = teamShape(lou, false);
    expect(t.lines.length).toBe(2);
    expect(t.lines.flatMap(segments).filter((seg) => hits(seg, t.label))).toEqual([]);
    expect(t.label.x).toBe(16 + 28);
    expect(t.label.h).toBe(26);
  });

  it("a folded team is the lead's card and the chip row", () => {
    const t = teamShape(pat, true);
    expect(t.cards.map((c) => c.id)).toEqual(["pat"]);
    expect(t.lines).toEqual([]);
    expect(t.box.h).toBe(32 + 26 + 8);
    expect(t.label.h).toBe(26);
  });
});
