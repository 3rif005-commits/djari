// The whole path through a real (headless) BlockNote editor:
// file → note blocks → editor → note blocks → file, for every corpus note.
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { BlockNoteEditor } from "@blocknote/core";
import { describe, expect, it } from "vitest";
import { fromEditor, toEditor } from "./editorBlocks";
import { parseNote, serializeBlocks } from "./markdown";
import { noteSchema, type BnBlock } from "./schema";
import { normalizeBlocks, type Block, type Inline } from "./blocks";
import { canonical, gen } from "./testgen";

/** In the editor, code can't also be bold, italic or struck: the expected result drops those. */
function codeAlone(blocks: Block[]): Block[] {
  const fix = (c: Inline[]): Inline[] => c.map((i) => (i.type === "text" && i.marks?.includes("code") ? { ...i, marks: ["code" as const] } : i));
  return normalizeBlocks(blocks.map((b) => {
    const x = { ...b } as Block & { content?: Inline[]; children?: Block[]; rows?: Inline[][][] };
    if (x.content) x.content = fix(x.content);
    if (x.children) x.children = codeAlone(x.children);
    if (x.rows) x.rows = x.rows.map((r) => r.map(fix));
    return x as Block;
  }));
}

const CORPUS = join(import.meta.dirname, "corpus");

function throughEditor(md: string): string {
  const editor = BlockNoteEditor.create({ schema: noteSchema });
  const blocks = parseNote(md).blocks;
  if (blocks.length) editor.replaceBlocks(editor.document, toEditor(blocks));
  return serializeBlocks(fromEditor(editor.document as BnBlock[]));
}

describe("file → editor → file", () => {
  it.each(readdirSync(CORPUS).filter((f) => f.endsWith(".md")).sort())("%s", (f) => {
    const md = readFileSync(join(CORPUS, f), "utf8");
    expect(throughEditor(md)).toBe(serializeBlocks(parseNote(md).blocks));
  });
  it.each([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20])("random note %i", (seed) => {
    const md = serializeBlocks(codeAlone(canonical(gen(seed))));
    expect(throughEditor(md)).toBe(md);
  });
  it("an empty note gives an empty file", () => {
    expect(throughEditor("")).toBe("");
  });
});
