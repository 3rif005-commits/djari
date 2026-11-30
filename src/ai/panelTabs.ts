// D5.2 · The AI panel's conversation tabs: at most 8 open, one chat mounted per
// tab, remembered per session. Closing a tab keeps the conversation on disk.
export const MAX_TABS = 8;

export interface PanelState {
  open: boolean;
  placement: "right" | "bottom" | "floating";
  /** Width (right), height (bottom) in px. */
  size: number;
  float: { x: number; y: number; w: number; h: number };
  tabs: string[];
  active: string | null;
}

export const DEFAULT_PANEL: PanelState = { open: false, placement: "right", size: 420, float: { x: 80, y: 90, w: 440, h: 560 }, tabs: [], active: null };

export function readPanel(raw: string | null): PanelState {
  try {
    const v = JSON.parse(raw ?? "") as Partial<PanelState>;
    const placement = v.placement === "bottom" || v.placement === "floating" ? v.placement : "right";
    const tabs = Array.isArray(v.tabs) ? v.tabs.filter((t): t is string => typeof t === "string").slice(0, MAX_TABS) : [];
    return {
      open: v.open === true,
      placement,
      size: typeof v.size === "number" && v.size >= 240 && v.size <= 1200 ? v.size : DEFAULT_PANEL.size,
      float: v.float && [v.float.x, v.float.y, v.float.w, v.float.h].every((n) => typeof n === "number") ? v.float : DEFAULT_PANEL.float,
      tabs,
      active: typeof v.active === "string" && tabs.includes(v.active) ? v.active : tabs[0] ?? null,
    };
  } catch { return { ...DEFAULT_PANEL }; }
}

/** Open a conversation in a tab; the 9th pushes out the oldest that isn't active. */
export function openTab(s: PanelState, id: string): PanelState {
  if (s.tabs.includes(id)) return { ...s, active: id };
  let tabs = [...s.tabs, id];
  if (tabs.length > MAX_TABS) tabs = tabs.filter((_, i) => i !== tabs.findIndex((x) => x !== s.active && x !== id));
  return { ...s, tabs, active: id };
}

export function closeTab(s: PanelState, id: string): PanelState {
  const i = s.tabs.indexOf(id);
  if (i < 0) return s;
  const tabs = s.tabs.filter((t) => t !== id);
  return { ...s, tabs, active: s.active === id ? tabs[Math.min(i, tabs.length - 1)] ?? null : s.active };
}
