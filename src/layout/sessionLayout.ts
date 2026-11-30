// D1.1 · What a session shows where: 1–3 panes, each a row of tabs, plus up to
// MAX_FLOAT tabs lifted into windows over them.
//
// A tab is just a prefixed key, so `parseKey` tells what it is:
//   "n:<noteId>"   a note (the only kind that can be the writing target)
//   "s:<sourceId>" a source file
//   "t:<tableId>"  a table read from a source (K2)
//   "studio"       the Function Studio (K4)
//   "r:<ref>"      a result (r_12) as a table (K7)
//
// Every function here is pure: it takes a layout and returns a new one (or the
// same object when nothing changes), so every move is unit-tested and the
// shell only wires them up. Adapted from second_brain's sessionLayout.ts.
//
// Invariants kept by `tidy()` after every operation: no empty pane, `focus` in
// range, each pane's `active` is one of its tabs, and a key is in at most one
// place (one pane or the floating list).

export type TabKey = string;
export type TabKind = "note" | "source" | "table" | "studio" | "result";

/** How many windows can float at once; one more sends the oldest back to its pane. */
export const MAX_FLOAT = 4;
/** The most panes a layout ever holds (the `wide` mode). */
export const MAX_PANES = 3;

export const STUDIO: TabKey = "studio";
export const resultKey = (ref: string): TabKey => `r:${ref}`;
export const noteKey = (id: string): TabKey => `n:${id}`;
export const srcKey = (id: string): TabKey => `s:${id}`;
export const tableKey = (id: string): TabKey => `t:${id}`;

const PREFIX: Record<string, TabKind> = { "n:": "note", "s:": "source", "t:": "table", "r:": "result" };

/** What a key points at, or null when the string is not a tab key. */
export function parseKey(key: TabKey): { kind: TabKind; id: string } | null {
  if (key === STUDIO) return { kind: "studio", id: "" };
  const kind = PREFIX[key.slice(0, 2)];
  const id = key.slice(2);
  return kind && id ? { kind, id } : null;
}

export const isTabKey = (v: unknown): v is TabKey => typeof v === "string" && parseKey(v) !== null;
const isNote = (key: TabKey | null) => !!key && parseKey(key)?.kind === "note";

export interface Pane { tabs: TabKey[]; active: TabKey | null }

export interface SessionLayout {
  panes: Pane[];
  /** The pane the user is in (accent underline; "here" for the picker). */
  focus: number;
  /** The note id that inserts and AI results go to: the note last worked in. */
  target: string;
  /** Every tab ever opened in this session. Closing a tab keeps it here, so the picker lists it. */
  members: TabKey[];
  /** Tabs lifted out of the panes into windows over them, the front-most last. */
  floating: TabKey[];
}

/** Sources and tables in pane 0, the home note in pane 1. No sources: one pane with the note. */
export function defaultLayout(home: string, sourceKeys: TabKey[] = []): SessionLayout {
  const h = noteKey(home);
  const panes: Pane[] = sourceKeys.length
    ? [{ tabs: [...sourceKeys], active: sourceKeys[0] }, { tabs: [h], active: h }]
    : [{ tabs: [h], active: h }];
  return { panes, focus: panes.length - 1, target: home, members: [h, ...sourceKeys], floating: [] };
}

export function paneOf(l: SessionLayout, key: TabKey): number {
  return l.panes.findIndex((p) => p.tabs.includes(key));
}

/** Every tab in view: in a pane or floating. */
export function openKeys(l: SessionLayout): TabKey[] {
  return [...l.panes.flatMap((p) => p.tabs), ...l.floating];
}

export function isOpen(l: SessionLayout, key: TabKey): boolean {
  return paneOf(l, key) >= 0 || l.floating.includes(key);
}

