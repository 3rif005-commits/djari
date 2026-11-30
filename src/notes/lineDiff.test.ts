import { describe, expect, it } from "vitest";
import { lineDiff } from "./lineDiff";

describe("lineDiff (D3.6)", () => {
  it("marks the lines only one side has", () => {
    expect(lineDiff("a\nb\nc\nd", "a\nB\nc\nd\ne")).toEqual([
      { kind: "same", text: "a" }, { kind: "disk", text: "b" }, { kind: "mine", text: "B" },
      { kind: "same", text: "c" }, { kind: "same", text: "d" }, { kind: "mine", text: "e" },
    ]);
    expect(lineDiff("x", "x")).toEqual([{ kind: "same", text: "x" }]);
  });
});
