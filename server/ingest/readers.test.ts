// @vitest-environment node
// D2.4 CSV/TSV reader and D2.5 XLSX reader, on the fixtures.
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { columnNames, CsvParser, detectDelimiter, detectEncoding, detectHeader, readCsv, sniffCsv } from "./csv";
import { dateFromSerial, readXlsx } from "./xlsx";

const F = (n: string) => join(import.meta.dirname, "..", "..", "fixtures", n);
const parse = (text: string, d = ",") => { const out: string[][] = []; const p = new CsvParser(d); p.push(text, out); p.end(out); return out; };
const all = async (path: string, tab = false) => {
  const info = await sniffCsv(path, tab);
  const rows: string[][] = [];
  for await (const b of readCsv(path, info)) rows.push(...b);
  return { info, rows };
};

describe("CsvParser", () => {
  it("handles quotes, escaped quotes, delimiters and newlines inside quotes, and CRLF", () => {
    expect(parse('a,"b,c","say ""hi""","x\r\ny"\r\n1,2,3,4\n')).toEqual([["a", "b,c", 'say "hi"', "x\r\ny"], ["1", "2", "3", "4"]]);
  });
  it("gives the same records however the text is split into chunks", () => {
    const text = 'id,note\n1,"one\ntwo"\n2,"a ""b"""\r\n3,\n';
    const whole = parse(text);
    for (let cut = 1; cut < text.length; cut++) {
      const out: string[][] = []; const p = new CsvParser(",");
      p.push(text.slice(0, cut), out); p.push(text.slice(cut), out); p.end(out);
      expect(out).toEqual(whole);
    }
  });
  it("skips blank lines and keeps a last line without a newline", () => {
    expect(parse("a,b\n\n1,2")).toEqual([["a", "b"], ["1", "2"]]);
  });
});

describe("detection", () => {
  it("encoding: BOMs, valid UTF-8, else Windows-1252", () => {
    expect(detectEncoding(new Uint8Array([0xef, 0xbb, 0xbf, 0x61]))).toEqual({ encoding: "utf-8", bom: 3 });
    expect(detectEncoding(new Uint8Array([0xff, 0xfe, 0x61, 0]))).toEqual({ encoding: "utf-16le", bom: 2 });
    expect(detectEncoding(new Uint8Array([0xfe, 0xff, 0, 0x61]))).toEqual({ encoding: "utf-16be", bom: 2 });
    expect(detectEncoding(Buffer.from("Fès", "utf8")).encoding).toBe("utf-8");
    expect(detectEncoding(Buffer.from("Caf\xe9", "latin1")).encoding).toBe("windows-1252");
    // A character cut at the end of the sample is still UTF-8.
    expect(detectEncoding(Buffer.from("abcé", "utf8").subarray(0, 4), true).encoding).toBe("utf-8");
  });
  it("delimiter: the one with consistent field counts", () => {
    expect(detectDelimiter("a;b;c\n1,5;2;3\n4;5,5;6\n")).toBe(";");
    expect(detectDelimiter("a\tb\n1\t2\n")).toBe("\t");
    expect(detectDelimiter("a|b|c\n1|2|3\n")).toBe("|");
    expect(detectDelimiter('a,b\n"x;y",2\n')).toBe(",");
  });
  it("header: names over typed values, or all-text with unique names", () => {
    expect(detectHeader([["name", "price"], ["a", "1"], ["b", "2"]])).toBe(true);
    expect(detectHeader([["1", "2"], ["3", "4"]])).toBe(false);
    expect(detectHeader([["city", "country"], ["Rabat", "Morocco"]])).toBe(true);
    expect(detectHeader([["a", "a"], ["1", "2"]])).toBe(false);
    expect(detectHeader([["a", "a"], ["1", "2"]], true)).toBe(true);
    expect(detectHeader([["a", ""], ["1", "2"]])).toBe(false);
  });
  it("column names are filled and unique", () => {
    expect(columnNames(["Name", "", "name", "_row"], 5)).toEqual(["Name", "column_2", "name_2", "row", "column_5"]);
  });
});

describe("CSV fixtures (K2 · Done when)", () => {
  it("UTF-8 with a BOM, semicolons and a quoted newline", async () => {
    const { info, rows } = await all(F("bom-semicolon.csv"));
    expect(info).toMatchObject({ encoding: "utf-8", bom: 3, delimiter: ";", hasHeader: true });
    expect(rows[0]).toEqual(["Région", "Montant", "Date", "Commentaire"]);
    expect(rows[2][3]).toBe("sur deux\nlignes");
    expect(rows[3][3]).toBe('dit "bonjour"');
    expect(rows).toHaveLength(5);
  });
  it("quoted commas, quotes and multi-line fields", async () => {
    const { info, rows } = await all(F("quoted-newlines.csv"));
    expect(info.delimiter).toBe(",");
    expect(rows[1]).toEqual(["00101", "Smith, Jane", "12 High St\nFlat 2", "1250.00", "true"]);
    expect(rows[2][1]).toBe('O"Brien');
    expect(rows[3][2]).toBe("Line 1\r\nLine 2\r\nLine 3");
  });
  it("Windows-1252 TSV and UTF-16 CSV", async () => {
    const a = await all(F("cp1252.tsv"), true);
    expect(a.info).toMatchObject({ encoding: "windows-1252", delimiter: "\t" });
    expect(a.rows[1][0]).toBe("Café Paris");
    const b = await all(F("utf16.csv"));
    expect(b.info).toMatchObject({ encoding: "utf-16le", delimiter: "," });
    expect(b.rows[2]).toEqual(["Fès", "1112072"]);
  });
  it("a file without a header row", async () => {
    expect((await sniffCsv(F("no-header.csv"), false)).hasHeader).toBe(false);
  });
});

describe("XLSX reader (K2 · Done when)", () => {
  it("one table per block, merged cells filled, formulas as values, hidden sheets skipped", async () => {
    const t = await readXlsx(F("budget.xlsx"));
    expect(t.map((x) => [x.sheet, x.block])).toEqual([["Q3", 1], ["Q3", 2]]);
    const [first, second] = t;
    expect(first.hasHeader).toBe(true);
    expect(first.rows.map((r) => r.map((c) => c.raw))).toEqual([
      ["Region", "Units", "Price", "Total"],
      ["North", "10", "2.50", "25.00"],
      ["North", "4", "3.00", "12.00"], // the merged A4:A5 fills A5
      ["South", "7", "1.25", "8.75"],
      ["Total", "21", "", "45.75"],
    ]);
    expect(first.rows[1][3].v).toBe(25); // the formula's cached value
    expect(second.rows.map((r) => r.map((c) => c.raw))).toEqual([["Month", "Cost"], ["July", "1,200"], ["August", "1,350.50"]]);
  });
  it("dates in 1904 mode", async () => {
    const [t] = await readXlsx(F("dates-1904.xlsx"));
    expect(t.rows[1][0]).toEqual({ raw: "2024-03-15", v: new Date(Date.UTC(2024, 2, 15)) });
    expect(t.rows[3][0].v).toEqual(new Date(Date.UTC(2023, 11, 31)));
    expect(dateFromSerial(45366, false)).toEqual(new Date(Date.UTC(2024, 2, 15)));
  });
});