/** Drops empty panes and keeps focus and every pane's active tab valid. */
function tidy(l: SessionLayout): SessionLayout {
  const panes = l.panes
    .filter((p) => p.tabs.length > 0)
    .map((p) => ({ tabs: p.tabs, active: p.active && p.tabs.includes(p.active) ? p.active : p.tabs[0] }));
  const focus = Math.max(0, Math.min(l.focus, panes.length - 1));
  return { ...l, panes, focus };
}

/** D1.7 · A note tab that is activated, focused or brought to front becomes the writing target. */
function withTarget(l: SessionLayout, key: TabKey | null): SessionLayout {
  return key && isNote(key) ? { ...l, target: parseKey(key)!.id } : l;
}

function remember(l: SessionLayout, key: TabKey): SessionLayout {
  return l.members.includes(key) ? l : { ...l, members: [...l.members, key] };
}

/** Make `key` the shown tab of pane `i`, and that pane the focused one. */
export function activate(l: SessionLayout, i: number, key: TabKey): SessionLayout {
  if (!l.panes[i]?.tabs.includes(key)) return l;
  if (l.focus === i && l.panes[i].active === key && (!isNote(key) || noteKey(l.target) === key)) return l;
  const panes = l.panes.map((p, j) => (j === i ? { ...p, active: key } : p));
  return withTarget({ ...l, panes, focus: i }, key);
}

/** Focus pane `i` (a click inside it). A note shown there becomes the target. */
export function focusPane(l: SessionLayout, i: number): SessionLayout {
  if (!l.panes[i] || l.focus === i) return l;
  return withTarget({ ...l, focus: i }, l.panes[i].active);
}

/** The pane "beside" the focused one: a new pane when there is room, else the next one. */
function besideIndex(l: SessionLayout, maxPanes: number): number {
  if (l.panes.length < maxPanes) return l.panes.length;
  if (l.panes.length === 1) return 0;
  return (l.focus + 1) % l.panes.length;
}

export type Where = number | "here" | "beside";

/**
 * Open `key`. Already open somewhere: it is shown there (or moved to `where`
 * when a pane is asked for explicitly). `where`: a pane index (one past the
 * end makes a new pane, room permitting), "here" (the focused pane) or "beside".
 */
export function openTab(l: SessionLayout, key: TabKey, where: Where, maxPanes: number): SessionLayout {
  if (!isTabKey(key)) return l;
  // A floating tab is already in view; only an explicit pane puts it back.
  if (l.floating.includes(key)) return typeof where === "number" ? dockFloat(l, key, where, maxPanes) : focusFloat(l, key);
  const at = paneOf(l, key);
  if (at >= 0 && (where === "here" || where === "beside")) {
    if (where === "here" && at !== l.focus) return moveTab(l, key, l.focus, maxPanes);
    return activate(l, at, key);
  }
  const to = where === "here" ? l.focus : where === "beside" ? besideIndex(l, maxPanes) : where;
  if (at >= 0) return moveTab(l, key, to, maxPanes);
  const panes = l.panes.map((p) => ({ ...p, tabs: [...p.tabs] }));
  const idx = Math.max(0, Math.min(to, panes.length, maxPanes - 1));
  if (!panes[idx]) panes.push({ tabs: [], active: null });
  panes[idx].tabs.push(key);
  panes[idx].active = key;
  return remember(withTarget(tidy({ ...l, panes, focus: idx }), key), key);
}

/** Move a tab to pane `to` (an index one past the end makes a new pane, room permitting). */
export function moveTab(l: SessionLayout, key: TabKey, to: number, maxPanes: number): SessionLayout {
  const from = paneOf(l, key);
  if (from < 0) return l;
  const panes = l.panes.map((p) => ({ ...p, tabs: [...p.tabs] }));
  let dest = Math.max(0, Math.min(to, panes.length, maxPanes - 1));
  if (dest === from) return activate(l, from, key);
  if (!panes[dest]) panes.push({ tabs: [], active: null });
  panes[from].tabs = panes[from].tabs.filter((t) => t !== key);
  if (panes[from].active === key) panes[from].active = panes[from].tabs[0] ?? null;
  panes[dest].tabs.push(key);
  panes[dest].active = key;
  // Removing an emptied pane before `dest` shifts it left.
  if (panes[from].tabs.length === 0 && from < dest) dest -= 1;
  return withTarget(tidy({ ...l, panes, focus: dest }), key);
}

