// D2.2 · Upload: the header's Upload button (a file picker) and a drop zone over
// the whole window. Each file shows a card while it uploads; an error stays until
// dismissed. A new file opens as a source tab beside (showing its progress);
// once read, its first table takes that tab's place.
import { useEffect, useRef, useState } from "react";
import { FileUp, Upload as UploadIcon, X } from "lucide-react";
import { MAX_FILE_BYTES } from "../../shared/types";
import { srcKey, tableKey, usePanels } from "../panels";
import { uploadFile } from "./api";
import { useSources } from "./SourcesContext";

const ACCEPT = [".csv", ".tsv", ".txt", ".xlsx", ".xlsm"];
const mb = (n: number) => `${(n / 1024 / 1024).toFixed(n < 10 * 1024 * 1024 ? 1 : 0)} MB`;

interface Card { id: number; name: string; progress: number; error?: string; note?: string }

/** Why a file can't be uploaded, checked before sending it (the server checks again). */
export function refuse(f: { name: string; size: number }): string | null {
  const ext = f.name.slice(f.name.lastIndexOf(".")).toLowerCase();
  if (!ACCEPT.includes(ext)) return `${f.name} isn't a CSV, TSV or XLSX file. Djari reads those for now.`;
  if (f.size > MAX_FILE_BYTES) return `${f.name} is ${mb(f.size)}. Djari reads files up to ${mb(MAX_FILE_BYTES)}; split it, or export fewer rows.`;
  return null;
}

export function UploadButton() {
  const { start } = useUploads();
  const input = useRef<HTMLInputElement>(null);
  return (
    <>
      <button type="button" className="ws-open" onClick={() => input.current?.click()} title="Upload a CSV, TSV or XLSX file (or drop it anywhere)">
        <UploadIcon size={13} aria-hidden /> Upload
      </button>
      <input ref={input} type="file" accept={ACCEPT.join(",")} multiple hidden
        onChange={(e) => { start([...(e.target.files ?? [])]); e.target.value = ""; }} />
    </>
  );
}

// One upload queue shared by the button and the drop zone.
let listeners: ((cards: Card[]) => void)[] = [];
let cards: Card[] = [];
let nextId = 1;
const emit = () => listeners.forEach((f) => f(cards));
const patch = (id: number, p: Partial<Card>) => { cards = cards.map((c) => (c.id === id ? { ...c, ...p } : c)); emit(); };
const drop = (id: number) => { cards = cards.filter((c) => c.id !== id); emit(); };
/** Ids of files uploaded from this page whose first table opens once they are read. */
const openWhenReady = new Set<string>();

function useUploads() {
  const { refresh } = useSources();
  const panels = usePanels();
  const [list, setList] = useState(cards);
  useEffect(() => { listeners.push(setList); return () => { listeners = listeners.filter((f) => f !== setList); }; }, []);

  function start(files: File[]) {
    for (const f of files) {
      const id = nextId++;
      const why = refuse(f);
      cards = [...cards, { id, name: f.name, progress: 0, ...(why ? { error: why } : {}) }];
      emit();
      if (why) continue;
      uploadFile(f, (p) => patch(id, { progress: p }))
        .then(async (rec) => {
          await refresh();
          panels.openTab(srcKey(rec.id), "beside");
          if (rec.duplicate) {
            patch(id, { progress: 1, note: `Already in this workspace as ${rec.name}.` });
            window.setTimeout(() => drop(id), 4000);
          } else {
            openWhenReady.add(rec.id);
            drop(id);
          }
        })
        .catch((e: Error) => patch(id, { error: e.message }));
    }
  }
  return { start, list };
}

/** Opens a new upload's first table when it is ready, where its source tab is. */
function useOpenWhenReady() {
  const { files } = useSources();
  const panels = usePanels();
  useEffect(() => {
    for (const f of files) {
      if (!openWhenReady.has(f.id) || f.status === "queued" || f.status === "processing") continue;
      openWhenReady.delete(f.id);
      if (f.status !== "ready" || !f.tables.length) continue;
      // The table takes the source tab's place; a failed file keeps its source tab (error + Retry).
      const pane = panels.whereIs(srcKey(f.id));
      panels.openTab(tableKey(f.tables[0].tableId), pane >= 0 ? pane : "beside");
      if (pane >= 0) panels.closeTab(srcKey(f.id));
    }
  }, [files, panels]);
}

/** The drop zone over the whole window, and the upload cards. Render once, inside <Workspace>. */
export function UploadLayer() {
  const { start, list } = useUploads();
  const [over, setOver] = useState(false);
  const depth = useRef(0);
  useOpenWhenReady();

  useEffect(() => {
    const isFiles = (e: DragEvent) => !!e.dataTransfer && [...e.dataTransfer.types].includes("Files");
    const enter = (e: DragEvent) => { if (isFiles(e)) { depth.current++; setOver(true); } };
    const leave = (e: DragEvent) => { if (isFiles(e) && --depth.current <= 0) { depth.current = 0; setOver(false); } };
    const overFn = (e: DragEvent) => { if (isFiles(e)) { e.preventDefault(); e.dataTransfer!.dropEffect = "copy"; } };
    const dropFn = (e: DragEvent) => {
      if (!isFiles(e)) return;
      e.preventDefault();
      depth.current = 0;
      setOver(false);
      start([...(e.dataTransfer?.files ?? [])]);
    };
    window.addEventListener("dragenter", enter);
    window.addEventListener("dragleave", leave);
    window.addEventListener("dragover", overFn);
    window.addEventListener("drop", dropFn);
    return () => {
      window.removeEventListener("dragenter", enter);
      window.removeEventListener("dragleave", leave);
      window.removeEventListener("dragover", overFn);
      window.removeEventListener("drop", dropFn);
    };
  }); // re-bound each render so `start` sees the current panels

  return (
    <>
      {over && (
        <div className="drop-overlay" aria-hidden>
          <div className="drop-card">
            <FileUp size={28} />
            <strong>Drop to upload</strong>
            <span>CSV, TSV or XLSX, up to {mb(MAX_FILE_BYTES)} each</span>
          </div>
        </div>
      )}
      {list.length > 0 && (
        <div className="upload-cards" role="status" aria-live="polite">
          {list.map((c) => (
            <div key={c.id} className={`upload-card${c.error ? " failed" : ""}`}>
              <div className="upload-line">
                <span className="upload-name">{c.name}</span>
                {(c.error || c.note) && (
                  <button type="button" className="icon-btn" aria-label="Dismiss" onClick={() => drop(c.id)}><X size={12} /></button>
                )}
              </div>
              {c.error ? <p className="upload-msg">{c.error}</p>
                : c.note ? <p className="upload-msg">{c.note}</p>
                : <div className="upload-bar"><span style={{ width: `${Math.round(c.progress * 100)}%` }} /></div>}
            </div>
          ))}
        </div>
      )}
    </>
  );
}
