// D3.4 · The `n:` tab: a note edited as blocks (BlockNote), with the `/` menu and
// drag handles, an editable title, the save state (D3.5), the conflict banner
// (D3.6), and the insert hook (D3.9).
import { useEffect, useMemo, useRef, useState } from "react";
import { filterSuggestionItems, insertOrUpdateBlockForSlashMenu } from "@blocknote/core";
import { BlockNoteView } from "@blocknote/mantine";
import "@blocknote/mantine/style.css";
import { getDefaultReactSlashMenuItems, SuggestionMenuController, useCreateBlockNote } from "@blocknote/react";
import { AlertTriangle, Info, Sigma, Table2 } from "lucide-react";
import type { ViewerProps } from "../panels";
import { hasContent, type Block } from "./blocks";
import {
  attach, changed, currentMarkdown, detach, getDoc, keepMine, load, setTitle, takeDiskVersion, useDoc, type View,
} from "./docStore";
import { fromEditor, toEditor } from "./editorBlocks";
import { registerInserter, type UndoResult } from "./insert";
import { lineDiff } from "./lineDiff";
import { noteSchema, type BnBlock, type NoteEditor } from "./schema";

export function NoteViewer({ id }: ViewerProps) {
  const doc = useDoc(id);
  useEffect(() => { void load(id); }, [id]);
  if (doc.state === "loading") return <div className="note-wait">Opening…</div>;
  if (doc.state === "missing") return <div className="note-wait">This note is no longer in the workspace.</div>;
  if (doc.state === "error") return <div className="note-wait">Couldn't open this note: {doc.error}</div>;
  return <NoteBody id={id} />;
}

// The slash menu offers what a note can hold: no headings 4–6, no audio or video.
const SLASH_KEEP = new Set(["heading", "heading_2", "heading_3", "quote", "numbered_list", "bullet_list", "check_list", "toggle_list", "paragraph", "code_block", "table", "image", "divider"]);

function useDark(): boolean {
  const q = typeof window !== "undefined" ? window.matchMedia("(prefers-color-scheme: dark)") : null;
  const [dark, setDark] = useState(!!q?.matches);
  useEffect(() => {
    if (!q) return;
    const f = () => setDark(q.matches);
    q.addEventListener("change", f);
    return () => q.removeEventListener("change", f);
  }, [q]);
  return dark;
}

