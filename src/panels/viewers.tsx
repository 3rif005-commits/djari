// D1.9 · Viewer registry: which component draws a tab of each kind.
//
// Later kits register their real viewers (K2 → "table" and "source", K3 →
// "note", K4 → "studio"). Until then a kind falls back to the placeholder.
import type { ComponentType } from "react";
import type { TabKey, TabKind } from "../layout/sessionLayout";

export interface ViewerProps {
  tabKey: TabKey;
  id: string;
  title: string;
  /** Shown in its pane or window right now (a hidden tab may pause work). */
  visible: boolean;
}

const registry = new Map<TabKind, ComponentType<ViewerProps>>();
const listeners = new Set<() => void>();

/** Register (or replace) the viewer for a tab kind. Returns a function that undoes it. */
export function registerViewer(kind: TabKind, Component: ComponentType<ViewerProps>): () => void {
  const before = registry.get(kind);
  registry.set(kind, Component);
  listeners.forEach((f) => f());
  return () => {
    if (registry.get(kind) !== Component) return;
    if (before) registry.set(kind, before); else registry.delete(kind);
    listeners.forEach((f) => f());
  };
}

export function getViewer(kind: TabKind): ComponentType<ViewerProps> {
  return registry.get(kind) ?? PlaceholderViewer;
}

export function subscribeViewers(f: () => void): () => void {
  listeners.add(f);
  return () => { listeners.delete(f); };
}

const KIND_LABEL: Record<TabKind, string> = {
  note: "Note editor arrives in K3",
  source: "Source viewer arrives in K2",
  table: "Table view arrives in K2",
  studio: "Function Studio arrives in K4",
  result: "A result",
};

/** K1 shows only a placeholder in each tab (real content is out of scope). */
export function PlaceholderViewer({ tabKey, title }: ViewerProps) {
  const kind = tabKey === "studio" ? "studio" : ({ n: "note", s: "source", t: "table", r: "result" } as const)[tabKey[0] as "n" | "s" | "t" | "r"];
  return (
    <div className="placeholder">
      <p className="placeholder-title">{title}</p>
      <p className="placeholder-note">{KIND_LABEL[kind]}</p>
      <code className="placeholder-key">{tabKey}</code>
    </div>
  );
}
