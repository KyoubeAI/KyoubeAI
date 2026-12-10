import { describe, expect, it } from "vitest";
import { buildOrgTree, focusIds, panelAgents, panelName, panelOf, tallyText } from "../src/org/org-tree.js";
import type { OrgAgent } from "../src/org/org-types.js";
import { FIVE_ROOTS, FLAT, INDUSTRIAL, ONE_ROOT_DEEP, org } from "./org-fixtures.js";

describe("the org tree", () => {
  it("builds heads, offices, teams and the shelf", () => {
    const tree = buildOrgTree(FIVE_ROOTS);
    expect(tree.heads.length).toBe(1);
    expect(tree.heads[0]!.panels.map((p) => p.kind)).toEqual(["team", "office"]);
    expect(tree.teams.length).toBe(2);
    expect(tree.shelf.length).toBe(2);
  });

  it("splits each manager's people into branches and a list", () => {
    const pat = buildOrgTree(INDUSTRIAL).heads[0]!.panels.find((p) => p.id === "team:pat")!;
    expect(pat.lead!.agent.id).toBe("pat");
    expect(pat.lead!.branches.map((n) => n.agent.id)).toEqual(["ana", "bo", "cy"]);
    expect(pat.lead!.list.map((a) => a.id)).toEqual(["proto"]);
    expect(pat.lead!.branches[0]!.list.map((a) => a.id)).toEqual(["ana1", "ana2"]);
    expect(pat.lead!.branches[0]!.branches).toEqual([]);
    expect(pat.people).toEqual([]);
    expect(tallyText(pat.tally)).toBe("11 agents");
  });

  it("orders branches by name whatever their state, and the list by state then name", () => {
    const lead = buildOrgTree(org([
      ["r", "Root", null], ["l", "Lead", "r"], ["zb", "Zed Boss", "l", "working"], ["zb1", "Z1", "zb"],
      ["ab", "Amy Boss", "l"], ["ab1", "A1", "ab"], ["p1", "Aaa", "l"], ["p2", "Zzz", "l", "working"],
    ])).heads[0]!.panels.find((p) => p.id === "team:l")!.lead!;
    expect(lead.branches.map((n) => n.agent.id)).toEqual(["ab", "zb"]);
    expect(lead.list.map((a) => a.id)).toEqual(["p2", "p1"]);
  });

  it("keeps same-named people in id order whatever their states and the input's order", () => {
    const rows = (one: OrgAgent["state"], two: OrgAgent["state"]): Parameters<typeof org>[0] => [
      ["r", "Root", null], ["l", "Lead", "r"],
      ["b2", "Boss", "l", two], ["b2x", "Aide", "b2"], ["b1", "Boss", "l", one], ["b1x", "Aide", "b1"],
      ["p2", "Pat", "l"], ["p1", "Pat", "l"],
    ];
    for (const [one, two] of [["idle", "working"], ["working", "idle"], ["attention", "paused"]] as const) {
      for (const agents of [org(rows(one, two)), org(rows(one, two)).reverse()]) {
        const lead = buildOrgTree(agents).heads[0]!.panels.find((p) => p.id === "team:l")!.lead!;
        expect(lead.branches.map((n) => n.agent.id), `${one}/${two}`).toEqual(["b1", "b2"]);
        expect(lead.list.map((a) => a.id)).toEqual(["p1", "p2"]);
      }
    }
  });

  it("keeps depth 4 under its own manager", () => {
    const t1 = buildOrgTree(ONE_ROOT_DEEP).heads[0]!.panels[0]!.lead!;
    const m1 = t1.branches.find((n) => n.agent.id === "m1")!;
    const s1 = m1.branches.find((n) => n.agent.id === "s1")!;
    expect(s1.list.map((a) => a.id)).toEqual(["ss1", "ss2"]);
    expect(t1.list.map((a) => a.id)).toEqual(["m3"]);
  });

  it("puts a head's office last and lists its people", () => {
    const head = buildOrgTree(FIVE_ROOTS).heads[0]!;
    expect(head.panels.map((p) => p.id)).toEqual(["team:kai", "office:ava"]);
    expect(head.panels[1]!.people.map((a) => a.id)).toEqual(["ofc1", "ofc2"]);
    expect(head.panels[1]!.lead).toBeNull();
  });

  it("panelAgents lists a team in drawing order", () => {
    const pat = buildOrgTree(INDUSTRIAL).heads[0]!.panels.find((p) => p.id === "team:pat")!;
    expect(panelAgents(pat).map((a) => a.id)).toEqual(["pat", "ana", "ana1", "ana2", "bo", "bo1", "bo2", "cy", "cy1", "cy2", "proto"]);
  });

  it("panelOf names the panel whose folding hides the agent", () => {
    const deep = buildOrgTree(ONE_ROOT_DEEP);
    expect(panelOf(deep, "t1")).toBeNull();
    expect(panelOf(deep, "m1")).toBe("team:t1");
    expect(panelOf(deep, "ss1")).toBe("team:t1");
    expect(panelOf(deep, "root")).toBeNull();
    const five = buildOrgTree(FIVE_ROOTS);
    expect(panelOf(five, "ofc1")).toBe("office:ava");
    expect(panelOf(five, "lou")).toBeNull();
    expect(panelOf(five, "lou1")).toBe("team:lou");
    expect(panelOf(five, "zed")).toBeNull();
  });

  it("a flat company puts everyone on the shelf except the one small team", () => {
    const tree = buildOrgTree(FLAT);
    expect(tree.heads).toEqual([]);
    expect(tree.teams.length).toBe(1);
    expect(tree.teams[0]!.tally.agents).toBe(3);
    expect(tree.shelf.length).toBe(25);
  });

  it("a flat company with no managers at all puts everyone on the shelf", () => {
    const tree = buildOrgTree(FLAT.map((a) => ({ ...a, reportsTo: null })));
    expect(tree.heads).toEqual([]);
    expect(tree.teams).toEqual([]);
    expect(tree.shelf.length).toBe(28);
  });

  it("breaks a reportsTo loop at the agent with the smallest id", () => {
    const tree = buildOrgTree(org([["a", "A", "b"], ["b", "B", "a"], ["c", "C", "a"]]));
    expect(tree.managerOf.get("a")).toBeNull();
    expect(tree.managerOf.get("b")).toBe("a");
    expect(tree.teams.map((t) => t.id)).toEqual(["team:a"]);
    expect(tree.teams[0]!.lead!.list.map((a) => a.name)).toEqual(["B", "C"]);
  });

  it("breaks a loop at the same agent whatever order the list comes in", () => {
    const rows: Array<[string, string, string | null]> = [["m", "Mia", "k"], ["k", "Kai", "z"], ["z", "Zed", "m"], ["x", "Xi", "k"]];
    const orders = [rows, [...rows].reverse(), [rows[2]!, rows[0]!, rows[3]!, rows[1]!]];
    for (const order of orders) {
      const tree = buildOrgTree(org(order));
      expect(tree.managerOf.get("k")).toBeNull();
      expect(tree.managerOf.get("m")).toBe("k");
      expect(tree.managerOf.get("z")).toBe("m");
      expect(tree.heads.map((h) => h.agent.id)).toEqual(["k"]);
    }
  });

  it("an unknown manager makes the agent top-level", () => {
    expect(buildOrgTree(org([["x", "X", "gone"]])).shelf[0]!.id).toBe("x");
    const tree = buildOrgTree(org([["x", "X", "gone"], ["y", "Y", "x"]]));
    expect(tree.teams[0]!.id).toBe("team:x");
  });

  it("names panels by the lead's name, possessive only for one-word names", () => {
    expect(panelName("Kai", "team")).toBe("Kai's team");
    expect(panelName("Ava", "office")).toBe("Ava's office");
    expect(panelName("Product Lead, Field", "team")).toBe("Team · Product Lead, Field");
    expect(panelName("Ops Lee", "office")).toBe("Office · Ops Lee");
  });

  it("tally text leaves out idle and zero counts", () => {
    expect(tallyText({ agents: 4, working: 2, waiting: 0, attention: 1, paused: 0 })).toBe("4 agents · 2 working · 1 stuck");
    expect(tallyText({ agents: 1, working: 0, waiting: 0, attention: 0, paused: 0 })).toBe("1 agent");
  });

  it("focusIds is the chain up and the direct reports", () => {
    const tree = buildOrgTree(ONE_ROOT_DEEP);
    expect([...focusIds(tree, "m1")].sort()).toEqual(["m1", "root", "s1", "s2", "t1"]);
    expect([...focusIds(tree, "ghost")]).toEqual([]);
  });

  it("flags a panel with a stuck member", () => {
    const tree = buildOrgTree(org([["l", "Lead", null], ["a", "A", "l", "attention"]]));
    expect(tree.teams[0]!.attention).toBe(true);
    expect(tallyText(tree.teams[0]!.tally)).toBe("2 agents · 1 stuck");
  });
});
