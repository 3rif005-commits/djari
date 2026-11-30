// D7.3 · Export a table or a result to a file in <workspace>/exports/, never overwriting.
//
// - XLSX: a Results sheet (header with filters, column widths), a Summary sheet (what made
//   it, from which files, how many rows) and a Parameters sheet (the call's parameters).
//   Numbers stay numbers, dates stay dates, text stays text (leading zeros kept).
// - CSV: UTF-8 with a BOM (Excel reads accents right); "," or ";" between fields, and with
//   ";" a decimal comma, as French Excel expects.
//
// Nothing here goes to the model: the AI's export_result gets the file name and the count.
import { mkdir, rename, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { join } from "node:path";
import * as XLSX from "xlsx";
import type { DuckDBConnection } from "@duckdb/node-api";
import type { Relation } from "./functions/resolve";
import { checkSql, withTimeout } from "./functions/sqlGuard";
import { FunctionError } from "./functions/results";
import type { ResultInfo } from "./functions/types";

export type ExportFormat = "xlsx" | "csv";
export interface ExportOptions { format: ExportFormat; name?: string; separator?: "," | ";" }
export interface Exported { file: string; path: string; rows: number; format: ExportFormat }

/** Excel's own limit, header row included. */
export const XLSX_MAX_ROWS = 1_048_575;
const BATCH = 50_000;

const pad = (n: number) => String(n).padStart(2, "0");
const stamp = (d = new Date()) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}-${pad(d.getMinutes())}`;
/** A name Windows and macOS accept: no \ / : * ? " < > |, no trailing dot or space. */
export const safeName = (s: string) => s.replace(/[\\/:*?"<>|\u0000-\u001f]+/g, "-").replace(/\s+/g, " ").trim().replace(/[. ]+$/, "").slice(0, 120) || "export";

/** A path in dir for name.ext that doesn't exist yet: "name.xlsx", "name (2).xlsx", … */
export function freePath(dir: string, name: string, ext: string): string {
  let file = `${name}.${ext}`;
  for (let n = 2; existsSync(join(dir, file)); n++) file = `${name} (${n}).${ext}`;
  return join(dir, file);
}

/** A DuckDB value as what a spreadsheet should hold. */
function cell(v: unknown, type: string): string | number | boolean | Date | null {
  if (v === null || v === undefined) return null;
  if (typeof v === "bigint") return Number.isSafeInteger(Number(v)) ? Number(v) : String(v);
  if (typeof v === "number" || typeof v === "boolean") return v;
  if (type === "date" || type === "datetime") {
    const d = new Date(String(v).replace(" ", "T") + (type === "date" ? "T00:00:00Z" : "Z"));
    return Number.isNaN(d.getTime()) ? String(v) : d;
  }
  return String(v);
}

async function* batches(con: DuckDBConnection, rel: Relation): AsyncGenerator<unknown[][]> {
  const sql = `SELECT * FROM ${rel.name}`;
  await checkSql(con, sql);
  for (let offset = 0; ; offset += BATCH) {
    const r = await withTimeout(con, () => con.runAndReadAll(`${sql} LIMIT ${BATCH} OFFSET ${offset}`), 60_000);
    const rows = r.getRows() as unknown[][];
    if (rows.length) yield rows;
    if (rows.length < BATCH) return;
  }
}

function csvField(v: string | number | boolean | Date | null, sep: string): string {
  if (v === null) return "";
  let s: string;
  if (v instanceof Date) s = v.toISOString().slice(0, v.getUTCHours() || v.getUTCMinutes() || v.getUTCSeconds() ? 19 : 10).replace("T", " ");
  else if (typeof v === "number" && sep === ";") s = String(v).replace(".", ",");
  else s = String(v);
  return s.includes(sep) || /["\r\n]/.test(s) || s !== s.trim() ? `"${s.replace(/"/g, '""')}"` : s;
}

