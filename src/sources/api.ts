// K2 · The app's calls to the local server (/api, proxied by Vite).
import type { FileRecord, RowsQuery, RowsResult, SumQuery, SumResult, TableSchema } from "../../shared/types";

export class ApiError extends Error {
  constructor(message: string, readonly status: number) { super(message); }
}

async function json<T>(res: Response): Promise<T> {
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new ApiError((body as { error?: string }).error ?? `The local server answered ${res.status}.`, res.status);
  return body as T;
}

const post = <T>(url: string, body: unknown, signal?: AbortSignal) =>
  fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body), signal }).then(json<T>);

export const listFiles = () => fetch("/api/files").then(json<FileRecord[]>);
export const retryFile = (id: string) => post<FileRecord>(`/api/files/${id}/retry`, {});
/** Delete from the app: the file goes to .trash/ (a missing file is just taken off the list). */
export const forgetFile = (id: string) => fetch(`/api/files/${id}`, { method: "DELETE" }).then(json<{ ok: true; trashed: boolean }>);
export const renameFile = (id: string, name: string) =>
  fetch(`/api/files/${id}/name`, { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify({ name }) }).then(json<FileRecord>);
export const replaceFile = (id: string, file: File) => {
  const body = new FormData();
  body.append("file", file);
  return fetch(`/api/files/${id}/replace`, { method: "POST", body }).then(json<FileRecord>);
};
export const fileUses = (id: string) => fetch(`/api/files/${id}/uses`).then(json<{ notes: string[]; tables: string[] }>);
export interface TrashItem { id: string; name: string; deletedAt: string; size: number }
export interface ExportItem { name: string; size: number; modifiedAt: string }
export const listTrash = () => fetch("/api/trash").then(json<TrashItem[]>);
export const restoreTrash = (id: string) => post<FileRecord>("/api/trash/restore", { id });
export const listExports = () => fetch("/api/exports").then(json<ExportItem[]>);
export const getWorkspace = () => fetch("/api/workspace").then(json<{ root: string; online: boolean }>);
let onlineOnce: Promise<boolean> | undefined;
/** Online (a shared test copy): files are downloaded, nothing is opened on the host's computer. */
export const isOnline = () => (onlineOnce ??= getWorkspace().then((w) => !!w.online, () => false));
/** Show a folder, an export or a file on this computer. */
export const openOnComputer = (what: "root" | "files" | "exports" | "notes" | "tables" | "trash" | "export" | "file", extra: { name?: string; id?: string } = {}) =>
  post<{ ok: true }>("/api/open", { what, ...extra });
export const getSchema = (tableId: string) => fetch(`/api/tables/${tableId}/schema`).then(json<TableSchema>);
export const getRows = (tableId: string, q: RowsQuery, signal?: AbortSignal) => post<RowsResult>(`/api/tables/${tableId}/rows`, q, signal);
export const getSum = (tableId: string, q: SumQuery, signal?: AbortSignal) => post<SumResult>(`/api/tables/${tableId}/sum`, q, signal);

export type UploadResult = FileRecord & { duplicate: boolean };

/** D2.2 · Upload one file, reporting progress (0–1). XHR, because fetch can't report upload progress. */
export function uploadFile(file: File, onProgress: (p: number) => void): Promise<UploadResult> {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open("POST", "/api/files");
    xhr.upload.onprogress = (e) => { if (e.lengthComputable) onProgress(e.loaded / e.total); };
    xhr.onload = () => {
      let body: { error?: string } = {};
      try { body = JSON.parse(xhr.responseText); } catch { /* not JSON */ }
      if (xhr.status >= 200 && xhr.status < 300) resolve(body as UploadResult);
      else reject(new ApiError(body.error ?? `The upload failed (${xhr.status}).`, xhr.status));
    };
    xhr.onerror = () => reject(new ApiError("Djari's local server can't be reached.", 0));
    const form = new FormData();
    form.append("file", file, file.name);
    xhr.send(form);
  });
}
