// D3.2 · Markdown ↔ blocks, with front-matter.
//
// Contract (tested in markdown.test.ts, D3.3):
// - What this file writes, it reads back to the same blocks (property test),
//   and the corpus notes come out byte for byte as they went in.
// - Markdown it doesn't understand is never dropped: it becomes an `opaque`
//   block and is written back exactly as it was.
// - Some things are written in one canonical way, so a file written by another
//   tool may change on its first save without losing content: `*`/`+` bullets
//   become `-`, list numbers are renumbered, a loose list becomes tight, `~~~`
//   fences become backticks, table alignment colons and image titles are not kept,
//   and spaces at the start of a line go (Markdown ignores them anyway).
//
// Syntax (GFM where GFM has it):
//   todo `- [ ]`/`- [x]` · callout `> [!NOTE]` · toggle `<details><summary>`
//   equation `$$` fence · table embed ```table fence · source link `[label](src://…)`
import type { FilterNode, SortKey } from "../../shared/types";
import {
  isList, normalizeInline, text, type Block, type CalloutKind, type EmbedSpec, type Inline, type Link, type Mark,
  type Note, type NoteMeta, type Text,
} from "./blocks";

// ═══ Inline ══════════════════════════════════════════════════════════════════

const PUNCT = /[!-/:-@[-`{-~]/;
const isAlnum = (c: string | undefined) => !!c && /[\p{L}\p{N}]/u.test(c);

/** Where the delimiter that closes `delim` is, from `from`; -1 if none. Skips escapes and code spans. */
function findClose(s: string, from: number, delim: string): number {
  for (let j = from; j < s.length; j++) {
    const c = s[j];
    if (c === "\\") { j++; continue; }
    if (c === "`") {
      let n = 1; while (s[j + n] === "`") n++;
      const end = s.indexOf("`".repeat(n), j + n);
      if (end >= 0) { j = end + n - 1; continue; }
      j += n - 1; continue;
    }
    if (delim === "**") {
      // The closing ** is the last of a run of stars: "***x***" closes at the final two.
      if (s.startsWith("**", j) && s[j + 2] !== "*") return j;
    } else if (delim === "*") {
      if (c === "*" && s[j + 1] === "*") {
        const k = findClose(s, j + 2, "**");
        if (k >= 0) { j = k + 1; continue; }
        j++; continue;
      }
      if (c === "*" && j > from) return j;
    } else if (delim === "_") {
      if (c === "_" && s[j + 1] === "_") { j++; continue; }
      if (c === "_" && j > from && !isAlnum(s[j + 1])) return j;
    } else if (delim === "__") {
      if (s.startsWith("__", j) && s[j + 2] !== "_" && !isAlnum(s[j + 2])) return j;
    } else if (s.startsWith(delim, j) && j > from) return j;
  }
  return -1;
}

/** `[text](url)` starting at `i`: the text, the url and where it ends. */
function readLink(s: string, i: number): { label: string; url: string; end: number } | null {
  let depth = 0, j = i;
  for (; j < s.length; j++) {
    const c = s[j];
    if (c === "\\") { j++; continue; }
    if (c === "[") depth++;
    else if (c === "]" && --depth === 0) break;
  }
  if (j >= s.length || s[j + 1] !== "(") return null;
  const label = s.slice(i + 1, j);
  let k = j + 2, url = "";
  if (s[k] === "<") {
    const e = s.indexOf(">", k);
    if (e < 0) return null;
    url = s.slice(k + 1, e).replace(/%3C/g, "<").replace(/%3E/g, ">");
    k = e + 1;
  } else {
    let par = 0;
    for (; k < s.length; k++) {
      const c = s[k];
      if (c === "\\" && k + 1 < s.length) { url += s[++k]; continue; }
      if (c === "(") par++;
      else if (c === ")") { if (par === 0) break; par--; }
      else if (/\s/.test(c)) break;
      url += c;
    }
  }
  // An optional title: (url "title"). Not kept.
  const t = /^\s+"[^"]*"/.exec(s.slice(k));
  if (t) k += t[0].length;
  if (s[k] !== ")") return null;
  return { label, url, end: k + 1 };
}

