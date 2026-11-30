// Developer checks of the built-in functions (vitest only; the product's tests are
// requests to the agent, see server/agent). A check names exact inputs (tables by
// name, like sales.csv) and what the result must be: a row count, column names, a
// value in a cell, a guard's stop message, or meta fields. Writes are switched off.
import { runCiscCode } from "./sandbox";
import { RISC_BY_ID, type Ctx } from "./risc";
import { guardedRows } from "./sqlGuard";
import type { Check, FunctionManifest, ResultInfo } from "./types";

export interface CheckResult { name: string; pass: boolean; message: string; ms: number }

const rowsText = (n: number) => `${n} row${n === 1 ? "" : "s"}`;
const same = (a: unknown, b: unknown) => (a === null || b === null ? a === b : typeof b === "number" ? Number(a) === b : String(a) === String(b));

export async function runCheck(m: FunctionManifest, t: Check, base: Ctx): Promise<CheckResult> {
  const ctx: Ctx = { ...base, dryRun: true };
  const started = performance.now();
  const done = (pass: boolean, message: string): CheckResult => ({ name: t.name, pass, message, ms: Math.round(performance.now() - started) });
  try {
    let result: ResultInfo | undefined;
    if (m.code !== undefined) {
      const out = await runCiscCode(m.code, t.params, ctx, { risc: m.tier === "risc" });
      if (out.stopped) {
        if (t.expect.stop === undefined) return done(false, `Stopped at ${out.stopped.step}: ${out.stopped.message}`);
        return t.expect.stop === out.stopped.message ? done(true, `Stopped as expected: ${out.stopped.message}`) : done(false, `Stopped with "${out.stopped.message}", not "${t.expect.stop}"`);
      }
      result = out.result;
    } else {
      const fn = RISC_BY_ID.get(m.id);
      if (!fn) return done(false, "Unknown function.");
      result = await fn.run(t.params, ctx);
    }
    if (t.expect.stop !== undefined) return done(false, `Expected a stop ("${t.expect.stop}"), but it ran to the end.`);
    if (t.expect.error !== undefined) return done(false, `Expected the error "${t.expect.error}", but it ran.`);
    if (!result) return done(false, "No result.");
    const e = t.expect;
    if (e.rows !== undefined && result.rows !== e.rows) return done(false, `${rowsText(result.rows)}, expected ${e.rows}.`);
    if (e.columns && result.columns.map((c) => c.name).join(", ") !== e.columns.join(", ")) {
      return done(false, `Columns ${result.columns.map((c) => c.name).join(", ") || "(none)"}, expected ${e.columns.join(", ")}.`);
    }
    if (e.meta) {
      for (const [k, v] of Object.entries(e.meta)) if (JSON.stringify(result.meta?.[k]) !== JSON.stringify(v)) return done(false, `${k} is ${JSON.stringify(result.meta?.[k])}, expected ${JSON.stringify(v)}.`);
    }
    if (e.value) {
      const col = result.columns.findIndex((c) => c.name === e.value!.column);
      if (col < 0) return done(false, `The result has no column ${e.value.column}.`);
      const rows = await guardedRows(ctx.con, `SELECT * FROM ${result.ref} LIMIT 1 OFFSET ${Math.max(0, e.value.row)}`, 1);
      const got = rows[0]?.[col] ?? null;
      const norm = typeof got === "bigint" ? Number(got) : got;
      if (!same(norm, e.value.equals)) return done(false, `Row ${e.value.row + 1}, ${e.value.column} is ${String(norm)}, expected ${String(e.value.equals)}.`);
    }
    return done(true, `${rowsText(result.rows)} · ${result.columns.map((c) => c.name).join(", ") || result.kind}`);
  } catch (err) {
    const msg = (err as Error).message;
    if (t.expect.error !== undefined) return msg === t.expect.error ? done(true, `Failed as expected: ${msg}`) : done(false, `Failed with "${msg}", not "${t.expect.error}"`);
    return done(false, msg);
  }
}
