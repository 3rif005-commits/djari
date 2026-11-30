import { describe, expect, it } from "vitest";
import { MAX_FILE_BYTES } from "../../shared/types";
import { tableTitle } from "./catalog";
import { filterTree } from "./TableView";
import { refuse } from "./Upload";

const cols = [
  { name: "region", type: "text" as const },
  { name: "units", type: "integer" as const },
  { name: "paid", type: "boolean" as const },
];

describe("filterTree (D2.10 → D2.9)", () => {
  it("turns the column filters into one tree, values typed by column", () => {
    expect(filterTree({}, cols)).toBeNull();
    expect(filterTree({ units: { op: "gt", value: "5" } }, cols)).toEqual({ column: "units", op: "gt", value: 5 });
    expect(filterTree({ region: { op: "contains", value: "or" }, paid: { op: "eq", value: "false" }, units: { op: "is_empty" } }, cols)).toEqual({
      and: [
        { column: "region", op: "contains", value: "or" },
        { column: "paid", op: "eq", value: false },
        { column: "units", op: "is_empty" },
      ],
    });
  });
});

describe("upload checks (D2.2, C1)", () => {
  it("refuses other file types and files over 200 MB, before sending them", () => {
    expect(refuse({ name: "a.csv", size: 10 })).toBeNull();
    expect(refuse({ name: "B.XLSX", size: MAX_FILE_BYTES })).toBeNull();
    expect(refuse({ name: "paper.pdf", size: 10 })).toMatch(/isn't a CSV, TSV or XLSX/);
    expect(refuse({ name: "huge.csv", size: MAX_FILE_BYTES + 1 })).toMatch(/up to 200 MB/);
  });
});

describe("table titles", () => {
  it("drop the file extension", () => {
    const t = { tableId: "x", fileId: "f", columns: [], rowCount: 0 };
    expect(tableTitle({ ...t, name: "sales.csv" })).toBe("sales");
    expect(tableTitle({ ...t, name: "budget.xlsx · Q3 (2)" })).toBe("budget · Q3 (2)");
  });
});