export async function exportRelation(con: DuckDBConnection, root: string, rel: Relation, opts: ExportOptions, about: { summary: [string, string][]; parameters: [string, string][] }): Promise<Exported> {
  if (opts.format !== "xlsx" && opts.format !== "csv") throw new FunctionError("The format is xlsx or csv.");
  const dir = join(root, "exports");
  await mkdir(dir, { recursive: true });
  const name = safeName(opts.name?.trim() || `${rel.label.replace(/\.(csv|tsv|txt|xlsx|xlsm)\b/gi, "")} ${stamp()}`);
  const path = freePath(dir, name, opts.format);
  const types = rel.columns.map((c) => c.type);
  const header = rel.columns.map((c) => c.name);
  let rows = 0;
  const tmp = `${path}.part`;

  if (opts.format === "csv") {
    const sep = opts.separator === ";" ? ";" : ",";
    const parts: string[] = ["﻿" + header.map((h) => csvField(h, sep)).join(sep) + "\r\n"];
    for await (const batch of batches(con, rel)) {
      for (const r of batch) parts.push(r.map((v, i) => csvField(cell(v, types[i]), sep)).join(sep) + "\r\n");
      rows += batch.length;
    }
    await writeFile(tmp, parts.join(""), "utf8");
  } else {
    const aoa: unknown[][] = [header];
    for await (const batch of batches(con, rel)) {
      rows += batch.length;
      if (rows > XLSX_MAX_ROWS) throw new FunctionError(`${rel.label} has more than ${XLSX_MAX_ROWS.toLocaleString("en-US")} rows, Excel's limit. Export it as CSV.`);
      for (const r of batch) aoa.push(r.map((v, i) => cell(v, types[i])));
    }
    const ws = XLSX.utils.aoa_to_sheet(aoa, { cellDates: true, dateNF: "yyyy-mm-dd" });
    ws["!autofilter"] = { ref: XLSX.utils.encode_range({ s: { r: 0, c: 0 }, e: { r: Math.max(0, aoa.length - 1), c: Math.max(0, header.length - 1) } }) };
    ws["!cols"] = header.map((h, i) => {
      let w = h.length;
      for (let r = 1; r < Math.min(aoa.length, 300); r++) { const v = aoa[r][i]; w = Math.max(w, v instanceof Date ? 10 : String(v ?? "").length); }
      return { wch: Math.min(Math.max(w + 2, 8), 45) };
    });
    const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb, ws, "Results");
    const side = (pairs: [string, string][], a: string, b: string) => {
      const s = XLSX.utils.aoa_to_sheet([[a, b], ...pairs]);
      s["!cols"] = [{ wch: 24 }, { wch: 60 }];
      return s;
    };
    XLSX.utils.book_append_sheet(wb, side([...about.summary, ["Rows", String(rows)], ["Exported", new Date().toLocaleString("en-GB")]], "What", "Value"), "Summary");
    XLSX.utils.book_append_sheet(wb, side(about.parameters.length ? about.parameters : [["(none)", ""]], "Parameter", "Value"), "Parameters");
    await writeFile(tmp, XLSX.write(wb, { type: "buffer", bookType: "xlsx", compression: true }) as Buffer);
  }
  await rename(tmp, path);
  return { file: path.slice(dir.length + 1), path, rows, format: opts.format };
}

/** What a result says about itself, for the Summary and Parameters sheets. */
export function aboutResult(r: ResultInfo | undefined, rel: Relation): { summary: [string, string][]; parameters: [string, string][] } {
  const summary: [string, string][] = [["Table", rel.label]];
  if (r) {
    summary.push(["Made by", r.made?.fn ?? r.fn], ["Made at", new Date(r.createdAt).toLocaleString("en-GB")]);
    if (r.made?.by) summary.push(["Run by", r.made.by]);
  }
  summary.push(["From files", rel.sources.map((s) => s.replace(/^files\//, "")).join(", ") || "(none)"], ["Columns", String(rel.columns.length)]);
  const parameters: [string, string][] = Object.entries(r?.made?.params ?? {}).map(([k, v]) => [k, typeof v === "string" ? v : JSON.stringify(v)]);
  return { summary, parameters };
}
