// D1.3 · The session screen: 1–3 panes of tabs with dividers you can drag,
// windows floating over them, the picker, and the layout saved per session.
//
// This component owns state and wiring only. Every change to the layout goes
// through the pure functions in layout/sessionLayout.ts.
//
// Responsive modes are measured on the shell: `one` < 700 px ≤ `two` < 1180 px
// ≤ `wide`. In `one` only the focused pane shows, and its strip lists the tabs
// of every pane. The state keeps at least two panes (`stateMax`), so a narrow
// moment does not fold away the second pane; `fitPanes` folds only when a
// wider mode has fewer panes than the layout holds.
import {
  Fragment, useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore,
  type PointerEvent as RPointerEvent, type ReactNode,
} from "react";
import { PenLine, Search } from "lucide-react";
import {
  activate, closeTab, defaultLayout, dockFloat, fitPanes, floatTab, focusFloat, focusPane, isOpen, moveTab,
  moveToOtherSide, noteKey, openKeys, openTab, paneOf, parseKey, readLayout, reconcile, revealTarget, canFloat,
  type SessionLayout, type TabKey, type Where,
} from "../layout/sessionLayout";
import { dragDivider, maxPanesFor, modeFor, readSizes, type Mode } from "../layout/geometry";
import type { Catalog, CatalogItem } from "./catalog";
import { PanelControlsContext, WritingTargetContext, type PanelControls, type WritingTarget } from "./context";
import { FloatingWindow } from "./FloatingWindow";
import { OpenPicker } from "./OpenPicker";
import { browserStore, storeKeys, type LayoutStore } from "./persist";
import { isTabDrag, TAB_MIME, TabStrip, type TabView } from "./TabStrip";
import { getViewer, subscribeViewers } from "./viewers";

interface WorkspaceProps {
  session: string;
  title: string;
  catalog: Catalog;
  /** Tabs shown left of the home note the first time the session opens. */
  initialTabs?: TabKey[];
  store?: LayoutStore;
  /** Buttons for the header, from later kits (K2's Upload). */
  actions?: ReactNode;
  /** Rendered inside the panels' context, over everything (K2's drop zone). */
  children?: ReactNode;
  /** K5 · A panel beside the panes (the AI panel): it places itself; `dockAt` lays the panes out around it. */
  dock?: ReactNode;
  dockAt?: "right" | "bottom" | "floating" | null;
}

let viewersVersion = 0;
const viewersStore = (f: () => void) => subscribeViewers(() => { viewersVersion++; f(); });

