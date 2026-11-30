// K3 · The workspace's notes, polled from the local server. Each poll (and each
// return to the window) also tells open notes the version on disk (D3.6).
import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { createNote, listNotes, type NoteInfo } from "./api";
import { flushAll, remoteVersion } from "./docStore";

export interface NotesApi {
  notes: NoteInfo[];
  loaded: boolean;
  refresh(): Promise<void>;
  create(title: string, id?: string): Promise<NoteInfo>;
  note(id: string): NoteInfo | undefined;
}

const Ctx = createContext<NotesApi | null>(null);

export function useNotes(): NotesApi {
  const c = useContext(Ctx);
  if (!c) throw new Error("useNotes() must be used inside <NotesProvider>");
  return c;
}

const POLL_MS = 2000;

export function NotesProvider({ children }: { children: ReactNode }) {
  const [notes, setNotes] = useState<NoteInfo[]>([]);
  const [loaded, setLoaded] = useState(false);
  const timer = useRef<number>();

  const refresh = useCallback(async () => {
    window.clearTimeout(timer.current);
    try {
      const list = await listNotes();
      setNotes(list);
      setLoaded(true);
      for (const n of list) void remoteVersion(n.id, n.version);
    } catch { /* the sources list shows the server is down */ }
    if (document.visibilityState === "visible") timer.current = window.setTimeout(() => void refresh(), POLL_MS);
  }, []);

  useEffect(() => {
    void refresh();
    const onVisible = () => {
      if (document.visibilityState === "visible") void refresh();
      else flushAll(true);
    };
    const onFocus = () => void refresh();
    const onLeave = () => flushAll(true);
    document.addEventListener("visibilitychange", onVisible);
    window.addEventListener("focus", onFocus);
    window.addEventListener("pagehide", onLeave);
    return () => {
      window.clearTimeout(timer.current);
      document.removeEventListener("visibilitychange", onVisible);
      window.removeEventListener("focus", onFocus);
      window.removeEventListener("pagehide", onLeave);
    };
  }, [refresh]);

  const value = useMemo<NotesApi>(() => ({
    notes, loaded, refresh,
    create: async (title, id) => { const n = await createNote(title, id); await refresh(); return n; },
    note: (id) => notes.find((n) => n.id === id),
  }), [notes, loaded, refresh]);

  return <Ctx.Provider value={value}>{children}</Ctx.Provider>;
}
