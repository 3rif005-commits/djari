// K5 · D5.1 The AI panel: mounted once, beside the panes on the right, below them,
// or floating over them; resizable; remembered per session. D5.2: conversation
// tabs (at most 8, one mounted chat per tab); older conversations can be reopened.
// Exposes AIPanelControls (open, ask) to the rest of the app.
import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type PointerEvent as RPointerEvent, type ReactNode } from "react";
import { Bot, History, PanelBottom, PanelRight, PictureInPicture2 as Picture, Plus, X } from "lucide-react";
import { toast } from "../ui/toast";
import { getAgent, type Mode } from "../studio/api";
import { createConversation, listConversations, type ConversationInfo } from "./api";
import { Chat } from "./Chat";
import { closeTab, openTab, readPanel, type PanelState } from "./panelTabs";

export interface AIPanelControls {
  open(): void;
  toggle(): void;
  /** Open the panel on a new conversation with this request typed in. */
  ask(request: string): void;
  /** K7 · Type this into the conversation open in the panel (a new one if none), not sent: "!lookup ". */
  type(text: string): void;
  readonly isOpen: boolean;
}
const Ctx = createContext<AIPanelControls | null>(null);
export function useAIPanel(): AIPanelControls | null { return useContext(Ctx); }

const storageKey = (session: string) => `djari:ai:${session}`;

/** The panel's state, kept per session. */
export function useAIPanelState(session: string) {
  const [s, setS] = useState<PanelState>(() => { try { return readPanel(localStorage.getItem(storageKey(session))); } catch { return readPanel(null); } });
  useEffect(() => { try { localStorage.setItem(storageKey(session), JSON.stringify(s)); } catch { /* storage off */ } }, [s, session]);
  return [s, setS] as const;
}

export function AIPanelProvider({ state, setState, children }: { state: PanelState; setState(f: (s: PanelState) => PanelState): void; children: ReactNode }) {
  const [draft, setDraft] = useState<{ id: string; text: string } | null>(null);
  const controls = useMemo<AIPanelControls>(() => ({
    isOpen: state.open,
    open: () => setState((s) => ({ ...s, open: true })),
    toggle: () => setState((s) => ({ ...s, open: !s.open })),
    ask: (text) => {
      createConversation().then((c) => { setDraft({ id: c.id, text }); setState((s) => ({ ...openTab(s, c.id), open: true })); }, (e: Error) => toast({ text: e.message, tone: "error" }));
    },
    type: (text) => {
      if (state.active) { setDraft({ id: state.active, text }); setState((s) => ({ ...s, open: true })); return; }
      createConversation().then((c) => { setDraft({ id: c.id, text }); setState((s) => ({ ...openTab(s, c.id), open: true })); }, (e: Error) => toast({ text: e.message, tone: "error" }));
    },
  }), [state.open, state.active, setState]);
  return <Ctx.Provider value={controls}><DraftCtx.Provider value={{ draft, take: (id) => { if (draft?.id === id) { setDraft(null); return draft.text; } return null; } }}>{children}</DraftCtx.Provider></Ctx.Provider>;
}
const DraftCtx = createContext<{ draft: { id: string; text: string } | null; take(id: string): string | null }>({ draft: null, take: () => null });
export const useDraft = () => useContext(DraftCtx);

