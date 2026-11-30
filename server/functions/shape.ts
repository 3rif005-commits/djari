// D4.6 · The shape filter: the ONLY path from a function result to the model.
//
// It keeps the handle, the row count and the column names and types. Meta
// results (list_tables, compare_columns, …) carry only names, types, counts and
// yes/no, and even those are rebuilt here from a fixed list of fields, so a
// value that slipped into a meta result by mistake still can't get through.
//
// Disclosure levels 1 and 2 (P1) are K5 (D5.13); at level 0, this is all.
import type { ResultInfo, Shape } from "./types";

const isName = (v: unknown): v is string => typeof v === "string" && v.length <= 300;
const isCount = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);
const names = (v: unknown) => (Array.isArray(v) ? v.filter(isName) : []);

/** Meta fields each function may report, and how each is checked. */
const META: Record<string, (m: Record<string, unknown>) => Record<string, unknown>> = {
  list_tables: (m) => ({
    tables: (Array.isArray(m.tables) ? m.tables : []).map((t: Record<string, unknown>) => ({ name: isName(t.name) ? t.name : "", file: isName(t.file) ? t.file : "", rows: isCount(t.rows) ? t.rows : 0, columns: isCount(t.columns) ? t.columns : 0 })),
    saved: (Array.isArray(m.saved) ? m.saved : []).map((t: Record<string, unknown>) => ({ name: isName(t.name) ? t.name : "", ref: isName(t.ref) ? t.ref : "", rows: isCount(t.rows) ? t.rows : 0, columns: isCount(t.columns) ? t.columns : 0 })),
  }),
  read_columns: (m) => ({ table: isName(m.table) ? m.table : "", rows: isCount(m.rows) ? m.rows : 0, columns: names(m.columns) }),
  column_has_value: (m) => ({ exists: m.exists === true }),
  compare_columns: (m) => ({
    same: m.same === true, onlyInA: names(m.onlyInA), onlyInB: names(m.onlyInB),
    typeDiffers: (Array.isArray(m.typeDiffers) ? m.typeDiffers : []).map((d: Record<string, unknown>) => ({ column: isName(d.column) ? d.column : "", a: isName(d.a) ? d.a : "", b: isName(d.b) ? d.b : "" })),
  }),
  save_table: (m) => ({ saved: isName(m.saved) ? m.saved : "", ref: isName(m.ref) ? m.ref : "" }),
  cite_cells: (m) => ({ ref: isName(m.ref) ? m.ref : "", label: isName(m.label) ? m.label : "" }),
  export_result: (m) => ({ file: isName(m.file) ? m.file : "", rows: isCount(m.rows) ? m.rows : 0, format: m.format === "csv" ? "csv" : "xlsx" }),
};

export function toShape(r: ResultInfo): Shape {
  const shape: Shape = { ref: r.ref, rows: r.rows, columns: r.columns.map((c) => `${c.name}:${c.type}`) };
  if (r.kind === "meta") {
    const pick = META[r.fn] as ((m: Record<string, unknown>) => Record<string, unknown>) | undefined;
    shape.meta = pick && r.meta ? pick(r.meta) : {};
  } else if (r.kind === "action" && r.action) {
    shape.meta = { action: r.action.kind, note: r.action.noteId, result: r.action.result };
  } else if (r.kind === "grouped") {
    shape.meta = { groups: r.rows };
  }
  return shape;
}
