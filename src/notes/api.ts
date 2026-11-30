// K3 · The app's calls for notes (see server/notes.ts).
import { ApiError } from "../sources/api";

export interface NoteInfo { id: string; title: string; file: string; version: string; updatedAt: string; size: number }
export type SaveResult = { ok: true; version: string } | { ok: false; markdown: string; version: string };

async function json<T>(res: Response): Promise<T> {
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new ApiError((body as { error?: string }).error ?? `The local server answered ${res.status}.`, res.status);
  return body as T;
}

export const listNotes = () => fetch("/api/notes").then(json<NoteInfo[]>);
export const readNote = (id: string) => fetch(`/api/notes/${id}`).then(json<{ id: string; markdown: string; version: string }>);
export const createNote = (title: string, id?: string) =>
  fetch("/api/notes", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ title, ...(id ? { id } : {}) }) }).then(json<NoteInfo>);

/** Save against `base`. A 409 is not an error here: it is the disk's version, for the conflict banner. */
export async function saveNote(id: string, markdown: string, base: string, opts: { force?: boolean; keepalive?: boolean } = {}): Promise<SaveResult> {
  const res = await fetch(`/api/notes/${id}`, {
    method: "PUT",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ markdown, base, force: !!opts.force }),
    keepalive: opts.keepalive,
  });
  if (res.status === 409) {
    const b = await res.json();
    return { ok: false, markdown: b.markdown, version: b.version };
  }
  const b = await json<{ version: string }>(res);
  return { ok: true, version: b.version };
}
