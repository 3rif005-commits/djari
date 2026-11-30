// D3.7 · Source references: the address in a source link.
//
//   src://<fileId>                          the file
//   src://<fileId>#table=1                  its second table
//   src://<fileId>#table=0&r=B2:C7          cells B2:C7 of its first table
//   …&sort=revenue:desc&filter=<json>       the cells as seen in that view
//
// Cells use the grid's own numbering: columns A, B, C… left to right, rows 1, 2,
// 3… as the row numbers in the grid (the header is not a row). With `sort` or
// `filter`, the row numbers are those of that view, which is restored first.
import type { FilterNode, SortKey } from "../../shared/types";

export interface CellRange { c0: number; r0: number; c1: number; r1: number }
export interface SourceRef {
  fileId: string;
  table?: number;
  range?: CellRange;
  sort?: SortKey[];
  filter?: FilterNode;
}

/** 0 → A, 25 → Z, 26 → AA. */
export function colName(i: number): string {
  let s = "";
  for (let n = i + 1; n > 0; n = Math.floor((n - 1) / 26)) s = String.fromCharCode(65 + ((n - 1) % 26)) + s;
  return s;
}
export function colIndex(name: string): number {
  let n = 0;
  for (const ch of name.toUpperCase()) n = n * 26 + (ch.charCodeAt(0) - 64);
  return n - 1;
}

export function rangeText(r: CellRange): string {
  const a = `${colName(r.c0)}${r.r0 + 1}`, b = `${colName(r.c1)}${r.r1 + 1}`;
  return a === b ? a : `${a}:${b}`;
}
function parseRange(s: string): CellRange | undefined {
  const m = /^([A-Z]{1,3})(\d{1,9})(?::([A-Z]{1,3})(\d{1,9}))?$/i.exec(s);
  if (!m) return undefined;
  const c0 = colIndex(m[1]), r0 = Number(m[2]) - 1, c1 = m[3] ? colIndex(m[3]) : c0, r1 = m[4] ? Number(m[4]) - 1 : r0;
  if (r0 < 0 || r1 < 0) return undefined;
  return { c0: Math.min(c0, c1), r0: Math.min(r0, r1), c1: Math.max(c0, c1), r1: Math.max(r0, r1) };
}

export function buildRef(ref: SourceRef): string {
  const p: string[] = [];
  if (ref.table !== undefined) p.push(`table=${ref.table}`);
  if (ref.range) p.push(`r=${rangeText(ref.range)}`);
  if (ref.sort?.length) p.push(`sort=${ref.sort.map((s) => `${encodeURIComponent(s.column)}:${s.dir}`).join(",")}`);
  if (ref.filter) p.push(`filter=${encodeURIComponent(JSON.stringify(ref.filter))}`);
  return `src://${ref.fileId}${p.length ? "#" + p.join("&") : ""}`;
}

export function parseRef(s: string): SourceRef | null {
  const m = /^src:\/\/([a-f0-9]{12})(?:#(.*))?$/.exec(s.trim());
  if (!m) return null;
  const ref: SourceRef = { fileId: m[1] };
  for (const part of (m[2] ?? "").split("&")) {
    const eq = part.indexOf("=");
    if (eq < 0) continue;
    const k = part.slice(0, eq), v = part.slice(eq + 1);
    try {
      if (k === "table" && /^\d{1,4}$/.test(v)) ref.table = Number(v);
      else if (k === "r") ref.range = parseRange(v);
      else if (k === "sort") ref.sort = v.split(",").map((x) => { const [c, dir] = x.split(":"); return { column: decodeURIComponent(c), dir: dir === "desc" ? "desc" : "asc" }; });
      else if (k === "filter") ref.filter = JSON.parse(decodeURIComponent(v));
    } catch { /* a part that doesn't read is ignored; the link still opens the file */ }
  }
  if (!ref.range) delete ref.range;
  return ref;
}
