// K2 · The `s:` tab: one uploaded file, its state, how it was read, and its
// tables. A table opens in the same pane.
import { useState } from "react";
import { Table2 } from "lucide-react";
import { toast } from "../ui/toast";
import { readWith } from "../workbench/api";
import { tableKey, usePanels, type ViewerProps } from "../panels";
import { tableTitle } from "./catalog";
import { useSources } from "./SourcesContext";
import { FileActions } from "./FileActions";
import { StatusChip } from "./StatusChip";

const size = (n: number) => (n < 1024 ? `${n} B` : n < 1024 ** 2 ? `${(n / 1024).toFixed(1)} KB` : `${(n / 1024 ** 2).toFixed(1)} MB`);
const TYPE_LABEL: Record<string, string> = { integer: "whole numbers", decimal: "numbers", boolean: "true/false", date: "dates", datetime: "date-times", text: "text" };

export function SourceViewer({ id, tabKey }: ViewerProps) {
  const { file } = useSources();
  const panels = usePanels();
  const f = file(id);
  if (!f) return <div className="src-empty">This file is no longer in the workspace.</div>;
  const pane = panels.whereIs(tabKey);

  return (
    <div className="src">
      <header className="src-head">
        <h2 className="src-name">{f.name}</h2>
        <StatusChip file={f} />
      </header>
      <FileActions file={f} />
      <dl className="src-facts">
        <div><dt>Size</dt><dd>{size(f.size)}</dd></div>
        <div><dt>Type</dt><dd>{f.kind === "xlsx" ? "Excel workbook" : "Delimited text"}</dd></div>
        <div><dt>Added</dt><dd>{new Date(f.uploadedAt).toLocaleString()}</dd></div>
        {Object.entries(f.readAs ?? {}).map(([k, v]) => <div key={k}><dt>{k[0].toUpperCase() + k.slice(1)}</dt><dd>{v}{k === "header" && <HeaderChoice fileId={f.id} current={f.readWith?.headerRow} busy={f.status === "queued" || f.status === "processing"} />}</dd></div>)}
      </dl>
      {!f.readAs && f.status === "failed" && <HeaderChoice fileId={f.id} current={f.readWith?.headerRow} busy={false} />}
      {f.status === "failed" && <p className="src-error">{f.error}</p>}
      {f.tables.length > 0 && (
        <section className="src-tables" aria-label="Tables">
          <h3>{f.tables.length === 1 ? "Table" : `${f.tables.length} tables`}</h3>
          <ul>
            {f.tables.map((t) => (
              <li key={t.tableId}>
                <button type="button" className="src-table" onClick={() => panels.openTab(tableKey(t.tableId), pane >= 0 ? pane : "beside")}>
                  <Table2 size={15} aria-hidden />
                  <span className="src-table-name">{tableTitle(t)}</span>
                  <span className="src-table-meta">{t.rowCount.toLocaleString()} rows · {t.columns.length} columns</span>
                </button>
                <p className="src-cols">
                  {t.columns.map((c) => <span key={c.name} title={TYPE_LABEL[c.type]}><b>{c.name}</b> {TYPE_LABEL[c.type]}</span>)}
                </p>
              </li>
            ))}
          </ul>
        </section>
      )}
    </div>
  );
}

/** D7.13 · Where the header is: detected, or a row chosen by hand (titles above it are skipped). */
function HeaderChoice({ fileId, current, busy }: { fileId: string; current: number | undefined; busy: boolean }) {
  const [open, setOpen] = useState(false);
  const [mode, setMode] = useState<"detect" | "row" | "none">(current === undefined ? "detect" : current === 0 ? "none" : "row");
  const [row, setRow] = useState(current && current > 0 ? current : 2);
  const { refresh } = useSources();
  async function apply() {
    try {
      await readWith(fileId, mode === "detect" ? null : mode === "none" ? 0 : row);
      setOpen(false);
      toast({ text: "Reading the file again…" });
      await refresh();
    } catch (e) { toast({ text: (e as Error).message, tone: "error" }); }
  }
  if (!open) return <button type="button" className="link-btn" disabled={busy} onClick={() => setOpen(true)}>Change</button>;
  return (
    <form className="hdr-choice" onSubmit={(e) => { e.preventDefault(); void apply(); }}>
      <label><input type="radio" checked={mode === "detect"} onChange={() => setMode("detect")} /> Find it</label>
      <label><input type="radio" checked={mode === "row"} onChange={() => setMode("row")} /> On row <input type="number" min={1} max={10000} value={row} onChange={(e) => { setMode("row"); setRow(Math.max(1, Math.floor(Number(e.target.value) || 1))); }} aria-label="Header row" /></label>
      <label><input type="radio" checked={mode === "none"} onChange={() => setMode("none")} /> No header</label>
      <span className="pf-help">Rows above the header (titles, an export date) are skipped.</span>
      <span className="hdr-actions"><button type="button" className="btn small ghost" onClick={() => setOpen(false)}>Cancel</button><button type="submit" className="btn small primary">Read again</button></span>
    </form>
  );
}
