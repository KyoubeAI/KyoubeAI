import { describe, expect, it } from "vitest";
import { buildOrgTree } from "../src/org/org-tree.js";
import { SIZES, layoutOrg, type Rect } from "../src/org/org-layout.js";
import { fitView } from "../src/org/org-view.js";
import { FIVE_ROOTS, FLAT, INDUSTRIAL, ODD_SHAPES, ONE_ROOT_DEEP, WIDE_HEADS, org } from "./org-fixtures.js";

const FIXTURES = { INDUSTRIAL, FLAT, ONE_ROOT_DEEP, FIVE_ROOTS, WIDE_HEADS, ODD_SHAPES };

/** True when the two share interior; a zero-wide or zero-tall rect (a line's leg) counts when it runs through the other's interior. */
const overlaps = (a: Rect, b: Rect) => a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h;
const inside = (r: Rect, outer: Rect) => r.x >= outer.x && r.y >= outer.y && r.x + r.w <= outer.x + outer.w && r.y + r.h <= outer.y + outer.h;
const allPanelIds = (t: ReturnType<typeof buildOrgTree>) => [...t.heads.flatMap((h) => h.panels), ...t.teams].map((p) => p.id);

function onEdge(p: [number, number], r: Rect): boolean {
  const [x, y] = p;
  const within = x >= r.x - 1 && x <= r.x + r.w + 1 && y >= r.y - 1 && y <= r.y + r.h + 1;
  const near = Math.abs(x - r.x) <= 1 || Math.abs(x - (r.x + r.w)) <= 1 || Math.abs(y - r.y) <= 1 || Math.abs(y - (r.y + r.h)) <= 1;
  return within && near;
}

function points(path: string): [number, number][] {
  return [...path.matchAll(/[ML]\s*(-?[\d.]+)\s+(-?[\d.]+)/g)].map((m) => [Number(m[1]), Number(m[2])]);
}

/** A path's legs, each as the rect it spans: zero wide when it runs down, zero tall when it runs across. */
function legs(path: string): Rect[] {
  const pts = points(path);
  return pts.slice(1).map(([bx, by], i) => {
    const [ax, ay] = pts[i]!;
    return { x: Math.min(ax, bx), y: Math.min(ay, by), w: Math.abs(ax - bx), h: Math.abs(ay - by) };
  });
}

