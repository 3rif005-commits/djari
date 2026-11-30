// D1.7 and the K1 interface: what deeper components (and later kits) can ask
// the panels for, without holding the layout themselves.
import { createContext, useContext } from "react";
import type { TabKey, Where } from "../layout/sessionLayout";

export interface WritingTarget {
  /** The note id that inserts and AI results go to. */
  noteId: string;
  title: string;
  /** Whether that note is on screen right now. */
  open: boolean;
  /** Bring the target note on screen (call before sending something to it). */
  reveal(): void;
}

export interface PanelControls {
  openTab(key: TabKey, where?: Where): void;
  closeTab(key: TabKey): void;
  /** The pane a tab is in, or -1 (closed or floating). */
  whereIs(key: TabKey): number;
}

export const WritingTargetContext = createContext<WritingTarget | null>(null);
export const PanelControlsContext = createContext<PanelControls | null>(null);

/** The note "I'm writing in" (the pen icon). Null outside a workspace. */
export function useWritingTarget(): WritingTarget | null {
  return useContext(WritingTargetContext);
}

export function usePanels(): PanelControls {
  const c = useContext(PanelControlsContext);
  if (!c) throw new Error("usePanels() must be used inside <Workspace>");
  return c;
}
