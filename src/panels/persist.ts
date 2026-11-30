// D1.8 · Where a session's layout is kept between reloads.
//
// Everything goes through `LayoutStore`, so the shell does not care where it
// lives. K1 ships the browser store (localStorage). Decision #1 is "local files",
// and the design keeps the layout in `<workspace>/.index/layout.json`. The local
// server that can write there arrives with K2, which only has to supply another
// LayoutStore.

export interface LayoutStore {
  get(key: string): string | null;
  set(key: string, value: string): void;
  remove(key: string): void;
}

export const browserStore: LayoutStore = {
  get(key) {
    try { return window.localStorage.getItem(key); } catch { return null; } // private mode
  },
  set(key, value) {
    try { window.localStorage.setItem(key, value); } catch { /* private mode or full */ }
  },
  remove(key) {
    try { window.localStorage.removeItem(key); } catch { /* private mode */ }
  },
};

/** In-memory store for tests and previews. */
export function memoryStore(init: Record<string, string> = {}): LayoutStore & { data: Record<string, string> } {
  const data = { ...init };
  return {
    data,
    get: (k) => (k in data ? data[k] : null),
    set: (k, v) => { data[k] = v; },
    remove: (k) => { delete data[k]; },
  };
}

/** The keys one session's state is saved under. */
export const storeKeys = (session: string) => ({
  layout: `djari:${session}:layout`,
  sizes: (n: number) => `djari:${session}:sizes:${n}`,
  float: (tab: string) => `djari:${session}:float:${tab}`,
});
