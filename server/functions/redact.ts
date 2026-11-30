// P1 · D5.11 · D6.3 · The value filter: what stops a cell value from reaching the model.
//
// Two places use it:
// - the function layer (service.call): a message a function stops or fails with, and the
//   column names a function written in code makes, are searched for the values of the
//   tables the call touched. A value in a message is replaced by "…"; a value as a column
//   name fails the call. Messages are where a value slips out most easily (lib.stop with
//   a value read by lib.read, an error thrown with a cell in it).
// - every model request (OutboundGuard): the panel's conversations, the studio's test
//   chats and the auto-mode check. A request holding a value is not sent.
import type { Functions } from "./service";
import type { CallOutcome } from "./service";
import { resolveTable } from "./resolve";

/** The text forms of values worth looking for: text of 3+ characters, numbers with 3+ digits or a decimal point. */
export function worthChecking(v: unknown): string | null {
  return valueForms(v)[0] ?? null;
}

/**
 * Every form a value could be written in, worth looking for: a decimal also as it is shown
 * (15 digits) and rounded to 2 and 1 places, since code may round it before telling it
 * (16461.480000000003 → "16461.48").
 */
export function valueForms(v: unknown): string[] {
  if (v === null || v === undefined) return [];
  if (typeof v === "bigint") v = Number(v);
  const worth = (s: string) => /\d{3,}|\d\.\d/.test(s);
  if (typeof v === "number") {
    if (!Number.isFinite(v)) return [];
    const forms = new Set([String(v)]);
    if (!Number.isInteger(v)) for (const f of [String(Number(v.toPrecision(15))), String(Number(v.toFixed(2))), String(Number(v.toFixed(1)))]) forms.add(f);
    return [...forms].filter(worth);
  }
  const s = String(v).trim();
  return s.length >= 3 ? [s] : [];
}

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const isNum = (v: string) => /^-?[\d.]+$/.test(v);
/** A number matches on its own (120 is not in 1200); text matches anywhere, ignoring case. */
const matcher = (v: string) => (isNum(v) ? new RegExp(`(^|[^\\w.])${escapeRe(v)}(?![\\w]|\\.\\d)`, "g") : new RegExp(escapeRe(v), "gi"));

/** Search what will be sent for any of the values; what `allowed` holds (names, the person's own words) is not counted. */
export function outboundHits(sent: string, values: Iterable<string>, allowed: string, max = 5): string[] {
  const hits: string[] = [];
  const allowedLower = allowed.toLowerCase();
  for (const v of values) {
    if (allowedLower.includes(v.toLowerCase())) continue;
    const re = matcher(v);
    if (re.test(sent)) { hits.push(v); if (hits.length >= max) break; }
  }
  return hits;
}

/** The text with every value replaced by "…" (longest first, so "North East" goes before "North"). */
export function redactText(text: string, values: Iterable<string>, allowed: string): { text: string; hits: number } {
  const found = outboundHits(text, values, allowed, Infinity).sort((a, b) => b.length - a.length);
  let out = text;
  for (const v of found) out = out.replace(matcher(v), (_m, pre?: string) => (isNum(v) ? `${pre ?? ""}…` : "…"));
  return { text: out, hits: found.length };
}

export interface Secrets { sources: string[]; level: number; set: Set<string> }

/** Tables and results a call touched: the ones its parameters name, the ones its queries read, its result. */
export function touched(fns: Functions, params: Record<string, unknown>, out: CallOutcome): Map<string, string[]> {
  const rels = new Map<string, string[]>();
  const add = (v: string) => {
    try { const r = resolveTable(v, fns.ctx().ws, fns.results); if (!rels.has(r.name)) rels.set(r.name, r.sources); } catch { /* not a table */ }
  };
  const walk = (v: unknown) => {
    if (typeof v === "string") add(v);
    else if (Array.isArray(v)) v.forEach(walk);
    else if (v && typeof v === "object") Object.values(v).forEach(walk);
  };
  walk(params);
  const executed = "executed" in out ? out.executed ?? [] : [];
  for (const e of executed) for (const m of e.sql.matchAll(/\b(t_[a-f0-9]{12}_\d{1,4}|r_\d{1,9})\b/g)) add(m[1]);
  if (out.status === "ok" && out.result.kind === "data") add(out.result.ref);
  return rels;
}

/** Keeps the values of what a conversation (or a test chat) touched, and checks each request before it goes. */
export class OutboundGuard {
  private rels = new Map<string, Secrets>();
  constructor(private readonly fns: Functions) {}

  get size() { return this.rels.size; }

  async remember(params: Record<string, unknown>, out: CallOutcome): Promise<void> {
    for (const [name, sources] of touched(this.fns, params, out)) if (!this.rels.has(name)) this.rels.set(name, await this.fns.secretValues(name, sources));
  }

  /** null when it may go; otherwise why it was stopped. */
  async check(sent: string, allowed: string): Promise<{ blocked: string | null; checked: number }> {
    let checked = 0;
    for (const [name, entry] of this.rels) {
      // A level raised since: what the model may see has changed.
      if ((await this.fns.disclosureOf(entry.sources)) !== entry.level) this.rels.set(name, await this.fns.secretValues(name, entry.sources));
      const { set } = this.rels.get(name)!;
      checked += set.size;
      const hits = outboundHits(sent, set, allowed);
      if (hits.length) return { blocked: `The outbound check stopped a request: it held values from ${name} (${hits.length}). Nothing was sent.`, checked };
    }
    return { blocked: null, checked };
  }
}
