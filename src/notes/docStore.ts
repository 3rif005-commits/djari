// D3.5 · D3.6 · The live state of each open note, outside React.
//
// The editor is a view: it attaches here while mounted. The store keeps:
// - `base`: the file's text and version that the editor started from or last saved;
// - `edits`: an explicit count of the user's own edits. Programmatic changes
//   (loading, an insert, taking the disk's version) don't count. Undo of an
//   insert (D3.9) is refused once it moved. Never inferred from text.
// - autosave: 2 s after the last change, the note is written (atomically, by the
//   server) against `base.version`;
// - conflicts: if the file changed on disk while there are unsaved changes, or a
//   save is refused, the note stops saving and shows a banner: Compare, Keep
//   mine (overwrite), or Use the disk's version. Never a silent overwrite.
//   With no unsaved changes, the disk's version is simply loaded.
// Moving a tab remounts the editor: the store hands the new one the latest
// blocks, so nothing typed is lost in between.
import { useSyncExternalStore } from "react";
import { sourcesOf, type Block, type NoteMeta } from "./blocks";
import { parseNote, serializeNote } from "./markdown";
import { readNote, saveNote } from "./api";

export const SAVE_DELAY_MS = 2000;
const RETRY_MS = 5000;

export interface View { getBlocks(): Block[]; setBlocks(blocks: Block[]): void }

export interface Doc {
  id: string;
  state: "loading" | "ready" | "missing" | "error";
  error?: string;
  meta: NoteMeta;
  /** The blocks a newly mounted editor starts from. */
  blocks: Block[];
  base: { markdown: string; version: string };
  dirty: boolean;
  saving: boolean;
  /** The user's own edits (not loads or inserts). */
  edits: number;
  /** Every change, the user's or not. */
  changes: number;
  conflict?: { markdown: string; version: string };
  /** Why the last save didn't go through (the server is down…). */
  saveError?: string;
  lastSavedAt?: number;
}

interface Entry { doc: Doc; view: View | null; timer?: number; known: Set<string>; listeners: Set<() => void> }

const entries = new Map<string, Entry>();
const anyListeners = new Set<() => void>();

function entry(id: string): Entry {
  let e = entries.get(id);
  if (!e) {
    e = {
      doc: { id, state: "loading", meta: { id, title: "", sources: [], extra: [] }, blocks: [], base: { markdown: "", version: "" }, dirty: false, saving: false, edits: 0, changes: 0 },
      view: null, known: new Set(), listeners: new Set(),
    };
    entries.set(id, e);
  }
  return e;
}

function update(id: string, patch: Partial<Doc>) {
  const e = entry(id);
  e.doc = { ...e.doc, ...patch };
  e.listeners.forEach((f) => f());
  anyListeners.forEach((f) => f());
}

export function getDoc(id: string): Doc { return entry(id).doc; }

export function useDoc(id: string): Doc {
  return useSyncExternalStore((f) => { const e = entry(id); e.listeners.add(f); return () => e.listeners.delete(f); }, () => entry(id).doc);
}

/** Load a note once (later mounts reuse what is here). */
export async function load(id: string): Promise<void> {
  const e = entry(id);
  if (e.doc.state === "ready") return;
  try {
    const r = await readNote(id);
    const note = parseNote(r.markdown);
    e.known.add(r.version);
    update(id, { state: "ready", meta: { ...note.meta, id: note.meta.id || id }, blocks: note.blocks, base: { markdown: r.markdown, version: r.version } });
  } catch (err) {
    const status = (err as { status?: number }).status;
    update(id, status === 404 ? { state: "missing" } : { state: "error", error: (err as Error).message });
  }
}

export function attach(id: string, view: View): void { entry(id).view = view; }

/** The editor is going away: keep its blocks, and save now if anything is unsaved. */
export function detach(id: string, view: View): void {
  const e = entry(id);
  if (e.view !== view) return;
  update(id, { blocks: view.getBlocks() });
  e.view = null;
  if (e.doc.dirty) void save(id);
}

export function hasView(id: string): boolean { return !!entry(id).view; }

