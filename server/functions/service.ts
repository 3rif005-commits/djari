// K4 · The functions kit's interface (DELIVERABLES "Exposes"):
//   listFunctions(filter), call(fnId, params, approval) → result, toShape(ref),
//   checkPermission(fnId, params, mode).
// A call: resolve the parameters → decide (P3) → run locally → log → shape.
import { homedir } from "node:os";
import { join } from "node:path";
import type { DuckDBConnection } from "@duckdb/node-api";
import { decide, decidePipeline, disclosureLevel, rulesToSave, type Decision, type FnFacts, type Mode, type PipelineDecision } from "../permissions/decide";
import { deniedOutright, type Call, type Env } from "../permissions/rules";
import { djariHome, Settings } from "../permissions/settings";
import type { Workspace } from "../workspace";
import { CallLog } from "./callLog";
import type { TraceStep } from "./cisc";
import { runCiscCode } from "./sandbox";
import { Registry, RISC_TEST_MS, type Entry } from "./registry";
import { aliasesOf, resolveTable } from "./resolve";
import { guardedRows } from "./sqlGuard";
import { FunctionError, Results } from "./results";
import { RISC_BY_ID, type Ctx } from "./risc";
import { toShape } from "./shape";
import { redactText, touched, valueForms, type Secrets } from "./redact";
import { judge, runAgent, type AgentOptions, type AgentRun } from "../agent/agent";
import { modelFromEnv, type Model } from "../agent/model";
import type { Executed, FunctionManifest, ResultInfo, Shape } from "./types";

export type CallOutcome =
  | { status: "ok"; result: ResultInfo; shape: Shape; decision: Decision; trace?: TraceStep[]; ms: number; executed: Executed[] }
  | { status: "stopped"; stopped: { step: string; message: string }; decision: Decision; trace: TraceStep[]; ms: number; executed: Executed[] }
  | { status: "needs_approval" | "denied" | "planned"; decision: Decision }
  | { status: "error"; message: string; trace?: TraceStep[]; executed?: Executed[] };

export interface CallOptions {
  mode?: Mode;
  /** Who approved a call that asks ("you, in the Studio"). Never overrides a deny or plan. */
  approvedBy?: string;
  /** Run the draft instead of the validated version (studio tests). */
  draft?: boolean;
  /** Writes are switched off: a saved name isn't kept (studio tests). */
  dryRun?: boolean;
}

/** A test's outcome: the agent's whole run, and whether it got the request done with the function. */
export interface TestResult { name: string; pass: boolean; message: string; ms: number; run?: AgentRun }

/** A parameter as text, for permission rules: any JSON value, even {"toString": 1}, which String() can't convert. */
const asText = (v: unknown): string => (typeof v === "string" ? v : typeof v === "number" || typeof v === "boolean" ? String(v) : JSON.stringify(v) ?? "");

export class Functions {
  readonly registry: Registry;
  readonly results: Results;
  readonly settings: Settings;
  readonly log: CallLog;
  readonly env: Env;

  constructor(private readonly ws: Workspace, private readonly con: DuckDBConnection) {
    this.registry = new Registry(join(ws.root, ".djari", "functions"));
    this.results = new Results(con, ws.index, join(ws.root, "tables"));
    this.settings = new Settings(ws.root);
    this.log = new CallLog(join(ws.root, ".djari", "log", "calls.jsonl"));
    this.env = { root: ws.root, home: homedir(), djariHome: djariHome() };
  }

  async load(): Promise<void> { await Promise.all([this.registry.load(), this.results.load()]); }

  /** The model the agent uses (Decision #5): from the environment; tests set their own. */
  model: Model | null = modelFromEnv();

  /** Ask the agent to do something, with the functions. */
  async agent(request: string, opts: AgentOptions = {}): Promise<AgentRun> {
    if (!this.model) throw new FunctionError("The agent needs a model: put DJARI_MODEL_KEY=…, DJARI_MODEL_URL=… and DJARI_MODEL=… in the project's .env file (or the environment) and restart.");
    if (typeof request !== "string" || !request.trim()) throw new FunctionError("Say what the agent should do.");
    return runAgent(this, this.model, request.trim(), opts);
  }

