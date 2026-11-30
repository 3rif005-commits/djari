// D4.3 · The built-in RISC set, v1: small, atomic steps the AI chains together.
// Each builds one guarded SELECT (or reads names and types only) and returns a
// result handle; no value is returned to the caller here (D4.6 decides what
// leaves). Column names are always quoted, values always bound.
import type { DuckDBConnection } from "@duckdb/node-api";
import type { ColumnType, Comparison, FilterNode } from "../../shared/types";
import { compileFilter, SQL_TYPE, type StoredColumn } from "../query";
import type { Workspace } from "../workspace";
import { compileExpr } from "./expr";
import { column, resolveTable, type Relation } from "./resolve";
import { FunctionError, type Results } from "./results";
import { guardedRows } from "./sqlGuard";
import type { Executed, FunctionManifest, ParamSpec, ResultInfo, TestCase, Check } from "./types";
import { buildRef, colName } from "../../src/sources/sourceRef";

export interface Ctx {
  con: DuckDBConnection;
  results: Results;
  ws: Workspace;
  /** Tests: writes don't stick (no saved names, no note inserts). */
  dryRun?: boolean;
  /** Every SQL statement run, for the studio and the call log (transparency). */
  executed?: Executed[];
  /** Values code read with lib.read (computed ones included), kept out of what the model is told (D6.3). */
  seen?: Set<string>;
}

type Impl = (args: Record<string, unknown>, ctx: Ctx) => Promise<ResultInfo>;
interface Risc { manifest: FunctionManifest; run: Impl; protect?: (args: Record<string, unknown>, ctx: Ctx) => string[] }

const q = (s: string) => `"${s.replace(/"/g, '""')}"`;
const NUMERIC: ColumnType[] = ["integer", "decimal"];
const AGG: Record<string, string> = { sum: "sum", min: "min", max: "max", mean: "avg", count: "count" };

const P = {
  table: (description = "The table: a file name like sales.csv, a result like r_3, or a saved name.", name = "table"): ParamSpec => ({ name, type: "table", description, required: true }),
  column: (description: string, name = "column", of = "table"): ParamSpec => ({ name, type: "column", description, required: true, of }),
};

function rel(ctx: Ctx, v: unknown) { return resolveTable(v, ctx.ws, ctx.results); }
const list = (v: unknown): string[] => (Array.isArray(v) ? v.map(String) : typeof v === "string" && v ? v.split(",").map((s) => s.trim()).filter(Boolean) : []);
const sel = (cols: string[]) => cols.map(q).join(", ");

function stored(r: Relation): StoredColumn[] {
  return r.columns.map((c) => ({ name: c.name, type: c.type, typed: q(c.name), raw: c.type === "text" ? q(c.name) : `CAST(${q(c.name)} AS VARCHAR)` }));
}

function manifest(m: Omit<FunctionManifest, "tier" | "version" | "status" | "builtIn" | "tests"> & { tests?: FunctionManifest["tests"] }): FunctionManifest {
  return { tier: "risc", version: 1, status: "validated", builtIn: true, tests: [], ...m };
}

const data = (ctx: Ctx, fn: string, sql: string, params: unknown[], sources: string[]) => ctx.results.fromSelect(sql, params, { fn, sources, record: ctx.executed });

/** A guarded read whose statement is recorded like the others. */
async function read(ctx: Ctx, sql: string, params: unknown[] = []) {
  ctx.executed?.push({ sql, params });
  return guardedRows(ctx.con, sql, 10_000, params);
}