function NoteBody({ id }: { id: string }) {
  const initial = useMemo(() => getDoc(id).blocks, [id]);
  const editor = useCreateBlockNote({ schema: noteSchema, initialContent: initial.length ? toEditor(initial) : undefined }) as NoteEditor;
  const applying = useRef(false);
  const doc = useDoc(id);
  const dark = useDark();
  const [comparing, setComparing] = useState(false);

  // Attach this editor to the note's store, and let inserts reach it.
  useEffect(() => {
    const view: View = {
      getBlocks: () => fromEditor(editor.document as BnBlock[]),
      setBlocks: (blocks: Block[]) => {
        applying.current = true;
        try { editor.replaceBlocks(editor.document, blocks.length ? toEditor(blocks) : [{ type: "paragraph" }]); }
        finally { applying.current = false; }
      },
    };
    attach(id, view);
    let alive = true;
    const unregister = registerInserter(id, {
      insert(blocks) {
        const docBlocks = editor.document;
        const empty = !hasContent(fromEditor(docBlocks as BnBlock[]));
        applying.current = true;
        let ids: string[];
        try {
          if (empty) ids = editor.replaceBlocks(docBlocks, toEditor(blocks)).insertedBlocks.map((b) => b.id);
          else {
            // Append after the last block with something in it (the editor keeps an empty line at the end).
            const last = docBlocks[docBlocks.length - 1];
            const lastEmpty = last.type === "paragraph" && Array.isArray(last.content) && last.content.length === 0 && docBlocks.length > 1;
            ids = editor.insertBlocks(toEditor(blocks), lastEmpty ? docBlocks[docBlocks.length - 2] : last, "after").map((b) => b.id);
          }
        } finally { applying.current = false; }
        changed(id, false);
        const editsAt = getDoc(id).edits;
        return {
          undo(): UndoResult {
            if (!alive) return "gone"; // the editor closed; its block ids mean nothing now
            if (getDoc(id).edits !== editsAt) return "edited";
            const present = ids.filter((b) => editor.getBlock(b));
            if (!present.length) return "gone";
            applying.current = true;
            try { editor.removeBlocks(present); } finally { applying.current = false; }
            changed(id, false);
            return "undone";
          },
        };
      },
    });
    return () => { alive = false; unregister(); detach(id, view); };
  }, [editor, id]);

  const status = doc.conflict ? null
    : doc.saveError ? <span className="note-status warn" title={doc.saveError}>Not saved yet: retrying</span>
    : doc.saving ? <span className="note-status">Saving…</span>
    : doc.dirty ? <span className="note-status">Unsaved changes</span>
    : <span className="note-status ok">Saved</span>;

  return (
    <div className="note">
      <div className="note-top">
        <input className="note-title" aria-label="Title" placeholder="Untitled" value={doc.meta.title}
          onChange={(e) => setTitle(id, e.target.value)}
          onKeyDown={(e) => { if (e.key === "Enter") { e.preventDefault(); editor.focus(); } }} />
        {status}
      </div>
      {doc.conflict && (
        <div className="conflict" role="alert">
          <AlertTriangle size={15} aria-hidden />
          <span>This note changed on disk while you were editing it. Nothing is saved until you choose.</span>
          <span className="ws-spacer" />
          <button type="button" onClick={() => setComparing(true)}>Compare</button>
          <button type="button" onClick={() => void keepMine(id)}>Keep mine</button>
          <button type="button" onClick={() => takeDiskVersion(id)}>Use the disk's version</button>
        </div>
      )}
      <div className="note-editor">
        <BlockNoteView editor={editor} theme={dark ? "dark" : "light"} slashMenu={false}
          onChange={() => { if (!applying.current) changed(id, true); }}>
          <SuggestionMenuController
            triggerCharacter="/"
            getItems={async (query) => filterSuggestionItems([
              ...getDefaultReactSlashMenuItems(editor).filter((i) => SLASH_KEEP.has((i as { key?: string }).key ?? "")),
              { title: "Callout", subtext: "A note, tip or warning box", aliases: ["note", "warning", "tip"], group: "Djari", icon: <Info size={18} />, onItemClick: () => insertOrUpdateBlockForSlashMenu(editor, { type: "callout" }) },
              { title: "Equation", subtext: "A formula in LaTeX", aliases: ["math", "latex", "formula"], group: "Djari", icon: <Sigma size={18} />, onItemClick: () => insertOrUpdateBlockForSlashMenu(editor, { type: "equation" }) },
              { title: "Table view", subtext: "A live view of an uploaded table", aliases: ["embed", "data", "csv"], group: "Djari", icon: <Table2 size={18} />, onItemClick: () => insertOrUpdateBlockForSlashMenu(editor, { type: "tableEmbed" }) },
            ], query)}
          />
        </BlockNoteView>
      </div>
      {comparing && doc.conflict && (
        <Compare disk={doc.conflict.markdown} mine={currentMarkdown(id)}
          onClose={() => setComparing(false)}
          onKeepMine={() => { setComparing(false); void keepMine(id); }}
          onUseDisk={() => { setComparing(false); takeDiskVersion(id); }} />
      )}
    </div>
  );
}

/** D3.6 · The two versions side by side, the lines that differ marked. */
function Compare({ disk, mine, onClose, onKeepMine, onUseDisk }: { disk: string; mine: string; onClose(): void; onKeepMine(): void; onUseDisk(): void }) {
  const lines = useMemo(() => lineDiff(disk, mine), [disk, mine]);
  useEffect(() => {
    const esc = (e: KeyboardEvent) => { if (e.key === "Escape") onClose(); };
    window.addEventListener("keydown", esc);
    return () => window.removeEventListener("keydown", esc);
  }, [onClose]);
  const side = (keep: "disk" | "mine") => lines.filter((l) => l.kind === "same" || l.kind === keep);
  return (
    <div className="picker-backdrop" onPointerDown={(e) => { if (e.target === e.currentTarget) onClose(); }}>
      <div className="compare" role="dialog" aria-modal="true" aria-label="Compare the two versions">
        <header className="compare-head">
          <strong>Compare</strong>
          <span className="compare-legend"><i className="mk disk" /> only on disk <i className="mk mine" /> only yours</span>
          <span className="ws-spacer" />
          <button type="button" onClick={onUseDisk}>Use the disk's version</button>
          <button type="button" className="primary" onClick={onKeepMine}>Keep mine</button>
          <button type="button" onClick={onClose}>Close</button>
        </header>
        <div className="compare-cols">
          {(["disk", "mine"] as const).map((k) => (
            <section key={k} className="compare-col" aria-label={k === "disk" ? "On disk" : "Yours"}>
              <h3>{k === "disk" ? "On disk" : "Yours"}</h3>
              <pre>{side(k).map((l, i) => <div key={i} className={`dl ${l.kind}`}>{l.text || " "}</div>)}</pre>
            </section>
          ))}
        </div>
      </div>
    </div>
  );
}
