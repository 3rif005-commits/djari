// The agent: a request in words → function calls → an answer.
//
// The model sees the functions (their doc comments and inputs), the tables'
// names, columns, types and row counts, and the shape of each result it makes
// (ref, rows, columns). It never sees a value (P1): every call goes through
// Functions.call, which returns results kept on this device, and only their
// shape is put in the conversation.
//
// Used by the studio's chat tests (D4.12): a test is a request, and it passes when
// the agent gets it done using the function under test (judge below).
import { OutboundGuard } from "../functions/redact";
import type { CallOutcome, Functions } from "../functions/service";
import type { Executed, FunctionManifest, ParamSpec, Shape, TestCase } from "../functions/types";
import type { Message, Model, Tool } from "./model";

export interface AgentStep {
  id: string;
  fn: string;
  params: Record<string, unknown>;
  status: "running" | "ok" | "stopped" | "error" | "denied" | "needs_approval" | "planned";
  /** The version called, and whether it was the draft being tested. */
  version?: number;
  draft?: boolean;
  shape?: Shape;
  message?: string;
  ms?: number;
  executed?: Executed[];
}
export type AgentEvent =
  | { type: "start"; model: string; functions: string[] }
  | { type: "step"; step: AgentStep }
  | { type: "text"; text: string }
  | { type: "answer"; text: string }
  | { type: "error"; message: string };
export interface AgentRun { request: string; model: string; steps: AgentStep[]; answer: string | null; error?: string; ms: number }

export interface AgentOptions {
  /** Use this function's draft (the version being tested) instead of its version in use. */
  draftOf?: string;
  onEvent?(e: AgentEvent): void;
  signal?: AbortSignal;
  maxTurns?: number;
  /** D5.10 · Follow a skill: only its functions are offered, its instructions are added. */
  skill?: { id: string; instructions: string; functions: string[] };
}

/** Who approves a call that would ask, during a test in the studio. */
export const TEST_APPROVER = "you, testing in the Studio";

const JSON_TYPE: Record<string, Record<string, unknown>> = {
  table: { type: "string", description: "A table: a file name like sales.csv, a saved table's name, or a result handle like r_3." },
  tables: { type: "array", items: { type: "string" }, description: "Several tables: file names, saved names or result handles." },
  month: { type: "string", description: "A month, written YYYY-MM." },
  column: { type: "string" },
  columns: { type: "array", items: { type: "string" } },
  number: { type: "number" },
  boolean: { type: "boolean" },
  // Examples use placeholders, never a real value: what the model is sent must hold none.
  filter: { type: "object", description: "A filter: {\"column\":\"<column>\",\"op\":\"eq\",\"value\":\"<value>\"}; combine with {\"and\":[…]} or {\"or\":[…]}." },
  sort: { type: "array", items: { type: "object" }, description: "Sort keys: [{\"column\":\"<column>\",\"dir\":\"desc\"}]." },
};

export function toolOf(m: FunctionManifest): Tool {
  const properties: Record<string, unknown> = {};
  for (const p of m.params) properties[p.name] = schemaOf(p);
  return {
    type: "function",
    function: {
      name: m.id,
      description: `${m.description} Returns: ${m.result}`,
      parameters: { type: "object", properties, required: m.params.filter((p) => p.required).map((p) => p.name) },
    },
  };
}
function schemaOf(p: ParamSpec): Record<string, unknown> {
  const base = JSON_TYPE[p.type] ?? { type: "string" };
  const s: Record<string, unknown> = { ...base, description: [p.description, base.description, p.of ? `A column of ${p.of}.` : ""].filter(Boolean).join(" ") };
  if (p.values) s.enum = p.values;
  return s;
}

const SYSTEM = (tables: string) => `You are the assistant inside Djari, a local workspace of tables and notes.
You never see data values. You see only table names, column names and types, row counts, and the shape of each result you make. Do the task by calling functions:
- Each function that makes a table returns a result handle (r_12) with its rows and columns. Pass a handle as the table of the next call.
- Prefer one function that does the whole task over several small steps.
- Never invent values. When you are done, answer in one or two short sentences: what you did, and which result holds the answer (e.g. "The answer is in r_12.").

Tables in the workspace:
${tables || "(none)"}`;

