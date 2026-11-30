// D3.3 · The round-trip test corpus, plus a property test.
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { sourcesOf, text, type Block, type Inline } from "./blocks";
import { canonical, gen } from "./testgen";
import { parseBlocks, parseInline, parseNote, serializeBlocks, serializeInline, serializeNote } from "./markdown";

const CORPUS = join(import.meta.dirname, "corpus");
const files = readdirSync(CORPUS).filter((f) => f.endsWith(".md")).sort();

describe("corpus: md → blocks → md is identical", () => {
  it.each(files)("%s", (f) => {
    const md = readFileSync(join(CORPUS, f), "utf8");
    expect(serializeNote(parseNote(md))).toBe(md);
  });
  it("covers every block type", () => {
    const seen = new Set<string>();
    const walk = (bs: Block[]) => bs.forEach((b) => { seen.add(b.type); if ("children" in b) walk(b.children); });
    for (const f of files) walk(parseNote(readFileSync(join(CORPUS, f), "utf8")).blocks);
    expect([...seen].sort()).toEqual([
      "bullet", "callout", "code", "divider", "equation", "heading", "image", "numbered", "opaque", "paragraph",
      "quote", "table", "tableEmbed", "todo", "toggle",
    ]);
  });
});

describe("what the corpus reads as", () => {
  const note = (f: string) => parseNote(readFileSync(join(CORPUS, f), "utf8"));
  it("front-matter, with unknown keys kept", () => {
    expect(note("06-opaque.md").meta).toEqual({ id: "opaque", title: "Kept as written", sources: [], extra: ["tags: [q3, review]", "owner: someone"] });
    expect(note("07-unicode.md").meta.title).toBe("Notes: Q3 — Région Nord");
  });
  it("markdown it doesn't know stays opaque, never dropped", () => {
    const kinds = note("06-opaque.md").blocks.map((b) => b.type);
    expect(kinds).toEqual(["opaque", "opaque", "paragraph", "opaque", "opaque", "opaque", "opaque"]);
  });
  it("lists nest, number from their start, and know todos", () => {
    const b = note("02-lists.md").blocks;
    expect(b[1]).toMatchObject({ type: "bullet", children: [{ type: "bullet", children: [{ type: "bullet" }] }, { type: "bullet" }] });
    expect(b[3]).toMatchObject({ type: "numbered", start: 3 });
    expect(b[4]).toMatchObject({ type: "numbered", children: [{ type: "numbered" }, { type: "numbered" }] });
    expect(b[6]).toMatchObject({ type: "todo", checked: true, children: [{ type: "todo", checked: false }] });
  });
  it("source links and table embeds", () => {
    const n = note("05-sources.md");
    const para = n.blocks[0] as { content: Inline[] };
    expect(para.content[1]).toEqual({ type: "source", label: "July, B2:C7", ref: "src://464dce8c9483#table=0&r=B2:C7" });
    expect(sourcesOf(n.blocks)).toEqual(["464dce8c9483", "ee128069a5c7"]);
    expect(n.blocks[1]).toEqual({
      type: "tableEmbed",
      spec: {
        file: "sales-50k.csv", table: 0, title: "North, best first", columns: ["region", "revenue"],
        filter: { column: "region", op: "eq", value: "North" }, sort: [{ column: "revenue", dir: "desc" }], limit: 10,
      },
    });
    expect(n.blocks[2]).toEqual({ type: "tableEmbed", spec: { result: "r_12" } });
    expect((n.blocks[3] as { spec: object }).spec).toMatchObject({ columns: ["Month, name", "Cost"], extra: ["view: grid"] });
  });
});

describe("files written by other tools: normalised, nothing lost", () => {
  const cases: [string, string, string][] = [
    ["* and + bullets become -", "* a\n+ b\n", "- a\n- b\n"],
    ["list numbers are renumbered", "1. a\n1. b\n1. c\n", "1. a\n2. b\n3. c\n"],
    ["a loose list becomes tight", "- a\n\n- b\n", "- a\n- b\n"],
    ["~~~ fences become backticks", "~~~py\nx = 1\n~~~\n", "```py\nx = 1\n```\n"],
    ["*italic* next to spaces becomes _italic_", "an *italic* word\n", "an _italic_ word\n"],
    ["__bold__ becomes **bold**", "__x__ and a __b__ c\n", "**x** and a **b** c\n"],
    ["table alignment is dropped", "| a | b |\n|:--|--:|\n| 1 | 2 |\n", "| a | b |\n| --- | --- |\n| 1 | 2 |\n"],
    ["image titles are dropped", '![alt](u.png "title")\n', "![alt](u.png)\n"],
    ["*** divider becomes ---", "***\n", "---\n"],
    ["a heading's closing #s go", "## Title ##\n", "## Title\n"],
    ["CRLF becomes LF", "a\r\nb\r\n", "a\nb\n"],
    ["a blank-line-only note is empty", "\n\n\n", ""],
  ];
  it.each(cases)("%s", (_, input, out) => {
    expect(serializeBlocks(parseBlocks(input))).toBe(out);
    // And once normalised, it stays put.
    expect(serializeBlocks(parseBlocks(out))).toBe(out);
  });
  it("text, numbers and links survive whatever the escaping", () => {
    const tricky = "5 * 3 = 15, a_b_c, [x], ~tilde~, `tick`, \\back, <tag>, 50% | pipe";
    const blocks = parseBlocks(serializeBlocks([{ type: "paragraph", content: [text(tricky)] }]));
    expect(blocks).toEqual([{ type: "paragraph", content: [text(tricky)] }]);
  });
  it("children Markdown can't nest follow their parent instead", () => {
    const md = serializeBlocks([{ type: "bullet", content: [text("item")], children: [{ type: "paragraph", content: [text("loose")] }, { type: "bullet", content: [text("kid")], children: [] }] }]);
    expect(md).toBe("- item\n  - kid\n\nloose\n");
  });
});

describe("property: random blocks → md → blocks", () => {
  it.each(Array.from({ length: 300 }, (_, k) => k + 1))("seed %i", (seed) => {
    const blocks = canonical(gen(seed));
    const md = serializeBlocks(blocks);
    expect(canonical(parseBlocks(md))).toEqual(blocks);
    expect(serializeBlocks(parseBlocks(md))).toBe(md);
  });
});

describe("inline", () => {
  it("reads marks, nested marks, code, links and source links", () => {
    expect(parseInline("**b _i_** `c` ~~s~~ [l](u) [p](src://f#r=A1)")).toEqual([
      text("b ", ["bold"]), text("i", ["bold", "italic"]), text(" "), text("c", ["code"]), text(" "), text("s", ["strike"]), text(" "),
      { type: "link", href: "u", content: [text("l")] }, text(" "), { type: "source", label: "p", ref: "src://f#r=A1" },
    ]);
  });
  it("writes italic as _x_ unless a letter touches it", () => {
    expect(serializeInline([text("a "), text("b", ["italic"]), text(" c")])).toBe("a _b_ c");
    expect(serializeInline([text("a"), text("b", ["italic"]), text("c")])).toBe("a*b*c");
    expect(serializeInline([text("x", ["italic"]), text("y", ["bold"])])).toBe("_x_**y**");
  });
});
