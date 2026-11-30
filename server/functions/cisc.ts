// D4.5 · The built-in CISC functions, v1. A CISC function is raw code with its own
// implementation (a bigger job than a RISC step, done in one go), run in the
// sandbox (sandbox.ts). These five each do their work in a single SQL query, with
// their own checks. They can get new versions from the studio's CISC tab.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { readHeader } from "../../shared/ciscCode";
import type { Check, Executed, FunctionManifest, ResultInfo, TestCase } from "./types";

/** One `lib` call during a run: its shape, time and SQL (the studio's trace). */
export interface TraceStep {
  id: string; fn: string; ms: number; status: "ok" | "error" | "stopped";
  result?: Pick<ResultInfo, "ref" | "kind" | "rows" | "columns" | "meta">;
  message?: string;
  args?: Record<string, unknown>;
  sql?: Executed[];
}

const FIND_HIGHEST = `/**
 * The n rows with the highest value in a number column.
 * @param {table} table The table.
 * @param {column of table} column The number column to rank by.
 * @param {number} n How many rows (e.g. 1 or 5).
 * @returns A table of n rows, highest first.
 * @effect compute
 */
function find_highest(input, lib) {
  const t = lib.table(input.table);
  const c = lib.column(t, input.column);
  if (c.type !== "integer" && c.type !== "decimal") lib.stop("That column is not a number column.");
  const n = Math.floor(Number(input.n));
  if (!(n >= 0)) lib.stop("n is a number of rows.");
  return lib.result(\`SELECT * FROM \${t.name} ORDER BY \${lib.q(c.name)} DESC NULLS LAST LIMIT \${n}\`);
}
`;

const TOTALS_BY = `/**
 * The total of a number column for each value of another column, largest first.
 * @param {table} table The table.
 * @param {column of table} group The column to group by.
 * @param {column of table} value The number column to add up.
 * @returns A table: one row per group, with its total. The columns keep their names: the group column, then the value column.
 * @effect compute
 */
function totals_by(input, lib) {
  const t = lib.table(input.table);
  if (!t.columns.some((c) => c.name === input.group)) lib.stop("The table has no such column to group by.");
  const g = lib.column(t, input.group);
  const v = lib.column(t, input.value);
  if (v.type !== "integer" && v.type !== "decimal") lib.stop("The value column is not a number column.");
  const G = lib.q(g.name), V = lib.q(v.name);
  return lib.result(\`SELECT \${G}, sum(\${V}) AS \${V} FROM \${t.name} GROUP BY \${G} ORDER BY \${V} DESC NULLS LAST\`);
}
`;

const COMPARE_PERIODS = `/**
 * How much a number column changed between two date periods: (total in period 2) − (total in period 1).
 * @param {table} table The table.
 * @param {column of table} date The date column.
 * @param {column of table} value The number column to add up.
 * @param {text} from1 Period 1 start (YYYY-MM-DD).
 * @param {text} to1 Period 1 end, included.
 * @param {text} from2 Period 2 start.
 * @param {text} to2 Period 2 end, included.
 * @returns A table of one row: the change.
 * @effect compute
 */
function compare_periods(input, lib) {
  const t = lib.table(input.table);
  const d = lib.column(t, input.date), v = lib.column(t, input.value);
  if (d.type !== "date" && d.type !== "datetime") lib.stop("The date column is not a date column.");
  if (v.type !== "integer" && v.type !== "decimal") lib.stop("The value column is not a number column.");
  const D = lib.q(d.name), V = lib.q(v.name);
  const inPeriod = \`CASE WHEN \${D} BETWEEN TRY_CAST(? AS DATE) AND TRY_CAST(? AS DATE) THEN \${V} ELSE 0 END\`;
  return lib.result(
    \`SELECT sum(\${inPeriod}) - sum(\${inPeriod}) AS \${V} FROM \${t.name}\`,
    [input.from2, input.to2, input.from1, input.to1],
  );
}
`;

const MERGE_FILES = `/**
 * Stack two tables with the same columns into one, and keep it under a name.
 * @param {table} a The first table.
 * @param {table} b The second table.
 * @param {text} name The name to keep the merged table under.
 * @returns The merged table, saved under the name.
 * @effect write
 */
function merge_files(input, lib) {
  const a = lib.table(input.a), b = lib.table(input.b);
  const same = a.columns.length === b.columns.length
    && a.columns.every((c) => b.columns.some((d) => d.name === c.name && d.type === c.type));
  if (!same) lib.stop("The two tables don't have the same columns and types.");
  const merged = lib.result(\`SELECT * FROM \${a.name} UNION ALL BY NAME SELECT * FROM \${b.name}\`);
  lib.save(merged, input.name);
  return merged;
}
`;

const DEDUPE = `/**
 * Remove rows that are exact copies of another row.
 * @param {table} table The table.
 * @returns The table without duplicate rows.
 * @effect compute
 */
function dedupe(input, lib) {
  const t = lib.table(input.table);
  return lib.result(\`SELECT DISTINCT * FROM \${t.name}\`);
}
`;

/** K7 · Built-ins kept as plain .js files in builtin/, read as they are (the code shown in the studio). */
const file = (id: string) => readFileSync(join(import.meta.dirname, "builtin", `${id}.js`), "utf8");

function builtin(code: string, tests: TestCase[]): FunctionManifest {
  const { header, problems } = readHeader(code);
  if (!header) throw new Error(`A built-in CISC doesn't read: ${problems[0]?.message}`);
  return { ...header, tier: "cisc", version: 1, status: "validated", builtIn: true, code, tests };
}

