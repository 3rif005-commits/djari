// D2.5 · XLSX reader: one table per block of a visible sheet (blocks are split
// at blank rows), values as Excel displays them, merged cells filled.
//
// - Hidden and very hidden sheets are skipped.
// - Formulas give their cached value (what Excel last calculated).
// - A merged area repeats its top-left value in every cell it covers.
// - Dates are read from their serial number in UTC, honouring 1904 mode.
// - A block of one row (a title above a table) is not a table.
// - The whole workbook is read into memory (constraint C2).
import { MAX_COLUMNS, MAX_XLSX_CELLS } from "../../shared/types";
import { count, ReadError } from "./errors";
import { readFile } from "node:fs/promises";
import * as XLSX from "xlsx";
import { detectHeader } from "./csv";
import type { Cell } from "./infer";

export interface SheetTable {
  sheet: string;
  /** 1-based block number inside the sheet. */
  block: number;
  /** Rows of cells, the header row included when `hasHeader`. */
  rows: Cell[][];
  hasHeader: boolean;
}

const DAY_MS = 86_400_000;
/** Excel's day 0: 1899-12-30 in the 1900 system (it counts a 29 Feb 1900 that never was), 1904-01-01 in the other. */
const EPOCH_1900 = Date.UTC(1899, 11, 30);
const EPOCH_1904 = Date.UTC(1904, 0, 1);

export function dateFromSerial(serial: number, date1904: boolean): Date {
  // Round to the millisecond: serials carry float noise.
  return new Date(Math.round((date1904 ? EPOCH_1904 : EPOCH_1900) + serial * DAY_MS));
}

function cellOf(c: XLSX.CellObject | undefined, date1904: boolean): Cell {
  if (!c || c.t === "z") return { raw: "", v: null };
  const raw = c.w ?? (c.v === undefined || c.v === null ? "" : String(c.v));
  switch (c.t) {
    case "n": {
      const isDate = typeof c.z === "string" && XLSX.SSF.is_date(c.z);
      return { raw, v: isDate ? dateFromSerial(c.v as number, date1904) : (c.v as number) };
    }
    case "b": return { raw, v: c.v as boolean };
    case "e": return { raw, v: null }; // #DIV/0!, #N/A: shown, but no value
    case "d": return { raw, v: c.v as Date };
    default: return { raw, v: String(c.v ?? "") };
  }
}

const isBlank = (c: Cell) => c.raw.trim() === "" && (c.v === null || c.v === undefined || c.v === "");

/** Every .xlsx is a zip archive; SheetJS would read anything else as plain text. */
const isZip = (b: Buffer) => b.length > 4 && b[0] === 0x50 && b[1] === 0x4b && b[2] === 0x03 && b[3] === 0x04;

/**
 * The unpacked size of a zip's entries, from its central directory (nothing is unpacked).
 * null when the directory can't be read; Infinity for a ZIP64 entry (over 4 GB).
 */