export const RISC: Risc[] = [
  {
    manifest: manifest({
      id: "list_tables", effect: "read", params: [],
      description: "List every table in the workspace and every saved result: names, row and column counts.",
      result: "Names and counts only.", implementation: "Reads the file registry and the saved results. No table is read.",
    }),
    run: async (_a, ctx) => {
      const tables = ctx.ws.list().filter((f) => f.status === "ready").flatMap((f) => f.tables.map((t) => ({ name: t.name, file: f.name, rows: t.rowCount, columns: t.columns.length })));
      const saved = ctx.results.savedList().map((r) => ({ name: r.savedAs, ref: r.ref, rows: r.rows, columns: r.columns.length }));
      return ctx.results.other("meta", { rows: 0, columns: [], sources: [], fn: "list_tables", meta: { tables, saved } });
    },
  },
  {
    manifest: manifest({
      id: "read_columns", effect: "read", params: [P.table()],
      description: "The columns of a table, with their types, and its row count.",
      result: "Column names and types, and the row count.", implementation: "Reads the table's schema record.",
    }),
    run: async (a, ctx) => {
      const r = rel(ctx, a.table);
      const rows = r.result ? r.result.rows : ctx.ws.findTable(r.name.slice(2))?.schema.rowCount ?? 0;
      return ctx.results.other("meta", { rows: 0, columns: [], sources: r.sources, fn: "read_columns", meta: { table: r.label, rows, columns: r.columns.map((c) => `${c.name}:${c.type}`) } });
    },
  },
  {
    manifest: manifest({
      id: "column_has_value", effect: "read",
      params: [P.table(), P.column("The column to look in."), { name: "value", type: "string", description: "The value the user named.", required: true }],
      description: "Whether a column holds a value (for a value the user typed, like a region name). Answers only yes or no.",
      result: "yes or no.", implementation: "SELECT EXISTS (… WHERE column = value), case-insensitive for text.",
    }),
    run: async (a, ctx) => {
      const r = rel(ctx, a.table); const c = column(r, a.column);
      const where = c.type === "text" ? `lower(${q(c.name)}) = lower(?)` : `${q(c.name)} = TRY_CAST(? AS ${SQL_TYPE[c.type]})`;
      const rows = await read(ctx, `SELECT EXISTS (SELECT 1 FROM ${r.name} WHERE ${where}) AS e`, [String(a.value ?? "")]);
      return ctx.results.other("meta", { rows: 0, columns: [], sources: r.sources, fn: "column_has_value", meta: { exists: Boolean(rows[0][0]) } });
    },
  },
  {
    manifest: manifest({
      id: "select", effect: "compute",
      params: [P.table(), { name: "columns", type: "columns", description: "Columns to keep, in this order.", of: "table" }, { name: "drop", type: "columns", description: "Or: columns to leave out.", of: "table" }],
      description: "Keep some columns of a table (or leave some out).",
      result: "A table with those columns.", implementation: "SELECT <columns> FROM table",
    }),
    run: async (a, ctx) => {
      const r = rel(ctx, a.table);
      const drop = list(a.drop).map((n) => column(r, n).name);
      const keep = list(a.columns).length ? list(a.columns).map((n) => column(r, n).name) : r.columns.map((c) => c.name).filter((n) => !drop.includes(n));
      if (!keep.length) throw new FunctionError("No columns would be left.");
      return data(ctx, "select", `SELECT ${sel(keep)} FROM ${r.name}`, [], r.sources);
    },
  },
  {
    manifest: manifest({
      id: "filter", effect: "compute",
      params: [P.table(), { name: "column", type: "column", description: "The column to test.", of: "table" },
        { name: "op", type: "string", description: "eq, ne, lt, le, gt, ge, contains, starts_with, ends_with, is_empty, not_empty.", values: ["eq", "ne", "lt", "le", "gt", "ge", "contains", "starts_with", "ends_with", "is_empty", "not_empty"] },
        { name: "value", type: "string", description: "The value to compare with." },
        { name: "where", type: "filter", description: "Or: a whole condition tree (and/or/not of column tests)." }],
      description: "Keep the rows that match a condition.",
      result: "A table with the matching rows.", implementation: "SELECT * FROM table WHERE <condition> (values bound as parameters)",
    }),
    run: async (a, ctx) => {
      const r = rel(ctx, a.table);
      const tree: FilterNode | undefined = a.where as FilterNode | undefined
        ?? (a.column ? { column: column(r, a.column).name, op: (a.op ?? "eq") as Comparison, ...(a.value !== undefined ? { value: a.value as string } : {}) } : undefined);
      if (!tree) throw new FunctionError("filter needs a column and a condition, or a where tree.");
      const params: (string | number | boolean)[] = [];
      const where = compileFilter(stored(r), tree, params);
      return data(ctx, "filter", `SELECT * FROM ${r.name} WHERE ${where}`, params, r.sources);
    },
  },
  {
    manifest: manifest({
      id: "sort", effect: "compute",
      params: [P.table(), P.column("The column to sort by."), { name: "dir", type: "string", description: "asc or desc (default asc).", values: ["asc", "desc"] }],
      description: "Sort a table by a column. Empty cells go last.",
      result: "The same table, sorted.", implementation: "SELECT * FROM table ORDER BY column dir NULLS LAST",
    }),
    run: async (a, ctx) => {
      const r = rel(ctx, a.table); const c = column(r, a.column);
      return data(ctx, "sort", `SELECT * FROM ${r.name} ORDER BY ${q(c.name)} ${a.dir === "desc" ? "DESC" : "ASC"} NULLS LAST`, [], r.sources);
    },
  },
  {
    manifest: manifest({
      id: "limit", effect: "compute",
      params: [P.table(), { name: "n", type: "number", description: "How many rows to keep from the top.", required: true }],
      description: "Keep the first n rows.",
      result: "A table of at most n rows.", implementation: "SELECT * FROM table LIMIT n",
    }),
    run: async (a, ctx) => {
      const r = rel(ctx, a.table);
      const n = Math.floor(Number(a.n));
      if (!Number.isFinite(n) || n < 0) throw new FunctionError("n is a number of rows, 0 or more.");
      return data(ctx, "limit", `SELECT * FROM ${r.name} LIMIT ${n}`, [], r.sources);
    },
  },
  {
    manifest: manifest({
      id: "group_by", effect: "compute",
      params: [P.table(), { name: "by", type: "columns", description: "Columns to group by (* for all columns).", required: true, of: "table" }],
      description: "Group rows by columns, for a following aggregate.",
      result: "A grouping: the next aggregate computes per group.", implementation: "Remembers the table and the keys; aggregate runs GROUP BY.",
    }),
    run: async (a, ctx) => {
      const r = rel(ctx, a.table);
      const by = list(a.by)[0] === "*" ? r.columns.map((c) => c.name) : list(a.by).map((n) => column(r, n).name);
      if (!by.length) throw new FunctionError("group_by needs at least one column.");
      const groups = await read(ctx, `SELECT count(*) FROM (SELECT DISTINCT ${sel(by)} FROM ${r.name})`);
      return ctx.results.other("grouped", { rows: Number(groups[0][0]), columns: r.columns.filter((c) => by.includes(c.name)), sources: r.sources, fn: "group_by", grouped: { base: r.name, by } });
    },
  },
  {
    manifest: manifest({
      id: "aggregate", effect: "compute",
      params: [{ name: "table", type: "table", description: "A table, or a grouping from group_by.", required: true }, { name: "column", type: "column", description: "The column to total (* to count rows).", required: true, of: "table" }, { name: "fn", type: "agg", description: "sum, min, max, mean or count.", required: true, values: ["sum", "min", "max", "mean", "count"] }],
      description: "Total a column: sum, min, max, mean or count. After group_by, one total per group. The result keeps the column's name (count of rows: n_rows).",
      result: "A table: one row, or one row per group.", implementation: "SELECT [keys,] fn(column) AS column FROM table [GROUP BY keys]",
    }),
    run: async (a, ctx) => {
      const fn = AGG[String(a.fn)];
      if (!fn) throw new FunctionError("fn is sum, min, max, mean or count.");
      const g = typeof a.table === "string" && /^r_\d+$/.test(a.table) ? ctx.results.get(a.table) : undefined;
      const base = g?.kind === "grouped" ? { rel: rel(ctx, g.grouped!.base), by: g.grouped!.by } : { rel: rel(ctx, a.table), by: [] as string[] };
      const r = base.rel;
      let expr: string, name: string;
      if (a.column === "*") { if (fn !== "count") throw new FunctionError("* works with count only."); expr = "count(*)"; name = "n_rows"; }
      else {
        const c = column(r, a.column);
        if (fn !== "count" && fn !== "min" && fn !== "max" && !NUMERIC.includes(c.type)) throw new FunctionError(`${c.name} is not a number column.`);
        expr = `${fn}(${q(c.name)})`; name = c.name;
      }
      const keys = base.by.map(q).join(", ");
      const sql = base.by.length ? `SELECT ${keys}, ${expr} AS ${q(name)} FROM ${r.name} GROUP BY ${keys}` : `SELECT ${expr} AS ${q(name)} FROM ${r.name}`;
      return data(ctx, "aggregate", sql, [], g?.sources ?? r.sources);
    },
  },
  {
    manifest: manifest({
      id: "distinct_count", effect: "compute",
      params: [P.table(), P.column("The column whose different values to count.")],
      description: "How many different values a column has.",
      result: "A table of one number (kept local).", implementation: "SELECT count(DISTINCT column) FROM table",
    }),
    run: async (a, ctx) => {
      const r = rel(ctx, a.table); const c = column(r, a.column);
      return data(ctx, "distinct_count", `SELECT count(DISTINCT ${q(c.name)}) AS ${q(c.name)} FROM ${r.name}`, [], r.sources);
    },
  },
  {
    manifest: manifest({
      id: "compare_columns", effect: "read",
      params: [P.table("The first table.", "a"), P.table("The second table.", "b")],
      description: "Compare two tables' columns: which names and types match.",
      result: "Names and types only: same, only in a, only in b, type differs.", implementation: "Compares the two schema records.",
    }),
    run: async (a, ctx) => {
      const x = rel(ctx, a.a), y = rel(ctx, a.b);
      const onlyInA = x.columns.filter((c) => !y.columns.some((d) => d.name === c.name)).map((c) => c.name);
      const onlyInB = y.columns.filter((c) => !x.columns.some((d) => d.name === c.name)).map((c) => c.name);
      const typeDiffers = x.columns.flatMap((c) => { const d = y.columns.find((e) => e.name === c.name); return d && d.type !== c.type ? [{ column: c.name, a: c.type, b: d.type }] : []; });
      const same = !onlyInA.length && !onlyInB.length && !typeDiffers.length;
      return ctx.results.other("meta", { rows: 0, columns: [], sources: [...x.sources, ...y.sources], fn: "compare_columns", meta: { same, onlyInA, onlyInB, typeDiffers } });
    },
  },
  {
    manifest: manifest({
      id: "join", effect: "compute",
      params: [P.table("The left table.", "left"), P.table("The right table.", "right"), { name: "on", type: "columns", description: "Column(s) with the same name in both tables.", required: true, of: "left" }, { name: "how", type: "string", description: "inner (default) or left.", values: ["inner", "left"] }],
      description: "Join two tables on columns they share. A right column whose name is taken gets _2.",
      result: "A table with the columns of both.", implementation: "SELECT … FROM left [LEFT] JOIN right USING (on)",
    }),
    run: async (a, ctx) => {
      const L = rel(ctx, a.left), R = rel(ctx, a.right);
      const on = list(a.on).map((n) => { column(R, n); return column(L, n).name; });
      if (!on.length) throw new FunctionError("join needs at least one column to join on.");
      const taken = new Set(L.columns.map((c) => c.name));
      const right = R.columns.filter((c) => !on.includes(c.name)).map((c) => (taken.has(c.name) ? `r.${q(c.name)} AS ${q(c.name + "_2")}` : `r.${q(c.name)}`));
      const cond = on.map((c) => `l.${q(c)} = r.${q(c)}`).join(" AND ");
      const sql = `SELECT ${[...L.columns.map((c) => `l.${q(c.name)}`), ...right].join(", ")} FROM ${L.name} AS l ${a.how === "left" ? "LEFT" : "INNER"} JOIN ${R.name} AS r ON ${cond}`;
      return data(ctx, "join", sql, [], [...L.sources, ...R.sources]);
    },
  },
  {
    manifest: manifest({
      id: "union", effect: "compute",
      params: [P.table("The first table.", "a"), P.table("The second table.", "b")],
      description: "Stack two tables with the same column names (matched by name).",
      result: "A table with the rows of both.", implementation: "SELECT * FROM a UNION ALL BY NAME SELECT * FROM b",
    }),
    run: async (a, ctx) => {
      const x = rel(ctx, a.a), y = rel(ctx, a.b);
      const names = (r: Relation) => r.columns.map((c) => c.name).sort().join("\u0000");
      if (names(x) !== names(y)) throw new FunctionError("union needs the same column names in both tables.");
      return data(ctx, "union", `SELECT * FROM ${x.name} UNION ALL BY NAME SELECT * FROM ${y.name}`, [], [...x.sources, ...y.sources]);
    },
  },
  {
    manifest: manifest({
      id: "rename_column", effect: "compute",
      params: [P.table(), P.column("The column to rename.", "from"), { name: "to", type: "string", description: "Its new name.", required: true }],
      description: "Rename a column.",
      result: "The same table, one column renamed.", implementation: "SELECT … column AS new_name … FROM table",
    }),
    run: async (a, ctx) => {
      const r = rel(ctx, a.table); const c = column(r, a.from);
      const to = String(a.to ?? "").trim();
      if (!to) throw new FunctionError("The new name is empty.");
      if (r.columns.some((x) => x.name === to && x.name !== c.name)) throw new FunctionError(`${r.label} already has a column ${to}.`);
      return data(ctx, "rename_column", `SELECT ${r.columns.map((x) => (x.name === c.name ? `${q(x.name)} AS ${q(to)}` : q(x.name))).join(", ")} FROM ${r.name}`, [], r.sources);
    },
  },
  {
    manifest: manifest({
      id: "cast_type", effect: "compute",
      params: [P.table(), P.column("The column to convert."), { name: "to", type: "type", description: "integer, decimal, boolean, date, datetime or text.", required: true, values: ["integer", "decimal", "boolean", "date", "datetime", "text"] }],
      description: "Convert a column to another type. Cells that don't convert become empty.",
      result: "The same table, one column converted.", implementation: "SELECT … TRY_CAST(column AS type) … FROM table",
    }),
    run: async (a, ctx) => {
      const r = rel(ctx, a.table); const c = column(r, a.column);
      const t = SQL_TYPE[String(a.to) as ColumnType];
      if (!t) throw new FunctionError("to is integer, decimal, boolean, date, datetime or text.");
      return data(ctx, "cast_type", `SELECT ${r.columns.map((x) => (x.name === c.name ? `TRY_CAST(${q(x.name)} AS ${t}) AS ${q(x.name)}` : q(x.name))).join(", ")} FROM ${r.name}`, [], r.sources);
    },
  },
  {
    manifest: manifest({
      id: "derive_column", effect: "compute",
      params: [P.table(), { name: "name", type: "string", description: "The new column's name.", required: true }, { name: "expr", type: "expr", description: 'An expression over columns: + - * / %, round(x, n), abs(x). Quote names with spaces: "unit price" * units.', required: true }],
      description: "Add a column computed from others, with + - * / % and round/abs only.",
      result: "The same table with one more column.", implementation: "SELECT *, <expr> AS name FROM table (the expression is parsed; only those operators pass)",
    }),
    run: async (a, ctx) => {
      const r = rel(ctx, a.table);
      const name = String(a.name ?? "").trim();
      if (!name) throw new FunctionError("The new column needs a name.");
      if (r.columns.some((c) => c.name === name)) throw new FunctionError(`${r.label} already has a column ${name}.`);
      const e = compileExpr(String(a.expr ?? ""), r.columns.map((c) => c.name));
      for (const u of e.used) if (!NUMERIC.includes(column(r, u).type)) throw new FunctionError(`${u} is not a number column.`);
      return data(ctx, "derive_column", `SELECT *, ${e.sql} AS ${q(name)} FROM ${r.name}`, [], r.sources);
    },
  },
  {
    manifest: manifest({
      id: "diff", effect: "compute",
      params: [P.table("The one-row result to subtract from.", "a"), P.table("The one-row result to subtract.", "b")],
      description: "Subtract one one-row result from another, column by column (number columns both have).",
      result: "A table of one row: a − b for each shared number column.", implementation: "SELECT a.c - b.c AS c, … FROM a, b",
    }),
    run: async (a, ctx) => {
      const x = rel(ctx, a.a), y = rel(ctx, a.b);
      if (!x.result || !y.result || x.result.rows !== 1 || y.result.rows !== 1) throw new FunctionError("diff compares two results of one row each.");
      const cols = x.columns.filter((c) => NUMERIC.includes(c.type) && y.columns.some((d) => d.name === c.name && NUMERIC.includes(d.type)));
      if (!cols.length) throw new FunctionError("The two results share no number column.");
      return data(ctx, "diff", `SELECT ${cols.map((c) => `(a.${q(c.name)} - b.${q(c.name)}) AS ${q(c.name)}`).join(", ")} FROM ${x.name} AS a, ${y.name} AS b`, [], [...x.sources, ...y.sources]);
    },
  },
  {
    manifest: manifest({
      id: "save_table", effect: "write",
      params: [P.table("The result or table to keep."), { name: "name", type: "string", description: "The name to keep it under.", required: true }],
      description: "Keep a result under a name, so it can be used later. Replacing a saved name always asks.",
      result: "The saved name and its handle.", implementation: "Marks the result as saved under the name (a table is copied first).",
    }),
    protect: (a, ctx) => (typeof a.name === "string" && ctx.results.saved(a.name) ? [`replace the saved table ${a.name}`] : []),
    run: async (a, ctx) => {
      const name = String(a.name ?? "").trim();
      if (!/^[\p{L}\p{N}][\p{L}\p{N} _.-]{0,79}$/u.test(name)) throw new FunctionError("A saved name is letters, digits, spaces, _ . or -.");
      const r = rel(ctx, a.table);
      const res = r.result ?? await data(ctx, "save_table", `SELECT * FROM ${r.name}`, [], r.sources);
      if (!ctx.dryRun) await ctx.results.save(res.ref, name);
      return ctx.results.other("meta", { rows: 0, columns: [], sources: r.sources, fn: "save_table", meta: { saved: name, ref: res.ref, dryRun: !!ctx.dryRun } });
    },
  },
  {
    manifest: manifest({
      id: "insert_result_into_note", effect: "write",
      params: [{ name: "result", type: "table", description: "The result to show (r_12).", required: true }, { name: "note", type: "note", description: "The note's id.", required: true }],
      description: "Put a result into a note as a live table. The app inserts it into the open note (Undo works).",
      result: "Done, or why not.", implementation: "Asks the app to insert a table embed `result: r_n` into the note's live editor.",
    }),
    run: async (a, ctx) => {
      const r = rel(ctx, a.result);
      if (!r.result) throw new FunctionError("Only a result can be inserted (use select first for a whole table).");
      const noteId = String(a.note ?? "");
      if (!/^[a-z0-9][a-z0-9-]{0,79}$/.test(noteId)) throw new FunctionError("That isn't a note id.");
      return ctx.results.other("action", { rows: 0, columns: [], sources: r.sources, fn: "insert_result_into_note", action: { kind: "insert_into_note", noteId, result: r.result.ref } });
    },
  },
  {
    manifest: manifest({
      id: "cite_cells", effect: "read",
      params: [{ name: "table", type: "table", description: "A workspace table (not a result).", required: true }, { name: "range", type: "range", description: 'Cells like "B2:E4" (columns A, B… rows 1, 2… as in the grid).', required: true }],
      description: "Make a link to cells of a table, for a note. The link opens the table at those cells.",
      result: "A source link (an address and a label), no values.", implementation: "Builds src://<file>#table=n&r=<range>.",
    }),
    run: async (a, ctx) => {
      const r = rel(ctx, a.table);
      if (!r.table) throw new FunctionError("Only a workspace table can be cited.");
      const m = /^([A-Z]{1,3})(\d{1,9})(?::([A-Z]{1,3})(\d{1,9}))?$/i.exec(String(a.range ?? "").trim());
      if (!m) throw new FunctionError('range is like "B2:E4".');
      const ci = (s: string) => [...s.toUpperCase()].reduce((n, ch) => n * 26 + ch.charCodeAt(0) - 64, 0) - 1;
      const range = { c0: ci(m[1]), r0: Number(m[2]) - 1, c1: ci(m[3] ?? m[1]), r1: Number(m[4] ?? m[2]) - 1 };
      if (range.c1 >= r.columns.length || Math.max(range.c0, range.c1) < 0) throw new FunctionError(`${r.label} has columns A to ${colName(r.columns.length - 1)}.`);
      const ref = buildRef({ fileId: r.table.fileId, table: r.table.index, range });
      return ctx.results.other("meta", { rows: 0, columns: [], sources: r.sources, fn: "cite_cells", meta: { ref, label: `${r.label} · ${m[0].toUpperCase()}` } });
    },
  },
  // ── K7 · comparing lists and consolidating exports ──────────────────────────
  {
    manifest: manifest({
      id: "normalize", effect: "compute",
      params: [P.table(), P.column("The text column to make comparable."),
        { name: "ignore_case", type: "boolean", description: "Ignore upper and lower case (default yes)." },
        { name: "ignore_accents", type: "boolean", description: "Ignore accents: é is e (default yes)." },
        { name: "ignore_punctuation", type: "boolean", description: "Ignore punctuation (default no)." },
        { name: "as", type: "string", description: "The new column's name (default: the column's name + _normalized)." }],
      description: "Add a comparable copy of a text column: spaces trimmed and single, and optionally case, accents and punctuation ignored. The original column is kept.",
      result: "The same table with one more column.", implementation: "SELECT *, NULLIF(lower(strip_accents(regexp_replace(trim(column), '[[:space:]]+', ' ', 'g'))), '') AS as FROM table",
    }),
    run: async (a, ctx) => {
      const r = rel(ctx, a.table); const c = column(r, a.column);
      const name = typeof a.as === "string" && a.as.trim() ? a.as.trim() : `${c.name}_normalized`;
      if (r.columns.some((x) => x.name === name)) throw new FunctionError(`${r.label} already has a column ${name}; choose another name with as.`);
      const expr = normExpr(q(c.name), { case: a.ignore_case !== false, accents: a.ignore_accents !== false, punctuation: a.ignore_punctuation === true });
      return data(ctx, "normalize", `SELECT *, ${expr} AS ${q(name)} FROM ${r.name}`, [], r.sources);
    },
  },
  {
    manifest: manifest({
      id: "make_key", effect: "compute",
      params: [P.table(), { name: "columns", type: "columns", description: "The columns that make the key, in order.", required: true, of: "table" },
        { name: "separator", type: "string", description: 'Put between the parts (default "-").' },
        { name: "empty", type: "string", description: "invalid (default): a key with an empty part is empty and never matches. marker: an empty part is written <EMPTY>.", values: ["invalid", "marker"] },
        { name: "as", type: "string", description: "The key column's name (default key)." }],
      description: "Add a key column made of several columns joined with a separator (like CONCAT in Excel), each part trimmed. A key with an empty part is empty, so it never matches by mistake.",
      result: "The same table with a key column.", implementation: "SELECT *, CASE WHEN any part is empty THEN NULL ELSE concat_ws(separator, parts) END AS as FROM table",
    }),
    run: async (a, ctx) => {
      const r = rel(ctx, a.table);
      const cols = list(a.columns).map((n) => column(r, n).name);
      if (!cols.length) throw new FunctionError("make_key needs at least one column.");
      const name = typeof a.as === "string" && a.as.trim() ? a.as.trim() : "key";
      if (r.columns.some((x) => x.name === name)) throw new FunctionError(`${r.label} already has a column ${name}; choose another name with as.`);
      const sep = typeof a.separator === "string" ? a.separator : "-";
      const parts = cols.map((n) => `NULLIF(trim(CAST(${q(n)} AS VARCHAR)), '')`);
      const expr = a.empty === "marker"
        ? `concat_ws(?, ${parts.map((p) => `coalesce(${p}, '<EMPTY>')`).join(", ")})`
        : `CASE WHEN ${parts.map((p) => `${p} IS NULL`).join(" OR ")} THEN NULL ELSE concat_ws(?, ${parts.join(", ")}) END`;
      return data(ctx, "make_key", `SELECT *, ${expr} AS ${q(name)} FROM ${r.name}`, [sep], r.sources);
    },
  },
  {
    manifest: manifest({
      id: "filter_month", effect: "compute",
      params: [P.table(), P.column("The date column."), { name: "month", type: "month", description: "The month to keep, YYYY-MM.", required: true }],
      description: "Keep the rows whose date falls in one month.",
      result: "A table with that month's rows.", implementation: "SELECT * FROM table WHERE column >= first day AND column < first day of next month",
    }),
    run: async (a, ctx) => {
      const r = rel(ctx, a.table); const c = column(r, a.column);
      if (c.type !== "date" && c.type !== "datetime") throw new FunctionError(`${c.name} is ${c.type}, not a date; convert it with cast_type first.`);
      const m = /^(\d{4})-(\d{1,2})$/.exec(String(a.month ?? "").trim());
      if (!m || Number(m[2]) < 1 || Number(m[2]) > 12) throw new FunctionError("month is written YYYY-MM, like 2026-10.");
      const y = Number(m[1]), mo = Number(m[2]);
      const from = `${y}-${String(mo).padStart(2, "0")}-01`;
      const to = mo === 12 ? `${y + 1}-01-01` : `${y}-${String(mo + 1).padStart(2, "0")}-01`;
      return data(ctx, "filter_month", `SELECT * FROM ${r.name} WHERE ${q(c.name)} >= CAST(? AS DATE) AND ${q(c.name)} < CAST(? AS DATE)`, [from, to], r.sources);
    },
  },
  {
    manifest: manifest({
      id: "export_result", effect: "write",
      params: [P.table("The table or result to export."), { name: "format", type: "string", description: "xlsx (default) or csv.", values: ["xlsx", "csv"] },
        { name: "name", type: "string", description: "The file's name, without extension (default: the table's name and the time)." },
        { name: "separator", type: "string", description: 'For csv: "," (default) or ";" (French Excel, decimal comma).', values: [",", ";"] }],
      description: "Save a table or result as a file in the workspace's exports folder (XLSX with Results, Summary and Parameters sheets, or CSV). Never overwrites a file.",
      result: "The file's name and its row count.", implementation: "Reads the rows locally and writes <workspace>/exports/<name>.xlsx|csv",
    }),
    run: async (a, ctx) => {
      const r = rel(ctx, a.table);
      const format = a.format === "csv" ? "csv" : "xlsx";
      if (ctx.dryRun) return ctx.results.other("meta", { rows: 0, columns: [], sources: r.sources, fn: "export_result", meta: { file: `(not written in a test).${format}`, rows: r.result?.rows ?? 0, format, test: "A test writes no file: ask the AI, or use Export, to get it." } });
      const { exportRelation, aboutResult } = await import("../exporter");
      const out = await exportRelation(ctx.con, ctx.ws.root, r, { format, name: typeof a.name === "string" ? a.name : undefined, separator: a.separator === ";" ? ";" : "," }, aboutResult(r.result, r));
      return ctx.results.other("meta", { rows: 0, columns: [], sources: r.sources, fn: "export_result", meta: { file: out.file, rows: out.rows, format } });
    },
  },
];

