// Pure geometry for the shell: responsive modes (D1.3), pane sizes for the
// dividers (D1.3) and floating window rectangles (D1.5).

export type Mode = "one" | "two" | "wide";
export const TWO_MIN = 700;
export const WIDE_MIN = 1180;

/** `one` < 700 px ≤ `two` < 1180 px ≤ `wide`, measured on the shell, not the window. */
export function modeFor(width: number): Mode {
  return width >= WIDE_MIN ? "wide" : width >= TWO_MIN ? "two" : "one";
}

export const maxPanesFor = (m: Mode): number => (m === "wide" ? 3 : m === "two" ? 2 : 1);

// ── Pane sizes ──────────────────────────────────────────────────────────────
/** No pane gets narrower than this share of the shell. */
export const MIN_SHARE = 0.18;

export const evenSizes = (n: number): number[] => Array.from({ length: n }, () => 1 / n);

/** Saved sizes for `n` panes, or even ones when the saved value is not usable. */
export function readSizes(raw: string | null, n: number): number[] {
  try {
    const v = JSON.parse(raw ?? "null");
    if (Array.isArray(v) && v.length === n && v.every((x) => typeof x === "number" && x >= MIN_SHARE)) {
      const sum = v.reduce((a: number, b: number) => a + b, 0);
      if (Math.abs(sum - 1) < 0.01) return v;
    }
  } catch { /* fall through */ }
  return evenSizes(n);
}

/** Drag the divider after pane `i` by `delta` (a share of the shell); both neighbours keep MIN_SHARE. */
export function dragDivider(sizes: number[], i: number, delta: number): number[] {
  if (i < 0 || i >= sizes.length - 1) return sizes;
  const pair = sizes[i] + sizes[i + 1];
  const left = Math.max(MIN_SHARE, Math.min(pair - MIN_SHARE, sizes[i] + delta));
  const next = [...sizes];
  next[i] = left;
  next[i + 1] = pair - left;
  return next;
}

// ── Floating windows ────────────────────────────────────────────────────────
export interface Rect { left: number; top: number; width: number; height: number }
export const MIN_W = 300;
export const MIN_H = 220;

/** Keep a window a usable size and wholly on screen, so every edge and corner can be grabbed. */
export function clampRect(r: Rect, vw: number, vh: number): Rect {
  const width = Math.max(Math.min(MIN_W, vw), Math.min(r.width, vw));
  const height = Math.max(Math.min(MIN_H, vh), Math.min(r.height, vh));
  const left = Math.max(0, Math.min(r.left, vw - width));
  const top = Math.max(0, Math.min(r.top, vh - height));
  return { left: Math.round(left), top: Math.round(top), width: Math.round(width), height: Math.round(height) };
}

/** Below the header (44 px) and the tab strips (38 px), so a new window never covers a tab. */
const FIRST_TOP = 96;

/** Where a new window opens: upper middle, under the tab strips, each one a step down and right. */
export function defaultRect(vw: number, vh: number, order: number): Rect {
  const width = Math.min(520, vw - 32);
  const height = Math.min(520, vh - FIRST_TOP - 16 - order * 28);
  return clampRect({ left: Math.round((vw - width) / 2) + order * 28, top: FIRST_TOP + order * 28, width, height }, vw, vh);
}

export function readRect(raw: string | null, vw: number, vh: number, order: number): Rect {
  try {
    const v = JSON.parse(raw ?? "null");
    if (v && ["left", "top", "width", "height"].every((k) => Number.isFinite(v[k]))) return clampRect(v, vw, vh);
  } catch { /* fall through */ }
  return defaultRect(vw, vh, order);
}

export type Edges = { n?: boolean; s?: boolean; e?: boolean; w?: boolean };

/** A window dragged (`"move"`) or resized from some edges by (dx, dy), from its rect at the start. */
export function dragRect(start: Rect, edges: Edges | "move", dx: number, dy: number, vw: number, vh: number): Rect {
  let { left, top, width, height } = start;
  if (edges === "move") { left += dx; top += dy; }
  else {
    if (edges.e) width = Math.max(MIN_W, Math.min(width + dx, vw - left));
    if (edges.s) height = Math.max(MIN_H, Math.min(height + dy, vh - top));
    // Moving the left or top edge keeps the opposite edge still.
    if (edges.w) { width = Math.max(MIN_W, Math.min(width - dx, start.left + start.width)); left = start.left + start.width - width; }
    if (edges.n) { height = Math.max(MIN_H, Math.min(height - dy, start.top + start.height)); top = start.top + start.height - height; }
  }
  return clampRect({ left, top, width, height }, vw, vh);
}
