// K1 · Panels: the interface later kits build on (DELIVERABLES.md, "Exposes").
// Other kits import from here only.
export {
  type TabKey, type TabKind, type Where, type SessionLayout,
  noteKey, srcKey, tableKey, STUDIO, resultKey, parseKey,
  openTab as openTabIn, moveTab, closeTab, activate, focusPane, fitPanes, reconcile, readLayout,
} from "../layout/sessionLayout";
export { registerViewer, type ViewerProps } from "./viewers";
export { useWritingTarget, usePanels, type WritingTarget, type PanelControls } from "./context";
export { Workspace } from "./Workspace";
export type { Catalog, CatalogItem } from "./catalog";
export type { LayoutStore } from "./persist";
