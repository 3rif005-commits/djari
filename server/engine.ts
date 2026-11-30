// D2.8 · Table engine: one DuckDB file in `.index/tables.duckdb`.
//
// Each table is stored once, as `d_<tableId>`: a row number, then per column the
// parsed value (`c<i>`, typed) and the original string (`r<i>`, as the file
// showed it). Text columns keep only `r<i>`. On top of it:
//   t_<tableId>       one column per table column, typed, under its real name.
//                     This is the view K4's functions run on.
//   t_<tableId>_raw   the same columns as the original strings.
//
// A load is written to a staging table and swapped in at the end, so a failed
// or retried ingest never leaves a half table behind.
import {
  DuckDBInstance, dateValue, timestampValue, type DuckDBAppender, type DuckDBConnection, type DuckDBValue,
} from "@duckdb/node-api";
import type { ColumnType, RowsQuery, RowsResult, SumQuery, SumResult, TableSchema } from "../shared/types";
import type { Parsed } from "./ingest/infer";
import { compileRows, compileSum, SQL_TYPE, type StoredColumn } from "./query";

/** Quote an identifier for SQL. Column names come from files, so they are always quoted. */
export const ident = (s: string) => `"${s.replace(/"/g, '""')}"`;

/** Table ids are made by us (`<fileId hex>_<n>`); anything else is refused before it reaches SQL. */
export const isTableId = (id: string) => /^[a-f0-9]{12}_\d{1,4}$/.test(id);

export function storedColumns(schema: TableSchema): StoredColumn[] {
  return schema.columns.map((c, i) => ({ ...c, typed: c.type === "text" ? `r${i}` : `c${i}`, raw: `r${i}` }));
}

export interface LoadColumn { name: string; type: ColumnType }
export interface LoadRow { raw: (string | null)[]; parsed: Parsed[] }

export class Engine {
  private constructor(private readonly db: DuckDBInstance, private readonly con: DuckDBConnection) {}

  static async open(path: string): Promise<Engine> {
    // D6.2 · DuckDB never reads or writes a file itself (files are read by our own readers
    // and appended), so it is shut off from the file system and the network, and its
    // settings are locked: even a query that got past the SQL guard can't reach a file.
    const db = await DuckDBInstance.create(path, {
      enable_external_access: "false", autoinstall_known_extensions: "false", autoload_known_extensions: "false", lock_configuration: "true",
    });
    const con = await db.connect();
    return new Engine(db, con);
  }

  /** The connection K4's functions will run on (through the SQL guard, D4.13). */
  get connection(): DuckDBConnection { return this.con; }

  /** Load one table from batches of rows; replaces any table with the same id. */
  async load(tableId: string, columns: LoadColumn[], batches: AsyncIterable<LoadRow[]> | Iterable<LoadRow[]>): Promise<number> {
    if (!isTableId(tableId)) throw new Error("Bad table id");
    const stage = `d_${tableId}__stage`;
    const defs = ["_row BIGINT"];
    columns.forEach((c, i) => {
      if (c.type !== "text") defs.push(`c${i} ${SQL_TYPE[c.type]}`);
      defs.push(`r${i} VARCHAR`);
    });
    await this.con.run(`DROP TABLE IF EXISTS ${stage}`);
    await this.con.run(`CREATE TABLE ${stage} (${defs.join(", ")})`);
    const ap = await this.con.createAppender(stage);
    let n = 0;
    try {
      for await (const batch of batches) {
        for (const row of batch) {
          ap.appendBigInt(BigInt(n++));
          columns.forEach((c, i) => {
            if (c.type !== "text") appendParsed(ap, c.type, row.parsed[i]);
            const raw = row.raw[i];
            if (raw === null || raw === undefined || raw === "") ap.appendNull(); else ap.appendVarchar(raw);
          });
          ap.endRow();
        }
        ap.flushSync();
      }
    } finally {
      ap.closeSync();
    }
    const typed = columns.map((c, i) => `${c.type === "text" ? `r${i}` : `c${i}`} AS ${ident(c.name)}`).join(", ");
    const raw = columns.map((c, i) => `r${i} AS ${ident(c.name)}`).join(", ");
    await this.con.run("BEGIN TRANSACTION");
    try {
      await this.dropTable(tableId);
      await this.con.run(`ALTER TABLE ${stage} RENAME TO d_${tableId}`);
      await this.con.run(`CREATE VIEW t_${tableId} AS SELECT ${typed} FROM d_${tableId} ORDER BY _row`);
      await this.con.run(`CREATE VIEW t_${tableId}_raw AS SELECT ${raw} FROM d_${tableId} ORDER BY _row`);
      await this.con.run("COMMIT");
    } catch (e) {
      await this.con.run("ROLLBACK");
      throw e;
    }
    return n;
  }