export function zipSizes(b: Buffer): Map<string, number> | null {
  // The end-of-central-directory record is in the last 64 KB + 22 bytes.
  let eocd = -1;
  for (let i = b.length - 22; i >= Math.max(0, b.length - 65557); i--) if (b.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
  if (eocd < 0) return null;
  const entries = b.readUInt16LE(eocd + 10);
  let p = b.readUInt32LE(eocd + 16);
  const out = new Map<string, number>();
  for (let k = 0; k < entries; k++) {
    if (p + 46 > b.length || b.readUInt32LE(p) !== 0x02014b50) return null;
    const size = b.readUInt32LE(p + 24), nameLen = b.readUInt16LE(p + 28), extra = b.readUInt16LE(p + 30), comment = b.readUInt16LE(p + 32);
    out.set(b.toString("utf8", p + 46, p + 46 + nameLen), size === 0xffffffff ? Infinity : size);
    p += 46 + nameLen + extra + comment;
  }
  return out;
}

/**
 * D6.4 · A workbook is read whole into memory (C2): measured, about 12 bytes of memory per
 * byte of sheet XML (94 MB of XML, 2.4 million cells: 1.1 GB). So its sheets and shared
 * strings, unpacked, may hold at most this much; a bigger one is refused before it is
 * unpacked (it would stop the local server, whose memory is about 2 GB).
 */
export const MAX_XLSX_XML_BYTES = 100 * 1024 * 1024;

/** headerRow (D7.13): the header is on this row of each sheet (rows above are skipped), or 0 for none. */
export async function readXlsx(path: string, headerRow?: number): Promise<SheetTable[]> {
  const bytes = await readFile(path);
  if (!isZip(bytes)) throw new Error("not an xlsx archive");
  const sizes = zipSizes(bytes);
  if (sizes) {
    let xml = 0;
    for (const [name, size] of sizes) if (/^xl\/(worksheets\/[^/]+\.xml|sharedStrings\.xml)$/i.test(name)) xml += size;
    if (xml > MAX_XLSX_XML_BYTES) {
      throw new ReadError(`This workbook is too large to open in memory (its sheets unpack to ${count(Math.round(xml / 1048576))} MB; Djari opens up to ${count(MAX_XLSX_XML_BYTES / 1048576)} MB). Save it as CSV: CSV files are read row by row, up to 200 MB.`);
    }
  }
  const wb = XLSX.read(bytes, { cellNF: true, cellText: true, cellDates: false, cellFormula: false });
  const date1904 = !!wb.Workbook?.WBProps?.date1904;
  const tables: SheetTable[] = [];

  wb.SheetNames.forEach((sheet, si) => {
    if (wb.Workbook?.Sheets?.[si]?.Hidden) return;
    const ws = wb.Sheets[sheet];
    if (!ws?.["!ref"]) return;
    // D6.4 · The area cells really use: a sheet's stated range can reach far past them
    // (one formatted cell at row 1,000,000), and every cell of it would be built.
    const range = { s: { r: Infinity, c: Infinity }, e: { r: -1, c: -1 } };
    for (const a of Object.keys(ws)) {
      if (a[0] === "!") continue;
      const { r, c } = XLSX.utils.decode_cell(a);
      if (r < range.s.r) range.s.r = r; if (c < range.s.c) range.s.c = c;
      if (r > range.e.r) range.e.r = r; if (c > range.e.c) range.e.c = c;
    }
    for (const m of ws["!merges"] ?? []) { range.e.r = Math.max(range.e.r, m.e.r); range.e.c = Math.max(range.e.c, m.e.c); range.s.r = Math.min(range.s.r, m.s.r); range.s.c = Math.min(range.s.c, m.s.c); }
    if (range.e.r < 0) return;
    const rowsN = range.e.r - range.s.r + 1, colsN = range.e.c - range.s.c + 1;
    if (colsN > MAX_COLUMNS) throw new ReadError(`The sheet ${sheet} has ${count(colsN)} columns. Djari reads up to ${count(MAX_COLUMNS)}; delete the unused columns, or export fewer.`);
    if (rowsN * colsN > MAX_XLSX_CELLS) throw new ReadError(`The sheet ${sheet} spans ${count(rowsN)} rows by ${count(colsN)} columns, more than the ${count(MAX_XLSX_CELLS)} cells Djari reads from a workbook. Save it as CSV (CSV has no cell limit, up to 200 MB), or delete the unused rows.`);

    // Merged areas: every covered cell points at the top-left one.
    const mergedFrom = new Map<string, string>();
    for (const m of ws["!merges"] ?? []) {
      const top = XLSX.utils.encode_cell(m.s);
      for (let r = m.s.r; r <= m.e.r; r++) for (let c = m.s.c; c <= m.e.c; c++) {
        const a = XLSX.utils.encode_cell({ r, c });
        if (a !== top) mergedFrom.set(a, top);
      }
    }

    const grid: Cell[][] = [];
    // D7.13 · A header row chosen by hand: the rows above it are skipped.
    const firstRow = headerRow && headerRow > 0 ? Math.max(range.s.r, headerRow - 1) : range.s.r;
    for (let r = firstRow; r <= range.e.r; r++) {
      const row: Cell[] = [];
      for (let c = range.s.c; c <= range.e.c; c++) {
        const a = XLSX.utils.encode_cell({ r, c });
        row.push(cellOf(ws[mergedFrom.get(a) ?? a] as XLSX.CellObject | undefined, date1904));
      }
      grid.push(row);
    }

    // Blocks of rows between blank rows.
    let block = 0;
    for (let r = 0; r < grid.length;) {
      if (grid[r].every(isBlank)) { r++; continue; }
      const start = r;
      while (r < grid.length && !grid[r].every(isBlank)) r++;
      const rows = grid.slice(start, r);
      // A one-row block is a title or a note above a table, not a table.
      if (rows.length < 2) continue;
      // Trim columns that are empty in the whole block, at both edges.
      const width = rows[0].length;
      const used = (c: number) => rows.some((row) => !isBlank(row[c]));
      let lo = 0, hi = width - 1;
      while (lo < hi && !used(lo)) lo++;
      while (hi > lo && !used(hi)) hi--;
      const trimmed = rows.map((row) => row.slice(lo, hi + 1));
      block++;
      const detected = () => detectHeader(trimmed.slice(0, 1000).map((row) => row.map((c) => c.raw)), true);
      tables.push({ sheet, block, rows: trimmed, hasHeader: headerRow === undefined ? detected() : headerRow === 0 ? false : block === 1 ? true : detected() });
    }
  });
  return tables;
}
