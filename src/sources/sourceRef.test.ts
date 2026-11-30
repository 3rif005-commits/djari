import { describe, expect, it } from "vitest";
import { buildRef, colIndex, colName, parseRef, rangeText } from "./sourceRef";

describe("source references (D3.7)", () => {
  it("names columns like a spreadsheet", () => {
    expect([0, 1, 25, 26, 27, 701, 702].map(colName)).toEqual(["A", "B", "Z", "AA", "AB", "ZZ", "AAA"]);
    for (const i of [0, 5, 25, 26, 300, 702]) expect(colIndex(colName(i))).toBe(i);
  });
  it("reads and writes every part", () => {
    const ref = {
      fileId: "464dce8c9483", table: 0, range: { c0: 1, r0: 1, c1: 2, r1: 6 },
      sort: [{ column: "rev enue", dir: "desc" as const }],
      filter: { column: "region", op: "eq" as const, value: "North & Co" },
    };
    const s = buildRef(ref);
    expect(s.startsWith("src://464dce8c9483#table=0&r=B2:C7&sort=rev%20enue:desc&filter=")).toBe(true);
    expect(parseRef(s)).toEqual(ref);
    expect(rangeText({ c0: 0, r0: 0, c1: 0, r1: 0 })).toBe("A1");
  });
  it("puts a range the right way round, and ignores parts that don't read", () => {
    expect(parseRef("src://464dce8c9483#table=1&r=C7:B2")?.range).toEqual({ c0: 1, r0: 1, c1: 2, r1: 6 });
    expect(parseRef("src://464dce8c9483#table=x&r=nope&filter=%7Bbad")).toEqual({ fileId: "464dce8c9483" });
    expect(parseRef("https://example.com")).toBeNull();
    expect(parseRef("src://../../etc")).toBeNull();
  });
});
