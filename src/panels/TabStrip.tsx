// D1.4 · A pane's row of tabs. Click activates; × closes (the tab stays in the
// session, the picker lists it); drag a tab onto another pane's row to move it;
// ⇄ sends it to the other side; the window button floats it; "+" opens the
// picker into this pane. The icon tells the kind and state: pen = writing target,
// page = note, dot = source, grid = table, flask = studio, spinner = reading,
// red = failed. The focused pane's shown tab has the accent underline.
import { useState, type DragEvent } from "react";
import { AlertCircle, AppWindow, ArrowLeftRight, FileText, FlaskConical, PenLine, Plus, Table2, X, Sigma } from "lucide-react";
import type { TabKey, TabKind } from "../layout/sessionLayout";

export const TAB_MIME = "application/x-djari-tab";
export const isTabDrag = (e: DragEvent) => e.dataTransfer.types.includes(TAB_MIME);

export type TabStatus = "reading" | "failed" | null;

export interface TabView {
  key: TabKey;
  kind: TabKind;
  title: string;
  status?: TabStatus;
  color?: string;
  isTarget: boolean;
  /** Shown in its pane. */
  shown: boolean;
  /** The pane it lives in (in `one` mode the strip mixes panes). */
  pane: number;
  canFloat: boolean;
  /** False for the very last tab of the panes. */
  canClose: boolean;
}

export function TabIcon({ t }: { t: Pick<TabView, "kind" | "status" | "color" | "isTarget"> }) {
  if (t.status === "failed") return <AlertCircle size={13} className="tab-icon danger" aria-label="Couldn't read" />;
  if (t.status === "reading") {
    return <span className="tab-icon spinner" aria-label="Reading" style={{ borderColor: t.color, borderTopColor: "transparent" }} />;
  }
  switch (t.kind) {
    case "note":
      return t.isTarget
        ? <PenLine size={13} className="tab-icon accent" aria-label="You're writing here" />
        : <FileText size={13} className="tab-icon" aria-hidden />;
    case "table": return <Table2 size={13} className="tab-icon" aria-hidden style={{ color: t.color }} />;
    case "studio": return <FlaskConical size={13} className="tab-icon" aria-hidden />;
    case "result": return <Sigma size={13} className="tab-icon accent" aria-hidden />;
    default: return <span className="tab-icon dot" aria-hidden style={{ backgroundColor: t.color }} />;
  }
}

interface TabStripProps {
  tabs: TabView[];
  focused: boolean;
  canMove: boolean;
  onActivate(key: TabKey, pane: number): void;
  onClose(key: TabKey): void;
  onMove(key: TabKey): void;
  onFloat(key: TabKey): void;
  onDropTab(key: TabKey): void;
  onPlus(): void;
}

export function TabStrip({ tabs, focused, canMove, onActivate, onClose, onMove, onFloat, onDropTab, onPlus }: TabStripProps) {
  const [dropping, setDropping] = useState(false);

  return (
    <div
      className={`tab-strip${dropping ? " dropping" : ""}`}
      onDragOver={(e) => { if (isTabDrag(e)) { e.preventDefault(); e.dataTransfer.dropEffect = "move"; setDropping(true); } }}
      onDragLeave={(e) => { if (!e.currentTarget.contains(e.relatedTarget as Node)) setDropping(false); }}
      onDrop={(e) => {
        if (!isTabDrag(e)) return;
        e.preventDefault();
        e.stopPropagation();
        setDropping(false);
        const key = e.dataTransfer.getData(TAB_MIME);
        if (key) onDropTab(key);
      }}
    >
      <div role="tablist" className="tab-list">
        {tabs.map((t) => (
          <div
            key={t.key}
            draggable
            onDragStart={(e) => { e.dataTransfer.setData(TAB_MIME, t.key); e.dataTransfer.effectAllowed = "move"; }}
            className={`tab${t.shown ? " shown" : ""}${t.shown && focused ? " here" : ""}`}
          >
            <button
              type="button"
              role="tab"
              aria-selected={t.shown}
              className="tab-main"
              onClick={() => onActivate(t.key, t.pane)}
              title={t.isTarget ? `${t.title}: you're writing here` : t.title}
            >
              <TabIcon t={t} />
              <span className="tab-title">{t.title}</span>
            </button>
            <div className="tab-actions">
              {t.shown && t.canFloat && (
                <button type="button" className="icon-btn" aria-label={`Float ${t.title} as a window`}
                  title="Float as a window" onClick={() => onFloat(t.key)}>
                  <AppWindow size={12} />
                </button>
              )}
              {t.shown && canMove && (
                <button type="button" className="icon-btn" aria-label={`Move ${t.title} to the other side`}
                  title="Move to the other side (or drag the tab)" onClick={() => onMove(t.key)}>
                  <ArrowLeftRight size={12} />
                </button>
              )}
              {t.canClose && (
                <button type="button" className="icon-btn" aria-label={`Close ${t.title}`}
                  title="Close (it stays in this session)" onClick={() => onClose(t.key)}>
                  <X size={12} />
                </button>
              )}
            </div>
          </div>
        ))}
      </div>
      <button type="button" className="icon-btn plus" aria-label="Open something here"
        title="Open something here (Ctrl+K)" onClick={onPlus}>
        <Plus size={16} />
      </button>
    </div>
  );
}
