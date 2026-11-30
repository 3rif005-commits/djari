// D3.1 · The block vocabulary of a note: what a note is made of, independent
// of the editor (BlockNote) and of the file format (Markdown). The converters
// map it both ways: markdown.ts (D3.2) and editorBlocks.ts.
//
// What nests: list items inside list items, and any block inside a toggle.
// Markdown has no way to nest anything else, so other children are lifted to
// follow their parent (the text is kept; only the indent goes).

import type { FilterNode, SortKey } from "../../shared/types";

export type Mark = "bold" | "italic" | "strike" | "code";
export const MARK_ORDER: Mark[] = ["strike", "bold", "italic", "code"];

/** A run of text with its marks. */
export interface Text { type: "text"; text: string; marks?: Mark[] }
/** A link to a web page; its text may carry marks. */
export interface Link { type: "link"; href: string; content: Text[] }
/**
 * D3.7 · A source link (a pill): jumps to a place in a source.
 * `ref` is the whole `src://<fileId>#…` address; see sourceRef.ts.
 */
export interface SourceLink { type: "source"; label: string; ref: string }
export type Inline = Text | Link | SourceLink;

export type CalloutKind = "NOTE" | "TIP" | "IMPORTANT" | "WARNING" | "CAUTION";
export const CALLOUT_KINDS: CalloutKind[] = ["NOTE", "TIP", "IMPORTANT", "WARNING", "CAUTION"];

/**
 * D3.8 · A table embed: a live view of a table, kept in the note as a
 * ```table fence. `result` names a saved result (K4) instead of a file.
 */
export interface EmbedSpec {
  file?: string;
  /** Which table of the file, 0-based (a workbook can have several). */
  table?: number;
  result?: string;
  title?: string;
  columns?: string[];
  filter?: FilterNode;
  sort?: SortKey[];
  limit?: number;
  /** Lines this version doesn't know, kept as written. */
  extra?: string[];
}

export type Block =
  | { type: "paragraph"; content: Inline[] }
  | { type: "heading"; level: 1 | 2 | 3; content: Inline[] }
  | { type: "bullet"; content: Inline[]; children: Block[] }
  | { type: "numbered"; content: Inline[]; children: Block[]; start?: number }
  | { type: "todo"; checked: boolean; content: Inline[]; children: Block[] }
  | { type: "quote"; content: Inline[] }
  | { type: "callout"; kind: CalloutKind; content: Inline[] }
  | { type: "toggle"; content: Inline[]; children: Block[] }
  | { type: "code"; language: string; text: string }
  | { type: "equation"; tex: string }
  | { type: "divider" }
  | { type: "table"; rows: Inline[][][] }
  | { type: "image"; url: string; alt: string }
  | { type: "tableEmbed"; spec: EmbedSpec }
  /** Markdown this vocabulary can't hold, kept exactly as written. */
  | { type: "opaque"; markdown: string };

export type BlockType = Block["type"];
export const LIST_TYPES = new Set<BlockType>(["bullet", "numbered", "todo"]);
export const isList = (b: Block): b is Extract<Block, { type: "bullet" | "numbered" | "todo" }> => LIST_TYPES.has(b.type);

export interface NoteMeta {
  id: string;
  title: string;
  /** ISO date-time. */
  created?: string;
  /** Files this note links to or embeds (file ids), kept up to date on save. */
  sources: string[];
  /** Front-matter lines this version doesn't know, kept as written. */
  extra: string[];
}

export interface Note { meta: NoteMeta; blocks: Block[] }

// ── helpers ──────────────────────────────────────────────────────────────────

export const text = (t: string, marks?: Mark[]): Text => (marks?.length ? { type: "text", text: t, marks } : { type: "text", text: t });

/** Plain text of inline content. */
export function plain(content: Inline[]): string {
  return content.map((i) => (i.type === "text" ? i.text : i.type === "link" ? plain(i.content) : i.label)).join("");
}

/** Does the note have anything in it? Judged by blocks, not by text (D3.9). */
export function hasContent(blocks: Block[]): boolean {
  return blocks.some((b) => !(b.type === "paragraph" && plain(b.content).trim() === ""));
}

const sameMarks = (a?: Mark[], b?: Mark[]) => (a ?? []).join() === (b ?? []).join();

/** One canonical form: marks in a fixed order, empty runs dropped, equal neighbours merged. */
export function normalizeInline(content: Inline[]): Inline[] {
  const out: Inline[] = [];
  for (const i of content) {
    if (i.type === "text") {
      if (!i.text) continue;
      const marks = MARK_ORDER.filter((m) => i.marks?.includes(m));
      const prev = out[out.length - 1];
      if (prev?.type === "text" && sameMarks(prev.marks, marks)) { out[out.length - 1] = text(prev.text + i.text, marks); continue; }
      out.push(text(i.text, marks));
    } else if (i.type === "link") {
      const inner = normalizeInline(i.content) as Text[];
      if (inner.length) out.push({ type: "link", href: i.href, content: inner });
    } else out.push(i);
  }
  return out;
}

/** Normalise a whole block tree (used by tests and before comparing). */
export function normalizeBlocks(blocks: Block[]): Block[] {
  return blocks.map((b) => {
    const c = "content" in b ? { content: normalizeInline(b.content) } : {};
    const ch = "children" in b ? { children: normalizeBlocks(b.children) } : {};
    if (b.type === "table") return { ...b, rows: b.rows.map((r) => r.map(normalizeInline)) };
    return { ...b, ...c, ...ch } as Block;
  });
}

/** File ids a note refers to, through source links and embeds. */
export function sourcesOf(blocks: Block[]): string[] {
  const ids = new Set<string>();
  const inl = (c: Inline[]) => c.forEach((i) => { if (i.type === "source") { const m = /^src:\/\/([^#/?]+)/.exec(i.ref); if (m) ids.add(m[1]); } });
  const walk = (bs: Block[]) => bs.forEach((b) => {
    if ("content" in b) inl(b.content);
    if ("children" in b) walk(b.children);
    if (b.type === "table") b.rows.forEach((r) => r.forEach(inl));
  });
  walk(blocks);
  return [...ids];
}
