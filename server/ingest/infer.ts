// D2.6 · Type inference per column, keeping the original string beside the
// parsed value.
//
// A column's type is the narrowest one every non-empty value fits. A single value
// that fits none of them makes the column text: nothing is dropped or guessed.
// Each value narrows the possible formats too: "1.234,5" rules out a dot
// decimal, and "25/03/2024" rules out month-first dates.
//
// Rules worth knowing:
// - Empty, "NA", "N/A", "null", "-", "#N/A" are empty cells; they don't count.
// - An integer with a leading zero ("00123", a zip or an id) makes the column text.
// - "12%" is 0.12; "(45)" is -45; currency signs and spaces between digit groups are ignored.
// - When dots and commas are both possible ("1,234"), the file's hint decides:
//   a ";"-separated CSV means a comma decimal, otherwise a dot.
// - When day-first and month-first dates are both possible ("03/04/2024"), the
//   same hint decides: comma decimal means day-first, otherwise month-first.
import type { ColumnType } from "../../shared/types";

/** A cell as a reader gives it: the text as shown, and a typed value when the file had one (XLSX). */
export interface Cell {
  raw: string;
  v?: number | boolean | Date | string | null;
}

/** The parsed value stored next to the original string. */
export type Parsed = number | bigint | boolean | string | { days: number } | { micros: bigint } | null;

const NULLS = new Set(["", "na", "n/a", "null", "-", "#n/a", "nan", "none"]);
export const isNullText = (s: string) => NULLS.has(s.trim().toLowerCase());

export interface Hints { commaDecimal?: boolean }

// ── numbers ──────────────────────────────────────────────────────────────────
type NumStyle = "dot" | "comma";
const CURRENCY = /[$€£¥₹]|\b(?:USD|EUR|GBP|MAD)\b/g;

/** Strip what decorates a number and say which decimal styles it fits. */
function numberShape(s: string): { body: string; neg: boolean; pct: boolean } | null {
  let t = s.trim();
  let neg = false, pct = false;
  if (/^\(.*\)$/.test(t)) { neg = true; t = t.slice(1, -1).trim(); }
  t = t.replace(CURRENCY, "").trim();
  if (t.endsWith("%")) { pct = true; t = t.slice(0, -1).trim(); }
  if (t.startsWith("-") || t.startsWith("+")) { if (t[0] === "-") neg = !neg; t = t.slice(1).trim(); }
  // Spaces (incl. no-break and thin) between digit groups: "1 234,56".
  t = t.replace(/(\d)[\s  ](?=\d{3}\b)/g, "$1");
  return /^[\d.,]+$/.test(t) && /\d/.test(t) ? { body: t, neg, pct } : null;
}

const DOT = /^(\d{1,3}(,\d{3})+|\d+)(\.\d+)?$|^\.\d+$/;
const COMMA = /^(\d{1,3}(\.\d{3})+|\d+)(,\d+)?$|^,\d+$/;

function parseNumber(s: string, style: NumStyle): number | null {
  const sh = numberShape(s);
  if (!sh) return null;
  if (!(style === "dot" ? DOT : COMMA).test(sh.body)) return null;
  const plain = style === "dot" ? sh.body.replace(/,/g, "") : sh.body.replace(/\./g, "").replace(",", ".");
  let n = Number(plain);
  if (!Number.isFinite(n)) return null;
  if (sh.pct) n /= 100;
  return sh.neg ? -n : n;
}

const hasLeadingZero = (s: string) => /^[+-]?0\d/.test(s.trim());

/** A whole number under this style: no decimal part, no percent. */
function isWhole(s: string, style: NumStyle): boolean {
  const sh = numberShape(s);
  if (!sh || sh.pct) return false;
  const body = style === "dot" ? sh.body.replace(/,/g, "") : sh.body.replace(/\./g, "");
  return /^\d+$/.test(body) && Number.isSafeInteger(Number(body));
}

// ── dates ────────────────────────────────────────────────────────────────────
type DateOrder = "dmy" | "mdy";
const ISO_DATE = /^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})$/;
const XY_DATE = /^(\d{1,2})[-/.](\d{1,2})[-/.](\d{4})$/;
const DATETIME = /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,6}))?)?(Z|[+-]\d{2}:?\d{2})?$/;

function daysFromCivil(y: number, m: number, d: number): number | null {
  if (m < 1 || m > 12 || d < 1 || d > 31) return null;
  const t = Date.UTC(y, m - 1, d);
  const back = new Date(t);
  if (back.getUTCFullYear() !== y || back.getUTCMonth() !== m - 1 || back.getUTCDate() !== d) return null;
  return Math.round(t / 86_400_000);
}

function parseDate(s: string, order: DateOrder): number | null {
  const t = s.trim();
  let m = ISO_DATE.exec(t);
  if (m) return daysFromCivil(+m[1], +m[2], +m[3]);
  m = XY_DATE.exec(t);
  if (!m) return null;
  const [a, b, y] = [+m[1], +m[2], +m[3]];
  return order === "dmy" ? daysFromCivil(y, b, a) : daysFromCivil(y, a, b);
}

