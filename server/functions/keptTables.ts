// A kept table on disk: <workspace>/tables/<name>.csv (UTF-8 with BOM, so Excel
// opens it) plus <name>.json (its name, column types and where it came from).
// DuckDB's own file access stays switched off, so this is written and read here.
// An empty cell is NULL; an empty text value is written as "" to tell them apart.
import type { ColumnType } from "../../shared/types";

const BOM = "﻿";
export const SQL_OF: Record<ColumnType, string> = { integer: "BIGINT", decimal: "DOUBLE", boolean: "BOOLEAN", date: "DATE", datetime: "TIMESTAMP", text: "VARCHAR" };

function field(v: unknown, type: ColumnType): string {
  if (v === null || v === undefined) return "";
  const s = typeof v === "bigint" || typeof v === "number" || typeof v === "boolean" ? String(v) : String(v);
  if (s === "" && type === "text") return '""';
  return /[",\r\n]/.test(s) || s !== s.trim() ? `"${s.replace(/"/g, '""')}"` : s;
}

export function csvLine(row: unknown[], types: ColumnType[]): string {
  return row.map((v, i) => field(v, types[i] ?? "text")).join(",") + "\r\n";
}
export const csvHead = (names: string[]) => BOM + names.map((n) => field(n, "text")).join(",") + "\r\n";

/** Parse the file above: rows of fields, null for an unquoted empty cell. */
export function parseCsv(text: string): (string | null)[][] {
  if (text.startsWith(BOM)) text = text.slice(1);
  const rows: (string | null)[][] = [];
  let row: (string | null)[] = [], cur = "", quoted = false, inQ = false, i = 0;
  const end = () => { row.push(cur === "" && !quoted ? null : cur); cur = ""; quoted = false; };
  for (; i < text.length; i++) {
    const c = text[i];
    if (inQ) {
      if (c === '"') { if (text[i + 1] === '"') { cur += '"'; i++; } else inQ = false; } else cur += c;
    } else if (c === '"') { inQ = true; quoted = true; }
    else if (c === ",") end();
    else if (c === "\r" || c === "\n") { if (c === "\r" && text[i + 1] === "\n") i++; end(); rows.push(row); row = []; }
    else cur += c;
  }
  if (cur !== "" || quoted || row.length) { end(); rows.push(row); }
  return rows;
}