function parseRange(s: string, marks: Mark[], links: boolean): Inline[] {
  const out: Inline[] = [];
  let buf = "";
  const flush = () => { if (buf) { out.push(text(buf, marks)); buf = ""; } };
  for (let i = 0; i < s.length;) {
    const c = s[i];
    if (c === "\\" && i + 1 < s.length && PUNCT.test(s[i + 1])) { buf += s[i + 1]; i += 2; continue; }
    if (c === "\\" && s[i + 1] === "\n") { buf += "\n"; i += 2; continue; }
    if (c === "`") {
      let n = 1; while (s[i + n] === "`") n++;
      const end = s.indexOf("`".repeat(n), i + n);
      if (end >= 0 && s[end + n] !== "`") {
        let code = s.slice(i + n, end);
        if (code.length > 1 && code.startsWith(" ") && code.endsWith(" ") && code.trim()) code = code.slice(1, -1);
        flush();
        if (code) out.push(text(code, [...marks, "code"]));
        i = end + n;
        continue;
      }
      buf += "`".repeat(n); i += n; continue;
    }
    if (c === "[" && links) {
      const l = readLink(s, i);
      if (l) {
        flush();
        if (l.url.startsWith("src://")) out.push({ type: "source", label: unescape(l.label), ref: l.url });
        else {
          const content = parseRange(l.label, marks, false).flatMap((x) => (x.type === "text" ? [x] : x.type === "link" ? x.content : [text(x.label, marks)]));
          if (content.length) out.push({ type: "link", href: l.url, content });
        }
        i = l.end;
        continue;
      }
    }
    const tag = c === "<" ? /^<(em|strong|del)>/.exec(s.slice(i)) : null;
    if (tag) {
      const name = tag[1], open = `<${name}>`, close = `</${name}>`;
      let depth = 1, j = i + open.length;
      for (; j < s.length; j++) {
        if (s[j] === "\\") { j++; continue; }
        if (s.startsWith(open, j)) depth++;
        else if (s.startsWith(close, j) && --depth === 0) break;
      }
      if (j < s.length) {
        const mark: Mark = name === "strong" ? "bold" : name === "em" ? "italic" : "strike";
        flush();
        out.push(...parseRange(s.slice(i + open.length, j), marks.includes(mark) ? marks : [...marks, mark], links));
        i = j + close.length;
        continue;
      }
    }
    if (c === "*" || c === "_" || (c === "~" && s[i + 1] === "~")) {
      const delim = c === "~" ? "~~" : (c === "*" || c === "_") && s[i + 1] === c ? c + c : c;
      const leftOk = c !== "_" || !isAlnum(s[i - 1]);
      if (leftOk && s[i + delim.length] !== undefined) {
        const close = findClose(s, i + delim.length, delim);
        if (close >= 0) {
          const inner = s.slice(i + delim.length, close);
          if (inner) {
            const mark: Mark = delim.length === 2 ? (c === "~" ? "strike" : "bold") : "italic";
            flush();
            out.push(...parseRange(inner, marks.includes(mark) ? marks : [...marks, mark], links));
            i = close + delim.length;
            continue;
          }
        }
      }
      buf += delim; i += delim.length; continue;
    }
    buf += c; i++;
  }
  flush();
  return out;
}

