// Random block trees for the property test (markdown.test.ts) and for debugging.
import { normalizeBlocks, text, type Block, type Inline, type Mark } from "./blocks";

function rng(seed: number) { return () => ((seed = (seed * 16807) % 2147483647) / 2147483647); }

export function gen(seed: number) {
  const r = rng(seed);
  const pick = <T,>(xs: readonly T[]): T => xs[Math.floor(r() * xs.length)];
  const WORDS = ["alpha", "beta", "1.5", "2024.", "x*y", "a_b", "_lead", "trail_", "[x]", "](", "~", "~~", "`", "``", "#", ">", "-", "|", "<b>", "\\", "!", "%", "Région", "مرحبا", "e.g.", "1)", "*"];
  const words = (n: number) => Array.from({ length: n }, () => pick(WORDS)).join(" ");
  const MARKS: Mark[] = ["bold", "italic", "strike", "code"];
  const inline = (oneLine = false): Inline[] => {
    const out: Inline[] = [];
    const n = 1 + Math.floor(r() * 4);
    for (let k = 0; k < n; k++) {
      const roll = r();
      if (roll < 0.12) out.push({ type: "source", label: words(2), ref: `src://abc123def456#table=0&r=B${1 + k}:C9` });
      else if (roll < 0.22) out.push({ type: "link", href: pick(["https://x.y/a?b=1", "https://x.y/a b", "page.html"]), content: [text(words(2), r() < 0.5 ? ["bold"] : undefined)] });
      else {
        const marks = MARKS.filter(() => r() < 0.25);
        let t = words(1 + Math.floor(r() * 3));
        if (marks.includes("code")) t = t.replace(/`/g, "'");
        out.push(text((k ? " " : "") + t + (!oneLine && r() < 0.1 ? "\nnext" : ""), marks));
      }
    }
    return out;
  };
  const list = (depth: number): Block => {
    const kind = pick(["bullet", "numbered", "todo"] as const);
    const children = depth < 2 && r() < 0.3 ? [list(depth + 1)] : [];
    if (kind === "todo") return { type: "todo", checked: r() < 0.5, content: inline(), children };
    return { type: kind, content: inline(), children } as Block;
  };
  const block = (depth: number): Block => {
    switch (pick(["p", "h", "list", "quote", "callout", "code", "eq", "div", "table", "img", "embed", "toggle"] as const)) {
      case "p": return { type: "paragraph", content: inline() };
      case "h": return { type: "heading", level: pick([1, 2, 3] as const), content: inline(true) };
      case "list": return list(0);
      case "quote": return { type: "quote", content: inline() };
      case "callout": return { type: "callout", kind: pick(["NOTE", "TIP", "IMPORTANT", "WARNING", "CAUTION"] as const), content: inline() };
      case "code": return { type: "code", language: pick(["", "ts", "sql"]), text: pick(["a = 1", "```\nnested\n```", "", "line1\n\nline3"]) };
      case "eq": return { type: "equation", tex: pick(["x^2", "\\frac{a}{b}\n+ c"]) };
      case "div": return { type: "divider" };
      case "table": return { type: "table", rows: [[inline(true), inline(true)], [inline(true), inline(true)]] };
      case "img": return { type: "image", url: pick(["a.png", "my file (2).png"]), alt: words(2) };
      case "embed": return { type: "tableEmbed", spec: { file: "sales.csv", table: 0, columns: ["a", "b c"], sort: [{ column: "a", dir: "desc" }], limit: 5 } };
      case "toggle": return { type: "toggle", content: inline(true), children: depth < 2 ? [block(depth + 1), block(depth + 1)] : [] };
    }
  };
  // Lists of one kind next to each other merge on reading, like Markdown; keep a separator between them.
  const blocks: Block[] = [];
  for (let k = 0; k < 6; k++) {
    const b = block(0);
    const prev = blocks[blocks.length - 1];
    if (prev && "children" in prev && "children" in b && prev.type !== "toggle" && b.type !== "toggle") blocks.push({ type: "divider" });
    blocks.push(b);
  }
  return blocks;
}

/** Numbered items: only a run's first keeps `start`, and lists after a list get their run's view. */
export function canonical(blocks: Block[]): Block[] {
  return normalizeBlocks(blocks).map((b) => ("children" in b ? { ...b, children: canonical(b.children) } : b)) as Block[];
}

