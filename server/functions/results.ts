// D4.2 · Result handles. A function's result is a table kept in local DuckDB,
// `r_<n>`, with its shape (rows, column names and types). The model only ever
// gets the handle and the shape (D4.6); the values stay here.
//
// Results also carry where they came from (`sources`, workspace file paths), so
// a permission rule on `file:files/hr/**` still applies to a result made from
// those files. A result can be saved under a name (save_table); saved results
// are kept, and overwriting one is a protected action (P3).
//
// A kept table is also written to <workspace>/tables/<name>.csv (opens in Excel)
// with a small <name>.json beside it (column types) (its name, shape and where
// it came from), so the hidden .index/ folder can be deleted without losing it:
// at start, a kept table missing from the index is read back from tables/.
import { mkdir, readdir, readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { DuckDBConnection, DuckDBValue } from "@duckdb/node-api";
import type { ColumnType, RowsQuery, RowsResult, SumQuery, SumResult } from "../../shared/types";
import { compileRowsOn, compileSum, type StoredColumn } from "../query";
import { writeAtomic } from "../workspace";
import { csvHead, csvLine, parseCsv, SQL_OF } from "./keptTables";
import { checkSql, guardedRows, withTimeout } from "./sqlGuard";
import type { Column, Executed, ResultInfo } from "./types";

export class FunctionError extends Error {}

const qi = (s: string) => `"${s.replace(/"/g, '""')}"`;
/** A result's columns for the rows compiler: typed for sorting and filtering, text for showing. */
const storedOf = (cols: Column[]): StoredColumn[] => cols.map((c) => ({
  name: c.name, type: c.type, typed: qi(c.name),
  // A decimal is shown rounded to 9 places: a sum's binary noise (…480000000003) isn't data.
  raw: c.type === "text" ? qi(c.name) : c.type === "decimal" ? `CAST(round(${qi(c.name)}, 9) AS VARCHAR)` : `CAST(${qi(c.name)} AS VARCHAR)`,
}));

/**
 * A result's cell as text. A decimal is shown to 15 significant digits: a sum of decimals
 * carries binary noise (16461.480000000003), which is not in the data (found in K6).
 */
export function cellText(v: unknown): string | null {
  if (v === null || v === undefined) return null;
  if (typeof v === "number" && !Number.isInteger(v) && Number.isFinite(v)) return String(Number(v.toPrecision(15)));
  return String(v);
}

export function columnType(duck: string): ColumnType {
  const t = duck.toUpperCase();
  if (/^(TINYINT|SMALLINT|INTEGER|BIGINT|HUGEINT|UTINYINT|USMALLINT|UINTEGER|UBIGINT|INT)/.test(t)) return "integer";
  if (/^(DOUBLE|FLOAT|REAL|DECIMAL|NUMERIC)/.test(t)) return "decimal";
  if (t === "BOOLEAN") return "boolean";
  if (t === "DATE") return "date";
  if (t.startsWith("TIMESTAMP")) return "datetime";
  return "text";
}

interface Saved { results: ResultInfo[]; next: number }

export class Results {
  private byRef = new Map<string, ResultInfo>();
  private next = 1;

  constructor(private readonly con: DuckDBConnection, private readonly indexDir: string, private readonly tablesDir?: string) {}

  private get file() { return join(this.indexDir, "results.json"); }

  async load(): Promise<void> {
    try {
      const v = JSON.parse(await readFile(this.file, "utf8")) as Saved;
      this.next = v.next;
      for (const r of v.results) this.byRef.set(r.ref, r);
    } catch { /* first run, or .index was deleted (its tables went with it) */ }
    await this.restoreKept();
  }

  /** The file name a kept table is written under (the name itself stays in the .json). */
  private stemOf(name: string): string {
    const base = name.normalize("NFKD").replace(/[^\p{L}\p{N} _.-]+/gu, "_").replace(/^[.\s]+|[.\s]+$/g, "").slice(0, 80) || "table";
    const taken = new Set(this.savedList().filter((r) => r.savedAs !== name).map((r) => this.stems.get(r.savedAs!)));
    let stem = base;
    for (let i = 2; taken.has(stem.toLowerCase()); i++) stem = `${base} (${i})`;
    return stem;
  }
  private stems = new Map<string, string>();

  private async tableExists(ref: string): Promise<boolean> {
    const r = await this.con.runAndReadAll("SELECT 1 FROM information_schema.tables WHERE table_name = ?", [ref]);
    return r.getRows().length > 0;
  }

  /** Bring back kept tables the index lost (it was deleted, or only its database was). */
  private async restoreKept(): Promise<void> {
    if (!this.tablesDir) return;
    const names = await readdir(this.tablesDir).catch(() => [] as string[]);
    let changed = false;
    for (const f of names.filter((n) => n.endsWith(".json"))) {
      const stem = f.slice(0, -5);
      let info: ResultInfo;
      try { info = JSON.parse(await readFile(join(this.tablesDir, f), "utf8")) as ResultInfo; } catch { continue; }
      if (!info.savedAs || info.kind !== "data" || !names.includes(`${stem}.csv`) || !Array.isArray(info.columns)) continue;
      this.stems.set(info.savedAs, stem);
      const have = this.saved(info.savedAs);
      if (have && (await this.tableExists(have.ref))) continue;
      const ref = have?.ref ?? this.newRef();
      try { await this.loadCsv(ref, info.columns, await readFile(join(this.tablesDir, `${stem}.csv`), "utf8")); } catch { continue; }
      this.byRef.set(ref, { ...info, ref });
      changed = true;
    }
    if (changed) await this.persist();
  }

  /** Read a kept table's CSV back into DuckDB with its column types (through an all-text stage). */
  private async loadCsv(ref: string, columns: Column[], text: string): Promise<void> {
    const rows = parseCsv(text).slice(1);
    const stage = `${ref}__stage`;
    await this.con.run(`DROP TABLE IF EXISTS ${stage}`);
    await this.con.run(`CREATE TABLE ${stage} (${columns.map((_, i) => `c${i} VARCHAR`).join(", ")})`);
    const ap = await this.con.createAppender(stage);
    try {
      for (const row of rows) {
        columns.forEach((_, i) => { const v = row[i]; if (v === null || v === undefined) ap.appendNull(); else ap.appendVarchar(v); });
        ap.endRow();
      }
      ap.flushSync();
    } finally { ap.closeSync(); }
    const cast = columns.map((c, i) => `${c.type === "text" ? `c${i}` : `CAST(c${i} AS ${SQL_OF[c.type]})`} AS ${qi(c.name)}`).join(", ");
    await this.con.run(`CREATE OR REPLACE TABLE ${ref} AS SELECT ${cast} FROM ${stage}`);
    await this.con.run(`DROP TABLE ${stage}`);
  }

  /** Write a kept table's data and description to tables/. */
  private async writeKept(r: ResultInfo): Promise<void> {
    if (!this.tablesDir || r.kind !== "data" || !r.savedAs) return;
    await mkdir(this.tablesDir, { recursive: true });
    const stem = this.stemOf(r.savedAs);
    this.stems.set(r.savedAs, stem);
    const csv = join(this.tablesDir, `${stem}.csv`);
    const types = r.columns.map((c) => c.type);
    const parts = [csvHead(r.columns.map((c) => c.name))];
    for (let offset = 0; ; offset += 5000) {
      const page = (await this.con.runAndReadAll(`SELECT * FROM ${r.ref} LIMIT 5000 OFFSET ${offset}`)).getRows() as unknown[][];
      for (const row of page) parts.push(csvLine(row, types));
      if (page.length < 5000) break;
    }
    await writeFile(`${csv}.tmp`, parts.join(""), "utf8");
    await rename(`${csv}.tmp`, csv);
    await writeAtomic(join(this.tablesDir, `${stem}.json`), JSON.stringify(r, null, 2));
  }

  private async persist() {
    await writeAtomic(this.file, JSON.stringify({ next: this.next, results: [...this.byRef.values()] } satisfies Saved));
  }

  get(ref: string): ResultInfo | undefined { return this.byRef.get(ref); }
  all(): ResultInfo[] { return [...this.byRef.values()]; }
  saved(name: string): ResultInfo | undefined { return this.all().find((r) => r.savedAs === name); }
  savedList(): ResultInfo[] { return this.all().filter((r) => r.savedAs); }

  private newRef() { return `r_${this.next++}`; }

  /** A data result from a SELECT (guarded, time-limited). */
  async fromSelect(sql: string, params: unknown[], info: { fn: string; sources: string[]; record?: Executed[] }): Promise<ResultInfo> {
    await checkSql(this.con, sql);
    const ref = this.newRef();
    const statement = `CREATE TABLE ${ref} AS ${sql}`;
    info.record?.push({ sql: statement, params });
    await withTimeout(this.con, () => this.con.run(statement, params as DuckDBValue[]));
    const desc = await this.con.runAndReadAll(`DESCRIBE ${ref}`);
    const columns: Column[] = desc.getRows().map((r) => ({ name: String(r[0]), type: columnType(String(r[1])) }));
    const count = await this.con.runAndReadAll(`SELECT count(*) FROM ${ref}`);
    const result: ResultInfo = {
      ref, kind: "data", rows: Number(count.getRows()[0][0]), columns, sources: [...new Set(info.sources)].sort(), fn: info.fn, createdAt: new Date().toISOString(),
    };
    this.byRef.set(ref, result);
    await this.persist();
    return result;
  }

  async other(kind: "meta" | "grouped" | "action", info: Omit<ResultInfo, "ref" | "kind" | "createdAt">): Promise<ResultInfo> {
    const result: ResultInfo = { ...info, ref: this.newRef(), kind, sources: [...new Set(info.sources)].sort(), createdAt: new Date().toISOString() };
    this.byRef.set(result.ref, result);
    await this.persist();
    return result;
  }

  /** Remember which call made a result (K7: exports say so). */
  async annotate(ref: string, made: NonNullable<ResultInfo["made"]>): Promise<void> {
    const r = this.byRef.get(ref);
    if (!r || r.made) return;
    r.made = made;
    await this.persist();
  }

  /** save_table: keep a result under a name (replacing what had that name). */
  async save(ref: string, name: string): Promise<void> {
    for (const r of this.byRef.values()) if (r.savedAs === name) delete r.savedAs;
    const r = this.byRef.get(ref);
    if (!r) throw new FunctionError("No such result.");
    r.savedAs = name;
    await this.persist();
    await this.writeKept(r);
  }

  /**
   * K7 · A page of a result for its tab (sort, filters; on this device, never for the model).
   * The result's own order is kept by numbering its rows first.
   */
  async page(ref: string, q: RowsQuery): Promise<RowsResult> {
    const r = this.byRef.get(ref);
    if (!r || r.kind !== "data") throw new FunctionError("That result has no rows to show.");
    const cols = storedOf(r.columns);
    const from = `(SELECT *, row_number() OVER () AS __n FROM ${ref})`;
    const c = compileRowsOn(from, cols, q, "__n");
    await checkSql(this.con, `SELECT * FROM ${ref}`);
    const [page, count] = await Promise.all([
      withTimeout(this.con, () => this.con.runAndReadAll(c.sql, c.params as DuckDBValue[])),
      withTimeout(this.con, () => this.con.runAndReadAll(c.countSql, c.countParams as DuckDBValue[])),
    ]);
    return { rows: page.getRows().map((row) => row.map(cellText)), total: Number(count.getRows()[0][0]), offset: c.offset };
  }

  async sum(ref: string, q: SumQuery): Promise<SumResult> {
    const r = this.byRef.get(ref);
    if (!r || r.kind !== "data") throw new FunctionError("That result has no rows to show.");
    const c = compileSum(ref, storedOf(r.columns), q, `(SELECT *, row_number() OVER () AS __n FROM ${ref})`, "__n");
    if (!c) return { sums: {}, counts: {} };
    const row = (await withTimeout(this.con, () => this.con.runAndReadAll(c.sql, c.params as DuckDBValue[]))).getRows()[0] ?? [];
    const sums: Record<string, number | null> = {}, counts: Record<string, number> = {};
    c.columns.forEach((name, i) => { sums[name] = row[2 * i] === null ? null : Number(row[2 * i]); counts[name] = Number(row[2 * i + 1] ?? 0); });
    return { sums, counts };
  }

  /** Values, for the studio's preview on this device. Never for the model. */
  async rows(ref: string, offset = 0, limit = 100): Promise<{ columns: Column[]; rows: (string | null)[][] }> {
    const r = this.byRef.get(ref);
    if (!r || r.kind !== "data") throw new FunctionError("That result has no rows to show.");
    const rows = await guardedRows(this.con, `SELECT * FROM ${ref} LIMIT ${Math.min(1000, Math.max(0, limit))} OFFSET ${Math.max(0, offset)}`, 1000);
    return { columns: r.columns, rows: rows.map((row) => row.map(cellText)) };
  }
}
