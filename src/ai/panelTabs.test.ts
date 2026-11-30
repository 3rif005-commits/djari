import { describe, expect, it } from "vitest";
import { closeTab, DEFAULT_PANEL, MAX_TABS, openTab, readPanel } from "./panelTabs";

describe("AI panel tabs (D5.2)", () => {
  it("opens up to 8; the 9th pushes out the oldest that isn't active", () => {
    let s = { ...DEFAULT_PANEL };
    for (let i = 1; i <= MAX_TABS; i++) s = openTab(s, `c${i}`);
    s = openTab(s, "c1");
    expect(s.tabs).toHaveLength(8);
    s = openTab(s, "c9");
    expect(s.tabs).toEqual(["c1", "c3", "c4", "c5", "c6", "c7", "c8", "c9"]);
    expect(s.active).toBe("c9");
  });
  it("closing the active tab activates its neighbour", () => {
    let s = openTab(openTab(openTab({ ...DEFAULT_PANEL }, "a"), "b"), "c");
    s = closeTab({ ...s, active: "b" }, "b");
    expect(s).toMatchObject({ tabs: ["a", "c"], active: "c" });
    expect(closeTab(s, "c")).toMatchObject({ tabs: ["a"], active: "a" });
  });
  it("reads a saved state, or falls back", () => {
    expect(readPanel("{bad")).toEqual(DEFAULT_PANEL);
    expect(readPanel(JSON.stringify({ open: true, placement: "bottom", size: 300, tabs: ["x", 3], active: "y" }))).toMatchObject({ open: true, placement: "bottom", size: 300, tabs: ["x"], active: "x" });
  });
});
