// Types shared by the local server (server/) and the app (src/). K2 · Sources.

/** Column types a table can have after inference (D2.6). */
export type ColumnType = "integer" | "decimal" | "boolean" | "date" | "datetime" | "text";

/** D2.3 · Where a file is in the ingest queue. */
/** "missing": the file was removed from files/ by hand; its tables stay readable until it comes back or is removed from the list. */
export type FileStatus = "queued" | "processing" | "ready" | "failed" | "missing";

/**
 * D2.7 · The schema record of one table: names, types and the row count.
 * This is the only thing about a table the AI will ever see (P1), so it must
 * never hold a cell value: no samples, no min/max, no distinct values.
 */
export interface TableSchema {
  tableId: string;
  fileId: string;
  /** "sales.csv" or "budget.xlsx · Q3" or "budget.xlsx · Q3 (2)". */
  name: string;
  /** XLSX only: the sheet the table came from. */
  sheet?: string;
  columns: { name: string; type: ColumnType }[];
  rowCount: number;
}

/** D2.1 · One uploaded file in the registry. */
export interface FileRecord {
  id: string;
  /** File name inside `files/`. */
  name: string;
  kind: "csv" | "xlsx";
  size: number;
  sha256: string;
  /** Last-modified time of the file in files/, to notice a change made outside the app. */
  mtimeMs?: number;
  uploadedAt: string;
  status: FileStatus;
  /** Why the last ingest failed, in words for the user. */
  error?: string;
  /** 0–1 while processing. */
  progress?: number;
  attempts: number;
  /** How the file was read (encoding, delimiter, header) once ready. */
  readAs?: Record<string, string>;
  /** D7.13 · Chosen by hand: the header is on this row (1 = the first), or 0 for no header. Unset: detected. */
  readWith?: { headerRow: number };
  tables: TableSchema[];
}

// ── D2.9 · Rows API ─────────────────────────────────────────────────────────

export type Comparison =
  | "eq" | "ne" | "lt" | "le" | "gt" | "ge"
  | "contains" | "starts_with" | "ends_with"
  | "is_empty" | "not_empty";

/** A filter as a JSON tree; the server compiles it to parameterised SQL. */
export type FilterNode =
  | { and: FilterNode[] }
  | { or: FilterNode[] }
  | { not: FilterNode }
  | { column: string; op: Comparison; value?: string | number | boolean };

export interface SortKey { column: string; dir: "asc" | "desc" }

export interface RowsQuery {
  offset?: number;
  limit?: number;
  sort?: SortKey[];
  filter?: FilterNode | null;
}

export interface RowsResult {
  /** Cells as the file showed them (the original strings); null for an empty cell. */
  rows: (string | null)[][];
  /** Rows that match the filter. */
  total: number;
  offset: number;
}

export interface SumQuery extends RowsQuery {
  columns: string[];
}

export interface SumResult {
  /** Sum per numeric column; columns that are not numbers are left out. */
  sums: Record<string, number | null>;
  /** Non-empty numeric cells counted. */
  counts: Record<string, number>;
}

export const MAX_FILE_BYTES = 200 * 1024 * 1024;
/** D6.4 · Limits while reading a file, each with its own message (constraints C4–C6). */
export const MAX_COLUMNS = 2000;
export const MAX_CELL_CHARS = 1_000_000;
/** Cells of one XLSX sheet's used area (rows × columns): a workbook is read whole into memory (C2); 2.4 million cells took 1.1 GB. */
export const MAX_XLSX_CELLS = 3_000_000;
export const ROWS_PAGE_MAX = 1000;
