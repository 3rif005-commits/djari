// K2 · Turns the server's files into what the panels can open: one `s:` tab per
// file and one `t:` tab per table, with the status the tab icon shows.
import type { FileRecord, TableSchema } from "../../shared/types";
import { srcKey, tableKey, type CatalogItem } from "../panels";
import type { TabStatus } from "../panels/TabStrip";

/** Calm, distinct colours for the source dots; a file keeps its colour. */
const PALETTE = ["#2f80ed", "#27ae60", "#9b51e0", "#f2994a", "#eb5757", "#2d9cdb", "#bb6bd9", "#219653"];
export function colorOf(fileId: string): string {
  let h = 0;
  for (const ch of fileId) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
  return PALETTE[h % PALETTE.length];
}

export function statusOf(f: FileRecord): TabStatus {
  return f.status === "failed" ? "failed" : f.status === "ready" ? null : "reading";
}

const EXT = /\.(csv|tsv|txt|xlsx|xlsm)(?=$| ·)/i;
/** "budget.xlsx · Q3" → "budget · Q3"; a CSV's only table is the file's stem: "sales". */
export const tableTitle = (t: TableSchema) => t.name.replace(EXT, "");

export function sourceItems(files: FileRecord[]): CatalogItem[] {
  return files.flatMap((f) => {
    const color = colorOf(f.id);
    return [
      { key: srcKey(f.id), kind: "source" as const, title: f.name, status: statusOf(f), color },
      ...f.tables.map((t) => ({ key: tableKey(t.tableId), kind: "table" as const, title: tableTitle(t), color })),
    ];
  });
}