/** The model's text without its thinking, with odd spaces (no-break, narrow, thin: some models write them) made plain. */
export const stripThinking = (s: string | null) => (s ?? "").replace(/<think>[\s\S]*?<\/think>/g, "").replace(/[\u00a0\u2000-\u200a\u202f\u205f\u3000]/g, " ").trim();

export async function runAgent(fns: Functions, model: Model, request: string, opts: AgentOptions = {}): Promise<AgentRun> {
  const started = performance.now();
  const emit = opts.onEvent ?? (() => {});
  const run: AgentRun = { request, model: model.name, steps: [], answer: null, ms: 0 };
  const done = () => { run.ms = Math.round(performance.now() - started); return run; };

  // The functions offered: those in use, with the draft under test in place of its version in use.
  const offered = new Map<string, { m: FunctionManifest; draft: boolean }>();
  for (const e of await fns.listFunctions({ forModel: true, includeDrafts: opts.draftOf })) {
    const draft = e.id === opts.draftOf && !!e.draft;
    const m = draft ? e.draft : e.active;
    if (m && (!opts.skill || opts.skill.functions.includes(e.id))) offered.set(e.id, { m, draft });
  }
  const tools = [...offered.values()].map((o) => toolOf(o.m));
  emit({ type: "start", model: model.name, functions: [...offered.keys()] });

  const tables = fns.tablesForModel().map((t) => `- ${t.name} (${t.rows} rows): ${columnsText(t.columns)}`).join("\n");
  const system = SYSTEM(tables) + (opts.skill ? `\n\nFollow this skill (/${opts.skill.id}):\n${opts.skill.instructions}` : "");
  const messages: Message[] = [{ role: "system", content: system }, { role: "user", content: request }];
  let n = 0;

  // D6.3 · Test chats get the same outbound check as the panel's conversations.
  const guard = new OutboundGuard(fns);
  const allowed = `${system}\n${request}`;
  try {
    for (let turn = 0; turn < (opts.maxTurns ?? 8); turn++) {
      if (guard.size) {
        const sent = messages.slice(2).map((m) => (typeof m.content === "string" ? m.content : "") + ("tool_calls" in m && m.tool_calls ? JSON.stringify(m.tool_calls) : "")).join("\n");
        const { blocked } = await guard.check(sent, allowed);
        if (blocked) { run.error = blocked; break; }
      }
      const reply = await model.complete(messages, tools, opts.signal);
      const text = stripThinking(reply.content);
      if (!reply.tool_calls?.length) {
        run.answer = text || "(no answer)";
        emit({ type: "answer", text: run.answer });
        return done();
      }
      if (text) emit({ type: "text", text });
      messages.push({ role: "assistant", content: reply.content, tool_calls: reply.tool_calls });
      for (const tc of reply.tool_calls) {
        const fn = tc.function.name;
        let params: Record<string, unknown> = {};
        try { params = tc.function.arguments ? JSON.parse(tc.function.arguments) : {}; } catch { /* reported below */ }
        const o = offered.get(fn);
        const step: AgentStep = { id: `#${++n}`, fn, params, status: "running", version: o?.m.version, draft: o?.draft };
        run.steps.push(step);
        emit({ type: "step", step: { ...step } });
        let content: string;
        if (!o) {
          Object.assign(step, { status: "error", message: `There is no function ${fn}.` });
          content = JSON.stringify({ status: "error", message: step.message });
        } else {
          const out: CallOutcome = await fns.call(fn, params, { approvedBy: TEST_APPROVER, draft: o.draft, dryRun: true });
          content = JSON.stringify(describe(out));
          Object.assign(step, fromOutcome(out));
          await guard.remember(params, out);
        }
        emit({ type: "step", step: { ...step } });
        messages.push({ role: "tool", tool_call_id: tc.id, content });
      }
    }
    run.error ??= "The agent took too many steps without answering.";
  } catch (e) {
    run.error = (e as Error).name === "AbortError" ? "Stopped." : (e as Error).message;
  }
  emit({ type: "error", message: run.error! });
  return done();
}

