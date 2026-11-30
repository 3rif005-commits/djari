// K7 · The workbench's calls: run a function yourself, a result's rows as a table, keep,
// export, reviews. Everything here stays on this device.
import type { RowsQuery, RowsResult, SumQuery, SumResult } from "../../shared/types";
import type { Outcome, ResultInfo } from "../studio/api";

async function send<T>(method: string, url: string, body?: unknown, signal?: AbortSignal): Promise<T> {
  const r = await fetch(url, { method, signal, headers: body === undefined ? {} : { "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
  const v = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error((v as { error?: string }).error ?? `The server answered ${r.status}.`);
  return v as T;
}

export interface Kept { ref: string; name: string; rows: number; columns: { name: string; type: string }[]; fn: string; createdAt: string }
export type ResultDetail = ResultInfo & { sources: string[]; made?: { fn: string; params: Record<string, unknown>; at: string; by: string | null } };

export const runFunction = (id: string, params: Record<string, unknown>) => send<Outcome>("POST", `/api/functions/${id}/call`, { params, approve: true, from: "run" });
export const getResult = (ref: string) => send<ResultDetail>("GET", `/api/results/${ref}`);
export const keptResults = () => send<Kept[]>("GET", "/api/results");
export const resultPage = (ref: string, q: RowsQuery, signal?: AbortSignal) => send<RowsResult>("POST", `/api/results/${ref}/page`, q, signal);
export const resultSum = (ref: string, q: SumQuery, signal?: AbortSignal) => send<SumResult>("POST", `/api/results/${ref}/sum`, q, signal);
export const keepResult = (ref: string, name: string) => send<ResultInfo>("POST", `/api/results/${ref}/keep`, { name });

export interface Exported { file: string; rows: number; format: "xlsx" | "csv" }
export const exportTable = (table: string, format: "xlsx" | "csv", opts: { name?: string; separator?: "," | ";" } = {}) => send<Exported>("POST", "/api/export", { table, format, ...opts });
export const downloadUrl = (file: string) => `/api/exports/${encodeURIComponent(file)}`;

export type Decision = "accept" | "reject";
export interface Review { ref: string; decisions: Record<string, Decision>; accepted?: string }
export const getReview = (ref: string) => send<Review>("GET", `/api/reviews/${ref}`);
export const saveReview = (ref: string, decisions: Record<string, Decision>) => send<Review>("PUT", `/api/reviews/${ref}`, { decisions });
export const acceptedTable = (ref: string, name?: string) => send<ResultInfo>("POST", `/api/reviews/${ref}/accepted`, { name });

export const readWith = (fileId: string, headerRow: number | null) => send<unknown>("PUT", `/api/files/${fileId}/read-with`, { headerRow });
