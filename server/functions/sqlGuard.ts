// D4.13 · SQL guard. Every query the function layer runs passes here first.
//
// Allowed: one SELECT (WITH … SELECT included) that reads only the tables
// `t_<tableId>` / `t_<tableId>_raw` and results `r_<n>`, calls only functions from
// a fixed list, and uses no table functions (`read_csv`, `glob`, …). DuckDB itself
// parses the SQL (json_serialize_sql), so comments, string tricks and `;` chains
// are judged on the real parse, not on text. It runs with a time limit, and rows
// read back are capped.
import type { DuckDBConnection, DuckDBValue } from "@duckdb/node-api";

export class GuardError extends Error {}

const CTE_NAME = /^[a-z_][a-z0-9_]{0,62}$/;
const RELATION = /^(t_[a-f0-9]{12}_\d{1,4}(_raw)?|r_\d{1,9})$/;

/** Scalar, aggregate and window functions a query may use. Operators appear as functions too. */
const FUNCTIONS = new Set([
  "+", "-", "*", "/", "//", "%", "**", "^", "~~", "!~~", "~~*", "!~~*", "~~~", "||",
  "sum", "min", "max", "avg", "mean", "count", "count_star", "median", "stddev", "any_value", "first", "last", "arg_max", "arg_min",
  "abs", "round", "floor", "ceil", "ceiling", "sign", "sqrt", "ln", "log", "power", "pow", "greatest", "least",
  "coalesce", "ifnull", "nullif", "lower", "upper", "trim", "ltrim", "rtrim", "length", "concat", "substring", "substr", "replace",
  "contains", "starts_with", "ends_with", "prefix", "suffix", "strftime", "strptime", "date_trunc", "date_part", "year", "month", "day",
  "quarter", "week", "dayofweek", "row_number", "rank", "dense_rank", "lag", "lead", "try_cast",
  // LIKE / ILIKE with ESCAPE (the filter compiler's contains, starts_with, ends_with).
  "like_escape", "not_like_escape", "ilike_escape", "not_ilike_escape",
  // K7 · comparing lists: normalizing text, building keys, similarity scores. regexp_replace
  // runs on RE2 (linear time: no runaway patterns).
  "strip_accents", "regexp_replace", "concat_ws", "jaro_winkler_similarity", "jaro_similarity", "levenshtein",
]);

function walk(node: unknown, visit: (n: Record<string, unknown>) => void): void {
  if (Array.isArray(node)) { node.forEach((x) => walk(x, visit)); return; }
  if (!node || typeof node !== "object") return;
  const o = node as Record<string, unknown>;
  visit(o);
  for (const v of Object.values(o)) walk(v, visit);
}

/** Check a query; throws GuardError with a reason that never quotes the query's values. */
export async function checkSql(con: DuckDBConnection, sql: string): Promise<void> {
  if (typeof sql !== "string" || !sql.trim()) throw new GuardError("Empty query.");
  if (sql.length > 20_000) throw new GuardError("The query is too long.");
  const r = await con.runAndReadAll("SELECT json_serialize_sql(?::VARCHAR)", [sql]);
  const tree = JSON.parse(String(r.getRows()[0][0]));
  if (tree.error) throw new GuardError("Only a single SELECT is allowed.");
  if (tree.statements?.length !== 1) throw new GuardError("Only one statement is allowed.");

  const ctes = new Set<string>();
  walk(tree, (n) => {
    const map = (n.cte_map as { map?: { key: string }[] } | undefined)?.map;
    // A CTE name is a plain word: a name like "/home/x/a.csv" could also name a file outside
    // the CTE's scope (DuckDB reads files named as tables), and a scope-blind check would let it by.
    if (Array.isArray(map)) map.forEach((m) => {
      const k = String(m.key).toLowerCase();
      if (!CTE_NAME.test(k)) throw new GuardError("A WITH name is letters, digits and _.");
      ctes.add(k);
    });
  });
  walk(tree, (n) => {
    if (n.type === "TABLE_FUNCTION") throw new GuardError("Table functions are not allowed.");
    // DESCRIBE, SHOW and SUMMARIZE parse as a SELECT over a SHOW_REF: not a plain SELECT.
    if (n.type === "SHOW_REF") throw new GuardError("Only a single SELECT is allowed.");
    if (n.type === "BASE_TABLE") {
      const name = String(n.table_name ?? "").toLowerCase();
      const schema = String(n.schema_name ?? ""), catalog = String(n.catalog_name ?? "");
      if (catalog || (schema && schema !== "main")) throw new GuardError("Only workspace tables and results can be read.");
      if (!RELATION.test(name) && !ctes.has(name)) throw new GuardError("Only workspace tables and results can be read.");
    }
    if (n.class === "FUNCTION" || n.type === "FUNCTION") {
      const name = String(n.function_name ?? "").toLowerCase();
      if ((n.schema && n.schema !== "main") || n.catalog) throw new GuardError("That function is not allowed.");
      if (!FUNCTIONS.has(name)) throw new GuardError(`The function ${name.replace(/[^a-z0-9_]/g, "")} is not allowed.`);
    }
  });
}

export const TIMEOUT_MS = 10_000;
export const ROW_CAP = 10_000;

/** Run a statement with a time limit (the connection is interrupted when it runs out). */
export async function withTimeout<T>(con: DuckDBConnection, run: () => Promise<T>, ms = TIMEOUT_MS): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const limit = new Promise<never>((_, reject) => {
    timer = setTimeout(() => { try { con.interrupt(); } catch { /* finished meanwhile */ } reject(new GuardError("The query took too long and was stopped.")); }, ms);
  });
  try { return await Promise.race([run(), limit]); } finally { clearTimeout(timer); }
}

/** A guarded read: checked, time-limited, at most ROW_CAP rows. */
export async function guardedRows(con: DuckDBConnection, sql: string, cap = ROW_CAP, params: unknown[] = []): Promise<unknown[][]> {
  await checkSql(con, sql);
  const r = await withTimeout(con, () => con.runAndReadAll(`SELECT * FROM (${sql}) LIMIT ${Math.max(0, Math.floor(cap))}`, params as DuckDBValue[]));
  return r.getRows();
}