  /** What the model may know of the tables: names, row counts, column names and types. */
  tablesForModel(): { name: string; rows: number; columns: string[] }[] {
    const out: { name: string; rows: number; columns: string[] }[] = [];
    for (const f of this.ws.list()) {
      if (f.status !== "ready") continue;
      for (const t of f.tables) out.push({ name: t.name, rows: t.rowCount, columns: (t.columns as { name: string; type: string }[]).map((c) => `${c.name}:${c.type}`) });
    }
    for (const r of this.results.savedList()) out.push({ name: r.savedAs!, rows: r.rows, columns: r.columns.map((c) => `${c.name}:${c.type}`) });
    return out.slice(0, 60);
  }

  ctx(): Ctx { return { con: this.con, results: this.results, ws: this.ws }; }

  /** listFunctions: validated functions, optionally only those the model may see (a bare deny takes one away). */
  async listFunctions(filter: { tier?: "risc" | "cisc"; forModel?: boolean; includeDrafts?: string } = {}): Promise<Entry[]> {
    const merged = await this.settings.merged();
    return this.registry.list().filter((e) => (e.active || (e.id === filter.includeDrafts && e.draft)) && (!filter.tier || e.tier === filter.tier) && (!filter.forModel || !deniedOutright(e.id, merged.deny)));
  }

  /** What a permission rule sees of a call, and the protected actions it would take. */
  facts(m: FunctionManifest, params: Record<string, unknown>): { call: Call; fn: FnFacts } {
    const call: Call = { fn: m.id, params: {}, paths: [] };
    for (const p of m.params) {
      const v = params[p.name];
      if (v === undefined || v === null || v === "") continue;
      if (p.type === "table" || p.type === "tables") {
        // A rule on table:<name> matches any of the tables given (K7: several tables).
        const names = p.type === "tables" && Array.isArray(v) ? v : [v];
        call.params[p.name] = [];
        for (const one of names) {
          let rel = null;
          try { rel = resolveTable(one, this.ws, this.results); } catch { /* an unknown table fails when it runs */ }
          call.params[p.name].push(...aliasesOf(asText(one), rel));
          if (rel) call.paths.push(...rel.sources);
        }
      } else call.params[p.name] = Array.isArray(v) ? [v.map(asText).join(","), ...v.map(asText)] : [asText(v)];
    }
    call.paths = [...new Set(call.paths)];
    const ctx = this.ctx();
    let protectedActs: string[] = [];
    // A CISC's code can't be judged before it runs: a protected action inside it
    // (replacing a saved table) is refused at run time unless a person approved the call.
    if (m.tier === "risc") protectedActs = RISC_BY_ID.get(m.id)?.protect?.(params, ctx) ?? [];
    return { call, fn: { id: m.id, effect: m.effect, protected: protectedActs, notesOnly: m.id === "insert_result_into_note" } };
  }

  /** checkPermission: what would happen if this call were made now. */
  async checkPermission(fnId: string, params: Record<string, unknown>, mode?: Mode): Promise<Decision> {
    const m = this.registry.active(fnId);
    if (!m) throw new FunctionError(`There is no validated function ${fnId}.`);
    const merged = await this.settings.merged();
    const { call, fn } = this.facts(m, params);
    return decide(fn, call, merged, mode ?? merged.defaultMode, this.env);
  }

  // ── D5.13 · disclosure levels ─────────────────────────────────────────────
  // 0: names, types and counts only (the default). 1: also the category values of
  // text columns (at most 30 different values). 2: also the first 5 rows. Set per
  // file by a Disclose(file:…, level:n) rule; raising it is a protected action.

  /** The level for something made from these files: the lowest of theirs. */
  async disclosureOf(sources: string[]): Promise<number> {
    if (!sources.length) return 0;
    const merged = await this.settings.merged();
    return Math.min(...sources.map((src) => disclosureLevel(src, merged, this.env)));
  }

  async setDisclosure(fileName: string, level: number): Promise<void> {
    const f = this.ws.list().find((x) => x.name === fileName);
    if (!f || ![0, 1, 2].includes(level)) throw new FunctionError("Name a file and a level 0, 1 or 2.");
    const m = await this.settings.merged();
    for (const r of m.allow.filter((x) => x.rule.fn === "Disclose" && x.source === "local" && x.rule.pairs.some((pr) => pr.key === "file" && pr.pattern === f.name))) {
      await this.settings.removeRule("allow", r.rule.raw, "local");
    }
    if (level > 0) await this.settings.addRule("allow", `Disclose(file:${f.name}, level:${level})`, "local");
  }

