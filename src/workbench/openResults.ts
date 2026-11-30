// K7 · Results and reviews open as tabs. The panels drop a tab its catalog doesn't know,
// so the ones opened are remembered here (per browser, a convenience), and kept results
// (named) come from the server.
import { useEffect, useSyncExternalStore } from "react";
import { keptResults, type Kept } from "./api";

export interface OpenItem { kind: "result"; ref: string; title: string }
const KEY = "djari:open-results";
let items: OpenItem[] = (() => {
  try { const v = JSON.parse(window.localStorage.getItem(KEY) ?? "[]"); return Array.isArray(v) ? v.filter((x) => x && /^r_\d+$/.test(x.ref)) : []; } catch { return []; }
})();
let kept: Kept[] = [];
const listeners = new Set<() => void>();
const emit = () => { snapshot = { items, kept }; listeners.forEach((f) => f()); };
let snapshot = { items, kept };

export function rememberOpen(it: OpenItem) {
  items = [...items.filter((x) => !(x.kind === it.kind && x.ref === it.ref)), it].slice(-60);
  try { window.localStorage.setItem(KEY, JSON.stringify(items)); } catch { /* private mode */ }
  emit();
}

export async function refreshKept() {
  try { kept = await keptResults(); emit(); } catch { /* the server is away: keep what we had */ }
}

export function useOpenResults() {
  useEffect(() => { void refreshKept(); }, []);
  return useSyncExternalStore((f) => { listeners.add(f); return () => { listeners.delete(f); }; }, () => snapshot);
}

/** A result's title in its tab: the kept name, or "r_12 · lookup". */
export const resultTitle = (ref: string, fn?: string, name?: string) => name ?? (fn ? `${ref} · ${fn}` : ref);