  private async dropTable(tableId: string) {
    await this.con.run(`DROP VIEW IF EXISTS t_${tableId}`);
    await this.con.run(`DROP VIEW IF EXISTS t_${tableId}_raw`);
    await this.con.run(`DROP TABLE IF EXISTS d_${tableId}`);
  }

  /** Drop every table of a file (before it is read again). */
  async dropFile(fileId: string): Promise<void> {
    const r = await this.con.runAndReadAll(
      "SELECT table_name FROM information_schema.tables WHERE table_name LIKE ? AND table_type = 'BASE TABLE'",
      [`d\\_${fileId}\\_%`],
    );
    for (const [name] of r.getRows()) {
      const id = String(name).slice(2).replace(/__stage$/, "");
      if (isTableId(id)) { await this.dropTable(id); await this.con.run(`DROP TABLE IF EXISTS d_${id}__stage`); }
    }
  }

  /** D2.9 · A page of rows, as the original strings. */
  async rows(schema: TableSchema, q: RowsQuery): Promise<RowsResult> {
    const { sql, countSql, params, countParams, offset } = compileRows(schema.tableId, storedColumns(schema), q);
    const [page, count] = await Promise.all([
      this.con.runAndReadAll(sql, params as DuckDBValue[]),
      this.con.runAndReadAll(countSql, countParams as DuckDBValue[]),
    ]);
    const rows = page.getRows().map((r) => r.map((v) => (v === null ? null : String(v))));
    return { rows, total: Number(count.getRows()[0][0]), offset };
  }

  /** D2.10 · The sum of numeric columns over a window of rows (the grid's selection). */
  async sum(schema: TableSchema, q: SumQuery): Promise<SumResult> {
    const c = compileSum(schema.tableId, storedColumns(schema), q);
    if (!c) return { sums: {}, counts: {} };
    const r = await this.con.runAndReadAll(c.sql, c.params as DuckDBValue[]);
    const row = r.getRows()[0] ?? [];
    const sums: Record<string, number | null> = {}, counts: Record<string, number> = {};
    c.columns.forEach((name, i) => {
      sums[name] = row[2 * i] === null ? null : Number(row[2 * i]);
      counts[name] = Number(row[2 * i + 1] ?? 0);
    });
    return { sums, counts };
  }

  async close(): Promise<void> {
    this.con.closeSync();
    this.db.closeSync();
  }
}

function appendParsed(ap: DuckDBAppender, type: ColumnType, v: Parsed) {
  if (v === null || v === undefined) return ap.appendNull();
  switch (type) {
    case "integer": return ap.appendBigInt(typeof v === "bigint" ? v : BigInt(Math.round(Number(v))));
    case "decimal": return ap.appendDouble(Number(v));
    case "boolean": return ap.appendBoolean(Boolean(v));
    case "date": return ap.appendDate(dateValue((v as { days: number }).days));
    case "datetime": return ap.appendTimestamp(timestampValue((v as { micros: bigint }).micros));
    default: return ap.appendVarchar(String(v));
  }
}