function parseDateTime(s: string): bigint | null {
  const m = DATETIME.exec(s.trim());
  if (!m) return null;
  const days = daysFromCivil(+m[1], +m[2], +m[3]);
  const [hh, mm, ss] = [+m[4], +m[5], +(m[6] ?? 0)];
  if (days === null || hh > 23 || mm > 59 || ss > 59) return null;
  const frac = BigInt((m[7] ?? "").padEnd(6, "0") || "0");
  let micros = BigInt(days) * 86_400_000_000n + BigInt(hh * 3600 + mm * 60 + ss) * 1_000_000n + frac;
  if (m[8] && m[8] !== "Z") {
    // Stored in UTC.
    const sign = m[8][0] === "-" ? -1n : 1n;
    const [oh, om] = [BigInt(m[8].slice(1, 3)), BigInt(m[8].slice(-2))];
    micros -= sign * (oh * 3600n + om * 60n) * 1_000_000n;
  }
  return micros;
}

const microsFromDate = (d: Date) => BigInt(d.getTime()) * 1000n;
const daysFromDate = (d: Date) => Math.floor(d.getTime() / 86_400_000);
const isMidnight = (d: Date) => d.getTime() % 86_400_000 === 0;

// ── the inferrer ─────────────────────────────────────────────────────────────

/** Watches every value of one column and says what type it is. */
export class ColumnInfer {
  private int = true;
  private dec = true;
  private bool = true;
  private date = true;
  private dt = true;
  private styles = new Set<NumStyle>(["dot", "comma"]);
  /** Styles under which every value so far is a whole number. */
  private intStyles = new Set<NumStyle>(["dot", "comma"]);
  private orders = new Set<DateOrder>(["dmy", "mdy"]);
  private seen = 0;

  add(cell: Cell): void {
    const v = cell.v;
    if (v === null || (v === undefined && isNullText(cell.raw)) || (typeof v === "string" && isNullText(v))) return;
    this.seen++;
    if (typeof v === "number") {
      this.bool = this.date = this.dt = false;
      if (!Number.isSafeInteger(v)) this.int = false;
      return;
    }
    if (typeof v === "boolean") { this.int = this.dec = this.date = this.dt = false; return; }
    if (v instanceof Date) {
      this.int = this.dec = this.bool = false;
      if (!isMidnight(v)) this.date = false;
      return;
    }
    this.text(typeof v === "string" ? v : cell.raw);
  }

  private text(s: string): void {
    const t = s.trim();
    if (this.bool && !/^(true|false)$/i.test(t)) this.bool = false;
    if (this.dec) {
      if (hasLeadingZero(t) && !/^[+-]?0[.,]/.test(t)) this.int = this.dec = false;
      else {
        for (const st of [...this.styles]) {
          if (parseNumber(t, st) === null) { this.styles.delete(st); this.intStyles.delete(st); }
          else if (!isWhole(t, st)) this.intStyles.delete(st);
        }
        if (this.styles.size === 0) this.int = this.dec = false;
      }
    }
    if (this.date || this.dt) {
      if (parseDateTime(t) !== null) this.date = false; // a time of day: not a plain date
      else {
        for (const o of [...this.orders]) if (parseDate(t, o) === null) this.orders.delete(o);
        if (this.orders.size === 0) this.date = this.dt = false;
      }
    }
  }

  /** The column's type, and how to read its strings. */
  result(h: Hints = {}): ColumnFormat {
    const style: NumStyle = this.styles.size === 1 ? [...this.styles][0] : h.commaDecimal ? "comma" : "dot";
    const order: DateOrder = this.orders.size === 1 ? [...this.orders][0] : h.commaDecimal ? "dmy" : "mdy";
    if (this.seen === 0) return { type: "text", style, order };
    if (this.bool) return { type: "boolean", style, order };
    if (this.int && (this.intStyles.has(style) || this.styles.size === 0)) return { type: "integer", style, order };
    if (this.dec) return { type: "decimal", style, order };
    if (this.date) return { type: "date", style, order };
    if (this.dt) return { type: "datetime", style, order };
    return { type: "text", style, order };
  }
}

export interface ColumnFormat { type: ColumnType; style: NumStyle; order: DateOrder }

/** The parsed value of a cell for a column of format `f`; null for an empty cell. */
export function parseCell(cell: Cell, f: ColumnFormat): Parsed {
  const v = cell.v;
  if (v === null || (v === undefined && isNullText(cell.raw)) || (typeof v === "string" && isNullText(v))) return null;
  switch (f.type) {
    case "text":
      return cell.raw;
    case "boolean":
      return typeof v === "boolean" ? v : /^true$/i.test(String(v ?? cell.raw).trim());
    case "integer": {
      const n = typeof v === "number" ? v : parseNumber(String(v ?? cell.raw), f.style);
      return n === null ? null : BigInt(Math.round(n));
    }
    case "decimal":
      return typeof v === "number" ? v : parseNumber(String(v ?? cell.raw), f.style);
    case "date": {
      if (v instanceof Date) return { days: daysFromDate(v) };
      const d = parseDate(String(v ?? cell.raw), f.order);
      return d === null ? null : { days: d };
    }
    case "datetime": {
      if (v instanceof Date) return { micros: microsFromDate(v) };
      const s = String(v ?? cell.raw);
      const m = parseDateTime(s);
      if (m !== null) return { micros: m };
      const d = parseDate(s, f.order);
      return d === null ? null : { micros: BigInt(d) * 86_400_000_000n };
    }
  }
}
