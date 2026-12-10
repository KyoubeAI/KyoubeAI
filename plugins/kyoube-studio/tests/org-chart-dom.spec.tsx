// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { OrgChartProps } from "../src/org/OrgChart.js";
import { INDUSTRIAL } from "./org-fixtures.js";

(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

// Only a card calls cardLabel, once per render: the count of its calls is the count of card renders.
const cards = vi.hoisted(() => ({ renders: 0 }));
vi.mock("../src/org/org-chart-parts.js", async (importOriginal) => {
  const real = await importOriginal<typeof import("../src/org/org-chart-parts.js")>();
  return { ...real, cardLabel: (...args: Parameters<typeof real.cardLabel>) => { cards.renders += 1; return real.cardLabel(...args); } };
});
const { OrgChart } = await import("../src/org/OrgChart.js");

let root: Root | null = null;
let host: HTMLElement | null = null;

function props(extra: Partial<OrgChartProps> = {}): OrgChartProps {
  return { agents: INDUSTRIAL, doneTaskIds: new Set<string>(), selectedId: null, onSelect: () => {}, present: false, onPresentChange: () => {}, storageKey: null, ...extra };
}

const show = (extra: Partial<OrgChartProps> = {}) => act(async () => { root!.render(createElement(OrgChart, props(extra))); });
const pointer = (el: Element, type: string, x: number, y: number) =>
  act(async () => { el.dispatchEvent(new PointerEvent(type, { bubbles: true, pointerId: 1, pointerType: "mouse", button: 0, clientX: x, clientY: y })); });

afterEach(async () => {
  await act(async () => { root?.unmount(); });
  host?.remove();
  root = null;
  host = null;
  cards.renders = 0;
});

describe("OrgChart, in a browser", () => {
  it("pans 50 pointer moves without drawing a card again", async () => {
    host = document.createElement("div");
    document.body.appendChild(host);
    root = createRoot(host);
    await show();
    const viewport = host.querySelector(".ko-viewport")!;
    const stage = host.querySelector<HTMLElement>(".ko-stage")!;
    expect(cards.renders).toBeGreaterThan(0);
    const before = stage.style.transform;
    cards.renders = 0;
    await pointer(viewport, "pointerdown", 100, 100);
    for (let i = 1; i <= 50; i++) await pointer(viewport, "pointermove", 100 + i * 3, 100 + i);
    await pointer(viewport, "pointerup", 250, 150);
    expect(stage.style.transform).not.toBe(before);
    expect(cards.renders).toBe(0);
    // What the cards show still draws them: selecting one dims the others.
    await show({ selectedId: INDUSTRIAL[0]!.id });
    expect(cards.renders).toBeGreaterThan(0);
  });

  it("draws an agent's card again when what it is doing changes", async () => {
    host = document.createElement("div");
    document.body.appendChild(host);
    root = createRoot(host);
    await show();
    const card = () => host!.querySelector('[data-org-card="ana"]')!;
    expect(card().textContent).not.toContain("Drafting the launch post");
    const before = card().textContent;
    // The next poll: Lead Ana took a task, and nothing else changed.
    await show({ agents: INDUSTRIAL.map((agent) => (agent.id === "ana" ? { ...agent, state: "working", detail: "Drafting the launch post" } : agent)) });
    expect(card().textContent).toContain("Drafting the launch post");
    expect(card().textContent).not.toBe(before);
    expect(host!.querySelector('[data-org-card="bo"]')!.textContent).not.toContain("Drafting the launch post");
  });

  it("the lead's card sits above its box", async () => {
    host = document.createElement("div");
    document.body.appendChild(host);
    root = createRoot(host);
    await show();
    const lead = host.querySelector<HTMLElement>('[data-org-panel="team:pat"] [data-org-card="pat"]')!;
    expect(parseFloat(lead.style.top)).toBe(-32);
  });
});
