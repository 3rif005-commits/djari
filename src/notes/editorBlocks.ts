// Note blocks (blocks.ts) ↔ BlockNote blocks (schema.tsx). With markdown.ts this
// is the whole path: file → note blocks → editor, and back.
import { isList, normalizeInline, text, type Block, type CalloutKind, type Inline, type Mark, type Text } from "./blocks";
import type { BnBlock, BnPartialBlock } from "./schema";

const MARKS: Mark[] = ["bold", "italic", "strike", "code"];

/* eslint-disable @typescript-eslint/no-explicit-any */
type BnInline = any;

function inlineToBn(content: Inline[]): BnInline[] {
  // The editor's code style excludes the others (ProseMirror's code mark): code stays code alone.
  const styled = (t: Text) => ({ type: "text", text: t.text, styles: t.marks?.includes("code") ? { code: true } : Object.fromEntries((t.marks ?? []).map((m) => [m, true])) });
  return content.map((i) =>
    i.type === "text" ? styled(i)
      : i.type === "link" ? { type: "link", href: i.href, content: i.content.map(styled) }
      : { type: "source", props: { label: i.label, ref: i.ref } });
}

function inlineFromBn(content: BnInline[] | undefined): Inline[] {
  const runs = (xs: BnInline[]): Text[] => xs.filter((x) => x?.type === "text").map((x) => text(x.text, MARKS.filter((m) => x.styles?.[m])));
  const out: Inline[] = [];
  for (const x of content ?? []) {
    if (x.type === "text") out.push(...runs([x]));
    else if (x.type === "link") out.push({ type: "link", href: x.href, content: runs(x.content ?? []) });
    else if (x.type === "source") out.push({ type: "source", label: x.props?.label ?? "", ref: x.props?.ref ?? "" });
  }
  return normalizeInline(out);
}

const plainText = (content: BnInline[] | undefined) => (content ?? []).map((x: BnInline) => x.text ?? "").join("");

export function toEditor(blocks: Block[]): BnPartialBlock[] {
  return blocks.map((b): BnPartialBlock => {
    const kids = "children" in b ? { children: toEditor(b.children) } : {};
    switch (b.type) {
      case "paragraph": return { type: "paragraph", content: inlineToBn(b.content) };
      case "heading": return { type: "heading", props: { level: b.level }, content: inlineToBn(b.content) };
      case "bullet": return { type: "bulletListItem", content: inlineToBn(b.content), ...kids };
      case "numbered": return { type: "numberedListItem", props: b.start ? { start: b.start } : {}, content: inlineToBn(b.content), ...kids };
      case "todo": return { type: "checkListItem", props: { checked: b.checked }, content: inlineToBn(b.content), ...kids };
      case "quote": return { type: "quote", content: inlineToBn(b.content) };
      case "callout": return { type: "callout", props: { kind: b.kind }, content: inlineToBn(b.content) };
      case "toggle": return { type: "toggleListItem", content: inlineToBn(b.content), ...kids };
      case "code": return { type: "codeBlock", props: { language: b.language || "text" }, content: b.text ? [{ type: "text", text: b.text, styles: {} }] : [] };
      case "equation": return { type: "equation", props: { tex: b.tex } };
      case "divider": return { type: "divider" };
      case "image": return { type: "image", props: { url: b.url, caption: b.alt } };
      case "tableEmbed": return { type: "tableEmbed", props: { spec: JSON.stringify(b.spec) } };
      case "opaque": return { type: "opaque", props: { markdown: b.markdown } };
      case "table": return {
        type: "table",
        content: { type: "tableContent", headerRows: 1, rows: b.rows.map((r) => ({ cells: r.map((c) => ({ type: "tableCell", content: inlineToBn(c) })) })) },
      } as BnPartialBlock;
    }
  });
}

/** BlockNote blocks → note blocks. Children Markdown can't nest under their parent follow it instead. */
export function fromEditor(blocks: BnBlock[]): Block[] {
  const out: Block[] = [];
  for (const raw of blocks) {
    const b = raw as any;
    const p = b.props ?? {};
    const kids = fromEditor(b.children ?? []);
    let block: Block | null = null;
    switch (b.type) {
      case "paragraph": block = { type: "paragraph", content: inlineFromBn(b.content) }; break;
      case "heading": block = { type: "heading", level: Math.min(3, Math.max(1, p.level ?? 1)) as 1 | 2 | 3, content: inlineFromBn(b.content) }; break;
      case "bulletListItem": block = { type: "bullet", content: inlineFromBn(b.content), children: kids }; break;
      case "numberedListItem": block = { type: "numbered", content: inlineFromBn(b.content), children: kids, ...(p.start && p.start !== 1 ? { start: p.start } : {}) }; break;
      case "checkListItem": block = { type: "todo", checked: !!p.checked, content: inlineFromBn(b.content), children: kids }; break;
      case "toggleListItem": block = { type: "toggle", content: inlineFromBn(b.content), children: kids }; break;
      case "quote": block = { type: "quote", content: inlineFromBn(b.content) }; break;
      case "callout": block = { type: "callout", kind: (p.kind ?? "NOTE") as CalloutKind, content: inlineFromBn(b.content) }; break;
      case "codeBlock": block = { type: "code", language: p.language && p.language !== "text" ? p.language : "", text: plainText(b.content) }; break;
      case "equation": block = { type: "equation", tex: p.tex ?? "" }; break;
      case "divider": block = { type: "divider" }; break;
      case "image": block = { type: "image", url: p.url ?? "", alt: p.caption ?? "" }; break;
      case "opaque": block = { type: "opaque", markdown: p.markdown ?? "" }; break;
      case "tableEmbed": {
        let spec = {};
        try { spec = JSON.parse(p.spec ?? "{}"); } catch { /* an unreadable spec becomes empty */ }
        block = { type: "tableEmbed", spec };
        break;
      }
      case "table": block = { type: "table", rows: (b.content?.rows ?? []).map((r: any) => r.cells.map((c: any) => inlineFromBn(Array.isArray(c) ? c : c.content))) }; break;
      default: block = { type: "paragraph", content: inlineFromBn(b.content) };
    }
    out.push(block);
    // Lists keep list children, toggles keep everything; the rest follows the block.
    if (!isList(block) && block.type !== "toggle") out.push(...kids);
    else if (isList(block)) {
      const loose = kids.filter((k) => !isList(k));
      (block as { children: Block[] }).children = kids.filter(isList);
      out.push(...loose);
    }
  }
  return out;
}
