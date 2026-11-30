// D7.3 · Export a table or a result: Excel (Results, Summary, Parameters sheets) or CSV
// ("," or ";" with decimal commas for French Excel), saved in the workspace's exports
// folder and offered for download. Never overwrites a file.
import { useEffect, useRef, useState } from "react";
import { Download, FileSpreadsheet } from "lucide-react";
import { toast } from "../ui/toast";
import { isOnline } from "../sources/api";
import { downloadUrl, exportTable } from "./api";

type Choice = "xlsx" | "csv" | "csv;";
const LABEL: Record<Choice, string> = { xlsx: "Excel (.xlsx)", csv: "CSV, comma", "csv;": "CSV, semicolon (French Excel)" };

export const download = (file: string) => { window.location.assign(downloadUrl(file)); };

/** After an export: online, the file comes straight down to this computer; on a local install it is in exports/. */
export function exportToast(file: string, rows: number) {
  const count = `${rows.toLocaleString()} row${rows === 1 ? "" : "s"}`;
  void isOnline().then((online) => {
    if (online) download(file);
    toast({
      text: online ? `Downloading ${file} (${count}). Also under Folder → Exports.` : `Saved exports/${file} (${count})`,
      action: { label: online ? "Download again" : "Download", run: () => download(file) },
    }, 15000);
  });
}

export function ExportMenu({ table, name, compact = false }: { table: string; name?: string; compact?: boolean }) {
  const [open, setOpen] = useState(false);
  const [choice, setChoice] = useState<Choice>("xlsx");
  const [fileName, setFileName] = useState("");
  const [busy, setBusy] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const away = (e: MouseEvent) => { if (!ref.current?.contains(e.target as Node)) setOpen(false); };
    const esc = (e: KeyboardEvent) => { if (e.key === "Escape") setOpen(false); };
    window.addEventListener("mousedown", away);
    window.addEventListener("keydown", esc);
    return () => { window.removeEventListener("mousedown", away); window.removeEventListener("keydown", esc); };
  }, [open]);

  async function go() {
    setBusy(true);
    try {
      const out = await exportTable(table, choice === "xlsx" ? "xlsx" : "csv", { name: fileName.trim() || undefined, separator: choice === "csv;" ? ";" : "," });
      exportToast(out.file, out.rows);
      setOpen(false);
    } catch (e) { toast({ text: (e as Error).message, tone: "error" }); } finally { setBusy(false); }
  }

  return (
    <div className="xp" ref={ref}>
      <button type="button" className={compact ? "g-action" : "btn small"} onClick={() => setOpen((o) => !o)} aria-expanded={open} title="Save as an Excel or CSV file">
        <Download size={13} aria-hidden /> Export
      </button>
      {open && (
        <form className="xp-menu" role="dialog" aria-label="Export" onSubmit={(e) => { e.preventDefault(); void go(); }}>
          <span className="xp-title"><FileSpreadsheet size={14} aria-hidden /> Export {name ?? table}</span>
          {(Object.keys(LABEL) as Choice[]).map((c) => (
            <label key={c} className="xp-opt"><input type="radio" name="xp-format" checked={choice === c} onChange={() => setChoice(c)} /> {LABEL[c]}</label>
          ))}
          <label className="xp-name">File name <input value={fileName} placeholder="(the table's name and the time)" onChange={(e) => setFileName(e.target.value)} /></label>
          <p className="pf-help">{choice === "xlsx" ? "Sheets: Results, Summary (what made it, from which files) and Parameters." : "UTF-8, so accents show right in Excel."} Saved in the workspace's <code>exports</code> folder (Folder → Exports, with Download); an existing file is never replaced.</p>
          <div className="xp-actions">
            <button type="button" className="btn small ghost" onClick={() => setOpen(false)}>Cancel</button>
            <button type="submit" className="btn small primary" disabled={busy}>{busy ? "Saving…" : "Export"}</button>
          </div>
        </form>
      )}
    </div>
  );
}