const unescape = (s: string) => s.replace(/\\([!-/:-@[-`{-~])/g, "$1");

export function parseInline(s: string): Inline[] {
  return normalizeInline(parseRange(s, [], true));
}

/** Where inline text is written: a paragraph (newlines kept), a heading (one line), a table cell (one line, `|` escaped), a toggle's summary. */
type Ctx = "text" | "line" | "cell" | "summary";

function escapeText(t: string, ctx: Ctx, inLink = false): string {
  let o = "";
  for (let k = 0; k < t.length; k++) {
    const c = t[k];
    if (c === "\\" || c === "*" || c === "`") o += "\\" + c;
    // A bracket matters only where it could make a link.
    else if (c === "[") o += inLink || t.indexOf("](", k) >= 0 ? "\\[" : "[";
    else if (c === "]") o += inLink || t[k + 1] === "(" ? "\\]" : "]";
    else if (c === "~") o += t[k + 1] === "~" || t[k - 1] === "~" || k === 0 || k === t.length - 1 ? "\\~" : "~";
    else if (c === "_") o += isAlnum(t[k - 1]) && isAlnum(t[k + 1]) ? "_" : "\\_";
    else if (c === "|" && ctx === "cell") o += "\\|";
    else if (c === "<" && (ctx === "summary" || /^<\/?(em|strong|del)>/.test(t.slice(k)))) o += "\\<";
    else if (c === "\n" && ctx !== "text") o += " ";
    else o += c;
  }
  return o;
}

function codeSpan(code: string): string {
  const runs = code.match(/`+/g) ?? [];
  const n = Math.max(0, ...runs.map((r) => r.length)) + 1;
  const fence = "`".repeat(n);
  const pad = code.startsWith("`") || code.endsWith("`") || (code.startsWith(" ") && code.endsWith(" ") && code.trim()) ? " " : "";
  return fence + pad + code + pad + fence;
}

type Tok = { t: "open" | "close"; mark: Mark } | { t: "text"; s: string };
const DELIM: Record<Mark, string> = { strike: "~~", bold: "**", italic: "_", code: "`" };

/**
 * Text runs as Markdown. Marks open and close as a stack, so a mark shared by
 * neighbouring runs is written once: "**bold and _italic_ inside**".
 */
function runsToMd(runs: Text[], ctx: Ctx, before: string | undefined, after: string | undefined, inLink = false): string {
  const toks: Tok[] = [];
  const stack: Mark[] = [];
  for (const r of runs) {
    const want: Mark[] = (r.marks ?? []).filter((m) => m !== "code");
    // Close down to the first open mark this run doesn't have.
    const keep = stack.findIndex((m) => !want.includes(m));
    if (keep >= 0) for (const m of stack.splice(keep).reverse()) toks.push({ t: "close", mark: m });
    for (const m of ["strike", "bold", "italic"] as Mark[]) if (want.includes(m) && !stack.includes(m)) { stack.push(m); toks.push({ t: "open", mark: m }); }
    // In a table cell every `|` is escaped, code included (GFM unescapes them before reading the cell).
    const body = r.marks?.includes("code")
      ? (ctx === "cell" ? codeSpan(r.text.replace(/\n/g, " ")).replace(/\|/g, "\\|") : codeSpan(ctx === "text" ? r.text : r.text.replace(/\n/g, " ")))
      : escapeText(r.text, ctx, inLink);
    toks.push({ t: "text", s: body });
  }
  for (const m of stack.reverse()) toks.push({ t: "close", mark: m });

  // Pick each emphasis delimiter: italic `_` or `*`, bold `**` or `__`. Two rules make the
  // result read back the same: a `_` delimiter has no letter or digit on its outer side, and
  // no two delimiters of the same character touch ("***" or "___" read two ways). The first
  // choice that works wins, preferring `_x_` and `**x**`.
  const pairs: { open: number; close: number; mark: Mark }[] = [];
  toks.forEach((x, k) => {
    if (x.t !== "open" || (x.mark !== "italic" && x.mark !== "bold")) return;
    for (let j = k + 1; j < toks.length; j++) {
      const y = toks[j];
      if (y.t === "close" && y.mark === x.mark) { pairs.push({ open: k, close: j, mark: x.mark }); break; }
    }
  });
  const textBefore = (k: number) => { for (let j = k - 1; j >= 0; j--) { const x = toks[j]; if (x.t === "text") { if (x.s) return x.s[x.s.length - 1]; } else return undefined; } return before; };
  const textAfter = (k: number) => { for (let j = k + 1; j < toks.length; j++) { const x = toks[j]; if (x.t === "text") { if (x.s) return x.s[0]; } else return undefined; } return after; };
  const glyphs = new Map<number, string>();
  const n = Math.min(pairs.length, 12);
  let found = pairs.length === 0;
  for (let mask = 0; !found && mask < 1 << n; mask++) {
    glyphs.clear();
    pairs.forEach((p, i) => {
      const alt = i < n && (mask >> i) & 1;
      const g = p.mark === "italic" ? (alt ? "*" : "_") : alt ? "__" : "**";
      glyphs.set(p.open, g); glyphs.set(p.close, g);
    });
    const ok = pairs.every((p) => !glyphs.get(p.open)!.startsWith("_") || (!isAlnum(textBefore(p.open)) && !isAlnum(textAfter(p.close))))
      && toks.every((x, k) => {
        const y = toks[k + 1];
        if (x.t === "text" || !y || y.t === "text") return true;
        const a = glyphs.get(k) ?? DELIM[x.mark], b = glyphs.get(k + 1) ?? DELIM[y.mark];
        return a[0] !== b[0];
      });
    if (ok) { found = true; break; }
  }
  // Emphasis that changes inside a word can't always be written with delimiters: then
  // these marks are written as HTML tags, which read back the same (CommonMark renders them).
  if (!found) {
    const TAG: Record<string, string> = { bold: "strong", italic: "em", strike: "del" };
    toks.forEach((x, k) => { if (x.t !== "text") glyphs.set(k, x.t === "open" ? `<${TAG[x.mark]}>` : `</${TAG[x.mark]}>`); });
  }
  return toks.map((x, k) => (x.t === "text" ? x.s : glyphs.get(k) ?? DELIM[x.mark])).join("");
}

const urlToMd = (u: string) => (/[\s()<>]/.test(u) ? `<${u.replace(/</g, "%3C").replace(/>/g, "%3E")}>` : u);

export function serializeInline(content: Inline[], ctx: Ctx = "text"): string {
  const items = normalizeInline(content);
  let out = "";
  for (let k = 0; k < items.length;) {
    const i = items[k];
    if (i.type === "text") {
      // A stretch of text runs is written together so each knows its neighbours.
      const runs: Text[] = [];
      while (k < items.length && items[k].type === "text") runs.push(items[k++] as Text);
      const next = items[k];
      out += runsToMd(runs, ctx, out[out.length - 1], next ? "[" : undefined);
      continue;
    }
    if (i.type === "link") out += `[${runsToMd((i as Link).content, ctx, "[", "]", true)}](${urlToMd(i.href)})`;
    else out += `[${escapeText(i.label, ctx === "text" ? "line" : ctx, true)}](${urlToMd(i.ref)})`;
    k++;
  }
  return out;
}

// ═══ Blocks ══════════════════════════════════════════════════════════════════

const FENCE = /^ {0,3}(`{3,}|~{3,})\s*([^\s`]*)[^`]*$/;
const HEADING = /^ {0,3}(#{1,6})(?:[ \t]+(.*?))?(?:[ \t]+#+)?[ \t]*$/;
const DIVIDER = /^ {0,3}([-*_])(?:[ \t]*\1){2,}[ \t]*$/;
const LIST = /^([ \t]*)([-+*]|\d{1,9}[.)])(?:[ \t]+(.*)|[ \t]*)$/;
const TABLE_SEP = /^\s*\|?\s*:?-+:?\s*(\|\s*:?-+:?\s*)*\|?\s*$/;
const IMAGE = /^ {0,3}!\[((?:\\.|[^\]\\])*)\]\((<[^>]*>|[^)\s]+)(?:\s+"[^"]*")?\)\s*$/;
const HTML = /^ {0,3}<\/?[A-Za-z!][^>]*>?/;
/** A link reference or footnote definition: `[id]: …`, `[^1]: …`. */
const REFDEF = /^ {0,3}\[[^\]]+\]:/;
const CALLOUT = /^\[!(NOTE|TIP|IMPORTANT|WARNING|CAUTION)\]\s*$/i;

const indentOf = (l: string) => /^[ \t]*/.exec(l)![0].replace(/\t/g, "    ").length;
const blank = (l: string | undefined) => l === undefined || l.trim() === "";

/** Does this line start a block (and so end a paragraph)? */
function startsBlock(l: string): boolean {
  return FENCE.test(l) || HEADING.test(l) || DIVIDER.test(l) || LIST.test(l) || /^ {0,3}>/.test(l) || /^ {0,3}\$\$/.test(l)
    || /^ {0,3}\|/.test(l) || HTML.test(l) || IMAGE.test(l);
}

/** Lines of text: leading spaces go. (A trailing backslash, a hard break, is read by the inline reader.) */
function joinText(lines: string[]): string {
  return lines.map((l) => l.replace(/^[ \t]+/, "")).join("\n");
}

function parseEmbed(lines: string[]): EmbedSpec {
  const spec: EmbedSpec = {};
  const extra: string[] = [];
  for (const line of lines) {
    const m = /^(\w+):[ \t]?(.*)$/.exec(line);
    const v = m?.[2].trim() ?? "";
    try {
      switch (m?.[1]) {
        case "file": spec.file = v; continue;
        case "result": spec.result = v; continue;
        case "title": spec.title = v; continue;
        case "table": if (/^\d+$/.test(v)) { spec.table = Number(v); continue; } break;
        case "limit": if (/^\d+$/.test(v)) { spec.limit = Number(v); continue; } break;
        case "columns": spec.columns = v.startsWith("[") ? JSON.parse(v) : v.split(",").map((x) => x.trim()).filter(Boolean); continue;
        case "filter": spec.filter = JSON.parse(v) as FilterNode; continue;
        case "sort":
          spec.sort = v.startsWith("[") ? JSON.parse(v) : v.split(",").map((x) => x.trim()).filter(Boolean).map((x): SortKey => {
            const mm = /^(.*?)\s+(asc|desc)$/i.exec(x);
            return mm ? { column: mm[1], dir: mm[2].toLowerCase() as "asc" | "desc" } : { column: x, dir: "asc" };
          });
          continue;
      }
    } catch { /* kept as an extra line below */ }
    if (line.trim()) extra.push(line);
  }
  if (extra.length) spec.extra = extra;
  return spec;
}

function embedToMd(s: EmbedSpec): string[] {
  const plainList = (xs: string[]) => xs.every((x) => x && !/[,[\]]/.test(x) && x === x.trim());
  const lines: string[] = [];
  if (s.file !== undefined) lines.push(`file: ${s.file}`);
  if (s.table !== undefined) lines.push(`table: ${s.table}`);
  if (s.result !== undefined) lines.push(`result: ${s.result}`);
  if (s.title !== undefined) lines.push(`title: ${s.title}`);
  if (s.columns) lines.push(`columns: ${plainList(s.columns) ? s.columns.join(", ") : JSON.stringify(s.columns)}`);
  if (s.filter) lines.push(`filter: ${JSON.stringify(s.filter)}`);
  if (s.sort) {
    const simple = s.sort.every((k) => plainList([k.column]) && !/\s(asc|desc)$/i.test(k.column));
    lines.push(`sort: ${simple ? s.sort.map((k) => `${k.column} ${k.dir}`).join(", ") : JSON.stringify(s.sort)}`);
  }
  if (s.limit !== undefined) lines.push(`limit: ${s.limit}`);
  return [...lines, ...(s.extra ?? [])];
}

function splitRow(l: string): string[] {
  let t = l.trim();
  if (t.startsWith("|")) t = t.slice(1);
  if (t.endsWith("|") && !t.endsWith("\\|")) t = t.slice(0, -1);
  const cells: string[] = [];
  let cur = "";
  for (let i = 0; i < t.length; i++) {
    // GFM: `\|` is a pipe in the cell (code included); `\\` stays for the inline reader.
    if (t[i] === "\\" && t[i + 1] === "|") { cur += "|"; i++; continue; }
    if (t[i] === "\\" && t[i + 1] === "\\") { cur += "\\\\"; i++; continue; }
    if (t[i] === "|") { cells.push(cur); cur = ""; continue; }
    cur += t[i];
  }
  cells.push(cur);
  return cells.map((c) => c.trim());
}

function parseList(lines: string[], i: number, indent: number): [Block[], number] {
  const items: Block[] = [];
  let first = true, prevType: string | null = null;
  while (i < lines.length) {
    const m = LIST.exec(lines[i]);
    if (!m || indentOf(m[1]) !== indent) break;
    const marker = m[2];
    const textLines = [m[3] ?? ""];
    i++;
    while (i < lines.length && !blank(lines[i]) && !LIST.test(lines[i]) && indentOf(lines[i]) > indent) textLines.push(lines[i++]);
    let children: Block[] = [];
    const c = i < lines.length ? LIST.exec(lines[i]) : null;
    if (c && indentOf(c[1]) > indent) [children, i] = parseList(lines, i, indentOf(c[1]));
    const body = joinText(textLines);
    const numbered = /^\d/.test(marker);
    const todo = !numbered ? /^\[([ xX])\](?:[ \t]+([\s\S]*))?$/.exec(body) : null;
    if (todo) items.push({ type: "todo", checked: todo[1] !== " ", content: parseInline(todo[2] ?? ""), children });
    else if (numbered) {
      const n = parseInt(marker, 10);
      const item: Block = { type: "numbered", content: parseInline(body), children };
      if ((first || prevType !== "numbered") && n !== 1) item.start = n;
      items.push(item);
    } else items.push({ type: "bullet", content: parseInline(body), children });
    prevType = items[items.length - 1].type;
    first = false;
  }
  return [items, i];
}

/** Read blocks from lines. */
function parseLines(lines: string[]): Block[] {
  const out: Block[] = [];
  let i = 0;
  const opaqueUntilBlank = () => {
    const start = i;
    while (i < lines.length && !blank(lines[i])) i++;
    out.push({ type: "opaque", markdown: lines.slice(start, i).join("\n") });
  };
  while (i < lines.length) {
    const l = lines[i];
    if (blank(l)) { i++; continue; }

    let m = FENCE.exec(l);
    if (m) {
      const [fence, info] = [m[1], m[2]];
      let j = i + 1;
      while (j < lines.length && !(lines[j].trim().startsWith(fence[0].repeat(fence.length)) && /^ {0,3}(`+|~+)\s*$/.test(lines[j]) && lines[j].trim()[0] === fence[0])) j++;
      if (j >= lines.length) { opaqueUntilBlank(); continue; }
      const body = lines.slice(i + 1, j);
      out.push(info === "table" ? { type: "tableEmbed", spec: parseEmbed(body) } : { type: "code", language: info, text: body.join("\n") });
      i = j + 1;
      continue;
    }

    if (/^ {0,3}\$\$/.test(l)) {
      const one = /^ {0,3}\$\$(.+)\$\$\s*$/.exec(l);
      if (one) { out.push({ type: "equation", tex: one[1].trim() }); i++; continue; }
      if (/^ {0,3}\$\$\s*$/.test(l)) {
        let j = i + 1;
        while (j < lines.length && !/^ {0,3}\$\$\s*$/.test(lines[j])) j++;
        if (j < lines.length) { out.push({ type: "equation", tex: lines.slice(i + 1, j).join("\n") }); i = j + 1; continue; }
      }
      opaqueUntilBlank();
      continue;
    }

    m = HEADING.exec(l);
    if (m) {
      const level = m[1].length;
      if (level <= 3) out.push({ type: "heading", level: level as 1 | 2 | 3, content: parseInline(m[2] ?? "") });
      else out.push({ type: "opaque", markdown: l });
      i++;
      continue;
    }

    if (DIVIDER.test(l)) { out.push({ type: "divider" }); i++; continue; }

    if (/^ {0,3}<details>\s*$/i.test(l)) {
      const s = /^ {0,3}<summary>(.*)<\/summary>\s*$/i.exec(lines[i + 1] ?? "");
      let j = i + 2, depth = 1;
      for (; s && j < lines.length; j++) {
        if (/^ {0,3}<details>\s*$/i.test(lines[j])) depth++;
        else if (/^ {0,3}<\/details>\s*$/i.test(lines[j]) && --depth === 0) break;
      }
      if (s && j < lines.length) {
        out.push({ type: "toggle", content: parseInline(s[1]), children: parseLines(lines.slice(i + 2, j)) });
        i = j + 1;
        continue;
      }
    }
    if (HTML.test(l) || REFDEF.test(l)) { opaqueUntilBlank(); continue; }

    if (/^ {0,3}>/.test(l)) {
      const start = i;
      const inner: string[] = [];
      while (i < lines.length && /^ {0,3}>/.test(lines[i])) inner.push(lines[i++].replace(/^ {0,3}> ?/, ""));
      const kind = CALLOUT.exec(inner[0] ?? "");
      const body = kind ? inner.slice(1) : inner;
      const parsed = parseLines(body);
      if (parsed.length <= 1 && (parsed.length === 0 || parsed[0].type === "paragraph") && !body.some(blank)) {
        const content = parsed.length ? (parsed[0] as { content: Inline[] }).content : [];
        out.push(kind ? { type: "callout", kind: kind[1].toUpperCase() as CalloutKind, content } : { type: "quote", content });
      } else out.push({ type: "opaque", markdown: lines.slice(start, i).join("\n") });
      continue;
    }

    if (/^ {0,3}\|/.test(l) && TABLE_SEP.test(lines[i + 1] ?? "") && (lines[i + 1] ?? "").includes("-")) {
      const head = splitRow(l);
      const rows = [head];
      i += 2;
      while (i < lines.length && /^ {0,3}\|/.test(lines[i])) rows.push(splitRow(lines[i++]));
      const width = head.length;
      out.push({ type: "table", rows: rows.map((r) => Array.from({ length: width }, (_, k) => parseInline(r[k] ?? ""))) });
      continue;
    }

    m = IMAGE.exec(l);
    if (m) {
      const url = m[2].startsWith("<") ? m[2].slice(1, -1).replace(/%3C/g, "<").replace(/%3E/g, ">") : m[2];
      out.push({ type: "image", url, alt: unescape(m[1]) });
      i++;
      continue;
    }

    const lm = LIST.exec(l);
    if (lm) {
      const [items, next] = parseList(lines, i, indentOf(lm[1]));
      out.push(...items);
      i = next;
      continue;
    }

    const start = i;
    while (i < lines.length && !blank(lines[i]) && (i === start || !startsBlock(lines[i]))) i++;
    out.push({ type: "paragraph", content: parseInline(joinText(lines.slice(start, i))) });
  }
  return out;
}