  /** What a table's level lets the model see beyond its shape. */
  async disclosed(table: unknown): Promise<{ level: number; values?: Record<string, string[]>; sample?: { columns: string[]; rows: (string | null)[][] } }> {
    const rel = resolveTable(table, this.ws, this.results);
    const level = await this.disclosureOf(rel.sources);
    if (!level) return { level };
    const q = (n: string) => `"${n.replace(/"/g, '""')}"`;
    const values: Record<string, string[]> = {};
    for (const c of rel.columns.filter((x) => x.type === "text")) {
      const rows = await guardedRows(this.con, `SELECT DISTINCT ${q(c.name)} FROM ${rel.name} WHERE ${q(c.name)} IS NOT NULL LIMIT 31`, 31);
      if (rows.length <= 30) values[c.name] = rows.map((r) => String(r[0]));
    }
    if (level < 2) return { level, values };
    const rows = await guardedRows(this.con, `SELECT * FROM ${rel.name} LIMIT 5`, 5);
    return { level, values, sample: { columns: rel.columns.map((c) => c.name), rows: rows.map((r) => r.map((v) => (v === null ? null : typeof v === "bigint" ? String(v) : String(v)))) } };
  }

  /** D5.4 · The decision for a whole plan, every step checked before anything runs. */
  async checkPipeline(steps: { id?: string; fn: string; params: Record<string, unknown> }[], mode?: Mode): Promise<PipelineDecision> {
    const merged = await this.settings.merged();
    const facts = this.withOrigins(steps).map((st) => {
      const m = this.registry.active(st.fn);
      if (!m) throw new FunctionError(`There is no validated function ${st.fn}.`);
      return this.facts(m, st.params);
    });
    return decidePipeline(facts, merged, mode ?? merged.defaultMode, this.env);
  }

  /**
   * In a plan, "$s1" is the result step s1 will make. Its rows come from the table s1
   * started from, and a result answers to its source files' names in rules, so for
   * permissions "$s1" is read as that table.
   */
  private withOrigins<T extends { id?: string; fn: string; params: Record<string, unknown> }>(steps: T[]): T[] {
    const origin = new Map<string, unknown>();
    return steps.map((st, i) => {
      const swap = (v: unknown): unknown => (typeof v === "string" && /^\$\w+$/.test(v) && origin.has(v.slice(1)) ? origin.get(v.slice(1)) : Array.isArray(v) ? v.map(swap) : v);
      const params = Object.fromEntries(Object.entries(st.params).map(([k, v]) => [k, swap(v)]));
      const tableParam = this.registry.active(st.fn)?.params.find((p) => (p.type === "table" || p.type === "tables") && params[p.name] !== undefined);
      if (tableParam) { const v = params[tableParam.name]; origin.set(st.id ?? `s${i + 1}`, Array.isArray(v) ? v[0] : v); }
      return { ...st, params };
    });
  }

  /** "Yes, and don't ask again": the rules that would stop these calls asking (none for protected actions). */
  rulesFor(steps: { id?: string; fn: string; params: Record<string, unknown> }[]): string[] {
    const facts = this.withOrigins(steps).flatMap((st) => { const m = this.registry.active(st.fn); return m ? [{ ...this.facts(m, st.params), raw: st.params }] : []; });
    if (facts.some((f) => f.fn.protected.length)) return [];
    return rulesToSave(facts);
  }

  async call(fnId: string, params: Record<string, unknown>, opts: CallOptions = {}): Promise<CallOutcome> {
    const m = this.registry.manifest(fnId, opts.draft ? "draft" : "active");
    const seen = new Set<string>();
    if (!params || typeof params !== "object" || Array.isArray(params)) return { status: "error", message: `${fnId} takes its parameters as an object of names and values.` };
    try {
      const out = await this.run(fnId, m, params, opts, seen);
      const shown = m ? await this.scrub(m, params, out, seen) : out;
      if (shown.status === "ok" && shown.result.kind === "data") {
        await this.results.annotate(shown.result.ref, { fn: fnId, params, at: new Date().toISOString(), by: opts.approvedBy ?? (shown.decision.decision === "allow" ? "allowed by your settings" : null) });
      }
      return shown;
    } catch {
      // D6.2 · A call never throws: odd parameters (found by the fuzz tests) end as an error the model can read.
      return { status: "error", message: `${fnId} couldn't read its parameters.` };
    }
  }