/** A text value made comparable (K7): trimmed, single spaces, then optionally no accents, lower case, no punctuation; empty is NULL. */
export function normExpr(col: string, o: { case?: boolean; accents?: boolean; punctuation?: boolean }): string {
  let e = `regexp_replace(trim(CAST(${col} AS VARCHAR)), '[[:space:]]+', ' ', 'g')`;
  if (o.accents) e = `strip_accents(${e})`;
  if (o.case) e = `lower(${e})`;
  if (o.punctuation) e = `trim(regexp_replace(${e}, '[[:punct:]«»’‘“”–—]', '', 'g'))`;
  return `NULLIF(${e}, '')`;
}

// Developer checks of each built-in, on fixtures/functions/sales.csv (vitest runs them).
const S = "sales.csv";
export const RISC_CHECKS: Record<string, Check[]> = {
  list_tables: [{ name: "lists sales.csv", params: {}, expect: { rows: 0 } }],
  read_columns: [{ name: "four columns, six rows", params: { table: S }, expect: { meta: { rows: 6, columns: ["date:date", "region:text", "revenue:integer", "units:integer"] } } }],
  column_has_value: [
    { name: "North is there", params: { table: S, column: "region", value: "north" }, expect: { meta: { exists: true } } },
    { name: "West is not", params: { table: S, column: "region", value: "West" }, expect: { meta: { exists: false } } },
  ],
  select: [{ name: "keeps two columns", params: { table: S, columns: ["region", "revenue"] }, expect: { rows: 6, columns: ["region", "revenue"] } }],
  filter: [{ name: "North rows", params: { table: S, column: "region", op: "eq", value: "North" }, expect: { rows: 2, value: { row: 0, column: "revenue", equals: 500 } } }],
  sort: [{ name: "highest revenue first", params: { table: S, column: "revenue", dir: "desc" }, expect: { rows: 6, value: { row: 0, column: "revenue", equals: 700 } } }],
  limit: [{ name: "first two rows", params: { table: S, n: 2 }, expect: { rows: 2 } }],
  group_by: [{ name: "three regions", params: { table: S, by: ["region"] }, expect: { rows: 3, columns: ["region"] } }],
  aggregate: [
    { name: "total revenue", params: { table: S, column: "revenue", fn: "sum" }, expect: { rows: 1, value: { row: 0, column: "revenue", equals: 1700 } } },
    { name: "text can't be summed", params: { table: S, column: "region", fn: "sum" }, expect: { error: "region is not a number column." } },
  ],
  distinct_count: [{ name: "three regions", params: { table: S, column: "region" }, expect: { rows: 1, value: { row: 0, column: "region", equals: 3 } } }],
  compare_columns: [{ name: "a table matches itself", params: { a: S, b: S }, expect: { meta: { same: true } } }],
  join: [{ name: "with itself on date and region", params: { left: S, right: S, on: ["date", "region"] }, expect: { rows: 6, columns: ["date", "region", "revenue", "units", "revenue_2", "units_2"] } }],
  union: [{ name: "twice the rows", params: { a: S, b: S }, expect: { rows: 12 } }],
  rename_column: [{ name: "units → qty", params: { table: S, from: "units", to: "qty" }, expect: { columns: ["date", "region", "revenue", "qty"] } }],
  cast_type: [{ name: "revenue as text", params: { table: S, column: "revenue", to: "text" }, expect: { rows: 6, value: { row: 0, column: "revenue", equals: "500" } } }],
  derive_column: [{ name: "price per unit", params: { table: S, name: "price", expr: "revenue / units" }, expect: { value: { row: 0, column: "price", equals: 100 } } }],
  diff: [{ name: "needs one-row results", params: { a: S, b: S }, expect: { error: "diff compares two results of one row each." } }],
  save_table: [{ name: "keeps a table under a name (writes are off in tests)", params: { table: S, name: "test copy" }, expect: { meta: { saved: "test copy", dryRun: true } } }],
  insert_result_into_note: [{ name: "a whole table is refused", params: { result: S, note: "q3-review" }, expect: { error: "Only a result can be inserted (use select first for a whole table)." } }],
  cite_cells: [{ name: "a link to B2:C3", params: { table: S, range: "B2:C3" }, expect: { meta: { label: "sales.csv · B2:C3" } } }],
  normalize: [{ name: "region, lower case", params: { table: S, column: "region" }, expect: { rows: 6, columns: ["date", "region", "revenue", "units", "region_normalized"], value: { row: 0, column: "region_normalized", equals: "north" } } }],
  make_key: [{ name: "region-units", params: { table: S, columns: ["region", "units"] }, expect: { rows: 6, value: { row: 0, column: "key", equals: "North-5" } } }],
  filter_month: [
    { name: "March 2024", params: { table: S, column: "date", month: "2024-03" }, expect: { rows: 3 } },
    { name: "a text column is refused", params: { table: S, column: "region", month: "2024-03" }, expect: { error: "region is text, not a date; convert it with cast_type first." } },
  ],
  export_result: [{ name: "not written in tests", params: { table: S, format: "csv" }, expect: { meta: { format: "csv" } } }],
};
// D4.12 · Each built-in's tests: requests the agent must get done using it.
const T = (name: string, request: string, expect: TestCase["expect"] = {}): TestCase => ({ name, request, expect });
const CHAT_TESTS: Record<string, TestCase[]> = {
  list_tables: [T("what tables", "Which tables do I have?")],
  read_columns: [T("columns of sales", "What columns does sales.csv have, and of what type?")],
  column_has_value: [T("is North there", "Does the region column of sales.csv contain North?")],
  select: [T("two columns", "Make a table with only the region and revenue columns of sales.csv.", { rows: 6, columns: ["region", "revenue"] })],
  filter: [T("North rows", "Show only the rows of sales.csv where region is North.", { rows: 2 })],
  sort: [T("highest first", "Sort sales.csv by revenue, highest first.", { rows: 6 })],
  limit: [T("first two", "Give me just the first 2 rows of sales.csv.", { rows: 2 })],
  group_by: [T("rows per region", "How many rows does each region have in sales.csv?", { rows: 3 })],
  aggregate: [T("total revenue", "What is the total revenue in sales.csv?", { rows: 1 })],
  distinct_count: [T("how many regions", "How many different regions are in sales.csv?", { rows: 1 })],
  compare_columns: [T("same columns", "Do sales.csv and targets.csv have the same columns?")],
  join: [T("sales with targets", "Join sales.csv with targets.csv on region.")],
  union: [T("stack", "Stack sales.csv on top of itself into one table.", { rows: 12 })],
  rename_column: [T("units to qty", "Rename the units column of sales.csv to qty.", { columns: ["date", "region", "revenue", "qty"] })],
  normalize: [T("comparable regions", "Add a copy of the region column of sales.csv without case or accents, to compare it.", { rows: 6 })],
  make_key: [T("region and units key", "Add a key column to sales.csv made of region and units joined with a dash.", { rows: 6 })],
  filter_month: [T("March rows", "Keep only the rows of sales.csv from March 2024.", { rows: 3 })],
  export_result: [T("export sales", "Export sales.csv as an Excel file.")],
  cast_type: [T("revenue as text", "Turn the revenue column of sales.csv into text.", { rows: 6 })],
  derive_column: [T("price per unit", "Add a column price = revenue / units to sales.csv.", { rows: 6 })],
  diff: [T("difference of totals", "What is the difference between the total revenue of sales.csv and the total target of targets.csv?")],
  save_table: [T("keep a copy", "Keep sales.csv sorted by revenue as a saved table named \"sales by revenue\".")],
  insert_result_into_note: [T("into the note", "Put the total revenue by region of sales.csv into the note q3-review.")],
  cite_cells: [T("cite", "Give me a link to cells B2:C3 of sales.csv.")],
};
for (const r of RISC) r.manifest.tests = CHAT_TESTS[r.manifest.id] ?? [];

export const RISC_BY_ID = new Map(RISC.map((r) => [r.manifest.id, r]));
