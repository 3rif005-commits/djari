// @vitest-environment node
import { describe, expect, it } from "vitest";
import { csvHead, csvLine, parseCsv } from "./keptTables";

describe("kept tables on disk", () => {
  it("round-trips commas, quotes, newlines, accents, NULL and empty text", () => {
    const types = ["text", "text", "integer", "decimal", "date"] as const;
    const rows: unknown[][] = [
      ['a, "b"', "line1\nline2", 5n, 1.5, "2024-03-25"],
      ["", null, null, null, null],
      ["Café", " padded ", 0, -0.25, "2024-01-01"],
    ];
    const text = csvHead(["n", "t", "i", "d", "dt"]) + rows.map((r) => csvLine(r, [...types])).join("");
    expect(parseCsv(text)).toEqual([
      ["n", "t", "i", "d", "dt"],
      ['a, "b"', "line1\nline2", "5", "1.5", "2024-03-25"],
      ["", null, null, null, null],
      ["Café", " padded ", "0", "-0.25", "2024-01-01"],
    ]);
  });
});
