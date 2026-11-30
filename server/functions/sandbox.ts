// K4 · Running a CISC function's code, safely.
//
// The code runs in QuickJS compiled to WebAssembly: a separate JavaScript engine
// with no files, no network, no `require`, no `process`. Each run gets a fresh
// engine with a memory limit and a time limit. The code's only way to reach data
// is `lib`, a small library this file provides:
//
//   lib.table(name)          the table: { name (to put in FROM), label, columns: [{ name, type }] }
//   lib.column(table, name)  a column of it: { name, type } (an unknown name is an error)
//   lib.q(name)              a name quoted for SQL
//   lib.result(sql, params)  run a SELECT and keep its rows as a result: returns "r_12"
//   lib.read(sql, params)    read up to 1,000 rows, for checks (they stay on this device)
//   lib.save(result, name)   keep a result under a name (replacing one asks first)
//   lib.risc.<step>(args)    call a RISC step: a result handle, or its facts
//   lib.stop(message)        stop the run with a message
//
// Every query goes through the SQL guard. The function must return a result
// handle; only that result's shape can reach the model (D4.6), so values the
// code reads can't leave. Every lib call is in the trace, with its SQL and time.
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { Worker } from "node:worker_threads";
import { readHeader } from "../../shared/ciscCode";
import type { TraceStep } from "./cisc";
import { column, resolveTable, type Relation } from "./resolve";
import { FunctionError } from "./results";
import { valueForms } from "./redact";
import { RISC_BY_ID, type Ctx } from "./risc";
import { GuardError, guardedRows } from "./sqlGuard";
import type { Executed, ResultInfo } from "./types";

export const CISC_TIME_MS = 15_000;
/** A RISC function added in the studio is one step: a shorter limit. */
export const RISC_TIME_MS = 5_000;
const MEMORY_BYTES = 64 * 1024 * 1024;
const READ_CAP = 1000;

// Each run is its own worker thread with its own engine: when time runs out the
// worker is terminated (a hard stop, even inside a long native operation), and
// two runs at once share nothing.
const WORKER = new URL("./sandboxWorker.mjs", import.meta.url);
// The engine's WebAssembly, compiled once for every worker.
const require_ = createRequire(import.meta.url);
const WASM = new WebAssembly.Module(readFileSync(join(dirname(require_.resolve("@jitl/quickjs-wasmfile-release-asyncify")), "emscripten-module.wasm")));
const spawn = () => { const w = new Worker(WORKER, { workerData: { wasm: WASM }, resourceLimits: { maxOldGenerationSizeMb: 256 } }); w.unref(); w.on("error", () => {}); return w; };
// Two workers are kept started, their engine loaded, so a run doesn't wait for one
// (starting one takes 100-200 ms). Each run takes the oldest and starts a new one.
const SPARES = 2;
const spares: Worker[] = [];
/** Start the ready workers early (at server start), so the first run is quick too. */
export function warmSandbox(): void { while (spares.length < SPARES) spares.push(spawn()); }
function takeWorker(): Worker {
  const w = spares.shift() ?? spawn();
  while (spares.length < SPARES) spares.push(spawn());
  w.ref();
  return w;
}

class Stop extends Error {}

export interface SandboxOutcome { result?: ResultInfo; stopped?: { step: string; message: string }; trace: TraceStep[] }

const PRELUDE = `
"use strict";
class __Stop extends Error {}
function __call(name, args) {
  const r = JSON.parse(__host(name, JSON.stringify(args)));
  if (r.error !== undefined) { if (r.stop) throw new __Stop(r.error); throw new Error(r.error); }
  return r.ok;
}
const lib = Object.freeze({
  table: (name) => __call("table", [name]),
  column: (table, name) => __call("column", [table, name]),
  q: (s) => '"' + String(s).replace(/"/g, '""') + '"',
  result: (sql, params) => __call("result", [sql, params || []]),
  read: (sql, params) => __call("read", [sql, params || []]),
  save: (result, name) => __call("save", [result, name]),
  stop: (message) => { throw new __Stop(String(message)); },
  risc: new Proxy({}, { get: (_, name) => (args) => __call("risc", [String(name), args || {}]) }),
});
`;

