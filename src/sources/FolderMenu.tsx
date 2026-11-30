// The "Folder" button: where the workspace is on this computer, buttons that open
// its folders, the exports made so far, and the trash (with Restore).
import { useCallback, useEffect, useRef, useState } from "react";
import { FolderOpen } from "lucide-react";
import { toast } from "../ui/toast";
import { downloadUrl } from "../workbench/api";
import { getWorkspace, listExports, listTrash, openOnComputer, restoreTrash, type ExportItem, type TrashItem } from "./api";
import { useSources } from "./SourcesContext";

const fail = (e: unknown) => toast({ text: (e as Error).message, tone: "error" });
const when = (iso: string) => new Date(iso).toLocaleString([], { dateStyle: "medium", timeStyle: "short" });

export function FolderButton() {
  const [open, setOpen] = useState(false);
  const [root, setRoot] = useState("");
  const [online, setOnline] = useState(false);
  const [exportsList, setExports] = useState<ExportItem[]>([]);
  const [trash, setTrash] = useState<TrashItem[]>([]);
  const { refresh, files } = useSources();
  const box = useRef<HTMLDivElement>(null);

  const load = useCallback(() => {
    void Promise.all([getWorkspace(), listExports(), listTrash()]).then(([w, e, t]) => { setRoot(w.root); setOnline(w.online); setExports(e); setTrash(t); }).catch(fail);
  }, []);
  useEffect(() => { if (open) load(); }, [open, load, files.length]);
  useEffect(() => {
    if (!open) return;
    const away = (e: MouseEvent) => { if (!box.current?.contains(e.target as Node)) setOpen(false); };
    const esc = (e: KeyboardEvent) => e.key === "Escape" && setOpen(false);
    window.addEventListener("mousedown", away); window.addEventListener("keydown", esc);
    return () => { window.removeEventListener("mousedown", away); window.removeEventListener("keydown", esc); };
  }, [open]);

  const go = (what: Parameters<typeof openOnComputer>[0], extra?: { name?: string }) => void openOnComputer(what, extra).catch(fail);

  return (
    <div className="folder" ref={box}>
      <button type="button" className={`ws-open ${open ? "on" : ""}`} title="Your workspace folder, exports and trash" onClick={() => setOpen(!open)}>
        <FolderOpen size={13} aria-hidden /> Folder
      </button>
      {open && (
        <div className="folder-pop" role="dialog" aria-label="Workspace folder">
          {online ? <p className="folder-hint">Online test copy: your exports are below, <b>Download</b> saves one on this computer.</p> : (<>
          <p className="folder-path" title={root}>{root}</p>
          <div className="folder-row">
            <button type="button" className="btn small" onClick={() => go("root")}>Open workspace</button>
            <button type="button" className="btn small ghost" onClick={() => go("files")}>Files</button>
            <button type="button" className="btn small ghost" onClick={() => go("notes")}>Notes</button>
            <button type="button" className="btn small ghost" onClick={() => go("tables")} title="Tables you kept, as CSV files">Tables</button>
            <button type="button" className="btn small ghost" onClick={() => go("exports")}>Exports</button>
          </div>
          <p className="folder-hint">Copy a CSV or XLSX into <b>files</b> and Djari picks it up; save over one and it is read again. Originals are never changed by Djari. Tables you keep are saved in <b>tables</b>, so nothing in the hidden folders is needed to keep your work.</p>
          </>)}
          <h4>Exports</h4>
          {exportsList.length === 0 ? <p className="folder-empty">Nothing exported yet.</p> : (
            <ul>{exportsList.slice(0, 8).map((e) => (
              <li key={e.name}><span title={`${e.name} · ${when(e.modifiedAt)}`}>{e.name}</span>
                <a className="link-btn" href={downloadUrl(e.name)} download>Download</a>
                {!online && <button type="button" className="link-btn" onClick={() => go("export", { name: e.name })}>Open</button>}</li>
            ))}</ul>
          )}
          {trash.length > 0 && (<>
            <h4>Trash</h4>
            <ul>{trash.map((t) => (
              <li key={t.id}><span title={`Deleted ${when(t.deletedAt)}`}>{t.name}</span>
                <button type="button" className="link-btn" onClick={() => void restoreTrash(t.id).then(() => { toast({ text: `${t.name} restored.` }); load(); return refresh(); }).catch(fail)}>Restore</button></li>
            ))}</ul>
          </>)}
        </div>
      )}
    </div>
  );
}
