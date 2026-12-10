import type { OrgAgent, OrgState } from "../src/org/org-types.js";

type Row = [id: string, name: string, reportsTo: string | null, state?: OrgState];

/** Test agents from compact rows. Everyone is idle unless the row says otherwise. */
export function org(rows: Row[]): OrgAgent[] {
  return rows.map(([id, name, reportsTo, state]) => ({
    id,
    name,
    title: `${name} (title)`,
    icon: null,
    state: state ?? "idle",
    detail: "Idle",
    task: null,
    reportsTo,
  }));
}

export const INDUSTRIAL: OrgAgent[] = org([
  ["morgan", "Morgan", null],
  ["pat", "Director Pat", "morgan"],
  ["ana", "Lead Ana", "pat"],
  ["bo", "Lead Bo", "pat"],
  ["cy", "Lead Cy", "pat"],
  ["proto", "Proto", "pat"],
  ["ana1", "Ana Aide 1", "ana"],
  ["ana2", "Ana Aide 2", "ana"],
  ["bo1", "Bo Aide 1", "bo"],
  ["bo2", "Bo Aide 2", "bo"],
  ["cy1", "Cy Aide 1", "cy"],
  ["cy2", "Cy Aide 2", "cy"],
  ["lee", "Ops Lee", "morgan"],
  ["ops1", "Ops Hand 1", "lee"],
  ["ops2", "Ops Hand 2", "lee"],
  ["ops3", "Ops Hand 3", "lee"],
  ["kim", "Analytics Kim", "lee"],
  ["kim1", "Analyst 1", "kim"],
  ["kim2", "Analyst 2", "kim"],
  ["kim3", "Analyst 3", "kim"],
  ["finance", "Finance Head", "morgan"],
  ["finance1", "Finance Clerk 1", "finance"],
  ["finance2", "Finance Clerk 2", "finance"],
  ["finance3", "Finance Clerk 3", "finance"],
  ["legal", "Legal Head", "morgan"],
  ["legal1", "Legal Clerk 1", "legal"],
  ["legal2", "Legal Clerk 2", "legal"],
  ["legal3", "Legal Clerk 3", "legal"],
  ["people", "People Head", "morgan"],
  ["people1", "People Clerk 1", "people"],
  ["people2", "People Clerk 2", "people"],
  ["people3", "People Clerk 3", "people"],
]);

export const FLAT: OrgAgent[] = org([
  ["boss", "Boss", null],
  ["fa", "Floor A", "boss"],
  ["fb", "Floor B", "boss"],
  ["solo1", "Solo 01", null],
  ["solo2", "Solo 02", null],
  ["solo3", "Solo 03", null],
  ["solo4", "Solo 04", null],
  ["solo5", "Solo 05", null],
  ["solo6", "Solo 06", null],
  ["solo7", "Solo 07", null],
  ["solo8", "Solo 08", null],
  ["solo9", "Solo 09", null],
  ["solo10", "Solo 10", null],
  ["solo11", "Solo 11", null],
  ["solo12", "Solo 12", null],
  ["solo13", "Solo 13", null],
  ["solo14", "Solo 14", null],
  ["solo15", "Solo 15", null],
  ["solo16", "Solo 16", null],
  ["solo17", "Solo 17", null],
  ["solo18", "Solo 18", null],
  ["solo19", "Solo 19", null],
  ["solo20", "Solo 20", null],
  ["solo21", "Solo 21", null],
  ["solo22", "Solo 22", null],
  ["solo23", "Solo 23", null],
  ["solo24", "Solo 24", null],
  ["solo25", "Solo 25", null],
]);

export const ONE_ROOT_DEEP: OrgAgent[] = org([
  ["root", "Root", null],
  ["t1", "Team Lead One", "root"],
  ["m1", "Member One", "t1"],
  ["m2", "Member Two", "t1"],
  ["m3", "Member Three", "t1"],
  ["s1", "Sub One", "m1"],
  ["s2", "Sub Two", "m1"],
  ["s3", "Sub Three", "m2"],
  ["ss1", "Deep One", "s1"],
  ["ss2", "Deep Two", "s1"],
  ["ss3", "Deep Three", "s3"],
  ["ss4", "Deep Four", "s3"],
]);

export const FIVE_ROOTS: OrgAgent[] = org([
  ["ava", "Ava", null],
  ["ofc1", "Desk One", "ava"],
  ["ofc2", "Desk Two", "ava"],
  ["kai", "Kai", "ava"],
  ["kai1", "Kai Aide 1", "kai"],
  ["kai2", "Kai Aide 2", "kai"],
  ["lou", "Lou", null],
  ["lou1", "Lou Aide 1", "lou"],
  ["lou2", "Lou Aide 2", "lou"],
  ["max", "Max", null],
  ["max1", "Max Aide 1", "max"],
  ["max2", "Max Aide 2", "max"],
  ["zed", "Zed", null],
  ["yan", "Yan", null],
]);

/** Two heads, each with 8 leads of 2 people: 50 agents, and each head's row of boxes wraps. */
export const WIDE_HEADS: OrgAgent[] = org([
  ["h1", "Head One", null],
  ["h2", "Head Two", null],
  ...([["h1", "One"], ["h2", "Two"]] as const).flatMap(([head, word]) =>
    [1, 2, 3, 4, 5, 6, 7, 8].flatMap((i): Row[] => [
      [`${head}l${i}`, `${word} Lead ${i}`, head],
      [`${head}l${i}a`, `${word} Aide ${i}a`, `${head}l${i}`],
      [`${head}l${i}b`, `${word} Aide ${i}b`, `${head}l${i}`],
    ]),
  ),
]);

/** A head over a lead with one sub-manager of one, a lead over a chain six deep, and one office person. */
export const ODD_SHAPES: OrgAgent[] = org([
  ["hub", "Hub", null],
  ["solo", "Solo Branch", "hub"],
  ["sb", "Sub Branch", "solo"],
  ["sb1", "Sub Branch Aide", "sb"],
  ["chain", "Chain", "hub"],
  ["ch1", "Chain 1", "chain"],
  ["ch2", "Chain 2", "ch1"],
  ["ch3", "Chain 3", "ch2"],
  ["ch4", "Chain 4", "ch3"],
  ["ch5", "Chain 5", "ch4"],
  ["ch6", "Chain 6", "ch5"],
  ["desk", "Desk", "hub"],
]);