/** ⇄ · to the next pane, or to a new one beside when this is the only pane. */
export function moveToOtherSide(l: SessionLayout, key: TabKey, maxPanes: number): SessionLayout {
  const from = paneOf(l, key);
  if (from < 0) return l;
  if (l.panes.length === 1) {
    // The only tab of the only pane has nowhere to go.
    return maxPanes > 1 && l.panes[0].tabs.length > 1 ? moveTab(l, key, 1, maxPanes) : l;
  }
  return moveTab(l, key, from + 1 < l.panes.length ? from + 1 : from - 1, maxPanes);
}

/** Close a tab. It stays in the session (the picker lists it). A pane left empty goes away. */
export function closeTab(l: SessionLayout, key: TabKey): SessionLayout {
  if (l.floating.includes(key)) return retarget({ ...l, floating: l.floating.filter((f) => f !== key) }, key);
  const from = paneOf(l, key);
  if (from < 0) return l;
  // The last tab of the panes stays: an empty screen has no "+" to open anything from.
  if (l.panes.length === 1 && l.panes[0].tabs.length === 1) return l;
  const panes = l.panes.map((p, j) => {
    if (j !== from) return p;
    const idx = p.tabs.indexOf(key);
    const tabs = p.tabs.filter((t) => t !== key);
    // Show the neighbour, as a browser does.
    const active = p.active === key ? (tabs[Math.min(idx, tabs.length - 1)] ?? null) : p.active;
    return { tabs, active };
  });
  return retarget(tidy({ ...l, panes }), key);
}

/** D1.7 · The target note was closed: writing moves to another open note, if there is one. */
function retarget(l: SessionLayout, key: TabKey): SessionLayout {
  if (noteKey(l.target) !== key) return l;
  const other = openKeys(l).find(isNote);
  // No note open: the target stays, and is reopened when something is sent to it (revealTarget).
  return other ? { ...l, target: parseKey(other)!.id } : l;
}

/** D1.7 · Something is being sent to the target note: make sure it is on screen. */
export function revealTarget(l: SessionLayout, maxPanes: number): SessionLayout {
  const key = noteKey(l.target);
  return isOpen(l, key) ? l : openTab(l, key, "beside", maxPanes);
}

/** Can this tab float? It must be in a pane and not the last tab of the panes (they'd be empty). */
export function canFloat(l: SessionLayout, key: TabKey): boolean {
  return paneOf(l, key) >= 0 && l.panes.flatMap((p) => p.tabs).length > 1;
}

/** Lift a tab out of its pane into a window, in front. With the limit reached,
 *  the oldest window takes the lifted tab's place in its pane. */
export function floatTab(l: SessionLayout, key: TabKey): SessionLayout {
  if (!canFloat(l, key)) return l;
  const from = paneOf(l, key);
  const oldest = l.floating.length >= MAX_FLOAT ? l.floating[0] : null;
  const panes = l.panes.map((p, j) => {
    if (j !== from) return p;
    const idx = p.tabs.indexOf(key);
    const tabs = p.tabs.filter((t) => t !== key);
    if (oldest) tabs.splice(idx, 0, oldest);
    const active = p.active === key ? (oldest ?? tabs[Math.min(idx, tabs.length - 1)] ?? null) : p.active;
    return { tabs, active };
  });
  const floating = [...l.floating.filter((f) => f !== oldest), key];
  return withTarget(tidy({ ...l, panes, floating }), key);
}