/** Values read from DuckDB, made plain for JSON (bigints, dates). */
function plain(v: unknown): unknown {
  if (v === null || v === undefined) return null;
  if (typeof v === "bigint") return Number.isSafeInteger(Number(v)) ? Number(v) : String(v);
  if (typeof v === "number" || typeof v === "boolean" || typeof v === "string") return v;
  return String(v);
}

/** Files a query reads, from the tables and results it names (for permission rules on `file:`). */
function sourcesOf(sql: string, ctx: Ctx): string[] {
  const out = new Set<string>();
  for (const m of sql.matchAll(/\b(t_[a-f0-9]{12}_\d+|r_\d+)\b/g)) {
    try { resolveTable(m[1], ctx.ws, ctx.results).sources.forEach((s) => out.add(s)); } catch { /* the guard refuses unknown names */ }
  }
  return [...out];
}

/**
 * Run a function's code in the sandbox. `risc: true` holds it to a RISC
 * function's rules: one step (at most one lib.result, no other functions, no
 * saving) and a shorter time limit.
 */
export async function runCiscCode(code: string, input: Record<string, unknown>, ctx: Ctx, opts: { allowProtected?: boolean; timeMs?: number; risc?: boolean } = {}): Promise<SandboxOutcome> {
  const { header, problems } = readHeader(code);
  if (!header) throw new FunctionError(problems[0]?.message ?? "The code doesn't read.");
  const deadline = Date.now() + (opts.timeMs ?? (opts.risc ? RISC_TIME_MS : CISC_TIME_MS));
  const trace: TraceStep[] = [];
  let n = 0, kept = 0;

  const relOf = (t: unknown): Relation => resolveTable(typeof t === "object" && t ? (t as { name: string }).name : t, ctx.ws, ctx.results);

  async function host(name: string, args: unknown[]): Promise<unknown> {
    if (Date.now() > deadline) throw new FunctionError("The function took too long and was stopped.");
    const started = performance.now();
    const step: TraceStep = { id: `#${++n}`, fn: name, ms: 0, status: "ok", args: {} };
    const sql: Executed[] = [];
    const done = (r?: ResultInfo) => {
      step.ms = Math.round(performance.now() - started);
      if (sql.length) step.sql = sql;
      if (r) step.result = { ref: r.ref, kind: r.kind, rows: r.rows, columns: r.columns, meta: r.meta };
      ctx.executed?.push(...sql);
      trace.push(step);
    };
    try {
      if (opts.risc && (name === "risc" || name === "save")) throw new FunctionError(`A RISC function is one step: it can't ${name === "save" ? "save a table" : "call other functions"} (a CISC function can).`);
      if (opts.risc && name === "result" && kept++ > 0) throw new FunctionError("A RISC function is one step: it keeps one result (lib.result once).");
      switch (name) {
        case "table": {
          const r = relOf(args[0]);
          step.args = { table: args[0] };
          done();
          return { name: r.name, label: r.label, columns: r.columns };
        }
        case "column": {
          const c = column(relOf(args[0]), args[1]);
          step.args = { column: args[1] };
          done();
          return c;
        }
        case "result": {
          const [q, params] = args as [string, unknown[]];
          if (typeof q !== "string") throw new FunctionError("lib.result needs a SELECT.");
          const r = await ctx.results.fromSelect(q, params ?? [], { fn: "cisc", sources: sourcesOf(q, ctx), record: sql });
          done(r);
          return r.ref;
        }
        case "read": {
          const [q, params] = args as [string, unknown[]];
          if (typeof q !== "string") throw new FunctionError("lib.read needs a SELECT.");
          sql.push({ sql: q, params: params ?? [] });
          const rows = await guardedRows(ctx.con, q, READ_CAP, params ?? []);
          step.args = { rows: rows.length };
          done();
          const out = rows.map((r) => r.map(plain));
          if (ctx.seen) for (const r of out) for (const v of r) for (const w of valueForms(v)) if (ctx.seen.size < 20000) ctx.seen.add(w);
          return out;
        }
        case "save": {
          const [ref, nameArg] = args as [string, string];
          const r = ctx.results.get(String(ref));
          if (!r || r.kind !== "data") throw new FunctionError("lib.save needs a result handle (r_12).");
          if (typeof nameArg !== "string" || !nameArg.trim()) throw new FunctionError("lib.save needs a name.");
          if (ctx.results.saved(nameArg) && !opts.allowProtected) throw new FunctionError(`Replacing the saved table ${nameArg} is protected: run it again and approve it.`);
          if (!ctx.dryRun) await ctx.results.save(r.ref, nameArg);
          step.args = { result: ref, name: nameArg };
          done();
          return nameArg;
        }
        case "risc": {
          const [fn, a] = args as [string, Record<string, unknown>];
          const impl = RISC_BY_ID.get(fn);
          if (!impl) throw new FunctionError(`There is no step function ${fn}.`);
          step.fn = `risc.${fn}`;
          step.args = a ?? {};
          if (fn === "save_table" && typeof a?.name === "string" && ctx.results.saved(a.name) && !opts.allowProtected) {
            throw new FunctionError(`Replacing the saved table ${a.name} is protected: run it again and approve it.`);
          }
          const r = await impl.run(a ?? {}, { ...ctx, executed: sql });
          done(r);
          return r.kind === "meta" ? { ref: r.ref, ...r.meta } : r.ref;
        }
        default: throw new FunctionError(`lib has no ${name}.`);
      }
    } catch (e) {
      step.status = "error";
      step.message = (e as Error).message;
      done();
      throw e;
    }
  }

  const call = `
;(() => {
  try { return JSON.stringify({ value: ${header.id}(JSON.parse(${JSON.stringify(JSON.stringify(input))}), lib) }); }
  catch (e) { if (e instanceof __Stop) return JSON.stringify({ stop: e.message }); throw e; }
})()`;
  const worker = takeWorker();
  worker.removeAllListeners("error");
  let raw: { type: "done"; out: string } | { type: "error"; error: string };
  try {
    raw = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => { void worker.terminate(); reject(new FunctionError("The function took too long and was stopped.")); }, Math.max(0, deadline - Date.now()) + 250);
      worker.on("message", async (m: { type: string; id?: number; name?: string; args?: string; out?: string; error?: string }) => {
        if (m.type === "host") {
          let args: unknown[] = [];
          try { args = JSON.parse(m.args ?? "[]"); } catch { /* bad arguments become an error below */ }
          let reply: string;
          try {
            reply = JSON.stringify({ ok: (await host(m.name ?? "", args)) ?? null });
          } catch (e) {
            // Our messages name tables and columns, never values; others are replaced (P1).
            const message = e instanceof FunctionError || e instanceof GuardError || e instanceof Stop ? e.message : "A query failed in the local engine.";
            reply = JSON.stringify({ error: message });
          }
          worker.postMessage({ id: m.id, reply });
          return;
        }
        clearTimeout(timer);
        resolve(m as typeof raw);
      });
      worker.on("error", (e) => { clearTimeout(timer); reject(/memory/i.test(String(e)) ? new FunctionError("The function used too much memory and was stopped.") : new FunctionError("The function failed to run.")); });
      worker.on("exit", (code) => { clearTimeout(timer); if (code !== 0) reject(new FunctionError("The function used too much memory and was stopped.")); });
      worker.postMessage({ type: "run", code: `${PRELUDE}\n${code}`, call, memoryBytes: MEMORY_BYTES, deadline });
    });
  } finally {
    void worker.terminate();
  }
  if (raw.type === "error") {
    const msg = raw.error;
    if (/interrupted/.test(msg)) throw new FunctionError("The function took too long and was stopped.");
    if (/out of memory/i.test(msg)) throw new FunctionError("The function used too much memory and was stopped.");
    throw new FunctionError(msg.replace(/^Error: /, ""));
  }
  const out = JSON.parse(raw.out) as { value?: unknown; stop?: string };
  if (out.stop !== undefined) return { stopped: { step: trace[trace.length - 1]?.id ?? "start", message: out.stop }, trace };
  const ref = typeof out.value === "string" ? out.value : (out.value as { ref?: string } | null)?.ref;
  const result = ref ? ctx.results.get(ref) : undefined;
  if (!result || result.kind !== "data") throw new FunctionError(opts.risc ? "A RISC function returns a result: the handle from lib.result (r_12)." : "A CISC function returns a result: the handle from lib.result or a step (r_12).");
  return { result, trace };
}
