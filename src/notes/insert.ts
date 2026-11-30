// D3.9 · Insert API: put blocks into a note's live editor (never into the file
// behind its back, so autosave can't overwrite them).
//
// - Replace only if the note is empty (judged by blocks, not text); otherwise append.
// - The note isn't open? `reveal` opens it, and the insert waits for its editor.
// - Undo answers "undone", "edited" (refused: the user has edited the note
//   since the insert) or "gone" (the inserted blocks or the editor are gone).
import type { Block } from "./blocks";

export type UndoResult = "undone" | "edited" | "gone";
export interface Inserted { undo(): UndoResult }
export interface Inserter { insert(blocks: Block[]): Inserted }

const inserters = new Map<string, Inserter>();
const waiting = new Map<string, ((i: Inserter) => void)[]>();

export function registerInserter(noteId: string, ins: Inserter): () => void {
  inserters.set(noteId, ins);
  waiting.get(noteId)?.splice(0).forEach((f) => f(ins));
  return () => { if (inserters.get(noteId) === ins) inserters.delete(noteId); };
}

export async function insertIntoNote(noteId: string, blocks: Block[], opts: { reveal?: () => void; timeoutMs?: number } = {}): Promise<Inserted> {
  let ins = inserters.get(noteId);
  if (!ins) {
    opts.reveal?.();
    ins = await new Promise<Inserter>((resolve, reject) => {
      const list = waiting.get(noteId) ?? [];
      waiting.set(noteId, list);
      const done = (i: Inserter) => { window.clearTimeout(timer); resolve(i); };
      list.push(done);
      const timer = window.setTimeout(() => {
        waiting.set(noteId, (waiting.get(noteId) ?? []).filter((f) => f !== done));
        reject(new Error("The note didn't open, so nothing was added."));
      }, opts.timeoutMs ?? 5000);
    });
  }
  return ins.insert(blocks);
}
