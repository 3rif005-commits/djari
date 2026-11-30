// D3.7 · Opening a source link: the table tab opens (or comes forward) and shows
// the cited cells, in the view they were cited from. The link hands the place
// to the table through this little store; TableView picks it up.
import { useSyncExternalStore } from "react";
import { srcKey, tableKey, type PanelControls } from "../panels";
import type { FilterNode, SortKey } from "../../shared/types";
import { parseRef, type CellRange } from "./sourceRef";

export interface Anchor { tableId: string; range?: CellRange; sort?: SortKey[]; filter?: FilterNode; seq: number }

const anchors = new Map<string, Anchor>();
const listeners = new Set<() => void>();
let seq = 0;

export function setAnchor(a: Omit<Anchor, "seq">): void {
  anchors.set(a.tableId, { ...a, seq: ++seq });
  listeners.forEach((f) => f());
}

export function useAnchor(tableId: string): Anchor | undefined {
  return useSyncExternalStore((f) => { listeners.add(f); return () => listeners.delete(f); }, () => anchors.get(tableId));
}

/** Open what a `src://` link points at. False when the link doesn't read. */
export function openSourceRef(ref: string, panels: Pick<PanelControls, "openTab" | "whereIs">): boolean {
  const r = parseRef(ref);
  if (!r) return false;
  if (r.table === undefined) { panels.openTab(srcKey(r.fileId), "beside"); return true; }
  const tableId = `${r.fileId}_${r.table}`;
  setAnchor({ tableId, range: r.range, sort: r.sort, filter: r.filter });
  const at = panels.whereIs(tableKey(tableId));
  panels.openTab(tableKey(tableId), at >= 0 ? at : "beside");
  return true;
}
