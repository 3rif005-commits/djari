// Settings (what was the Function Studio): opened over the whole window, not as a tab in
// the panes, which hold only the job (notes, tables, results). Ctrl+, opens it; Esc or
// "‹ Workspace" goes back exactly where you were.
import { createContext, useContext, useEffect, useMemo, useState, type ReactNode } from "react";

export type SettingsSection = "risc" | "cisc" | "skills" | "model" | "permissions" | "calls";
export interface SettingsControls {
  readonly isOpen: boolean;
  readonly section: SettingsSection;
  /** A function or skill to show selected. */
  readonly select?: string;
  open(section?: SettingsSection, select?: string): void;
  close(): void;
}

const Ctx = createContext<SettingsControls>({ isOpen: false, section: "cisc", open: () => {}, close: () => {} });
export const useSettings = () => useContext(Ctx);

export function SettingsProvider({ children }: { children: ReactNode }) {
  const [s, setS] = useState<{ open: boolean; section: SettingsSection; select?: string }>({ open: false, section: "cisc" });
  useEffect(() => {
    const key = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key === ",") { e.preventDefault(); setS((x) => ({ ...x, open: !x.open, select: undefined })); }
    };
    window.addEventListener("keydown", key);
    return () => window.removeEventListener("keydown", key);
  }, []);
  const controls = useMemo<SettingsControls>(() => ({
    isOpen: s.open, section: s.section, select: s.select,
    open: (section, select) => setS((x) => ({ open: true, section: section ?? x.section, select })),
    close: () => setS((x) => ({ ...x, open: false })),
  }), [s]);
  return <Ctx.Provider value={controls}>{children}</Ctx.Provider>;
}
