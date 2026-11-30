import { describe, expect, it } from "vitest";
import {
  clampRect, defaultRect, dragDivider, dragRect, evenSizes, maxPanesFor, MIN_H, MIN_SHARE, MIN_W, modeFor, readRect,
  readSizes,
} from "./geometry";

describe("modeFor (D1.3)", () => {
  it("one < 700 ≤ two < 1180 ≤ wide", () => {
    expect(modeFor(699)).toBe("one");
    expect(modeFor(700)).toBe("two");
    expect(modeFor(921)).toBe("two");
    expect(modeFor(1179)).toBe("two");
    expect(modeFor(1180)).toBe("wide");
    expect(modeFor(1600)).toBe("wide");
    expect([1, 2, 3]).toEqual((["one", "two", "wide"] as const).map(maxPanesFor));
  });
});

describe("pane sizes", () => {
  it("drags a divider and keeps both neighbours wide enough", () => {
    expect(dragDivider([0.5, 0.5], 0, 0.1)).toEqual([0.6, 0.4]);
    const far = dragDivider([0.5, 0.5], 0, 0.9);
    expect(far[1]).toBeCloseTo(MIN_SHARE);
    expect(far[0] + far[1]).toBeCloseTo(1);
    const s = dragDivider(evenSizes(3), 1, -0.5);
    expect(s[0]).toBeCloseTo(1 / 3);
    expect(s[1]).toBeCloseTo(MIN_SHARE);
  });
  it("ignores a divider that does not exist", () => {
    const s = [0.5, 0.5];
    expect(dragDivider(s, 1, 0.1)).toBe(s);
  });
  it("reads back saved sizes, and falls back to even ones", () => {
    expect(readSizes("[0.6,0.4]", 2)).toEqual([0.6, 0.4]);
    expect(readSizes("[0.6,0.4]", 3)).toEqual(evenSizes(3));
    expect(readSizes("[0.95,0.05]", 2)).toEqual(evenSizes(2));
    expect(readSizes("junk", 2)).toEqual(evenSizes(2));
    expect(readSizes(null, 1)).toEqual([1]);
  });
});

describe("floating window rects (D1.5)", () => {
  it("opens each new window a step down and right, on screen", () => {
    const a = defaultRect(921, 649, 0), b = defaultRect(921, 649, 1);
    expect(b.left - a.left).toBe(28);
    expect(b.top - a.top).toBe(28);
    expect(a.top + a.height).toBeLessThanOrEqual(649);
    expect(a.top).toBeGreaterThanOrEqual(44 + 38); // never over the tab strips
  });
  it("keeps a window wholly on screen, so its corners can be grabbed", () => {
    const r = clampRect({ left: 1500, top: 900, width: 520, height: 560 }, 921, 649);
    expect(r.left + r.width).toBe(921);
    expect(r.top + r.height).toBe(649);
    const moved = dragRect({ left: 151, top: 96, width: 520, height: 520 }, "move", 0, 185, 921, 649);
    expect(moved.top + moved.height).toBeLessThanOrEqual(649);
    const grown = dragRect({ left: 100, top: 100, width: 400, height: 300 }, { s: true, e: true }, 5000, 5000, 921, 649);
    expect(grown).toEqual({ left: 100, top: 100, width: 821, height: 549 });
  });
  it("resizes from the left edge with the right edge still, never below the minimum", () => {
    const start = { left: 100, top: 100, width: 400, height: 300 };
    const r = dragRect(start, { w: true }, 50, 0, 1600, 900);
    expect(r.left + r.width).toBe(500);
    const tiny = dragRect(start, { s: true, e: true }, -1000, -1000, 1600, 900);
    expect(tiny.width).toBe(MIN_W);
    expect(tiny.height).toBe(MIN_H);
    expect(dragRect(start, "move", 10, 20, 1600, 900)).toEqual({ ...start, left: 110, top: 120 });
  });
  it("reads a saved rect, or opens at the default place", () => {
    expect(readRect('{"left":10,"top":10,"width":400,"height":300}', 1600, 900, 0)).toEqual(
      { left: 10, top: 10, width: 400, height: 300 });
    expect(readRect("nope", 1600, 900, 2)).toEqual(defaultRect(1600, 900, 2));
  });
});