function currentBlocks(e: Entry): Block[] { return e.view ? e.view.getBlocks() : e.doc.blocks; }

/** The note as it would be written now. */
export function currentMarkdown(id: string): string {
  const e = entry(id);
  const blocks = currentBlocks(e);
  return serializeNote({ meta: { ...e.doc.meta, sources: sourcesOf(blocks) }, blocks });
}

function schedule(id: string, ms = SAVE_DELAY_MS) {
  const e = entry(id);
  window.clearTimeout(e.timer);
  e.timer = window.setTimeout(() => void save(id), ms);
}

/** Something changed in the note. `byUser` is false for loads, inserts and undo. */
export function changed(id: string, byUser: boolean): void {
  const d = entry(id).doc;
  update(id, { dirty: true, changes: d.changes + 1, edits: d.edits + (byUser ? 1 : 0) });
  if (!d.conflict) schedule(id);
}

export function setTitle(id: string, title: string): void {
  update(id, { meta: { ...entry(id).doc.meta, title } });
  changed(id, true);
}

/** Write the note now. `force` overwrites a version changed on disk (Keep mine). */
export async function save(id: string, opts: { force?: boolean; keepalive?: boolean } = {}): Promise<void> {
  const e = entry(id);
  window.clearTimeout(e.timer);
  const d = e.doc;
  if (d.state !== "ready" || (d.conflict && !opts.force)) return;
  if (d.saving) { schedule(id, 300); return; }
  const markdown = currentMarkdown(id);
  const startedAt = d.changes;
  if (markdown === d.base.markdown && !opts.force) { update(id, { dirty: false }); return; }
  update(id, { saving: true });
  try {
    const r = await saveNote(id, markdown, d.base.version, opts);
    if (r.ok) {
      e.known.add(r.version);
      const still = entry(id).doc.changes !== startedAt;
      update(id, { saving: false, base: { markdown, version: r.version }, dirty: still, conflict: undefined, saveError: undefined, lastSavedAt: Date.now() });
      if (still) schedule(id);
    } else {
      update(id, { saving: false, conflict: { markdown: r.markdown, version: r.version }, saveError: undefined });
    }
  } catch (err) {
    update(id, { saving: false, saveError: (err as Error).message });
    schedule(id, RETRY_MS);
  }
}

/**
 * The notes list says the file is at `version`. If that isn't a version this
 * app wrote or read, the file changed outside: load it, or (with unsaved
 * changes) show the conflict.
 */
export async function remoteVersion(id: string, version: string): Promise<void> {
  const e = entries.get(id);
  if (!e || e.doc.state !== "ready" || e.doc.saving || e.known.has(version) || version === e.doc.base.version) return;
  if (e.doc.conflict?.version === version) return;
  let r;
  try { r = await readNote(id); } catch { return; }
  e.known.add(r.version);
  if (r.version === e.doc.base.version) return;
  if (e.doc.dirty) update(id, { conflict: { markdown: r.markdown, version: r.version } });
  else takeDisk(id, r.markdown, r.version);
}

function takeDisk(id: string, markdown: string, version: string) {
  const e = entry(id);
  const note = parseNote(markdown);
  e.view?.setBlocks(note.blocks);
  update(id, { meta: { ...note.meta, id: note.meta.id || id }, blocks: note.blocks, base: { markdown, version }, dirty: false, conflict: undefined });
}

/** Conflict: keep what is in the editor, overwriting the disk. */
export async function keepMine(id: string): Promise<void> { await save(id, { force: true }); }

/** Conflict: take the disk's version, dropping the unsaved changes. */
export function takeDiskVersion(id: string): void {
  const c = entry(id).doc.conflict;
  if (c) takeDisk(id, c.markdown, c.version);
}

/** Save every note with unsaved changes (the page is closing or hiding). */
export function flushAll(keepalive = false): void {
  for (const [id, e] of entries) if (e.doc.dirty && !e.doc.conflict) void save(id, { keepalive });
}

/** Tests only. */
export function _reset(): void { entries.forEach((e) => window.clearTimeout(e.timer)); entries.clear(); }
