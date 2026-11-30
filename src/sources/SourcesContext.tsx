// K2 · The workspace's files as the app sees them: polled from the local server
// while something is being read, slower when everything is settled.
import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import type { FileRecord, TableSchema } from "../../shared/types";
import { forgetFile, listFiles, retryFile } from "./api";

export interface Sources {
  files: FileRecord[];
  /** False until the first answer from the server. */
  loaded: boolean;
  /** Set when the server can't be reached. */
  offline: boolean;
  refresh(): Promise<void>;
  retry(id: string): Promise<void>;
  /** Take a file that is missing from the folder off the list. */
  forget(id: string): Promise<void>;
  file(id: string): FileRecord | undefined;
  table(tableId: string): { file: FileRecord; schema: TableSchema } | undefined;
}

const Ctx = createContext<Sources | null>(null);

export function useSources(): Sources {
  const s = useContext(Ctx);
  if (!s) throw new Error("useSources() must be used inside <SourcesProvider>");
  return s;
}

const BUSY_MS = 700;
const IDLE_MS = 5000;

export function SourcesProvider({ children }: { children: ReactNode }) {
  const [files, setFiles] = useState<FileRecord[]>([]);
  const [loaded, setLoaded] = useState(false);
  const [offline, setOffline] = useState(false);
  const timer = useRef<number>();

  const refresh = useCallback(async () => {
    window.clearTimeout(timer.current);
    let busy = false;
    try {
      const list = await listFiles();
      setFiles(list);
      setOffline(false);
      setLoaded(true);
      busy = list.some((f) => f.status === "queued" || f.status === "processing");
    } catch {
      setOffline(true);
    }
    timer.current = window.setTimeout(() => void refresh(), busy ? BUSY_MS : IDLE_MS);
  }, []);

  useEffect(() => {
    void refresh();
    return () => window.clearTimeout(timer.current);
  }, [refresh]);

  const value = useMemo<Sources>(() => ({
    files, loaded, offline, refresh,
    retry: async (id) => { await retryFile(id); await refresh(); },
    forget: async (id) => { await forgetFile(id); await refresh(); },
    file: (id) => files.find((f) => f.id === id),
    table: (tableId) => {
      for (const file of files) {
        const schema = file.tables.find((t) => t.tableId === tableId);
        if (schema) return { file, schema };
      }
      return undefined;
    },
  }), [files, loaded, offline, refresh]);

  return <Ctx.Provider value={value}>{children}</Ctx.Provider>;
}
