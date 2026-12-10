import type { Tint } from "../characters.js";

export type OrgState = "working" | "waiting" | "attention" | "paused" | "idle";

export interface OrgTask { id: string; identifier: string; title: string; href: string }

export interface OrgAgent {
  id: string;
  name: string;
  title: string | null;
  icon: string | null;
  state: OrgState;
  detail: string;
  task: OrgTask | null;
  reportsTo: string | null;
  href?: string;
}

/** A manager with the sub-managers drawn under them (`branches`, by name) and the people who manage nobody (`list`, by state then name). */
export interface OrgNode { agent: OrgAgent; branches: OrgNode[]; list: OrgAgent[] }

export interface OrgTally { agents: number; working: number; waiting: number; attention: number; paused: number }

export interface OrgPanel {
  id: string;
  kind: "team" | "office";
  owner: OrgAgent;
  name: string;
  tint: Tint;
  /** A team's lead with everyone under them; null for an office. */
  lead: OrgNode | null;
  /** An office's people (the head's reports who manage nobody), in list order; [] for a team. */
  people: OrgAgent[];
  tally: OrgTally;
  attention: boolean;
}

export interface OrgHead { agent: OrgAgent; panels: OrgPanel[] }

export interface OrgTree {
  heads: OrgHead[];
  teams: OrgPanel[];
  shelf: OrgAgent[];
  managerOf: Map<string, string | null>;
  reportsOf: Map<string, string[]>;
  byId: Map<string, OrgAgent>;
}