export function parseBlocks(md: string): Block[] {
  return parseLines(md.replace(/\r\n?/g, "\n").split("\n"));
}

/** A line of text that would read as the start of a block gets a backslash. */
function escapeLineStart(l: string): string {
  if (/^#{1,6}(\s|$)/.test(l) || /^[>|<+]/.test(l) || /^-(\s|$)/.test(l) || /^\$\$/.test(l)) return "\\" + l;
  if (/^([-_*])(\s*\1){2,}\s*$/.test(l)) return "\\" + l;
  const n = /^(\d{1,9})([.)])(\s|$)/.exec(l);
  if (n) return n[1] + "\\" + l.slice(n[1].length);
  if (/^!\[/.test(l) || /^\[[^\]]*\]:/.test(l)) return "\\" + l;
  return l;
}

const textLines = (content: Inline[]) => serializeInline(content).split("\n").map(escapeLineStart);

function fenceFor(body: string): string {
  const runs = body.match(/^`{3,}/gm) ?? [];
  return "`".repeat(Math.max(3, ...runs.map((r) => r.length + 1)));
}

/** One block as lines. Lists include their children, indented. */
function blockLines(b: Block, number: number): string[] {
  switch (b.type) {
    case "paragraph": return textLines(b.content);
    case "heading": {
      // A trailing `#` would read as the optional closing sequence: escape it.
      const t = serializeInline(b.content, "line").replace(/(^|\s)(#+)$/, (_, sp, h) => `${sp}\\${h}`);
      return [`${"#".repeat(b.level)} ${t}`.trimEnd()];
    }
    case "quote": {
      const ls = textLines(b.content);
      return ls.map((l) => (l ? `> ${l}` : ">"));
    }
    case "callout": return [`> [!${b.kind}]`, ...textLines(b.content).map((l) => (l ? `> ${l}` : ">"))];
    case "code": {
      const f = fenceFor(b.text);
      return [f + b.language, ...(b.text ? b.text.split("\n") : []), f];
    }
    case "equation": return ["$$", ...b.tex.split("\n"), "$$"];
    case "divider": return ["---"];
    case "image": return [`![${escapeText(b.alt, "line", true)}](${urlToMd(b.url)})`];
    case "tableEmbed": return ["```table", ...embedToMd(b.spec), "```"];
    case "opaque": return b.markdown.split("\n");
    case "table": {
      const width = Math.max(1, ...b.rows.map((r) => r.length));
      const row = (r: Inline[][]) => `| ${Array.from({ length: width }, (_, k) => serializeInline(r[k] ?? [], "cell")).join(" | ")} |`;
      const [head, ...rest] = b.rows.length ? b.rows : [[]];
      return [row(head), `| ${Array(width).fill("---").join(" | ")} |`, ...rest.map(row)];
    }
    case "toggle": {
      const inner = blocksToLines(b.children);
      return ["<details>", `<summary>${serializeInline(b.content, "summary")}</summary>`, "", ...inner, ...(inner.length ? [""] : []), "</details>"];
    }
    case "bullet": case "numbered": case "todo": {
      const marker = b.type === "bullet" ? "- " : b.type === "todo" ? `- [${b.checked ? "x" : " "}] ` : `${number}. `;
      const width = b.type === "numbered" ? marker.length : 2;
      let [firstLine, ...more] = serializeInline(b.content).split("\n");
      // A bullet that starts with "[ ]" or "[x]" would read back as a task.
      if (b.type === "bullet" && /^\[[ xX]\](\s|$)/.test(firstLine)) firstLine = "\\" + firstLine;
      // "- - -" would read as a divider.
      if (DIVIDER.test(marker + firstLine)) firstLine = "\\" + firstLine;
      const head = (marker + firstLine).trimEnd();
      const cont = more.map((l) => " ".repeat(width) + escapeLineStart(l));
      const kids = listLines(b.children.filter(isList), width);
      return [head, ...cont, ...kids];
    }
  }
}

function listLines(items: Block[], indent: number): string[] {
  return blocksToLines(items).map((l) => (l ? " ".repeat(indent) + l : l));
}

/** Children that Markdown can't nest under their parent follow it instead. */
function lift(blocks: Block[]): Block[] {
  const out: Block[] = [];
  for (const b of blocks) {
    if (isList(b)) {
      const nested = b.children.filter(isList), loose = b.children.filter((c) => !isList(c));
      out.push({ ...b, children: lift(nested) } as Block, ...lift(loose));
    } else if (b.type === "toggle") out.push({ ...b, children: lift(b.children) });
    else out.push(b);
  }
  return out;
}

function blocksToLines(blocks: Block[]): string[] {
  const lines: string[] = [];
  let prev: Block | null = null, n = 1;
  for (const b of lift(blocks)) {
    if (b.type === "paragraph" && !serializeInline(b.content).trim()) continue; // an empty paragraph is spacing in the editor
    if (b.type === "numbered") n = prev?.type === "numbered" && !b.start ? n + 1 : b.start ?? 1;
    // Items of one list touch; a different kind of list (or a numbered list restarting) is a new list.
    const sameList = prev && isList(prev) && isList(b) && (prev.type === "numbered") === (b.type === "numbered") && !(b.type === "numbered" && b.start);
    if (prev) lines.push(...(sameList ? [] : [""]));
    lines.push(...blockLines(b, n));
    prev = b;
  }
  return lines;
}

export function serializeBlocks(blocks: Block[]): string {
  const lines = blocksToLines(blocks);
  return lines.length ? lines.join("\n") + "\n" : "";
}

// ═══ Front-matter ════════════════════════════════════════════════════════════

const yamlValue = (v: string) => (/^[\p{L}\p{N}](?:[^:#"'{}[\],&*!|>%@`\n]|:(?! |$))*$/u.test(v) && v === v.trim() && !/^(true|false|null|yes|no|~|\d[\d.:-]*)$/i.test(v) ? v : JSON.stringify(v));
function readYamlValue(v: string): string {
  const t = v.trim();
  if (t.startsWith('"')) { try { return JSON.parse(t); } catch { return t; } }
  if (t.startsWith("'") && t.endsWith("'")) return t.slice(1, -1).replace(/''/g, "'");
  return t;
}
function readYamlList(v: string): string[] | null {
  const t = v.trim();
  if (!t) return [];
  if (!t.startsWith("[") || !t.endsWith("]")) return null;
  return t.slice(1, -1).split(",").map((x) => readYamlValue(x)).filter(Boolean);
}

export function parseNote(md: string): Note {
  const src = md.replace(/\r\n?/g, "\n");
  const meta: NoteMeta = { id: "", title: "", sources: [], extra: [] };
  let body = src;
  const fm = /^---\n([\s\S]*?)\n---[ \t]*(?:\n|$)/.exec(src);
  if (fm) {
    body = src.slice(fm[0].length);
    for (const line of fm[1].split("\n")) {
      const m = /^([A-Za-z_][\w-]*):(?:[ \t]+(.*)|[ \t]*)$/.exec(line);
      const key = m?.[1], value = m?.[2] ?? "";
      if (key === "id" && !meta.id) meta.id = readYamlValue(value);
      else if (key === "title" && !meta.title) meta.title = readYamlValue(value);
      else if (key === "created" && !meta.created) meta.created = readYamlValue(value);
      else if (key === "sources" && readYamlList(value) !== null) meta.sources = readYamlList(value)!;
      else if (line.trim()) meta.extra.push(line);
    }
  }
  return { meta, blocks: parseBlocks(body) };
}

export function serializeMeta(meta: NoteMeta): string {
  const lines = ["---"];
  if (meta.id) lines.push(`id: ${yamlValue(meta.id)}`);
  lines.push(`title: ${meta.title ? yamlValue(meta.title) : '""'}`);
  if (meta.created) lines.push(`created: ${yamlValue(meta.created)}`);
  if (meta.sources.length) lines.push(`sources: [${meta.sources.map(yamlValue).join(", ")}]`);
  lines.push(...meta.extra, "---");
  return lines.join("\n") + "\n";
}

export function serializeNote(note: Note): string {
  const body = serializeBlocks(note.blocks);
  return serializeMeta(note.meta) + (body ? "\n" + body : "");
}
