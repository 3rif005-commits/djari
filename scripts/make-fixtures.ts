// Writes the K2 "Done when" test files into fixtures/. Run: npx tsx scripts/make-fixtures.ts
// Each file holds one hard case from DELIVERABLES.md (K2 · Done when).
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import * as XLSX from "xlsx";

const DIR = join(import.meta.dirname, "..", "fixtures");
mkdirSync(DIR, { recursive: true });
const put = (name: string, data: string | Buffer | Uint8Array) => writeFileSync(join(DIR, name), data);

// 1 · UTF-8 with a BOM, semicolons, comma decimals, day-first dates, a quoted newline.
put("bom-semicolon.csv", Buffer.concat([
  Buffer.from([0xef, 0xbb, 0xbf]),
  Buffer.from([
    "Région;Montant;Date;Commentaire",
    "Nord;1.234,50;25/03/2024;simple",
    'Sud;99,90;01/04/2024;"sur deux\nlignes"',
    "Est;-12,00;15/04/2024;\"dit \"\"bonjour\"\"\"",
    "Ouest;0,5;30/04/2024;",
  ].join("\r\n") + "\r\n", "utf8"),
]));

// 2 · Commas, quoted fields holding commas, quotes and newlines; leading-zero ids stay text.
put("quoted-newlines.csv", [
  "id,name,address,amount,paid",
  '00101,"Smith, Jane","12 High St\nFlat 2",1250.00,true',
  '00102,"O""Brien",,980.5,false',
  '00103,Lee,"Line 1\r\nLine 2\r\nLine 3",-40,TRUE',
].join("\n") + "\n");

// 3 · Windows-1252 (no BOM), tab separated.
put("cp1252.tsv", Buffer.from("Ville\tPrix\nCaf\xe9 Paris\t3.50\nNa\xefve\t4\n", "latin1"));

// 4 · UTF-16 LE with BOM, commas.
put("utf16.csv", Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from("city,pop\nRabat,577827\nFès,1112072\n", "utf16le")]));

// 5 · No header row: every row is data.
put("no-header.csv", "1,2024-01-01,4.5\n2,2024-01-02,5.5\n3,2024-01-03,6.5\n");

// 6 · A workbook: merged cells, two tables in one sheet, a hidden sheet, formulas.
{
  const wb = XLSX.utils.book_new();
  const q3: XLSX.WorkSheet = {};
  const set = (a: string, c: XLSX.CellObject) => { q3[a] = c; };
  // A title over the first table, merged across: a one-row block, not a table.
  set("A1", { t: "s", v: "Q3 budget" });
  // Table 1 (rows 3–7): a merged "Region" cell covering two rows, and a formula column.
  set("A3", { t: "s", v: "Region" }); set("B3", { t: "s", v: "Units" }); set("C3", { t: "s", v: "Price" }); set("D3", { t: "s", v: "Total" });
  set("A4", { t: "s", v: "North" }); set("B4", { t: "n", v: 10 }); set("C4", { t: "n", v: 2.5, z: "0.00" }); set("D4", { t: "n", v: 25, f: "B4*C4", z: "0.00" });
  /* A5 is covered by the merge A4:A5 */ set("B5", { t: "n", v: 4 }); set("C5", { t: "n", v: 3, z: "0.00" }); set("D5", { t: "n", v: 12, f: "B5*C5", z: "0.00" });
  set("A6", { t: "s", v: "South" }); set("B6", { t: "n", v: 7 }); set("C6", { t: "n", v: 1.25, z: "0.00" }); set("D6", { t: "n", v: 8.75, f: "B6*C6", z: "0.00" });
  set("A7", { t: "s", v: "Total" }); set("B7", { t: "n", v: 21, f: "SUM(B4:B6)" }); set("D7", { t: "n", v: 45.75, f: "SUM(D4:D6)", z: "0.00" });
  // Table 2 (rows 10–12), after a blank row.
  set("A10", { t: "s", v: "Month" }); set("B10", { t: "s", v: "Cost" });
  set("A11", { t: "s", v: "July" }); set("B11", { t: "n", v: 1200, z: "#,##0" });
  set("A12", { t: "s", v: "August" }); set("B12", { t: "n", v: 1350.5, z: "#,##0.00" });
  q3["!ref"] = "A1:D12";
  q3["!merges"] = [XLSX.utils.decode_range("A1:D1"), XLSX.utils.decode_range("A4:A5")];
  XLSX.utils.book_append_sheet(wb, q3, "Q3");
  XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet([["secret", "salary"], ["x", 1]]), "Hidden");
  XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet([["a", "b"], [1, 2]]), "VeryHidden");
  wb.Workbook = { Sheets: [{ Hidden: 0 }, { Hidden: 1 }, { Hidden: 2 }] };
  put("budget.xlsx", XLSX.write(wb, { type: "buffer", bookType: "xlsx" }));
}

// 7 · Dates in 1904 mode: the serial numbers count from 1904-01-01.
{
  const wb = XLSX.utils.book_new();
  const ws: XLSX.WorkSheet = {};
  const serial1904 = (y: number, m: number, d: number) => (Date.UTC(y, m - 1, d) - Date.UTC(1904, 0, 1)) / 86_400_000;
  ws.A1 = { t: "s", v: "Day" }; ws.B1 = { t: "s", v: "Visitors" };
  [[2024, 3, 15, 120], [2024, 3, 16, 98], [2023, 12, 31, 40]].forEach(([y, m, d, n], i) => {
    ws[`A${i + 2}`] = { t: "n", v: serial1904(y, m, d), z: "yyyy-mm-dd" };
    ws[`B${i + 2}`] = { t: "n", v: n };
  });
  ws["!ref"] = "A1:B4";
  XLSX.utils.book_append_sheet(wb, ws, "Log");
  wb.Workbook = { WBProps: { date1904: true } };
  put("dates-1904.xlsx", XLSX.write(wb, { type: "buffer", bookType: "xlsx" }));
}

// 8 · 50,000 rows, for the scrolling check. Not committed (see .gitignore).
{
  const regions = ["North", "South", "East", "West", "Centre"];
  const lines = ["order_id,region,date,units,revenue,note"];
  let seed = 7;
  const rnd = () => ((seed = (seed * 48271) % 2147483647) / 2147483647);
  for (let i = 1; i <= 50_000; i++) {
    const d = new Date(Date.UTC(2024, 0, 1) + Math.floor(rnd() * 366) * 86_400_000).toISOString().slice(0, 10);
    lines.push(`${100000 + i},${regions[i % 5]},${d},${1 + Math.floor(rnd() * 40)},${(rnd() * 5000).toFixed(2)},${i % 97 === 0 ? '"needs, review"' : ""}`);
  }
  put("sales-50k.csv", lines.join("\n") + "\n");
}

console.log(`fixtures written to ${DIR}`);
