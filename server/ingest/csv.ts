// D2.4 · CSV/TSV reader: detect the encoding, the delimiter and the header row,
// then stream the records (quoted fields may hold delimiters, quotes and newlines).
import { createReadStream } from "node:fs";
import { open } from "node:fs/promises";
import { ColumnInfer, type Cell } from "./infer";
import { MAX_CELL_CHARS } from "../../shared/types";
import { count, ReadError } from "./errors";

export type Encoding = "utf-8" | "utf-16le" | "utf-16be" | "windows-1252";

/** D2.4 · A byte-order mark decides; otherwise valid UTF-8 is UTF-8, and anything else is Windows-1252. */
export function detectEncoding(head: Uint8Array, cut = false): { encoding: Encoding; bom: number } {
  if (head[0] === 0xef && head[1] === 0xbb && head[2] === 0xbf) return { encoding: "utf-8", bom: 3 };
  if (head[0] === 0xff && head[1] === 0xfe) return { encoding: "utf-16le", bom: 2 };
  if (head[0] === 0xfe && head[1] === 0xff) return { encoding: "utf-16be", bom: 2 };
  // When the sample stops mid-file, a multi-byte character may be split at its end: drop it.
  let end = head.length;
  for (let i = 1; cut && i <= 3 && end - i >= 0; i++) {
    const b = head[end - i];
    if ((b & 0xc0) === 0xc0) { end -= i; break; } // a lead byte
    if ((b & 0x80) === 0) break;
  }
  try {
    new TextDecoder("utf-8", { fatal: true }).decode(head.subarray(0, end));
    return { encoding: "utf-8", bom: 0 };
  } catch {
    return { encoding: "windows-1252", bom: 0 };
  }
}

/** Streaming RFC 4180 parser: push text, get whole records back. */
export class CsvParser {
  private field = "";
  private record: string[] = [];
  private quoted = false;
  /** Just saw a quote inside a quoted field: either the end or the first of "". */
  private quoteSeen = false;
  private lastCR = false;
  private fieldStarted = false;

  constructor(private readonly delim: string) {}

  push(text: string, out: string[][]): void {
    this.pushText(text, out);
    // D6.4 · A field still open after a whole chunk: an unclosed quote swallows the rest of the file.
    if (this.field.length > MAX_CELL_CHARS) throw this.tooLong();
  }

  private tooLong() {
    return new ReadError(`A cell is longer than ${count(MAX_CELL_CHARS)} characters${this.quoted ? ": a quote is probably never closed" : ""}. Check the file in a text editor, or save it again from a spreadsheet app.`);
  }

  private pushText(text: string, out: string[][]): void {
    const d = this.delim;
    for (let i = 0; i < text.length; i++) {
      const c = text[i];
      if (this.lastCR) { this.lastCR = false; if (c === "\n") continue; }
      if (this.quoted) {
        if (this.quoteSeen) {
          this.quoteSeen = false;
          if (c === '"') { this.field += '"'; continue; }
          this.quoted = false; // the closing quote; fall through to handle c
        } else if (c === '"') { this.quoteSeen = true; continue; }
        else { this.field += c; continue; }
      }
      if (c === '"' && !this.fieldStarted) { this.quoted = true; this.fieldStarted = true; continue; }
      if (c === d) { this.endField(); continue; }
      if (c === "\n" || c === "\r") { this.endRecord(out); this.lastCR = c === "\r"; continue; }
      this.field += c;
      this.fieldStarted = true;
    }
  }

  end(out: string[][]): void {
    if (this.quoteSeen) { this.quoteSeen = false; this.quoted = false; }
    if (this.fieldStarted || this.record.length) this.endRecord(out);
  }

  private endField() {
    if (this.field.length > MAX_CELL_CHARS) throw this.tooLong();
    this.record.push(this.field);
    this.field = "";
    this.fieldStarted = false;
  }

  private endRecord(out: string[][]) {
    this.endField();
    // A blank line is not a record.
    if (!(this.record.length === 1 && this.record[0] === "")) out.push(this.record);
    this.record = [];
  }
}

const CANDIDATES = [",", ";", "\t", "|"];

/**
 * D2.4 · The delimiter that splits the sample into the most consistent number
 * of fields (more than one). Ties go to the order above; a .tsv prefers a tab.
 */