/** Columns as the model reads them: { name, type }, so "units" isn't taken for "units:integer". */
export const forModel = (shape: Shape) => ({ ...shape, columns: shape.columns.map((c) => { const i = c.lastIndexOf(":"); return { name: c.slice(0, i), type: c.slice(i + 1) }; }) });
/** A table's columns in the system message: "units (integer)". */
export const columnsText = (cols: string[]) => cols.map((c) => { const i = c.lastIndexOf(":"); return `${c.slice(0, i)} (${c.slice(i + 1)})`; }).join(", ");

/** What the model is told about a call: its status and the result's shape, never values. */
export function describe(out: CallOutcome): Record<string, unknown> {
  switch (out.status) {
    case "ok": return { status: "ok", result: forModel(out.shape) };
    case "stopped": return { status: "stopped", message: out.stopped.message };
    case "error": return { status: "error", message: out.message };
    default: return { status: out.status, reason: out.decision.reason };
  }
}
export function fromOutcome(out: CallOutcome): Partial<AgentStep> {
  switch (out.status) {
    case "ok": return { status: "ok", shape: out.shape, ms: out.ms, executed: out.executed };
    case "stopped": return { status: "stopped", message: out.stopped.message, ms: out.ms, executed: out.executed };
    case "error": return { status: "error", message: out.message, executed: out.executed };
    default: return { status: out.status, message: out.decision.reason };
  }
}

/** D4.12 · Did the agent get the test's request done using `fnId`? */
export function judge(run: AgentRun, fnId: string, t: TestCase): { pass: boolean; message: string; ms: number } {
  const mine = run.steps.filter((s) => s.fn === fnId);
  const ms = Math.max(0, ...mine.map((s) => s.ms ?? 0));
  const fail = (message: string) => ({ pass: false, message, ms });
  if (!mine.length) {
    const used = [...new Set(run.steps.map((s) => s.fn))];
    return fail(run.error ?? `The agent didn't use ${fnId}${used.length ? ` (it used ${used.join(", ")})` : ""}.`);
  }
  if (t.expect.stop !== undefined) {
    const s = mine.find((x) => x.status === "stopped");
    if (!s) return fail(`${fnId} didn't stop with "${t.expect.stop}".`);
    return s.message === t.expect.stop ? { pass: true, message: `${fnId} stopped as expected.`, ms } : fail(`${fnId} stopped with "${s.message}", not "${t.expect.stop}".`);
  }
  const ok = [...mine].reverse().find((x) => x.status === "ok");
  if (!ok) { const why = mine[mine.length - 1].message ?? mine[mine.length - 1].status; return fail(`${fnId} was used but didn't succeed: ${why}${/[.!?]$/.test(why) ? "" : "."}`); }
  const sh = ok.shape!;
  const names = sh.columns.map((c) => c.split(":")[0]);
  if (t.expect.rows !== undefined && sh.rows !== t.expect.rows) return fail(`${fnId} gave ${sh.rows} row${sh.rows === 1 ? "" : "s"}, expected ${t.expect.rows}.`);
  if (t.expect.columns && names.join(", ") !== t.expect.columns.join(", ")) return fail(`${fnId} gave columns ${names.join(", ") || "(none)"}, expected ${t.expect.columns.join(", ")}.`);
  if (run.error) return fail(run.error);
  // A function that gives facts (no table) has no rows to report.
  if (!names.length && sh.rows === 0) return { pass: true, message: `Used ${fnId}.`, ms };
  return { pass: true, message: `Used ${fnId}: ${sh.rows} row${sh.rows === 1 ? "" : "s"}${names.length ? ` · ${names.join(", ")}` : ""}.`, ms };
}
