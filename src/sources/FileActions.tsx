// The actions on one file, in its tab: Rename, Replace, Show in folder, Delete.
// Rename and Delete follow the app's pattern: read-only, then an action that
// opens Save / Cancel. Delete moves the file to .trash/ (nothing is destroyed)
// and says first what depends on it.
import { useEffect, useRef, useState } from "react";
import type { FileRecord } from "../../shared/types";
import { toast } from "../ui/toast";
import { fileUses, isOnline, openOnComputer, renameFile, replaceFile } from "./api";
import { useSources } from "./SourcesContext";

const fail = (e: unknown) => toast({ text: (e as Error).message, tone: "error" });
const plural = (n: number, w: string) => `${n} ${w}${n === 1 ? "" : "s"}`;

export function FileActions({ file }: { file: FileRecord }) {
  const { refresh, forget } = useSources();
  const [mode, setMode] = useState<"none" | "rename" | "delete">("none");
  const [name, setName] = useState(file.name);
  const [uses, setUses] = useState<{ notes: string[]; tables: string[] } | null>(null);
  const [busy, setBusy] = useState(false);
  const [online, setOnline] = useState(true);
  useEffect(() => { void isOnline().then(setOnline); }, []);
  const input = useRef<HTMLInputElement>(null);
  const reading = file.status === "queued" || file.status === "processing";
  const missing = file.status === "missing";

  async function run(f: () => Promise<unknown>) {
    setBusy(true);
    try { await f(); await refresh(); } catch (e) { fail(e); } finally { setBusy(false); }
  }

  if (mode === "rename") {
    return (
      <form className="file-actions" onSubmit={(e) => { e.preventDefault(); void run(async () => { await renameFile(file.id, name.trim()); setMode("none"); toast({ text: `Renamed to ${name.trim()}.` }); }); }}>
        <input className="file-rename" autoFocus value={name} aria-label="File name" onChange={(e) => setName(e.target.value)} onKeyDown={(e) => e.key === "Escape" && setMode("none")} />
        <button type="button" className="btn small ghost" onClick={() => setMode("none")}>Cancel</button>
        <button type="submit" className="btn small primary" disabled={busy || !name.trim() || name.trim() === file.name}>Save</button>
      </form>
    );
  }

  if (mode === "delete") {
    const n = uses?.notes.length ?? 0, t = uses?.tables.length ?? 0;
    return (
      <div className="file-actions file-confirm" role="alertdialog" aria-label={`Delete ${file.name}`}>
        <p>
          <strong>Delete {file.name}?</strong> It moves to the <code>.trash</code> folder in the workspace; you can restore it from the Folder menu.
          {uses === null ? " Checking what uses it…" : n + t === 0 ? "" : ` ${[n && `${plural(n, "note")} link to it (${uses.notes.join(", ")})`, t && `${plural(t, "kept table")} came from it (${uses.tables.join(", ")}); they stay, as saved data`].filter(Boolean).join(". ")}.`}
        </p>
        <button type="button" className="btn small ghost" onClick={() => setMode("none")}>Cancel</button>
        <button type="button" className="btn small danger" disabled={busy || uses === null}
          onClick={() => void run(async () => { await forget(file.id); toast({ text: `${file.name} moved to the trash.` }); })}>Delete</button>
      </div>
    );
  }

  return (
    <div className="file-actions">
      <button type="button" className="btn small ghost" disabled={reading || missing || busy} onClick={() => { setName(file.name); setMode("rename"); }}>Rename</button>
      <button type="button" className="btn small ghost" disabled={reading || busy} title="Put a newer version of this file in its place; tabs and links stay" onClick={() => input.current?.click()}>Replace…</button>
      <input ref={input} type="file" hidden accept={file.kind === "xlsx" ? ".xlsx,.xlsm" : ".csv,.tsv,.txt"}
        onChange={(e) => { const f = e.target.files?.[0]; e.target.value = ""; if (f) void run(async () => { await replaceFile(file.id, f); toast({ text: "Reading the new version…" }); }); }} />
      {!online && <button type="button" className="btn small ghost" disabled={missing} onClick={() => void openOnComputer("file", { id: file.id }).catch(fail)}>Show in folder</button>}
      <button type="button" className="btn small ghost" disabled={reading || busy}
        onClick={() => { setUses(null); setMode("delete"); void fileUses(file.id).then(setUses).catch(() => setUses({ notes: [], tables: [] })); }}>Delete</button>
    </div>
  );
}
