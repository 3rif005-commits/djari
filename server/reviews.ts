// D7.10 · Reviews of match_candidates results: a person accepts or rejects each proposed
// pair; decisions are kept in <workspace>/.djari/reviews/<ref>.json. The accepted pairs
// become a table (key, candidate_key, value, candidate) that lookup takes as `review`.
// Nothing here goes to the model.
import { mkdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { writeAtomic } from "./workspace";
import { FunctionError } from "./functions/results";
import type { Functions } from "./functions/service";
import type { ResultInfo } from "./functions/types";

export type Decision = "accept" | "reject";
export interface Review { ref: string; decisions: Record<string, Decision>; accepted?: string; at: string }

const NEEDED = ["pair", "value", "candidate", "score", "key", "candidate_key"];

export class Reviews {
  constructor(private readonly dir: string, private readonly fns: Functions) {}

  private file(ref: string) { return join(this.dir, `${ref}.json`); }

  /** The candidates result, checked to be one. */
  private source(ref: string): ResultInfo {
    const r = /^r_\d+$/.test(ref) ? this.fns.results.get(ref) : undefined;
    if (!r || r.kind !== "data") throw new FunctionError("There is no such result.");
    const names = r.columns.map((c) => c.name);
    if (!NEEDED.every((n) => names.includes(n))) throw new FunctionError("Only a result of match_candidates can be reviewed.");
    return r;
  }

  async get(ref: string): Promise<Review> {
    this.source(ref);
    try { return JSON.parse(await readFile(this.file(ref), "utf8")) as Review; } catch { return { ref, decisions: {}, at: new Date().toISOString() }; }
  }

  /** Save decisions. Accepting a pair rejects the other pairs of the same key (one match per key). */
  async decide(ref: string, decisions: Record<string, unknown>): Promise<Review> {
    this.source(ref);
    const clean: Record<string, Decision> = {};
    for (const [k, v] of Object.entries(decisions ?? {})) if (/^\d{1,9}$/.test(k) && (v === "accept" || v === "reject")) clean[k] = v;
    const r: Review = { ...(await this.get(ref)), decisions: clean, at: new Date().toISOString() };
    await mkdir(this.dir, { recursive: true });
    await writeAtomic(this.file(ref), JSON.stringify(r, null, 2));
    return r;
  }

  /** The accepted pairs as a table lookup can use; kept under a name when one is given. */
  async accepted(ref: string, name?: string): Promise<ResultInfo> {
    const src = this.source(ref);
    const review = await this.get(ref);
    const pairs = Object.entries(review.decisions).filter(([, d]) => d === "accept").map(([k]) => Number(k));
    if (!pairs.length) throw new FunctionError("Accept at least one pair first.");
    const sql = `SELECT key, candidate_key, value, candidate, score FROM ${src.ref} WHERE pair IN (${pairs.map(() => "?").join(", ")}) ORDER BY value`;
    const out = await this.fns.results.fromSelect(sql, pairs, { fn: "review", sources: src.sources });
    await this.fns.results.annotate(out.ref, { fn: "review", params: { candidates: src.ref, accepted: pairs.length }, at: new Date().toISOString(), by: "you, in the Review tab" });
    if (name?.trim()) await this.fns.results.save(out.ref, name.trim());
    await writeAtomic(this.file(ref), JSON.stringify({ ...review, accepted: out.ref }, null, 2));
    return out;
  }
}
