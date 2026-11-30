// K4 · Functions: the shared shapes of manifests, results and decisions.
import type { ColumnType, FilterNode, SortKey } from "../../shared/types";

/** read: looks only. compute: makes a new result. write: changes something kept (a saved table, a note). */
export type Effect = "read" | "compute" | "write";
export type Tier = "risc" | "cisc";

export type ParamType =
  | "table"      // a table: a file name ("sales.csv"), a table id, or a result ("r_3")
  | "tables"     // several tables (K7)
  | "month"      // a month, "YYYY-MM" (K7)
  | "column"     // a column name of the table param
  | "columns"    // a list of column names
  | "string" | "number" | "boolean"
  | "filter"     // a FilterNode tree (D2.9)
  | "sort"       // SortKey[]
  | "agg"        // sum | min | max | mean | count
  | "type"       // a column type (cast_type)
  | "expr"       // an expression over columns (derive_column)
  | "note"       // a note id
  | "range";     // cells, "B2:E4"

export interface ParamSpec {
  name: string;
  type: ParamType;
  description: string;
  required?: boolean;
  /** For column(s): which table param the names belong to. */
  of?: string;
  /** For string: the values allowed. */
  values?: string[];
}

/**
 * D4.12 · A test is a request to the agent, in words, as a person would ask it
 * ("which row of sales.csv has the highest revenue?"). It passes when the agent
 * gets it done using the function under test: that function is called and
 * succeeds (or stops with `stop`), and its result has `rows` / `columns` if given.
 */
export interface TestCase {
  name: string;
  request: string;
  expect: { rows?: number; columns?: string[]; stop?: string };
}

/** A developer check of a built-in (exact inputs → exact result), run by vitest only. */
export interface Check {
  name: string;
  params: Record<string, unknown>;
  expect: {
    rows?: number;
    columns?: string[];
    /** A value in the result (tests run locally; values never leave the device). */
    value?: { row: number; column: string; equals: string | number | boolean | null };
    /** The run must stop with this guard message. */
    stop?: string;
    /** A meta result must contain these fields. */
    meta?: Record<string, unknown>;
    /** The call must fail with this message. */
    error?: string;
  };
}

/** D4.1 · What a function is: what the AI reads, and what the studio shows. */
export interface FunctionManifest {
  id: string;
  tier: Tier;
  /** What the AI reads to decide when to use it. */
  description: string;
  params: ParamSpec[];
  /** What comes back, in words ("a table: the n rows with the highest value"). */
  result: string;
  effect: Effect;
  version: number;
  status: "draft" | "validated";
  tests: TestCase[];
  /** CISC: the function's code (JavaScript, run in the sandbox). */
  code?: string;
  /** RISC: how it works, shown in the studio. */
  implementation?: string;
  builtIn: boolean;
}

// ── results (D4.2) ───────────────────────────────────────────────────────────

export interface Column { name: string; type: ColumnType }

export interface ResultInfo {
  ref: string;                 // "r_12"
  kind: "data" | "meta" | "grouped" | "action";
  rows: number;
  columns: Column[];
  /** Files the result was made from (workspace paths), for permission rules on `file:`. */
  sources: string[];
  fn: string;
  createdAt: string;
  /** meta: allowed facts only (names, types, counts, yes/no). Never cell values. */
  meta?: Record<string, unknown>;
  /** grouped: the relation and the keys a following aggregate groups by. */
  grouped?: { base: string; by: string[] };
  /** action: what the app must do (insert into a note). */
  action?: { kind: "insert_into_note"; noteId: string; result: string };
  /** A name the user saved it under (save_table). */
  savedAs?: string;
  /** K7 · The call that made it (for an export's Summary and Parameters sheets; never sent to the model). */
  made?: { fn: string; params: Record<string, unknown>; at: string; by: string | null };
}

/**
 * One SQL statement a function ran, with the values bound to its `?`s. Shown
 * on this device (studio, call log) so you can see exactly what ran. It holds
 * names and the values the caller gave, never values read from a table; it is
 * still not sent to the model (only shapes are, D4.6).
 */
export interface Executed { sql: string; params: unknown[] }

/** D4.6 · The only thing about a result that may reach the model. */
export interface Shape {
  ref: string;
  rows: number;
  columns: string[];   // "region:text"
  meta?: Record<string, unknown>;
}

export type { FilterNode, SortKey };