/** Put a floating tab back as the shown tab of pane `to` (one past the end: a new pane). */
export function dockFloat(l: SessionLayout, key: TabKey, to: number, maxPanes: number): SessionLayout {
  if (!l.floating.includes(key)) return l;
  const panes = l.panes.map((p) => ({ ...p, tabs: [...p.tabs] }));
  const idx = Math.max(0, Math.min(to, panes.length, maxPanes - 1));
  if (!panes[idx]) panes.push({ tabs: [], active: null });
  panes[idx].tabs.push(key);
  panes[idx].active = key;
  return withTarget(tidy({ ...l, panes, focus: idx, floating: l.floating.filter((f) => f !== key) }), key);
}

/** A floating window was clicked: it comes to the front, and a note there is the one being written in. */
export function focusFloat(l: SessionLayout, key: TabKey): SessionLayout {
  if (!l.floating.includes(key)) return l;
  const inFront = l.floating[l.floating.length - 1] === key;
  const noted = !isNote(key) || noteKey(l.target) === key;
  if (inFront && noted) return l;
  return withTarget({ ...l, floating: [...l.floating.filter((f) => f !== key), key] }, key);
}

/** A narrower window: panes past the limit fold into the last one that fits. */
export function fitPanes(l: SessionLayout, maxPanes: number): SessionLayout {
  const max = Math.max(1, maxPanes);
  if (l.panes.length <= max) return l;
  const keep = l.panes.slice(0, max).map((p) => ({ ...p, tabs: [...p.tabs] }));
  const last = keep[max - 1];
  for (const p of l.panes.slice(max)) last.tabs.push(...p.tabs.filter((t) => !last.tabs.includes(t)));
  return tidy({ ...l, panes: keep, focus: Math.min(l.focus, max - 1) });
}

/** Drop tabs whose thing no longer exists (a removed source, a trashed note). */
export function reconcile(l: SessionLayout, valid: (key: TabKey) => boolean, home: string): SessionLayout {
  const panes = l.panes.map((p) => ({ ...p, tabs: p.tabs.filter(valid) }));
  let next = tidy({ ...l, panes, floating: l.floating.filter(valid), members: l.members.filter(valid) });
  // Panes emptied under floating tabs: the first goes back into one.
  if (next.panes.length === 0 && next.floating.length) next = dockFloat(next, next.floating[0], 0, 1);
  if (next.panes.length === 0) {
    const h = noteKey(home);
    next = remember({ ...next, panes: [{ tabs: [h], active: h }], focus: 0 }, h);
  }
  if (!valid(noteKey(next.target))) {
    const open = openKeys(next).find(isNote);
    next = { ...next, target: open ? parseKey(open)!.id : home };
  }
  return next;
}

/** Restore a saved layout, or null when the stored value is not one. Junk keys are dropped. */
export function readLayout(raw: string | null): SessionLayout | null {
  try {
    const v = JSON.parse(raw ?? "null");
    if (!v || typeof v !== "object" || !Array.isArray(v.panes) || typeof v.target !== "string" || !v.target) return null;
    const seen = new Set<TabKey>();
    const once = (k: unknown): k is TabKey => isTabKey(k) && !seen.has(k) && !!seen.add(k);
    const panes: Pane[] = v.panes
      .filter((p: unknown): p is Pane => !!p && Array.isArray((p as Pane).tabs))
      .slice(0, MAX_PANES)
      .map((p: Pane) => ({ tabs: p.tabs.filter(once), active: isTabKey(p.active) ? p.active : null }));
    const floating = (Array.isArray(v.floating) ? v.floating : []).filter(once).slice(-MAX_FLOAT);
    const members = [...new Set<TabKey>([
      ...(Array.isArray(v.members) ? v.members.filter(isTabKey) : []),
      ...seen,
    ])];
    const l = tidy({
      panes,
      focus: Number.isInteger(v.focus) ? v.focus : 0,
      target: v.target,
      members,
      floating,
    });
    return l.panes.length ? l : null;
  } catch {
    return null;
  }
}
