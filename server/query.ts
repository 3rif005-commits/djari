// D2.9 · Compiles a rows query (offset, limit, sort, and a filter as a JSON
// tree) into parameterised SQL over `d_<tableId>`.
//
// Nothing from the request is pasted into the SQL: column names are looked up
// in the schema and replaced by our own storage names (`c3`, `r3`), operators
// come from a fixed list, and every value is a bound parameter.
import type { ColumnType, Comparison, FilterNode, RowsQuery, SortKey, SumQuery } from "../shared/types";
import { ROWS_PAGE_MAX } from "../shared/types";

export interface StoredColumn { name: string; type: ColumnType; typed: string; raw: string }

export class QueryError extends Error {}

export const SQL_TYPE: Record<ColumnType, string> = {
  integer: "BIGINT", decimal: "DOUBLE", boolean: "BOOLEAN", date: "DATE", datetime: "TIMESTAMP", text: "VARCHAR",
};
const CMP: Partial<Record<Comparison, string>> = { eq: "=", ne: "<>", lt: "<", le: "<=", gt: ">", ge: ">=" };
const MAX_NODES = 200;
const MAX_DEPTH = 16;

type Param = string | number | boolean;

function column(cols: StoredColumn[], name: unknown): StoredColumn {
  const c = typeof name === "string" ? cols.find((x) => x.name === name) : undefined;
  if (!c) throw new QueryError("Unknown column in the query");
  return c;
}

const escapeLike = (s: string) => s.replace(/[\\%_]/g, (m) => `\\${m}`);

export function compileFilter(cols: StoredColumn[], f: FilterNode | null | undefined, params: Param[]): string {
  if (!f) return "TRUE";
  let nodes = 0;
  const walk = (n: FilterNode, depth: number): string => {
    if (++nodes > MAX_NODES || depth > MAX_DEPTH) throw new QueryError("The filter is too large");
    if (!n || typeof n !== "object") throw new QueryError("Bad filter");
    if ("and" in n || "or" in n) {
      const list = "and" in n ? n.and : (n as { or: FilterNode[] }).or;
      if (!Array.isArray(list)) throw new QueryError("Bad filter");
      if (list.length === 0) return "and" in n ? "TRUE" : "FALSE";
      return `(${list.map((x) => walk(x, depth + 1)).join("and" in n ? " AND " : " OR ")})`;
    }
    if ("not" in n) return `(NOT ${walk(n.not, depth + 1)})`;
    const c = column(cols, (n as { column: unknown }).column);
    const { op, value } = n as { op: Comparison; value?: Param };
    const isEmpty = c.type === "text" ? `(${c.raw} IS NULL OR trim(${c.raw}) = '')` : `(${c.typed} IS NULL)`;
    if (op === "is_empty") return isEmpty;
    if (op === "not_empty") return `(NOT ${isEmpty})`;
    if (value === undefined || value === null || !["string", "number", "boolean"].includes(typeof value)) {
      throw new QueryError("This filter needs a value");
    }
    if (op === "contains" || op === "starts_with" || op === "ends_with") {
      const v = escapeLike(String(value));
      params.push(op === "contains" ? `%${v}%` : op === "starts_with" ? `${v}%` : `%${v}`);
      return `(${c.raw} ILIKE ? ESCAPE '\\')`;
    }
    const sqlOp = CMP[op];
    if (!sqlOp) throw new QueryError("Unknown filter operator");
    params.push(typeof value === "boolean" ? value : String(value));
    // A value that is not of the column's type matches nothing (TRY_CAST gives NULL).
    return c.type === "text" ? `(${c.raw} ${sqlOp} ?)` : `(${c.typed} ${sqlOp} TRY_CAST(? AS ${SQL_TYPE[c.type]}))`;
  };
  return walk(f, 0);
}

function orderBy(cols: StoredColumn[], sort: SortKey[] | undefined, tie: string | null = "_row"): string {
  const keys = (sort ?? []).slice(0, 8).map((s) => {
    const c = column(cols, s?.column);
    // Text sorts as people expect: case-insensitively.
    const expr = c.type === "text" ? `lower(${c.raw})` : c.typed;
    return `${expr} ${s.dir === "desc" ? "DESC" : "ASC"} NULLS LAST`;
  });
  return (tie ? [...keys, tie] : keys).join(", ") || "1";
}

function window(q: RowsQuery) {
  const offset = Math.max(0, Math.floor(Number(q.offset) || 0));
  const limit = Math.min(ROWS_PAGE_MAX, Math.max(0, Math.floor(Number(q.limit ?? 100) || 0)));
  return { offset, limit };
}

export function compileRows(tableId: string, cols: StoredColumn[], q: RowsQuery) {
  return compileRowsOn(`d_${tableId}`, cols, q, "_row");
}

/** K7 · The same over any relation (a result r_12: no _row, its own order is kept by a row number). */
export function compileRowsOn(from: string, cols: StoredColumn[], q: RowsQuery, tie: string | null) {
  const params: Param[] = [];
  const where = compileFilter(cols, q.filter, params);
  const { offset, limit } = window(q);
  const select = cols.map((c) => c.raw).join(", ") || "NULL";
  return {
    sql: `SELECT ${select} FROM ${from} WHERE ${where} ORDER BY ${orderBy(cols, q.sort, tie)} LIMIT ${limit} OFFSET ${offset}`,
    params,
    countSql: `SELECT count(*) FROM ${from} WHERE ${where}`,
    countParams: [...params],
    offset,
  };
}

const NUMERIC: ColumnType[] = ["integer", "decimal"];

export function compileSum(tableId: string, cols: StoredColumn[], q: SumQuery, from = `d_${tableId}`, tie: string | null = "_row") {
  const wanted = (q.columns ?? []).map((n) => column(cols, n)).filter((c) => NUMERIC.includes(c.type));
  if (!wanted.length) return null;
  const params: Param[] = [];
  const where = compileFilter(cols, q.filter, params);
  // A selection can be taller than a page of rows, so the sum has no page cap.
  const offset = Math.max(0, Math.floor(Number(q.offset) || 0));
  const lim = Math.floor(Number(q.limit) || 0);
  const limit = lim > 0 ? ` LIMIT ${lim}` : "";
  const inner = `SELECT ${wanted.map((c) => c.typed).join(", ")} FROM ${from} WHERE ${where} ORDER BY ${orderBy(cols, q.sort, tie)}${limit} OFFSET ${offset}`;
  const outer = wanted.map((c) => `sum(${c.typed}), count(${c.typed})`).join(", ");
  return { sql: `SELECT ${outer} FROM (${inner})`, params, columns: wanted.map((c) => c.name) };
}
