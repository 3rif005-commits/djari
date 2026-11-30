// What the panels can open, and how each item looks in a tab. The panels only
// read it: K2 (sources, tables) and K3 (notes) will supply the real one. K1 runs
// on the demo catalog in src/demo.
import type { TabKey, TabKind } from "../layout/sessionLayout";
import type { TabStatus } from "./TabStrip";

export interface CatalogItem {
  key: TabKey;
  kind: TabKind;
  title: string;
  status?: TabStatus;
  /** A source's (or its table's) colour dot. */
  color?: string;
}

export interface Catalog {
  /** The session's own note: never removed, the fallback target. */
  home: string;
  items: CatalogItem[];
}
