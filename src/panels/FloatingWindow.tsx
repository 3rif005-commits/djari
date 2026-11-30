// D1.5 · A tab lifted out of the panes into a window over them. Up to 4 at once
// (the layout model sends the oldest back); a press anywhere brings it to the
// front. Drag the bar to move it, an edge or corner to resize it; the dock
// button or a double-click on the bar puts it back in the focused pane. Its
// place is remembered per session and tab.
import { useEffect, useState, type PointerEvent as RPointerEvent, type ReactNode } from "react";
import { Minimize2, X } from "lucide-react";
import { dragRect, readRect, clampRect, type Edges, type Rect } from "../layout/geometry";
import type { LayoutStore } from "./persist";
import { TabIcon, type TabView } from "./TabStrip";

const HANDLES: { edges: Edges; cls: string; cursor: string }[] = [
  { edges: { e: true }, cls: "h-e", cursor: "ew-resize" },
  { edges: { w: true }, cls: "h-w", cursor: "ew-resize" },
  { edges: { s: true }, cls: "h-s", cursor: "ns-resize" },
  { edges: { n: true }, cls: "h-n", cursor: "ns-resize" },
  { edges: { s: true, e: true }, cls: "h-se", cursor: "nwse-resize" },
  { edges: { s: true, w: true }, cls: "h-sw", cursor: "nesw-resize" },
  { edges: { n: true, e: true }, cls: "h-ne", cursor: "nesw-resize" },
  { edges: { n: true, w: true }, cls: "h-nw", cursor: "nwse-resize" },
];

interface FloatingWindowProps {
  tab: TabView;
  /** Its stack position: later is in front. */
  order: number;
  front: boolean;
  store: LayoutStore;
  storageKey: string;
  onFocus(): void;
  onDock(): void;
  onClose(): void;
  children: ReactNode;
}

export function FloatingWindow({ tab, order, front, store, storageKey, onFocus, onDock, onClose, children }: FloatingWindowProps) {
  const [rect, setRect] = useState<Rect>(() => readRect(store.get(storageKey), window.innerWidth, window.innerHeight, order));

  useEffect(() => {
    // A smaller browser window keeps the floating one on screen.
    const onResize = () => setRect((r) => clampRect(r, window.innerWidth, window.innerHeight));
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  }, []);

  function startDrag(e: RPointerEvent, edges: Edges | "move") {
    if (e.button !== 0) return;
    if (edges === "move" && (e.target as Element).closest("button")) return;
    e.preventDefault();
    const start = rect, x0 = e.clientX, y0 = e.clientY;
    let last = start;
    const onMove = (ev: PointerEvent) => {
      last = dragRect(start, edges, ev.clientX - x0, ev.clientY - y0, window.innerWidth, window.innerHeight);
      setRect(last);
    };
    const onUp = () => {
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
      document.body.classList.remove("dragging");
      document.body.style.cursor = "";
      store.set(storageKey, JSON.stringify(last));
    };
    document.body.classList.add("dragging");
    document.body.style.cursor = edges === "move" ? "grabbing" : HANDLES.find((h) => h.edges === edges)?.cursor ?? "";
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
  }

  return (
    <section
      className={`float-win${front ? " front" : ""}`}
      aria-label={`${tab.title} (floating window)`}
      style={{ ...rect, zIndex: 30 + order }}
      onPointerDownCapture={onFocus}
    >
      {HANDLES.map((h) => (
        <div key={h.cls} aria-hidden className={`handle ${h.cls}`} style={{ cursor: h.cursor }}
          onPointerDown={(e) => startDrag(e, h.edges)} />
      ))}
      <header
        className="float-bar"
        title="Drag to move · double-click to put back"
        onPointerDown={(e) => startDrag(e, "move")}
        onDoubleClick={(e) => { if (!(e.target as Element).closest("button")) onDock(); }}
      >
        <span className={`float-title${front ? " here" : ""}`}>
          <TabIcon t={tab} />
          <span className="tab-title">{tab.title}</span>
        </span>
        <button type="button" className="icon-btn" onClick={onDock}
          aria-label={`Put ${tab.title} back in a pane`} title="Put back in the pane (or double-click the bar)">
          <Minimize2 size={14} />
        </button>
        <button type="button" className="icon-btn" onClick={onClose}
          aria-label={`Close ${tab.title}`} title="Close (it stays in this session)">
          <X size={15} />
        </button>
      </header>
      <div className="float-body">{children}</div>
    </section>
  );
}