export function AIPanel({ state, setState }: { state: PanelState; setState(f: (s: PanelState) => PanelState): void }) {
  const [ready, setReady] = useState(false);
  const [info, setInfo] = useState<Record<string, { title: string; mode: Mode; waiting: boolean }>>({});
  const [history, setHistory] = useState<ConversationInfo[] | null>(null);
  const root = useRef<HTMLElement>(null);
  useEffect(() => { getAgent().then((a) => setReady(a.ready), () => setReady(false)); }, [state.open]);

  const newConversation = useCallback(async () => {
    try { const c = await createConversation(); setState((s) => openTab(s, c.id)); } catch (e) { toast({ text: (e as Error).message, tone: "error" }); }
  }, [setState]);
  // The first time it opens, there is a conversation to type in.
  useEffect(() => { if (state.open && state.tabs.length === 0) void newConversation(); }, [state.open, state.tabs.length, newConversation]);

  // Ctrl+J opens and closes it.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => { if ((e.ctrlKey || e.metaKey) && !e.altKey && e.key.toLowerCase() === "j") { e.preventDefault(); setState((s) => ({ ...s, open: !s.open })); } };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [setState]);

  // ── resizing (docked) and moving (floating) ─────────────────────────────────
  function startResize(e: RPointerEvent) {
    if (e.button !== 0) return;
    e.preventDefault();
    const x0 = e.clientX, y0 = e.clientY, size0 = state.size, f0 = state.float;
    const corner = (e.target as HTMLElement).dataset.corner === "1";
    const onMove = (ev: PointerEvent) => setState((s) => s.placement === "floating"
      ? { ...s, float: corner ? { ...f0, w: Math.max(320, f0.w + ev.clientX - x0), h: Math.max(260, f0.h + ev.clientY - y0) } : { ...f0, x: Math.max(0, f0.x + ev.clientX - x0), y: Math.max(0, f0.y + ev.clientY - y0) } }
      : { ...s, size: Math.min(1200, Math.max(280, s.placement === "right" ? size0 - (ev.clientX - x0) : size0 - (ev.clientY - y0))) });
    const onUp = () => { window.removeEventListener("pointermove", onMove); window.removeEventListener("pointerup", onUp); document.body.classList.remove("dragging"); };
    document.body.classList.add("dragging");
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
  }

  const style = state.placement === "floating"
    // Kept inside the window when it is smaller than when the panel was placed (found in K6:
    // the composer was cut off at the bottom of a short window).
    ? { left: `max(0px, min(${state.float.x}px, calc(100vw - 240px)))`, top: `max(0px, min(${state.float.y}px, calc(100vh - 200px)))`, width: state.float.w, height: state.float.h, maxWidth: "calc(100vw - 16px)", maxHeight: `calc(100vh - max(0px, min(${state.float.y}px, calc(100vh - 200px))) - 8px)` }
    : state.placement === "right" ? { width: state.size } : { height: state.size };

  return (
    <aside ref={root} className={`ai-panel at-${state.placement}`} style={style} hidden={!state.open} aria-label="AI">
      {state.placement !== "floating" && <div className="ai-resize" onPointerDown={startResize} title="Drag to resize" />}
      <header className="ai-head" onPointerDown={(e) => { if (state.placement === "floating" && (e.target as HTMLElement).closest("button") === null) startResize(e); }}>
        <Bot size={15} aria-hidden />
        <div className="ai-tabs" role="tablist">
          {state.tabs.map((id) => (
            <div key={id} role="tab" aria-selected={state.active === id} className={`ai-tab ${state.active === id ? "on" : ""}`} onClick={() => setState((s) => ({ ...s, active: id }))} title={info[id]?.title}>
              {info[id]?.waiting && <span className="ai-dot" title="Waiting for your answer" />}
              <span className="ai-tab-title">{info[id]?.title ?? "…"}</span>
              <button type="button" className="icon-btn" aria-label="Close conversation" onClick={(e) => { e.stopPropagation(); setState((s) => closeTab(s, id)); }}><X size={11} /></button>
            </div>
          ))}
          <button type="button" className="icon-btn" aria-label="New conversation" title="New conversation" onClick={() => void newConversation()}><Plus size={14} /></button>
        </div>
        <span className="ws-spacer" />
        <button type="button" className="icon-btn" aria-label="Earlier conversations" title="Earlier conversations" onClick={() => (history ? setHistory(null) : listConversations().then(setHistory, () => {}))}><History size={14} /></button>
        <button type="button" className={`icon-btn ${state.placement === "right" ? "on" : ""}`} aria-label="Dock right" title="Dock right" onClick={() => setState((s) => ({ ...s, placement: "right", size: Math.min(s.size, 700) }))}><PanelRight size={14} /></button>
        <button type="button" className={`icon-btn ${state.placement === "bottom" ? "on" : ""}`} aria-label="Dock at the bottom" title="Dock at the bottom" onClick={() => setState((s) => ({ ...s, placement: "bottom", size: Math.min(s.size, 420) }))}><PanelBottom size={14} /></button>
        <button type="button" className={`icon-btn ${state.placement === "floating" ? "on" : ""}`} aria-label="Float" title="Float over the panes" onClick={() => setState((s) => ({ ...s, placement: "floating" }))}><Picture size={14} /></button>
        <button type="button" className="icon-btn" aria-label="Close the AI panel" title="Close (Ctrl+J)" onClick={() => setState((s) => ({ ...s, open: false }))}><X size={14} /></button>
      </header>
      {history && (
        <div className="ai-history">
          {history.length === 0 && <p className="pf-help">No conversations yet.</p>}
          {history.map((h) => (
            <button key={h.id} type="button" className="ai-history-item" onClick={() => { setState((s) => openTab(s, h.id)); setHistory(null); }}>
              <span>{h.title}</span><span className="pf-help">{h.turns} request{h.turns === 1 ? "" : "s"} · {new Date(h.updated).toLocaleString()}</span>
            </button>
          ))}
        </div>
      )}
      <div className="ai-body">
        {state.tabs.map((id) => (
          <Chat key={id} id={id} shown={state.active === id && !history} ready={ready}
            onChange={(c) => setInfo((x) => (x[id]?.title === c.title && x[id]?.mode === c.mode && x[id]?.waiting === c.waiting ? x : { ...x, [id]: c }))} />
        ))}
      </div>
      {state.placement === "floating" && <div className="ai-corner" data-corner="1" onPointerDown={startResize} title="Drag to resize" />}
    </aside>
  );
}