describe("the org layout", () => {
  for (const [name, agents] of Object.entries(FIXTURES)) {
    const tree = buildOrgTree(agents);
    for (const [how, folded] of [["open", new Set<string>()], ["folded", new Set(allPanelIds(tree))]] as const) {
      const layout = layoutOrg(tree, folded);
      const at = `${name} ${how}`;

      it(`${at}: no two cards or panels overlap`, () => {
        const cards = [...layout.cards.values()];
        for (let i = 0; i < cards.length; i++) for (let j = i + 1; j < cards.length; j++) expect(overlaps(cards[i]!, cards[j]!)).toBe(false);
        const panels = [...layout.panels.values()];
        for (let i = 0; i < panels.length; i++) for (let j = i + 1; j < panels.length; j++) expect(overlaps(panels[i]!, panels[j]!)).toBe(false);
      });

      it(`${at}: every connector starts and ends on a card, or on a folded office's chip`, () => {
        for (const c of layout.connectors) {
          const pts = points(c.path);
          expect(pts.length).toBeGreaterThanOrEqual(2);
          expect(onEdge(pts[0]!, layout.cards.get(c.from)!)).toBe(true);
          expect(onEdge(pts[pts.length - 1]!, layout.cards.get(c.to) ?? layout.panels.get(c.to)!)).toBe(true);
        }
      });

      it(`${at}: no connector has a zero-length leg`, () => {
        for (const c of layout.connectors) expect(legs(c.path).filter((l) => l.w === 0 && l.h === 0), `${c.from}:${c.to}`).toEqual([]);
      });

      it(`${at}: lines from different managers never share a rail`, () => {
        // A vertical run is [x, top, bottom]; two managers' runs on one x that overlap would read as one line.
        const runs = layout.connectors.map((c) => {
          const pts = points(c.path);
          const out: [number, number, number][] = [];
          for (let i = 1; i < pts.length; i++) if (pts[i]![0] === pts[i - 1]![0] && pts[i]![1] !== pts[i - 1]![1]) out.push([pts[i]![0], Math.min(pts[i]![1], pts[i - 1]![1]), Math.max(pts[i]![1], pts[i - 1]![1])]);
          return { from: c.from, to: c.to, runs: out };
        });
        for (let i = 0; i < runs.length; i++) {
          for (let j = i + 1; j < runs.length; j++) {
            if (runs[i]!.from === runs[j]!.from) continue;
            for (const [ax, a1, a2] of runs[i]!.runs) {
              for (const [bx, b1, b2] of runs[j]!.runs) {
                expect(ax === bx && a1 < b2 && b1 < a2, `${runs[i]!.from}:${runs[i]!.to} and ${runs[j]!.from}:${runs[j]!.to} share x=${ax}`).toBe(false);
              }
            }
          }
        }
      });

      it(`${at}: one connector per laid-out agent with a laid-out manager`, () => {
        const expected = [...layout.cards.keys()].filter((id) => {
          const m = tree.managerOf.get(id);
          return m && layout.cards.has(m);
        });
        const toCards = layout.connectors.filter((c) => layout.cards.has(c.to));
        expect(toCards.length).toBe(expected.length);
        expect(toCards.map((c) => c.to).sort()).toEqual(expected.sort());
      });

      it(`${at}: the bounds hold everything`, () => {
        for (const c of layout.cards.values()) expect(inside(c, layout.bounds)).toBe(true);
        for (const p of layout.panels.values()) expect(inside(p, layout.bounds)).toBe(true);
        if (layout.shelf) expect(inside(layout.shelf, layout.bounds)).toBe(true);
        expect(layout.bounds.x).toBe(0);
        expect(layout.bounds.y).toBe(0);
      });

      it(`${at}: every report's card is below its manager's card`, () => {
        for (const c of layout.cards.values()) {
          const m = layout.cards.get(tree.managerOf.get(c.id) ?? "");
          if (m) expect(c.y, `${c.id} under ${m.id}`).toBeGreaterThanOrEqual(m.y + m.h);
        }
      });

      it(`${at}: no connector passes through a card other than its two ends`, () => {
        const cards = [...layout.cards.values()];
        const crossings = layout.connectors.flatMap((c) =>
          cards.filter((k) => k.id !== c.from && k.id !== c.to && legs(c.path).some((l) => overlaps(l, k))).map((k) => `${c.from}:${c.to} crosses ${k.id}`),
        );
        expect(crossings).toEqual([]);
      });

      it(`${at}: no connector crosses a box's label row`, () => {
        const panels = [...layout.panels.values()];
        const crossings = layout.connectors.flatMap((c) =>
          panels.filter((p) => legs(c.path).some((l) => overlaps(l, p.label))).map((p) => `${c.from}:${c.to} crosses ${p.id}'s label`),
        );
        expect(crossings).toEqual([]);
      });

      it(`${at}: a card overlaps no box but its own`, () => {
        for (const c of layout.cards.values()) {
          for (const p of layout.panels.values()) if (p.id !== c.panelId) expect(overlaps(c, p), `${c.id} overlaps ${p.id}`).toBe(false);
        }
      });

      it(`${at}: every card in a box lies inside it, a lead's card from its middle down`, () => {
        for (const c of layout.cards.values()) {
          if (!c.panelId) continue;
          const box = layout.panels.get(c.panelId)!;
          const part = c.panelId === `team:${c.id}` ? { ...c, y: c.y + c.h / 2, h: c.h / 2 } : c;
          expect(inside(part, box), `${c.id} in ${c.panelId}`).toBe(true);
        }
      });

      it(`${at}: a lead's card sits on its box's top edge`, () => {
        for (const p of layout.panels.values()) {
          if (!p.id.startsWith("team:")) continue;
          const lead = layout.cards.get(p.id.slice("team:".length))!;
          expect(lead.panelId).toBe(p.id);
          expect(lead.y).toBeLessThan(p.y);
          expect(p.y).toBeLessThan(lead.y + lead.h);
          expect(p.y - lead.y).toBe(32);
        }
      });
    }
  }

  it("keeps connector lines out of every panel but the one they enter", () => {
    const rows: Parameters<typeof org>[0] = [["boss", "Boss", null]];
    for (let i = 0; i < 14; i++) {
      rows.push([`lead${i}`, `Lead ${i}`, "boss"], [`aide${i}`, `Aide ${i}`, `lead${i}`]);
    }
    rows.push(["desk", "Desk", "boss"]);
    const cases = [...Object.values(FIXTURES), org(rows)];
    let wrapped = false;
    for (const agents of cases) {
      const tree = buildOrgTree(agents);
      for (const folded of [new Set<string>(), new Set(allPanelIds(tree))]) {
        const layout = layoutOrg(tree, folded);
        const ys = new Set([...layout.panels.values()].map((p) => p.y));
        if (agents === cases[cases.length - 1] && folded.size === 0) wrapped = ys.size >= 3;
        for (const c of layout.connectors) {
          // A line to a team's lead ends on the lead's card above the box, so it enters no box at all.
          const to = layout.cards.get(c.to);
          const own = to ? (to.panelId === `team:${to.id}` ? null : to.panelId) : c.to;
          for (const seg of legs(c.path)) {
            for (const p of layout.panels.values()) {
              if (p.id === own) continue;
              expect(overlaps(seg, p), `${c.from}:${c.to} crosses ${p.id}`).toBe(false);
            }
          }
        }
      }
    }
    expect(wrapped).toBe(true);
  });

  it("puts the shelf below collapsed standalone chips, with room for its heading", () => {
    const tree = buildOrgTree(FIVE_ROOTS);
    const allTeams = new Set(tree.teams.map((t) => t.id));
    expect(allTeams.size).toBeGreaterThan(0);
    const layout = layoutOrg(tree, allTeams);
    expect(layout.shelf).not.toBeNull();
    const shelfOnly = layoutOrg(buildOrgTree(org([["a", "A", null], ["b", "B", null]])), new Set());
    expect(shelfOnly.shelf!.y).toBe(0);
    for (const p of layout.panels.values()) expect(overlaps(p, layout.shelf!)).toBe(false);
    for (const a of tree.shelf) expect(layout.cards.get(a.id)!.y).toBeGreaterThanOrEqual(layout.shelf!.y + SIZES.header);
  });

  it("lays the shelf agents out as cards without connectors", () => {
    const tree = buildOrgTree(FLAT);
    const layout = layoutOrg(tree, new Set());
    expect(layout.shelf).not.toBeNull();
    for (const a of tree.shelf) {
      expect(layout.cards.get(a.id)!.panelId).toBeNull();
      expect(layout.connectors.some((c) => c.to === a.id)).toBe(false);
    }
  });

  it("folding a team keeps its lead's card and the line from the head", () => {
    const tree = buildOrgTree(INDUSTRIAL);
    const shut = layoutOrg(tree, new Set(["team:pat"]));
    expect(shut.cards.has("pat")).toBe(true);
    for (const id of ["ana", "ana1", "proto"]) expect(shut.cards.has(id)).toBe(false);
    expect(shut.connectors.some((c) => c.from === "morgan" && c.to === "pat")).toBe(true);
    expect(shut.panels.get("team:pat")!.h).toBe(SIZES.team.h / 2 + SIZES.tallyRow + SIZES.pad / 2);
    expect(shut.panels.get("team:pat")!.collapsed).toBe(true);
    expect(shut.bounds.h).toBeLessThanOrEqual(layoutOrg(tree, new Set()).bounds.h);
  });

  it("a folded office keeps a line from the head to its chip", () => {
    const layout = layoutOrg(buildOrgTree(FIVE_ROOTS), new Set(["office:ava"]));
    const line = layout.connectors.find((c) => c.to === "office:ava")!;
    expect(line.from).toBe("ava");
    expect(layout.panels.get("office:ava")!.h).toBe(SIZES.header);
  });

  it("puts the office to the right of the head's teams", () => {
    const layout = layoutOrg(buildOrgTree(FIVE_ROOTS), new Set());
    expect(layout.panels.get("office:ava")!.x).toBeGreaterThan(layout.panels.get("team:kai")!.x);
  });

  it("places INDUSTRIAL's team boxes in lead-name order, row by row", () => {
    const layout = layoutOrg(buildOrgTree(INDUSTRIAL), new Set());
    const order = [...layout.panels.values()].sort((a, b) => a.y - b.y || a.x - b.x).map((p) => p.id);
    expect(order).toEqual(["team:pat", "team:finance", "team:legal", "team:lee", "team:people"]);
  });

  it("cards come in drawing order", () => {
    const ids = [...layoutOrg(buildOrgTree(INDUSTRIAL), new Set()).cards.values()].filter((c) => c.panelId === "team:pat").map((c) => c.id);
    expect(ids).toEqual(["pat", "ana", "ana1", "ana2", "bo", "bo1", "bo2", "cy", "cy1", "cy2", "proto"]);
  });

  it("opens the demo-shaped company readable at 1440 × 760", () => {
    const { bounds } = layoutOrg(buildOrgTree(INDUSTRIAL), new Set());
    expect(fitView(bounds, { w: 1440, h: 760 }).scale).toBeGreaterThanOrEqual(0.7);
  });

  it("wraps rows of panels past maxRowWidth", () => {
    const rows: Parameters<typeof org>[0] = [];
    for (let i = 0; i < 12; i++) {
      rows.push([`lead${i}`, `Lead ${i}`, null]);
      rows.push([`aide${i}`, `Aide ${i}`, `lead${i}`]);
    }
    const layout = layoutOrg(buildOrgTree(org(rows)), new Set());
    const byRow = new Map<number, Rect[]>();
    for (const p of layout.panels.values()) byRow.set(p.y, [...(byRow.get(p.y) ?? []), p]);
    expect(byRow.size).toBeGreaterThanOrEqual(2);
    for (const list of byRow.values()) {
      const left = Math.min(...list.map((p) => p.x));
      const right = Math.max(...list.map((p) => p.x + p.w));
      expect(right - left).toBeLessThanOrEqual(SIZES.maxRowWidth);
    }
  });

  it("card sizes do not depend on name length", () => {
    const short = layoutOrg(buildOrgTree(org([["a", "Kai", null], ["b", "Bo", "a"]])), new Set());
    const long = layoutOrg(buildOrgTree(org([["a", "K".repeat(120), null], ["b", "Bo", "a"]])), new Set());
    expect(long.cards.get("a")!.w).toBe(short.cards.get("a")!.w);
    expect(long.cards.get("a")!.h).toBe(short.cards.get("a")!.h);
  });

  it("gives the same layout for the same input", () => {
    const tree = buildOrgTree(INDUSTRIAL);
    const set = new Set(["team:bo"]);
    expect(layoutOrg(tree, set)).toEqual(layoutOrg(tree, set));
  });
});
