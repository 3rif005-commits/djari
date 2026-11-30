// @vitest-environment node
// D2.6 · Type inference.
import { describe, expect, it } from "vitest";
import { ColumnInfer, parseCell, type Cell } from "./infer";

const infer = (values: (string | Cell)[], hints = {}) => {
  const c = new ColumnInfer();
  for (const v of values) c.add(typeof v === "string" ? { raw: v } : v);
  return c.result(hints);
};
const typeOf = (values: (string | Cell)[], hints = {}) => infer(values, hints).type;

describe("ColumnInfer", () => {
  it("finds integers, decimals and their formats", () => {
    expect(typeOf(["1", "2", "-30"])).toBe("integer");
    expect(typeOf(["1.5", "2", "-3.25"])).toBe("decimal");
    expect(typeOf(["1,234.50", "99.90"])).toBe("decimal");
    expect(typeOf(["1.234,50", "99,90"])).toBe("decimal");
    expect(infer(["1.234,50", "99,90"]).style).toBe("comma");
    expect(typeOf(["$1,200", "€ 40", "12%", "(45)"])).toBe("decimal");
    expect(typeOf(["1 234,56", "7,5"])).toBe("decimal");
  });
  it("lets the file decide between a dot and a comma when both fit", () => {
    expect(infer(["1,234", "5"]).type).toBe("integer"); // thousands
    expect(infer(["1,234", "5"], { commaDecimal: true }).type).toBe("decimal"); // 1.234
  });
  it("keeps ids with leading zeros as text", () => {
    expect(typeOf(["00101", "00102"])).toBe("text");
    expect(typeOf(["0.5", "0.25"])).toBe("decimal");
    expect(typeOf(["0.5", "0,25"])).toBe("text"); // two decimal styles in one column: ambiguous
  });
  it("finds dates, with the day order the values allow", () => {
    expect(typeOf(["2024-03-15", "2024-12-01"])).toBe("date");
    expect(infer(["25/03/2024", "01/04/2024"]).order).toBe("dmy");
    expect(infer(["03/25/2024", "04/01/2024"]).order).toBe("mdy");
    expect(infer(["03/04/2024"]).order).toBe("mdy");
    expect(infer(["03/04/2024"], { commaDecimal: true }).order).toBe("dmy");
    expect(typeOf(["31/02/2024"])).toBe("text"); // no such day
  });
  it("finds date-times, and dates mixed in with them", () => {
    expect(typeOf(["2024-03-15 10:30", "2024-03-15T23:59:59Z"])).toBe("datetime");
    expect(typeOf(["2024-03-15 10:30", "2024-03-16"])).toBe("datetime");
  });
  it("finds booleans", () => {
    expect(typeOf(["true", "FALSE", "True"])).toBe("boolean");
    expect(typeOf(["yes", "no"])).toBe("text");
  });
  it("skips empty cells, and one odd value makes the column text", () => {
    expect(typeOf(["1", "", "NA", "n/a", "-", "#N/A", "3"])).toBe("integer");
    expect(typeOf(["1", "2", "three"])).toBe("text");
    expect(typeOf(["", ""])).toBe("text");
  });
  it("uses typed values from a workbook", () => {
    expect(typeOf([{ raw: "10", v: 10 }, { raw: "2.50", v: 2.5 }])).toBe("decimal");
    expect(typeOf([{ raw: "3/15/24", v: new Date(Date.UTC(2024, 2, 15)) }])).toBe("date");
    expect(typeOf([{ raw: "3/15/24 10:00", v: new Date(Date.UTC(2024, 2, 15, 10)) }])).toBe("datetime");
    expect(typeOf([{ raw: "#DIV/0!", v: null }, { raw: "4", v: 4 }])).toBe("integer");
  });
});

describe("parseCell keeps the value beside the original string", () => {
  it("parses by the column's format", () => {
    expect(parseCell({ raw: "1.234,50" }, infer(["1.234,50"]))).toBe(1234.5);
    expect(parseCell({ raw: "12%" }, infer(["12%", "1.5"]))).toBeCloseTo(0.12);
    expect(parseCell({ raw: "(45)" }, infer(["(45)"]))).toBe(-45n);
    expect(parseCell({ raw: "25/03/2024" }, infer(["25/03/2024"]))).toEqual({ days: 19807 });
    expect(parseCell({ raw: "2024-03-15T01:00:00+01:00" }, infer(["2024-03-15T01:00:00+01:00"])))
      .toEqual({ micros: BigInt(Date.UTC(2024, 2, 15)) * 1000n });
    expect(parseCell({ raw: "NA" }, infer(["1", "NA"]))).toBeNull();
    expect(parseCell({ raw: "Smith" }, infer(["Smith"]))).toBe("Smith");
  });
});