export function detectDelimiter(sample: string, preferTab = false): string {
  let best = preferTab ? "\t" : ",", bestScore = -1;
  const order = preferTab ? ["\t", ...CANDIDATES.filter((c) => c !== "\t")] : CANDIDATES;
  for (const d of order) {
    const out: string[][] = [];
    const p = new CsvParser(d);
    p.push(sample, out);
    const recs = out.slice(0, 50);
    if (recs.length === 0) continue;
    const counts = new Map<number, number>();
    for (const r of recs) counts.set(r.length, (counts.get(r.length) ?? 0) + 1);
    const [width, n] = [...counts.entries()].sort((a, b) => b[1] - a[1] || b[0] - a[0])[0];
    if (width < 2) continue;
    // Share of records with the usual width, then more fields wins.
    const score = n / recs.length + width / 1000;
    if (score > bestScore) { best = d; bestScore = score; }
  }
  return best;
}

/**
 * D2.4 · Is the first record a header? Yes when its cells are filled and unique
 * (a workbook may repeat a name across a merged cell: `allowDuplicates`),
 * and either some column has a different type below it ("Price" over numbers),
 * or every column is text.
 */
export function detectHeader(records: string[][], allowDuplicates = false): boolean {
  if (records.length < 2) return records.length === 1;
  const first = records[0];
  const filled = first.filter((c) => c.trim() !== "");
  if (filled.length < first.length) return false;
  if (!allowDuplicates && new Set(first.map((c) => c.trim().toLowerCase())).size !== first.length) return false;
  const width = Math.max(...records.map((r) => r.length));
  let allText = true;
  for (let c = 0; c < width; c++) {
    const below = new ColumnInfer(), all = new ColumnInfer();
    for (let r = 1; r < records.length; r++) { const cell: Cell = { raw: records[r][c] ?? "" }; below.add(cell); all.add(cell); }
    all.add({ raw: first[c] ?? "" });
    const tb = below.result().type, ta = all.result().type;
    if (tb !== "text") allText = false;
    if (tb !== ta) return true;
  }
  return allText;
}

/** Header cells made usable as column names: filled, unique, and one per column. */
export function columnNames(header: string[] | null, width: number): string[] {
  const used = new Map<string, number>();
  const names: string[] = [];
  for (let i = 0; i < width; i++) {
    let base = (header?.[i] ?? "").replace(/\s+/g, " ").trim() || `column_${i + 1}`;
    if (base.startsWith("_")) base = base.replace(/^_+/, "") || `column_${i + 1}`; // "_row" is ours
    const key = base.toLowerCase();
    const n = used.get(key) ?? 0;
    used.set(key, n + 1);
    names.push(n ? `${base}_${n + 1}` : base);
  }
  return names;
}

export interface CsvInfo {
  encoding: Encoding;
  bom: number;
  delimiter: string;
  hasHeader: boolean;
}

const SAMPLE = 256 * 1024;

/** Look at the start of the file and decide how to read it. */
export async function sniffCsv(path: string, preferTab: boolean): Promise<CsvInfo> {
  const fh = await open(path, "r");
  try {
    const buf = Buffer.alloc(SAMPLE);
    const { bytesRead } = await fh.read(buf, 0, SAMPLE, 0);
    const head = buf.subarray(0, bytesRead);
    const { encoding, bom } = detectEncoding(head, bytesRead === SAMPLE);
    let text = new TextDecoder(encoding).decode(head.subarray(bom));
    // Drop the last, maybe cut, line.
    const cut = Math.max(text.lastIndexOf("\n"), 0);
    if (bytesRead === SAMPLE && cut > 0) text = text.slice(0, cut);
    const delimiter = detectDelimiter(text, preferTab);
    const out: string[][] = [];
    const p = new CsvParser(delimiter);
    p.push(text, out);
    if (bytesRead < SAMPLE) p.end(out);
    return { encoding, bom, delimiter, hasHeader: detectHeader(out.slice(0, 1000)) };
  } finally {
    await fh.close();
  }
}

/** Stream every record of the file, in batches. `onProgress` gets bytes read. */
export async function* readCsv(path: string, info: CsvInfo, onProgress?: (bytes: number) => void): AsyncGenerator<string[][]> {
  const decoder = new TextDecoder(info.encoding);
  const parser = new CsvParser(info.delimiter);
  let bytes = 0;
  let skip = info.bom;
  for await (const chunk of createReadStream(path, { highWaterMark: 1 << 20 })) {
    let b = chunk as Buffer;
    bytes += b.length;
    if (skip) { const n = Math.min(skip, b.length); b = b.subarray(n); skip -= n; }
    const out: string[][] = [];
    parser.push(decoder.decode(b, { stream: true }), out);
    onProgress?.(bytes);
    if (out.length) yield out;
  }
  const out: string[][] = [];
  parser.push(decoder.decode(), out);
  parser.end(out);
  if (out.length) yield out;
}