  /**
   * D6.3 · What a call gives the model must not hold a value of the tables it touched:
   * a value in a stop or error message becomes "…"; a function written in code whose
   * result has a value as a column name fails (the model reads column names).
   */
  private async scrub(m: FunctionManifest, params: Record<string, unknown>, out: CallOutcome, seen: Set<string>): Promise<CallOutcome> {
    const code = m.code !== undefined;
    const message = out.status === "stopped" ? out.stopped.message : out.status === "error" ? out.message : null;
    if (message === null && !(code && out.status === "ok")) return out;
    const rels = touched(this, params, out);
    if (!rels.size && !seen.size) return out;
    const values = new Set<string>(seen);
    const names: string[] = [];
    for (const [name, sources] of rels) {
      if (out.status === "ok" && name === out.result.ref) continue;
      (await this.secretValues(name, sources)).set.forEach((v) => values.add(v));
      try { const r = resolveTable(name, this.ws, this.results); names.push(r.label, ...r.columns.map((c) => c.name), String(r.result?.rows ?? "")); } catch { /* gone */ }
    }
    // What the model may already know: names, its own arguments, counts.
    // The function's own code too: a column name it writes literally ("status") isn't data.
    const allowed = [...names, JSON.stringify(params), m.id, m.code ?? ""].join("\n");
    if (message !== null) {
      const { text, hits } = redactText(message, values, allowed);
      if (!hits) return out;
      await this.log.add({ at: new Date().toISOString(), fn: m.id, version: m.version, tier: m.tier, params, mode: "default", approvedBy: null, status: out.status === "stopped" ? "stopped" : "error", ms: 0, message: `${hits} value${hits === 1 ? "" : "s"} taken out of the message before it went to the AI.` });
      return out.status === "stopped" ? { ...out, stopped: { ...out.stopped, message: text } } : { ...out, message: text } as CallOutcome;
    }
    if (out.status !== "ok") return out;
    const shown = [...out.shape.columns.map((c) => c.slice(0, c.lastIndexOf(":"))), ...JSON.stringify(out.shape.meta ?? {}).match(/"[^"]*"/g) ?? []].join("\n");
    if (!redactText(shown, values, allowed).hits) return out;
    const message2 = `${m.id}'s result names a column (or more) with a value from the data, so it can't be shown to the AI. Name result columns in the code, not from the data.`;
    await this.log.add({ at: new Date().toISOString(), fn: m.id, version: m.version, tier: m.tier, params, mode: "default", approvedBy: null, status: "error", ms: out.ms, message: message2 });
    return { status: "error", message: message2, trace: out.trace, executed: out.executed };
  }

  /**
   * A table's values the model may not see: all of them at level 0; at level 1 not the
   * category values (text columns with at most 30 different values); at level 2 not those
   * nor the first 5 rows either (D5.13). At most 2,000 rows are read.
   */
  async secretValues(name: string, sources: string[]): Promise<Secrets> {
    const level = await this.disclosureOf(sources);
    const set = new Set<string>();
    try {
      const rel = resolveTable(name, this.ws, this.results);
      const open = new Set<number>();
      if (level >= 1) {
        for (const [i, col] of rel.columns.entries()) {
          if (col.type !== "text") continue;
          const n = await guardedRows(this.con, `SELECT count(DISTINCT "${col.name.replace(/"/g, '""')}") FROM ${rel.name}`, 1);
          if (Number(n[0]?.[0] ?? 99) <= 30) open.add(i);
        }
      }
      const rows = await guardedRows(this.con, `SELECT * FROM ${rel.name} LIMIT 2000`, 2000);
      rows.forEach((row, ri) => {
        if (level >= 2 && ri < 5) return;
        row.forEach((cell, ci) => { if (open.has(ci)) return; for (const v of valueForms(cell)) if (set.size < 20000) set.add(v); });
      });
    } catch { /* a table that can't be read can't leak through us either */ }
    return { sources, level, set };
  }

  private async run(fnId: string, m: FunctionManifest | undefined, params: Record<string, unknown>, opts: CallOptions, seen: Set<string>): Promise<CallOutcome> {
    if (!m) return { status: "error", message: opts.draft ? `${fnId} has no draft.` : `There is no validated function ${fnId}.` };
    const missing = m.params.filter((p) => p.required && (params[p.name] === undefined || params[p.name] === ""));
    if (missing.length) return { status: "error", message: `${fnId} needs ${missing.map((p) => p.name).join(", ")}.` };

    const merged = await this.settings.merged();
    const mode = opts.mode ?? merged.defaultMode;
    const { call, fn } = this.facts(m, params);
    const decision = decide(fn, call, merged, mode, this.env);
    const base = { at: new Date().toISOString(), fn: fnId, version: m.version, tier: m.tier, params, mode };

    if (decision.decision === "deny") { await this.log.add({ ...base, approvedBy: null, status: "denied", ms: 0, message: decision.reason }); return { status: "denied", decision }; }
    if (decision.decision === "plan") { await this.log.add({ ...base, approvedBy: null, status: "planned", ms: 0, message: decision.reason }); return { status: "planned", decision }; }
    if (decision.decision === "ask" && !opts.approvedBy) { await this.log.add({ ...base, approvedBy: null, status: "asked", ms: 0, message: decision.reason }); return { status: "needs_approval", decision }; }
    const approvedBy = decision.decision === "allow" ? (decision.rule ? `rule: ${decision.rule.raw} (${decision.rule.source})` : decision.reason) : opts.approvedBy!;

    const started = performance.now();
    const executed: Executed[] = [];
    const ctx = { ...this.ctx(), executed, dryRun: !!opts.dryRun, seen };
    try {
      if (m.code !== undefined) {
        const out = await runCiscCode(m.code, params, ctx, { allowProtected: !!opts.approvedBy && decision.decision !== "allow", risc: m.tier === "risc" });
        const ms = Math.round(performance.now() - started);
        if (out.stopped) {
          await this.log.add({ ...base, approvedBy, status: "stopped", ms, message: out.stopped.message, executed });
          return { status: "stopped", stopped: out.stopped, decision, trace: out.trace, ms, executed };
        }
        const shape = toShape(out.result!);
        await this.log.add({ ...base, approvedBy, status: "ok", ms, result: shape, executed });
        return { status: "ok", result: out.result!, shape, decision, trace: out.trace, ms, executed };
      }
      const result = await RISC_BY_ID.get(m.id)!.run(params, ctx);
      const ms = Math.round(performance.now() - started);
      const shape = toShape(result);
      // D5.13 · read_columns also shows what the table's disclosure level allows (nothing at level 0).
      if (m.id === "read_columns") {
        const more = await this.disclosed(params.table);
        if (more.level) shape.meta = { ...shape.meta, disclosure: more.level, ...(more.values ? { values: more.values } : {}), ...(more.sample ? { sample: more.sample } : {}) };
      }
      await this.log.add({ ...base, approvedBy, status: "ok", ms, result: shape, executed });
      return { status: "ok", result, shape, decision, ms, executed };
    } catch (e) {
      // Our messages name tables and columns, never values; anything else is replaced (P1, D6.3).
      const message = e instanceof FunctionError ? e.message : "The function failed in the local engine.";
      await this.log.add({ ...base, approvedBy, status: "error", ms: Math.round(performance.now() - started), message, executed });
      return { status: "error", message, executed };
    }
  }

  toShape(ref: string): Shape {
    const r = this.results.get(ref);
    if (!r) throw new FunctionError(`There is no result ${ref}.`);
    return toShape(r);
  }

  /** D4.12 · Run a function's tests: each request goes to the agent, with this function's draft if `draft`. */
  async tests(fnId: string, draft: boolean): Promise<TestResult[]> {
    const m = this.registry.manifest(fnId, draft ? "draft" : "active");
    if (!m) throw new FunctionError(draft ? `${fnId} has no draft.` : `There is no function ${fnId}.`);
    const out: TestResult[] = [];
    for (const t of m.tests) {
      const run = await this.agent(t.request, { draftOf: draft ? fnId : undefined });
      out.push({ name: t.name, ...judge(run, fnId, t), run });
    }
    return out;
  }

  /** Validate the draft: run its tests; it becomes the active version only if all pass. */
  /** The tests of the last validate run, also when it failed. */
  lastValidation: TestResult[] = [];
  async validate(fnId: string): Promise<{ manifest: FunctionManifest; tests: TestResult[] }> {
    this.lastValidation = [];
    const tests = await this.tests(fnId, true);
    this.lastValidation = tests;
    const draft = this.registry.manifest(fnId, "draft");
    let why: string | undefined;
    if (!tests.every((t) => t.pass)) why = "Validate is possible only when every test passes.";
    else if (draft?.tier === "risc") {
      const slow = tests.filter((t) => t.ms > RISC_TEST_MS);
      if (slow.length) {
        why = `A RISC function is quick: each call runs in under ${RISC_TEST_MS / 1000} s (${slow.map((t) => `${t.name}: ${t.ms} ms`).join(", ")}).`;
        for (const t of slow) { t.pass = false; t.message = `The call took ${t.ms} ms; a RISC function runs in under ${RISC_TEST_MS} ms.`; }
      }
    }
    const manifest = await this.registry.validate(fnId, tests.length > 0 && !why, why);
    return { manifest, tests };
  }
}