export function Workspace({ session, title, catalog, initialTabs = [], store = browserStore, actions, children, dock, dockAt = null }: WorkspaceProps) {
  const keys = useMemo(() => storeKeys(session), [session]);
  const byKey = useMemo(() => new Map(catalog.items.map((i) => [i.key, i])), [catalog.items]);
  const valid = useCallback((k: TabKey) => byKey.has(k) || k === noteKey(catalog.home), [byKey, catalog.home]);

  // ── layout state, restored per session (D1.8) ─────────────────────────────
  const [lay, setLay] = useState<SessionLayout>(() => {
    const saved = readLayout(store.get(keys.layout));
    return reconcile(saved ?? defaultLayout(catalog.home, initialTabs.filter(valid)), valid, catalog.home);
  });
  // Saved only when it really changed: a tab that just refreshed its file list must not
  // write its copy over a layout another tab of the same session changed (found in K6).
  const lastSaved = useRef<string | null>(null);
  useEffect(() => {
    const json = JSON.stringify(lay);
    if (json === lastSaved.current) return;
    lastSaved.current = json;
    store.set(keys.layout, json);
  }, [lay, keys, store]);
  // Another tab of this session changed the layout: follow it.
  useEffect(() => {
    if (typeof window === "undefined" || store !== browserStore) return;
    const onStorage = (e: StorageEvent) => {
      if (e.key !== keys.layout || e.newValue === null || e.newValue === lastSaved.current) return;
      const next = readLayout(e.newValue);
      if (!next) return;
      lastSaved.current = e.newValue;
      setLay(reconcile(next, valid, catalog.home));
    };
    window.addEventListener("storage", onStorage);
    return () => window.removeEventListener("storage", onStorage);
  }, [keys, store, valid, catalog.home]);
  // Something was removed from the workspace: its tabs go.
  useEffect(() => { setLay((l) => reconcile(l, valid, catalog.home)); }, [valid, catalog.home]);

  // ── responsive mode (D1.3) ────────────────────────────────────────────────
  const shellRef = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(0);
  useEffect(() => {
    const el = shellRef.current;
    if (!el) return;
    const measure = () => setWidth(el.clientWidth);
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  // Before the first measure, assume two panes rather than flashing one.
  const mode: Mode = width === 0 ? "two" : modeFor(width);
  const maxPanes = maxPanesFor(mode);
  const stateMax = Math.max(2, maxPanes);
  useEffect(() => {
    if (mode !== "one") setLay((l) => fitPanes(l, maxPanes));
  }, [mode, maxPanes]);

  const act = useCallback((f: (l: SessionLayout) => SessionLayout) => setLay(f), []);

  // ── pane sizes (D1.3) ─────────────────────────────────────────────────────
  const visible = mode === "one" ? 1 : lay.panes.length;
  const [sizes, setSizes] = useState(() => readSizes(store.get(keys.sizes(visible)), visible));
  useEffect(() => { setSizes(readSizes(store.get(keys.sizes(visible)), visible)); }, [visible, keys, store]);

  function startDivider(e: RPointerEvent, i: number) {
    if (e.button !== 0 || !shellRef.current) return;
    e.preventDefault();
    const total = shellRef.current.clientWidth, x0 = e.clientX, start = sizes;
    let last = start;
    const onMove = (ev: PointerEvent) => { last = dragDivider(start, i, (ev.clientX - x0) / total); setSizes(last); };
    const onUp = () => {
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
      document.body.classList.remove("dragging", "col-resize");
      store.set(keys.sizes(visible), JSON.stringify(last));
    };
    document.body.classList.add("dragging", "col-resize");
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
  }
  function resetSizes() {
    store.remove(keys.sizes(visible));
    setSizes(readSizes(null, visible));
  }

  // ── picker (D1.6) ─────────────────────────────────────────────────────────
  const [pickerPane, setPickerPane] = useState<number | null>(null);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && !e.altKey && e.key.toLowerCase() === "k") {
        e.preventDefault();
        setPickerPane((p) => (p === null ? lay.focus : null));
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [lay.focus]);

  function pick(key: TabKey, where: Where) {
    const pane = pickerPane ?? lay.focus;
    setPickerPane(null);
    act((l) => openTab(focusPane(l, pane), key, where, stateMax));
  }

  // ── tab dragging between panes (D1.4) ─────────────────────────────────────
  const [tabDrag, setTabDrag] = useState(false);
  function dropInto(key: TabKey, pane: number) {
    setTabDrag(false);
    act((l) => (l.floating.includes(key) ? dockFloat(l, key, pane, stateMax) : moveTab(l, key, pane, stateMax)));
  }

  // ── the K1 interface for deeper components ────────────────────────────────
  const layRef = useRef(lay);
  layRef.current = lay;
  const controls = useMemo<PanelControls>(() => ({
    openTab: (key, where = "beside") => act((l) => openTab(l, key, where, stateMax)),
    closeTab: (key) => act((l) => closeTab(l, key)),
    whereIs: (key) => paneOf(layRef.current, key),
  }), [act, stateMax]);

  const targetKey = noteKey(lay.target);
  const writing = useMemo<WritingTarget>(() => ({
    noteId: lay.target,
    title: byKey.get(targetKey)?.title ?? lay.target,
    open: isOpen(lay, targetKey),
    reveal: () => act((l) => revealTarget(l, stateMax)),
  }), [lay, targetKey, byKey, act, stateMax]);

  // ── views ─────────────────────────────────────────────────────────────────
  useSyncExternalStore(viewersStore, () => viewersVersion);
  const totalPaneTabs = lay.panes.reduce((n, p) => n + p.tabs.length, 0);
  const view = (key: TabKey, pane: number, shown: boolean): TabView => {
    const item: CatalogItem | undefined = byKey.get(key);
    return {
      key,
      kind: parseKey(key)!.kind,
      title: item?.title ?? key,
      status: item?.status ?? null,
      color: item?.color,
      isTarget: key === targetKey,
      shown,
      pane,
      canFloat: canFloat(lay, key),
      canClose: pane < 0 || totalPaneTabs > 1,
    };
  };
  const body = (t: TabView, isVisible: boolean) => {
    const V = getViewer(t.kind);
    return <V tabKey={t.key} id={parseKey(t.key)!.id} title={t.title} visible={isVisible} />;
  };

  const shownPanes = mode === "one" ? [lay.focus] : lay.panes.map((_, i) => i);
  const canMove = maxPanes > 1;
  const newPaneRoom = tabDrag && mode !== "one" && lay.panes.length < maxPanes;

  return (
    <PanelControlsContext.Provider value={controls}>
      <WritingTargetContext.Provider value={writing}>
        <div className="workspace" data-mode={mode}
          onDragEnter={(e) => { if (isTabDrag(e)) setTabDrag(true); }}
          onDragEnd={() => setTabDrag(false)}
        >
          <header className="ws-head">
            <h1 className="ws-title">{title}</h1>
            <button type="button" className="ws-target" onClick={writing.reveal}
              title={writing.open ? "The note inserts go to" : "The note inserts go to (closed: click to reopen)"}>
              <PenLine size={13} aria-hidden />
              <span>Writing in <strong>{writing.title}</strong>{!writing.open && " (closed)"}</span>
            </button>
            <span className="ws-spacer" />
            <span className="ws-mode" title="Layout mode for this width">{mode} · {width}px</span>
            {actions}
            <button type="button" className="ws-open" onClick={() => setPickerPane(lay.focus)}>
              <Search size={13} aria-hidden /> Open… <kbd>Ctrl K</kbd>
            </button>
          </header>

          <div className="ws-body" data-dock={dockAt ?? "none"}>
          <div className="ws-panes" ref={shellRef}>
            {shownPanes.map((i, vi) => {
              const pane = lay.panes[i];
              const focused = i === lay.focus;
              const stripTabs = mode === "one"
                ? lay.panes.flatMap((p, pi) => p.tabs.map((k) => view(k, pi, pi === lay.focus && p.active === k)))
                : pane.tabs.map((k) => view(k, i, pane.active === k));
              return (
                <Fragment key={i}>
                  {vi > 0 && (
                    <div className="divider" role="separator" aria-orientation="vertical"
                      title="Drag to resize · double-click to even out"
                      onPointerDown={(e) => startDivider(e, vi - 1)} onDoubleClick={resetSizes} />
                  )}
                  <section
                    className={`pane${focused ? " focused" : ""}`}
                    style={{ flexBasis: `${(sizes[vi] ?? 1 / visible) * 100}%` }}
                    aria-label={`Pane ${i + 1}`}
                    onPointerDown={() => act((l) => focusPane(l, i))}
                  >
                    <TabStrip
                      tabs={stripTabs}
                      focused={focused}
                      canMove={canMove}
                      onActivate={(key, p) => act((l) => activate(l, p, key))}
                      onClose={(key) => act((l) => closeTab(l, key))}
                      onMove={(key) => act((l) => moveToOtherSide(l, key, stateMax))}
                      onFloat={(key) => act((l) => floatTab(l, key))}
                      onDropTab={(key) => dropInto(key, i)}
                      onPlus={() => setPickerPane(i)}
                    />
                    <div className="pane-body">
                      {pane.tabs.map((k) => {
                        const show = pane.active === k;
                        return (
                          <div key={k} className="tab-body" hidden={!show} role="tabpanel">
                            {body(view(k, i, show), show)}
                          </div>
                        );
                      })}
                    </div>
                  </section>
                </Fragment>
              );
            })}
            {newPaneRoom && (
              <div className="new-pane-drop"
                onDragOver={(e) => { if (isTabDrag(e)) { e.preventDefault(); e.dataTransfer.dropEffect = "move"; } }}
                onDrop={(e) => { e.preventDefault(); const k = e.dataTransfer.getData(TAB_MIME); if (k) dropInto(k, lay.panes.length); }}
              >
                New pane
              </div>
            )}
          </div>
          {dock}
          </div>

          {/* A stable DOM order (sorted by key): bringing a window to the front only changes its
              z-index, because moving a DOM node would reload an iframe or a video inside it. */}
          {[...lay.floating].sort().map((k) => {
            const order = lay.floating.indexOf(k);
            const t = view(k, -1, true);
            return (
              <FloatingWindow
                key={k}
                tab={t}
                order={order}
                front={order === lay.floating.length - 1}
                store={store}
                storageKey={keys.float(k)}
                onFocus={() => act((l) => focusFloat(l, k))}
                onDock={() => act((l) => dockFloat(l, k, l.focus, stateMax))}
                onClose={() => act((l) => closeTab(l, k))}
              >
                {body(t, true)}
              </FloatingWindow>
            );
          })}

          {children}

          {pickerPane !== null && (
            <OpenPicker
              items={catalog.items}
              members={lay.members}
              openKeys={openKeys(lay)}
              target={lay.target}
              paneLabel={mode === "one" ? "this view" : `pane ${Math.min(pickerPane, lay.panes.length - 1) + 1}`}
              canBeside={mode !== "one"}
              onPick={pick}
              onClose={() => setPickerPane(null)}
            />
          )}
        </div>
      </WritingTargetContext.Provider>
    </PanelControlsContext.Provider>
  );
}
