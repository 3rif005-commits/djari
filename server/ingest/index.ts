// Reading one file into tables: the reader (D2.4 / D2.5) → type inference
// (D2.6) → the engine (D2.8) → schema records (D2.7).
import { extname } from "node:path";
import type { FileRecord, TableSchema } from "../../shared/types";
import type { Engine, LoadColumn, LoadRow } from "../engine";
import { columnNames, readCsv, sniffCsv } from "./csv";
import { ColumnInfer, parseCell, type Cell, type ColumnFormat } from "./infer";
import { readXlsx } from "./xlsx";

import { count, ReadError } from "./errors";
import { MAX_COLUMNS } from "../../shared/types";

export { ReadError };

export interface IngestResult { tables: TableSchema[]; readAs: Record<string, string> }

const DELIM_NAME: Record<string, string> = { ",": "comma", ";": "semicolon", "\t": "tab", "|": "pipe" };

function toRow(cells: Cell[], formats: ColumnFormat[]): LoadRow {
  return {
    raw: formats.map((_, i) => cells[i]?.raw ?? null),
    parsed: formats.map((f, i) => (cells[i] ? parseCell(cells[i], f) : null)),
  };
}

/** D2.7 · Build the schema record. Names, types and the count only, never a value. */
function schemaOf(file: FileRecord, n: number, name: string, columns: LoadColumn[], rowCount: number, sheet?: string): TableSchema {
  return { tableId: `${file.id}_${n}`, fileId: file.id, name, ...(sheet ? { sheet } : {}), columns: columns.map(({ name, type }) => ({ name, type })), rowCount };
}

export async function ingestFile(engine: Engine, file: FileRecord, path: string, progress: (p: number) => void): Promise<IngestResult> {
  await engine.dropFile(file.id);
  return file.kind === "xlsx" ? ingestXlsx(engine, file, path, progress) : ingestCsv(engine, file, path, progress);
}

async function ingestCsv(engine: Engine, file: FileRecord, path: string, progress: (p: number) => void): Promise<IngestResult> {
  const sniffed = await sniffCsv(path, extname(file.name).toLowerCase() === ".tsv");
  // D7.13 · A header row chosen by hand: the records above it are skipped (titles, export dates).
  const chosen = file.readWith?.headerRow;
  const info = chosen === undefined ? sniffed : { ...sniffed, hasHeader: chosen > 0 };
  const skip = chosen && chosen > 1 ? chosen - 1 : 0;
  const hints = { commaDecimal: info.delimiter === ";" };

  // Pass 1: width, header and types.
  let header: string[] | null = null;
  let width = 0;
  const infers: ColumnInfer[] = [];
  let skipped = 0;
  for await (const batch of readCsv(path, info, (b) => progress((b / Math.max(file.size, 1)) * 0.5))) {
    for (const rec of batch) {
      if (skipped < skip) { skipped++; continue; }
      if (info.hasHeader && header === null) { header = rec; width = Math.max(width, rec.length); if (width > MAX_COLUMNS) throw new ReadError(`This file has ${count(width)} columns. Djari reads up to ${count(MAX_COLUMNS)}; export fewer columns.`); continue; }
      width = Math.max(width, rec.length);
      if (width > MAX_COLUMNS) throw new ReadError(`This file has more than ${count(MAX_COLUMNS)} columns. Djari reads up to ${count(MAX_COLUMNS)}; export fewer columns, or check that it is split by the right character.`);
      for (let i = 0; i < rec.length; i++) (infers[i] ??= new ColumnInfer()).add({ raw: rec[i] });
    }
  }
  if (width === 0) throw new ReadError("This file has no rows.");
  const names = columnNames(header, width);
  const formats = names.map((_, i) => (infers[i] ?? new ColumnInfer()).result(hints));
  const columns = names.map((name, i) => ({ name, type: formats[i].type }));

  // Pass 2: load.
  async function* batches() {
    let skipHeader = info.hasHeader, above = skip;
    for await (const batch of readCsv(path, info, (b) => progress(0.5 + (b / Math.max(file.size, 1)) * 0.5))) {
      const out: LoadRow[] = [];
      for (const rec of batch) {
        if (above > 0) { above--; continue; }
        if (skipHeader) { skipHeader = false; continue; }
        out.push(toRow(rec.map((raw) => ({ raw })), formats));
      }
      yield out;
    }
  }
  const n = await engine.load(`${file.id}_0`, columns, batches());
  return {
    tables: [schemaOf(file, 0, file.name, columns, n)],
    readAs: {
      encoding: info.encoding + (info.bom ? " (with BOM)" : ""),
      delimiter: DELIM_NAME[info.delimiter] ?? info.delimiter,
      header: chosen === undefined ? (info.hasHeader ? "first row" : "none") : chosen > 0 ? `row ${chosen} (chosen)` : "none (chosen)",
      ...(hints.commaDecimal ? { numbers: "comma decimal" } : {}),
    },
  };
}

async function ingestXlsx(engine: Engine, file: FileRecord, path: string, progress: (p: number) => void): Promise<IngestResult> {
  let sheets;
  try {
    sheets = await readXlsx(path, file.readWith?.headerRow);
  } catch (e) {
    if (e instanceof ReadError) throw e;
    throw new ReadError("This file isn't a workbook Djari can open. Save it again as .xlsx and upload it.");
  }
  progress(0.3);
  if (!sheets.length) throw new ReadError("This workbook has no data in its visible sheets.");
  const tables: TableSchema[] = [];
  for (let n = 0; n < sheets.length; n++) {
    const t = sheets[n];
    const header = t.hasHeader ? t.rows[0].map((c) => c.raw) : null;
    const data = t.hasHeader ? t.rows.slice(1) : t.rows;
    // A loop, not Math.max(...rows): a spread of 300,000 rows overflows the stack (found by the K6 stress run).
    let width = header?.length ?? 0;
    for (const r of data) if (r.length > width) width = r.length;
    const infers = Array.from({ length: width }, () => new ColumnInfer());
    for (const r of data) r.forEach((c, i) => infers[i].add(c));
    const formats = infers.map((x) => x.result());
    const names = columnNames(header, width);
    const columns = names.map((name, i) => ({ name, type: formats[i].type }));
    const BATCH = 2000;
    function* batches() {
      for (let i = 0; i < data.length; i += BATCH) yield data.slice(i, i + BATCH).map((r) => toRow(r, formats));
    }
    const count = await engine.load(`${file.id}_${n}`, columns, batches());
    const name = `${file.name} · ${t.sheet}${t.block > 1 ? ` (${t.block})` : ""}`;
    tables.push(schemaOf(file, n, name, columns, count, t.sheet));
    progress(0.3 + (0.7 * (n + 1)) / sheets.length);
  }
  return { tables, readAs: { sheets: String(new Set(sheets.map((s) => s.sheet)).size), tables: String(tables.length) } };
}