// D4.12 · Each built-in's tests: requests the agent must get done using it.
export const CISC_BUILTIN: FunctionManifest[] = [
  builtin(FIND_HIGHEST, [
    { name: "top revenue row", request: "Which row of sales.csv has the highest revenue?", expect: { rows: 1, columns: ["date", "region", "revenue", "units"] } },
    { name: "top 3 by units", request: "Show the 3 rows of sales.csv with the most units.", expect: { rows: 3 } },
  ]),
  builtin(TOTALS_BY, [
    { name: "revenue by region", request: "What is the total revenue of each region in sales.csv?", expect: { rows: 3, columns: ["region", "revenue"] } },
  ]),
  builtin(COMPARE_PERIODS, [
    { name: "March vs February", request: "How much did revenue in sales.csv change from February 2024 to March 2024?", expect: { rows: 1 } },
  ]),
  builtin(MERGE_FILES, [
    { name: "stack and keep", request: "Merge sales.csv with itself into one table and keep it as \"sales twice\".", expect: { rows: 12 } },
  ]),
  builtin(DEDUPE, [
    { name: "remove copies", request: "Remove the duplicate rows from sales.csv.", expect: { rows: 6 } },
  ]),
  // K7 · reconcile and consolidate.
  builtin(file("compare_values"), [
    { name: "regions in both", request: "Which regions are in both sales.csv and targets.csv? Compare their region columns.", expect: { rows: 3 } },
  ]),
  builtin(file("lookup"), [
    { name: "target per sale", request: "For each row of sales.csv, look up its target from targets.csv by region, like XLOOKUP.", expect: { rows: 6 } },
  ]),
  builtin(file("match_candidates"), [
    { name: "close matches", request: "Propose close matches in targets.csv for the regions of sales.csv that aren't found exactly there.", expect: { rows: 0 } },
  ]),
  builtin(file("stack_tables"), [
    { name: "consolidate", request: "Consolidate sales.csv and targets.csv into one table, with a column saying which file each row came from.", expect: { rows: 9 } },
  ]),
  builtin(file("profile_columns"), [
    { name: "profile sales", request: "Profile the columns of sales.csv: how many cells are filled, empty and distinct in each.", expect: { rows: 4 } },
  ]),
];

/** Developer checks of the built-ins (exact inputs → exact result), run by vitest only. */
export const CISC_CHECKS: Record<string, Check[]> = {
  find_highest: [
    { name: "top revenue row", params: { table: "sales.csv", column: "revenue", n: 1 }, expect: { rows: 1, columns: ["date", "region", "revenue", "units"], value: { row: 0, column: "revenue", equals: 700 } } },
    { name: "refuses a text column", params: { table: "sales.csv", column: "region", n: 1 }, expect: { stop: "That column is not a number column." } },
  ],
  totals_by: [
    { name: "revenue by region", params: { table: "sales.csv", group: "region", value: "revenue" }, expect: { rows: 3, columns: ["region", "revenue"], value: { row: 0, column: "region", equals: "North" } } },
  ],
  compare_periods: [
    { name: "March vs February", params: { table: "sales.csv", date: "date", value: "revenue", from1: "2024-02-01", to1: "2024-02-29", from2: "2024-03-01", to2: "2024-03-31" }, expect: { rows: 1, columns: ["revenue"], value: { row: 0, column: "revenue", equals: 100 } } },
  ],
  compare_values: [
    { name: "regions of sales and targets", params: { tables: ["sales.csv", "targets.csv"], columns: ["region", "region"] }, expect: { rows: 3, columns: ["value", "sales.csv count", "targets.csv count", "status"], value: { row: 0, column: "status", equals: "in all" } } },
    { name: "one column per table", params: { tables: ["sales.csv", "targets.csv"], columns: ["region"] }, expect: { stop: "Give one column per table, in the same order as the tables." } },
  ],
  lookup: [
    { name: "target of each sale", params: { source: "sales.csv", source_keys: ["region"], target: "targets.csv", target_keys: ["region"], bring: ["target"] }, expect: { rows: 6, columns: ["date", "region", "revenue", "units", "target", "key", "status"], value: { row: 0, column: "target", equals: 1000 } } },
  ],
  match_candidates: [
    { name: "nothing to propose when all match", params: { source: "sales.csv", source_keys: ["region"], target: "targets.csv", target_keys: ["region"] }, expect: { rows: 0, columns: ["pair", "value", "candidate", "score", "rank", "key", "candidate_key"] } },
  ],
  stack_tables: [
    { name: "sales and targets", params: { tables: ["sales.csv", "targets.csv"] }, expect: { rows: 9, value: { row: 0, column: "source", equals: "sales.csv" } } },
  ],
  profile_columns: [
    { name: "four columns", params: { table: "sales.csv" }, expect: { rows: 4, columns: ["position", "column", "type", "rows", "filled", "empty", "distinct_values"], value: { row: 1, column: "distinct_values", equals: 3 } } },
  ],
  merge_files: [
    { name: "a table with itself", params: { a: "sales.csv", b: "sales.csv", name: "sales twice" }, expect: { rows: 12, columns: ["date", "region", "revenue", "units"] } },
    { name: "refuses different columns", params: { a: "sales.csv", b: "targets.csv", name: "x" }, expect: { stop: "The two tables don't have the same columns and types." } },
  ],
  dedupe: [
    { name: "no copies: all 6 rows stay", params: { table: "sales.csv" }, expect: { rows: 6, columns: ["date", "region", "revenue", "units"] } },
  ],
};
