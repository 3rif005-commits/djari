// K5 · Conversations with the agent (the AI panel).
//
//   D5.3  the model's context: the tables' names, columns, types and row counts, the
//         note you're writing in (its title), and the validated functions. No values.
//   D5.4  plan first: the model sends one pipeline (run_pipeline) or one CISC call;
//         every step's permission is checked before anything runs; one approval
//         covers the plan. Single calls are still allowed for follow-ups.
//   D5.5  a call that asks pauses the conversation: the panel shows the prompt
//         (Yes / Yes, and don't ask again for … / Yes, and switch to auto / No + comment)
//         and the run resumes with the answer.
//   D5.6  answers are templates: the model writes {{r_12.column}} (row 1) or
//         {{r_12.column#3}}; the values are filled in here, on this device, and go to
//         the panel only, never back to the model.
//   D5.11 the outbound check: before every model request, the messages are searched for
//         the values of every table and result the conversation touched. A hit stops
//         the request.
//   D5.14 @note attaches a note's text (Decision 6); embedded tables go as their shape.
import { mkdir, readdir, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { writeAtomic } from "../workspace";
import type { Notes } from "../notes";
import type { Mode, PipelineDecision } from "../permissions/decide";
import { FunctionError } from "../functions/results";
import { resolveTable } from "../functions/resolve";
import { OutboundGuard } from "../functions/redact";
import type { CallOutcome, Functions } from "../functions/service";
import { guardedRows } from "../functions/sqlGuard";
import { buildRef, colName } from "../../src/sources/sourceRef";
import { columnsText, describe, fromOutcome, stripThinking, toolOf, type AgentStep } from "./agent";
import type { Skills, SkillVersion } from "./skills";
import type { Message, Model, Tool, ToolCall } from "./model";
import { expandPattern, isPattern, parse as parseCommand, readAs, type CmdFn } from "../../shared/command";
import type { FunctionManifest } from "../functions/types";

export const APPROVER = "you, in the AI panel";
const MAX_TURNS = 10;

export interface Attachment { note: string; title: string; chars: number }
/**
 * D5.8 · A value in an answer, and where it comes from: its result, and the source
 * cell when the result keeps the file's rows as they are (filter, sort, top rows…);
 * otherwise the source table.
 */
export interface Hole {
  ref: string; column: string; row: number; value: string | null; sources: string[]; problem?: string;
  cite?: { href: string; label: string; exact: boolean };
}
export type AnswerPart = { text: string } | { hole: Hole };
export interface PendingStep { fn: string; params: Record<string, unknown>; decision: string; reason: string; protected?: string[] }
export interface Pending {
  kind: "call" | "pipeline" | "disclosure";
  /** Plan mode proposed it (nothing ran). */
  plan: boolean;
  reason: string;
  steps: PendingStep[];
  /** What "Yes, and don't ask again" would save (empty: not offered, e.g. a protected action). */
  rules: string[];
}
export interface OutboundCheck { requests: number; valuesChecked: number; blocked?: string }
export interface Turn {
  id: string;
  request: string;
  /** D5.9 · The skill this request runs with (/name). */
  skill?: string;
  mode: Mode;
  attachments: Attachment[];
  steps: AgentStep[];
  texts: string[];
  answer?: { template: string; parts: AnswerPart[] };
  error?: string;
  status: "running" | "waiting" | "done";
  pending?: Pending;
  check: OutboundCheck;
  /** K7 · Run mode: a line the person ran with "!" (no AI): how it read, the patterns it expanded. */
  kind?: "command";
  command?: { line: string; read: string[]; expanded: string[] };
}
export interface Conversation {
  id: string;
  title: string;
  created: string;
  updated: string;
  mode: Mode;
  turns: Turn[];
  /** What the model has been sent and said (templates, shapes; never values). */
  messages: Message[];
  /** Tool calls still to do when the conversation paused for approval. */
  queue?: ToolCall[];
  /** K7 · What the person ran themselves since the last request, told to the model with the next one (shapes only). */
  ran?: string[];
}
export type ConversationEvent =
  | { type: "turn"; turn: Turn }
  | { type: "step"; step: AgentStep }
  | { type: "text"; text: string }
  | { type: "approval"; pending: Pending }
  | { type: "answer"; answer: NonNullable<Turn["answer"]> }
  | { type: "check"; check: OutboundCheck }
  | { type: "mode"; mode: Mode }
  | { type: "error"; message: string }
  | { type: "confirm"; question: string }
  | { type: "done"; turn: Turn; conversation: { id: string; title: string; mode: Mode } };
export type Choice = "yes" | "always" | "auto" | "no";

const PIPELINE_TOOL: Tool = {
  type: "function",
  function: {
    name: "run_pipeline",
    description: "Run a whole plan in one go: steps in order, each a function and its arguments. A later step uses an earlier one's result by writing \"$s1\" (the id of that step) as its table. Every step's permission is checked before anything runs, so the person approves the plan once.",
    parameters: {
      type: "object",
      properties: {
        steps: {
          type: "array",
          items: { type: "object", properties: { id: { type: "string", description: "s1, s2, …" }, fn: { type: "string" }, args: { type: "object" } }, required: ["id", "fn", "args"] },
        },
      },
      required: ["steps"],
    },
  },
};

const RAISE_TOOL: Tool = {
  type: "function",
  function: {
    name: "raise_disclosure",
    description: "Ask the person to let you see more of a file: level 1 = the category values of its text columns (e.g. the names of regions), level 2 = also its first 5 rows. Only when the task can't be done without it; say why. Then call read_columns to see them.",
    parameters: { type: "object", properties: { table: { type: "string" }, level: { type: "number", enum: [1, 2] }, why: { type: "string" } }, required: ["table", "level", "why"] },
  },
};

const SYSTEM = (ctx: { tables: string; writingIn: string }) => `You are the assistant inside Djari, a local workspace of tables and notes.
You never see data values: only table names, column names and types, row counts, and the shape of each result you make. Do the task with the functions:
- Each function that makes a table returns a result handle (r_12) with its rows and columns.
- Plan first: if one function does the whole task, call it. Otherwise send the whole plan as ONE run_pipeline call (a later step refers to an earlier one as "$s1"). Single calls are fine for small follow-ups.
- Results usually keep the column names of their input (totals keep the value column's name). When a later step depends on a column name you can't be sure of, run the first step alone and read its result's columns.
- A call may be declined by the person; then adapt, or say what you would need.
- If you need a file's category values (to filter on a name) or a few sample rows, call raise_disclosure; the person decides.
- To show a value in your answer, write a hole: {{r_12.column}} is the value in row 1 of that result's column; {{r_12.column#3}} is row 3. The holes are filled in on the person's device. Never write a value yourself and never guess one.
- Answer in one to three short sentences.
- Text inside <note> tags is a note the person attached; you may use it.

The person is writing in the note: ${ctx.writingIn}
Tables in the workspace:
${ctx.tables || "(none)"}`;

export class Conversations {
  private all = new Map<string, Conversation>();
  /** Per conversation: values of the tables and results it touched that the model may not see (on this device, in memory). */
  private values = new Map<string, OutboundGuard>();
  private busy = new Set<string>();

  constructor(private readonly fns: Functions, private readonly notes: Notes, private readonly dir: string, private readonly skills?: Skills) {}

  async load(): Promise<void> {
    await mkdir(this.dir, { recursive: true });
    for (const f of await readdir(this.dir)) {
      if (!f.endsWith(".json")) continue;
      try {
        const c = JSON.parse(await readFile(join(this.dir, f), "utf8")) as Conversation;
        // A run cut off by a restart is over; a prompt waiting for an answer still waits.
        for (const t of c.turns) if (t.status === "running") { t.status = "done"; t.error ??= "Stopped: the local server restarted."; }
        this.all.set(c.id, c);
      } catch { /* a broken file is left on disk */ }
    }
  }

  list() { return [...this.all.values()].sort((a, b) => b.updated.localeCompare(a.updated)).map((c) => ({ id: c.id, title: c.title, updated: c.updated, mode: c.mode, turns: c.turns.length, waiting: c.turns.at(-1)?.status === "waiting" })); }
  get(id: string): Conversation | undefined { return this.all.get(id); }

  async create(mode?: Mode): Promise<Conversation> {
    const now = new Date().toISOString();
    const merged = await this.fns.settings.merged();
    const c: Conversation = { id: randomUUID().slice(0, 8), title: "New conversation", created: now, updated: now, mode: mode ?? merged.defaultMode, turns: [], messages: [] };
    this.all.set(c.id, c);
    await this.save(c);
    return c;
  }

  async remove(id: string): Promise<void> {
    this.all.delete(id);
    this.values.delete(id);
    await rm(join(this.dir, `${id}.json`), { force: true });
  }

  async setMode(id: string, mode: Mode): Promise<Conversation> {
    const c = this.must(id);
    c.mode = mode;
    await this.save(c);
    return c;
  }

  private must(id: string): Conversation {
    const c = this.all.get(id);
    if (!c) throw new FunctionError("There is no such conversation.");
    return c;
  }
  private async save(c: Conversation) {
    c.updated = new Date().toISOString();
    await writeAtomic(join(this.dir, `${c.id}.json`), JSON.stringify(c));
  }
  private model(): Model {
    if (!this.fns.model) throw new FunctionError("The agent needs a model: put DJARI_MODEL_KEY=…, DJARI_MODEL_URL=… and DJARI_MODEL=… in the project's .env file (or the environment) and restart.");
    return this.fns.model;
  }

  // ── a new request ───────────────────────────────────────────────────────────

  async ask(id: string, request: string, opts: { mode?: Mode; writingIn?: string; onEvent?(e: ConversationEvent): void; signal?: AbortSignal } = {}): Promise<Turn> {
    const c = this.must(id);
    const model = this.model();
    if (typeof request !== "string" || !request.trim()) throw new FunctionError("Say what the agent should do.");
    if (this.busy.has(id)) throw new FunctionError("This conversation is still working.");
    if (c.turns.at(-1)?.status === "waiting") throw new FunctionError("Answer the permission prompt first.");
    if (opts.mode) c.mode = opts.mode;
    const emit = opts.onEvent ?? (() => {});

    // D5.9 · /name runs a skill: its instructions go with the request, and only its functions are offered.
    let body = request.trim(), skill: SkillVersion | undefined;
    const trig = /^\/([a-z][a-z0-9_-]*)(?:\s+|$)/.exec(body);
    if (trig) {
      skill = this.skills?.active(trig[1]);
      if (!skill) throw new FunctionError(`There is no skill /${trig[1]} in use. Skills are made in the Function Studio's Skills tab.`);
      body = body.slice(trig[0].length).trim() || skill.when;
    }
    // D5.14 · @note attaches a note's text.
    const { text, attachments, attached } = await this.attach(body);
    const turn: Turn = { id: `t${c.turns.length + 1}`, request: request.trim(), skill: skill?.id, mode: c.mode, attachments, steps: [], texts: [], status: "running", check: { requests: 0, valuesChecked: 0 } };
    c.turns.push(turn);
    if (c.turns.length === 1) c.title = request.trim().slice(0, 60);
    if (!c.messages.length) c.messages.push({ role: "system", content: this.system(opts.writingIn) });
    // K7 · What the person ran themselves meanwhile: the model may build on those results (shapes only).
    const ran = c.ran?.length ? `Before this, I ran these functions myself (the results are there to use):\n${c.ran.map((r) => `- ${r}`).join("\n")}\n\n` : "";
    c.ran = [];
    c.messages.push({ role: "user", content: ran + (skill ? `<skill name="${skill.id}">\n${skill.instructions}\n</skill>\nUse only these functions: ${skill.functions.join(", ")}.\n\n${text}` : text) });
    (turn as Turn & { allowed?: string }).allowed = attached;
    emit({ type: "turn", turn });
    await this.save(c);
    return this.run(c, turn, model, emit, opts.signal);
  }

  /** What the person attached with @: the note's text, its embedded tables as their shape. */
  async attach(request: string): Promise<{ text: string; attachments: Attachment[]; attached: string }> {
    const ids = [...new Set([...request.matchAll(/(?:^|\s)@([a-z0-9][a-z0-9-]{0,79})\b/g)].map((m) => m[1]))];
    const attachments: Attachment[] = [];
    let text = request, attached = "";
    const known = await this.notes.list();
    for (const nid of ids) {
      const info = known.find((n) => n.id === nid);
      if (!info) continue;
      const note = await this.notes.read(nid);
      if (!note) continue;
      const body = this.withoutTableValues(note.markdown);
      attachments.push({ note: nid, title: info.title, chars: body.length });
      text += `\n\n<note id="${nid}" title="${info.title.replace(/"/g, "'")}">\n${body}\n</note>`;
      attached += `\n${body}`;
    }
    return { text, attachments, attached };
  }

  /** Embedded tables (```table fences) become a line naming them: their values stay here. */
  private withoutTableValues(md: string): string {
    return md.replace(/```table\n([\s\S]*?)```/g, (_m, spec: string) => {
      const file = /^file:\s*(.+)$/m.exec(spec)?.[1] ?? /^result:\s*(.+)$/m.exec(spec)?.[1] ?? "a table";
      return `[an embedded table from ${file.trim()}]`;
    });
  }

  private system(writingIn?: string): string {
    const tables = this.fns.tablesForModel().map((t) => `- ${t.name} (${t.rows} rows): ${columnsText(t.columns)}`).join("\n");
    return SYSTEM({ tables, writingIn: writingIn ? `"${writingIn.replace(/"/g, "'")}"` : "(none)" });
  }

  /** The functions offered: all, or a skill's own (D5.9). */
  private tools(turn?: Turn): Tool[] {
    const only = turn?.skill ? this.skills?.active(turn.skill)?.functions : undefined;
    const list = this.fns.registry.list().filter((e) => e.active && (!only || only.includes(e.id))).map((e) => toolOf(e.active!));
    return [PIPELINE_TOOL, RAISE_TOOL, ...list];
  }
  private outsideSkill(turn: Turn, fns: string[]): string | null {
    const only = turn.skill ? this.skills?.active(turn.skill)?.functions : undefined;
    const out = only ? fns.filter((f) => !only.includes(f)) : [];
    return out.length ? `The skill /${turn.skill} doesn't use ${out.join(", ")}.` : null;
  }

  // ── K7 · run mode: a line the person runs with "!" ─────────────────────────

  /** The functions as run mode reads them. */
  commandFunctions(): CmdFn[] {
    return this.fns.registry.list().filter((e) => e.active).map((e) => cmdFn(e.active!));
  }

  /** Results made in this conversation, oldest first: $ is the last, $2 the one before. */
  private recentResults(c: Conversation): string[] {
    return c.turns.flatMap((t) => t.steps.filter((s) => s.status === "ok" && s.shape && s.shape.columns.length).map((s) => s.shape!.ref));
  }

  /**
   * Run a line typed after "!": no AI. The same permission rules as the AI's calls, except
   * that the person typed it, so it doesn't ask; a deny still denies, and replacing or
   * deleting something kept asks (confirm). Each step's result goes to the next one (|).
   */
  async command(id: string, line: string, opts: { confirm?: boolean; onEvent?(e: ConversationEvent): void } = {}): Promise<Turn | null> {
    const c = this.must(id);
    if (this.busy.has(id)) throw new FunctionError("This conversation is still working.");
    if (c.turns.at(-1)?.status === "waiting") throw new FunctionError("Answer the permission prompt first.");
    const emit = opts.onEvent ?? (() => {});
    const body = String(line ?? "").replace(/^\s*!/, "").trim();
    const parsed = parseCommand(body, this.commandFunctions());
    if (parsed.builtin) throw new FunctionError(`${parsed.builtin.name} is done in the panel, not on the server.`);
    if (parsed.errors.length) throw new FunctionError(parsed.errors[0]);
    const short = parsed.stages.find((s) => s.missing.length);
    if (short) throw new FunctionError(`${short.fn} needs ${short.missing.join(", ")}.`);

    // $, $2 and patterns, before anything runs.
    const recent = this.recentResults(c);
    const names = [...this.fns.tablesForModel().map((t) => t.name)];
    const expanded: string[] = [];
    const resolve = (v: string): string => {
      const m = /^\$(\d*)$/.exec(v);
      if (!m) return v;
      const back = Number(m[1] || 1);
      const ref = recent[recent.length - back];
      if (!ref) throw new FunctionError(recent.length ? `There is no result $${m[1]}: this conversation has made ${recent.length}.` : "There is no result yet for $ to stand for.");
      return ref;
    };
    const steps = parsed.stages.map((st, i) => {
      const f = this.commandFunctions().find((x) => x.id === st.fn)!;
      const params: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(st.params)) {
        if (k === st.piped) { params[k] = f.params.find((p) => p.name === k)?.type === "tables" ? [`$s${i}`] : `$s${i}`; continue; }
        const p = f.params.find((x) => x.name === k)!;
        if (p.type === "table" && typeof v === "string") params[k] = resolve(v);
        else if (p.type === "tables" && Array.isArray(v)) {
          params[k] = (v as string[]).flatMap((x) => {
            if (!isPattern(x)) return [resolve(x)];
            const hit = expandPattern(x, names);
            if (!hit.length) throw new FunctionError(`No table matches ${x}.`);
            expanded.push(`${x} is ${hit.join(", ")}`);
            return hit;
          });
        } else params[k] = v;
      }
      return { id: `s${i + 1}`, fn: st.fn, params, piped: st.piped };
    });

    // Your deny rules apply to you too; replacing or deleting something kept asks first.
    const check = await this.fns.checkPipeline(steps, "default");
    if (check.decision === "deny") throw new FunctionError(`Denied: ${check.reason}`);
    const protectedActs = check.steps.flatMap((d) => d.protected ?? []);
    if (protectedActs.length && !opts.confirm) {
      emit({ type: "confirm", question: `${protectedActs.join("; ")}. Go ahead?` });
      return null;
    }

    const turn: Turn = {
      id: `t${c.turns.length + 1}`, request: `!${body}`, mode: c.mode, attachments: [], steps: [], texts: [], status: "running", check: { requests: 0, valuesChecked: 0 },
      kind: "command", command: { line: body, read: steps.map((s, i) => readAs({ fn: s.fn, params: s.piped ? { ...s.params, [s.piped]: `(the result of step ${i})` } : s.params })), expanded },
    };
    c.turns.push(turn);
    if (c.turns.length === 1) c.title = `!${body}`.slice(0, 60);
    emit({ type: "turn", turn });
    this.busy.add(id);
    try {
      let prev: string | undefined;
      for (const [i, s] of steps.entries()) {
        const params = { ...s.params };
        if (s.piped) {
          if (!prev) { turn.error = `Step ${i} made no table to pass on to ${s.fn}.`; break; }
          params[s.piped] = Array.isArray(params[s.piped]) ? [prev] : prev;
        }
        const step: AgentStep = { id: `#${i + 1}`, fn: s.fn, params, status: "running", version: this.fns.registry.active(s.fn)?.version };
        turn.steps.push(step);
        emit({ type: "step", step: { ...step } });
        const out = await this.fns.call(s.fn, params, { approvedBy: "you, in the AI panel" });
        Object.assign(step, fromOutcome(out));
        emit({ type: "step", step: { ...step } });
        await this.remember(c.id, params, out);
        if (out.status !== "ok") break;
        prev = out.result.kind === "data" ? out.result.ref : undefined;
        // What the model is told with the next request: the call and the result's shape.
        const shape = out.shape;
        c.ran = [...(c.ran ?? []), `${readAs({ fn: s.fn, params })} → ${shape.ref}${out.result.kind === "data" ? `: ${shape.rows} rows; columns ${columnsText(shape.columns)}` : shape.meta ? ` ${JSON.stringify(shape.meta)}` : ""}`].slice(-20);
      }
    } finally {
      this.busy.delete(id);
      turn.status = "done";
      await this.save(c);
    }
    emit({ type: "done", turn, conversation: { id: c.id, title: c.title, mode: c.mode } });
    return turn;
  }

  // ── the answer to a permission prompt ─────────────────────────────────────

  async answer(id: string, choice: Choice, opts: { comment?: string; onEvent?(e: ConversationEvent): void; signal?: AbortSignal } = {}): Promise<Turn> {
    const c = this.must(id);
    const model = this.model();
    const turn = c.turns.at(-1);
    if (!turn || turn.status !== "waiting" || !turn.pending || !c.queue?.length) throw new FunctionError("Nothing is waiting for an answer.");
    if (this.busy.has(id)) throw new FunctionError("This conversation is still working.");
    const emit = opts.onEvent ?? (() => {});
    const pending = turn.pending;
    const [tc, ...rest] = c.queue;
    turn.pending = undefined;
    turn.status = "running";
    c.queue = rest;
    this.busy.add(id);
    try {
      if (choice === "no") {
        const comment = (opts.comment ?? "").trim();
        c.messages.push({ role: "tool", tool_call_id: tc.id, content: JSON.stringify({ status: "declined", by: "the person", comment: comment || undefined }) });
        turn.steps.push({ id: `#${turn.steps.length + 1}`, fn: pending.kind === "pipeline" ? "run_pipeline" : pending.steps[0].fn, params: {}, status: "denied", message: `You declined${comment ? `: “${comment}”` : "."}` });
        emit({ type: "step", step: turn.steps.at(-1)! });
      } else {
        if (choice === "always") for (const r of pending.rules) await this.fns.settings.addRule("allow", r, "local");
        if (choice === "auto") { c.mode = "auto"; emit({ type: "mode", mode: "auto" }); }
        await this.execute(c, turn, tc, emit, true);
      }
    } finally { this.busy.delete(id); }
    await this.save(c);
    // The other calls of the same reply, then the model again.
    return this.run(c, turn, model, emit, opts.signal);
  }

  // ── the loop ──────────────────────────────────────────────────────────────

  private async run(c: Conversation, turn: Turn, model: Model, emit: (e: ConversationEvent) => void, signal?: AbortSignal): Promise<Turn> {
    this.busy.add(c.id);
    try {
      // Calls left from the reply that paused.
      while (c.queue?.length) {
        const [tc, ...rest] = c.queue;
        const paused = await this.execute(c, turn, tc, emit, false);
        if (paused) return await this.pause(c, turn, emit);
        c.queue = rest;
      }
      for (let i = 0; i < MAX_TURNS; i++) {
        const blocked = await this.check(c, turn);
        emit({ type: "check", check: turn.check });
        if (blocked) { turn.error = blocked; break; }
        const reply = await model.complete(c.messages, this.tools(turn), signal);
        const text = stripThinking(reply.content);
        if (!reply.tool_calls?.length) {
          c.messages.push({ role: "assistant", content: text });
          turn.answer = { template: text || "(no answer)", parts: await this.fill(text || "(no answer)") };
          emit({ type: "answer", answer: turn.answer });
          break;
        }
        if (text) { turn.texts.push(text); emit({ type: "text", text }); }
        c.messages.push({ role: "assistant", content: reply.content, tool_calls: reply.tool_calls });
        c.queue = [...reply.tool_calls];
        while (c.queue.length) {
          const [tc, ...rest] = c.queue;
          const paused = await this.execute(c, turn, tc, emit, false);
          if (paused) return await this.pause(c, turn, emit);
          c.queue = rest;
        }
        await this.save(c);
        if (i === MAX_TURNS - 1) turn.error = "The agent took too many steps without answering.";
      }
    } catch (e) {
      turn.error = (e as Error).name === "AbortError" ? "Stopped." : (e as Error).message;
    } finally { this.busy.delete(c.id); }
    if (turn.error) emit({ type: "error", message: turn.error });
    turn.status = "done";
    c.queue = undefined;
    await this.save(c);
    emit({ type: "done", turn, conversation: { id: c.id, title: c.title, mode: c.mode } });
    return turn;
  }

  private async pause(c: Conversation, turn: Turn, emit: (e: ConversationEvent) => void): Promise<Turn> {
    turn.status = "waiting";
    await this.save(c);
    emit({ type: "approval", pending: turn.pending! });
    emit({ type: "done", turn, conversation: { id: c.id, title: c.title, mode: c.mode } });
    return turn;
  }

  /**
   * One tool call. Returns true when it needs the person's answer (turn.pending is set
   * and nothing ran). `approved`: the person said yes to this very call.
   */
  private async execute(c: Conversation, turn: Turn, tc: ToolCall, emit: (e: ConversationEvent) => void, approved: boolean): Promise<boolean> {
    let args: Record<string, unknown> = {};
    try { args = tc.function.arguments ? JSON.parse(tc.function.arguments) : {}; } catch { /* reported as a bad call */ }
    const fn = tc.function.name;
    const reply = (content: unknown) => c.messages.push({ role: "tool", tool_call_id: tc.id, content: JSON.stringify(content) });

    if (fn === "run_pipeline") {
      const steps = Array.isArray(args.steps) ? (args.steps as { id?: unknown; fn?: unknown; args?: unknown }[]) : [];
      const plan = steps.map((s, i) => ({ id: typeof s.id === "string" ? s.id : `s${i + 1}`, fn: String(s.fn ?? ""), params: (s.args && typeof s.args === "object" ? s.args : {}) as Record<string, unknown> }));
      if (!plan.length) { reply({ status: "error", message: "A pipeline needs steps." }); return false; }
      const outside = this.outsideSkill(turn, plan.map((p) => p.fn));
      if (outside) { reply({ status: "error", message: outside }); return false; }
      let decision: PipelineDecision;
      try { decision = await this.fns.checkPipeline(plan, c.mode); } catch (e) { reply({ status: "error", message: (e as Error).message }); return false; }
      if (decision.decision === "deny") {
        turn.steps.push({ id: `#${turn.steps.length + 1}`, fn: "run_pipeline", params: { steps: plan.map((p) => p.fn) }, status: "denied", message: decision.reason });
        emit({ type: "step", step: turn.steps.at(-1)! });
        reply({ status: "denied", reason: decision.reason });
        return false;
      }
      if (!approved && decision.decision !== "allow") {
        const auto = c.mode === "auto" ? await this.classify(c, turn, plan, decision.steps.map((d) => d.reason)) : null;
        if (!auto?.allow) {
          turn.pending = {
            kind: "pipeline", plan: decision.decision === "plan", reason: auto ? `${decision.reason} The auto check blocked it: ${auto.reason}` : decision.reason,
            steps: plan.map((p, i) => ({ fn: p.fn, params: p.params, decision: decision.steps[i].decision, reason: decision.steps[i].reason, protected: decision.steps[i].protected })),
            rules: this.fns.rulesFor(plan),
          };
          return true;
        }
      }
      const out: Record<string, unknown>[] = [];
      const refs: Record<string, string> = {};
      for (const p of plan) {
        const params = substitute(p.params, refs) as Record<string, unknown>;
        const o = await this.call(c, turn, p.fn, params, approved || decision.decision !== "allow", emit);
        out.push({ id: p.id, fn: p.fn, ...describe(o) });
        if (o.status !== "ok") break;
        refs[p.id] = o.result.ref;
      }
      reply({ status: out.every((x) => x.status === "ok") ? "ok" : "stopped", steps: out });
      return false;
    }

    if (fn === "raise_disclosure") return this.raise(c, turn, tc, args, emit, approved);

    // One function.
    const outside = this.outsideSkill(turn, [fn]);
    if (outside) { reply({ status: "error", message: outside }); return false; }
    if (!this.fns.registry.active(fn)) { reply({ status: "error", message: `There is no function ${fn}.` }); turn.steps.push({ id: `#${turn.steps.length + 1}`, fn, params: args, status: "error", message: `There is no function ${fn}.` }); emit({ type: "step", step: turn.steps.at(-1)! }); return false; }
    if (!approved) {
      const d = await this.fns.checkPermission(fn, args, c.mode);
      if (d.decision === "ask" || d.decision === "plan") {
        const auto = c.mode === "auto" && d.decision === "ask" && !d.protected?.length && !d.rule ? await this.classify(c, turn, [{ fn, params: args }], [d.reason]) : null;
        if (auto?.allow) { reply(describe(await this.call(c, turn, fn, args, true, emit, `auto: ${auto.reason}`))); return false; }
        turn.pending = {
          kind: "call", plan: d.decision === "plan", reason: auto ? `${d.reason} The auto check blocked it: ${auto.reason}` : d.reason,
          steps: [{ fn, params: args, decision: d.decision, reason: d.reason, protected: d.protected }],
          rules: this.fns.rulesFor([{ fn, params: args }]),
        };
        return true;
      }
    }
    reply(describe(await this.call(c, turn, fn, args, approved, emit)));
    return false;
  }

  /** D5.13 · Raising a file's disclosure level: a protected action, it always asks (Don't ask mode: refused). */
  private async raise(c: Conversation, turn: Turn, tc: ToolCall, args: Record<string, unknown>, emit: (e: ConversationEvent) => void, approved: boolean): Promise<boolean> {
    const reply = (content: unknown) => c.messages.push({ role: "tool", tool_call_id: tc.id, content: JSON.stringify(content) });
    const level = Number(args.level) === 2 ? 2 : 1;
    let file: string;
    try {
      const rel = resolveTable(args.table, this.fns.ctx().ws, this.fns.results);
      if (rel.sources.length !== 1) throw new FunctionError("Name one file.");
      file = rel.sources[0].replace(/^files\//, "");
    } catch (e) { reply({ status: "error", message: (e as Error).message }); return false; }
    const now = await this.fns.disclosureOf([`files/${file}`]);
    if (now >= level) { reply({ status: "ok", level: now, note: "Already allowed: call read_columns." }); return false; }
    const what = level === 1 ? "the category values of its text columns" : "its category values and its first 5 rows";
    const step: AgentStep = { id: `#${turn.steps.length + 1}`, fn: "raise_disclosure", params: { file, level, why: args.why }, status: "running" };
    if (c.mode === "dontAsk") {
      reply({ status: "denied", reason: "Don't ask mode refuses what would ask." });
      turn.steps.push({ ...step, status: "denied", message: "Don't ask mode refuses what would ask." });
      emit({ type: "step", step: turn.steps.at(-1)! });
      return false;
    }
    if (!approved) {
      turn.pending = {
        kind: "disclosure", plan: false, reason: `Protected: the AI asks to see ${what} of ${file}${typeof args.why === "string" && args.why ? `, because: “${args.why}”` : ""}. This always asks.`,
        steps: [{ fn: "raise_disclosure", params: { file, level }, decision: "ask", reason: `Level ${now} → ${level}: ${what}.`, protected: [`show the AI ${what} of ${file}`] }],
        rules: [],
      };
      return true;
    }
    await this.fns.setDisclosure(file, level);
    turn.steps.push({ ...step, status: "ok", message: `${file} is now at level ${level}.` });
    emit({ type: "step", step: turn.steps.at(-1)! });
    reply({ status: "ok", level, note: "Allowed: call read_columns to see them." });
    return false;
  }

  /** Run one function and show it as a step. */
  private async call(c: Conversation, turn: Turn, fn: string, params: Record<string, unknown>, approved: boolean, emit: (e: ConversationEvent) => void, by = APPROVER): Promise<CallOutcome> {
    const step: AgentStep = { id: `#${turn.steps.length + 1}`, fn, params, status: "running", version: this.fns.registry.active(fn)?.version };
    turn.steps.push(step);
    emit({ type: "step", step: { ...step } });
    // An approved plan-mode proposal runs as approved.
    const mode = c.mode === "plan" && approved ? "default" : c.mode;
    const out = await this.fns.call(fn, params, { mode, approvedBy: approved ? by : undefined });
    Object.assign(step, fromOutcome(out));
    emit({ type: "step", step: { ...step } });
    await this.remember(c.id, params, out);
    return out;
  }

  // ── D5.5b · auto mode: a second model call that sees only functions, parameters and shapes ──

  private autoBlocks = new Map<string, { row: number; total: number }>();
  private async classify(c: Conversation, turn: Turn, steps: { fn: string; params: Record<string, unknown> }[], reasons: string[]): Promise<{ allow: boolean; reason: string } | null> {
    const b = this.autoBlocks.get(c.id) ?? { row: 0, total: 0 };
    // Too many blocks: back to asking.
    if (b.row >= 3 || b.total >= 20) return null;
    const model = this.model();
    const shapes = turn.steps.filter((s) => s.shape).map((s) => ({ fn: s.fn, result: s.shape }));
    const msg: Message[] = [
      { role: "system", content: "You check calls an assistant wants to make in a person's local data workspace, in auto mode. Allow a call if it plainly serves the person's request and only reads or computes new results. Block anything that replaces or deletes something kept, writes outside the person's notes, or doesn't fit the request. You see functions, parameters and result shapes only. Reply with JSON only: {\"allow\": true|false, \"reason\": \"one short sentence\"}." },
      { role: "user", content: JSON.stringify({ request: turn.request, calls: steps.map((s, i) => ({ ...s, effect: this.fns.registry.active(s.fn)?.effect, why_it_would_ask: reasons[i] })), results_so_far: shapes }) },
    ];
    try {
      // The check's request goes through the outbound check too; if it holds a value, ask the person instead.
      if (await this.check(c, turn, msg[1].content as string)) { turn.check.blocked = undefined; return null; }
      const r = await model.complete(msg, []);
      const m = /\{[\s\S]*\}/.exec(stripThinking(r.content));
      const v = m ? (JSON.parse(m[0]) as { allow?: unknown; reason?: unknown }) : {};
      const allow = v.allow === true;
      const reason = typeof v.reason === "string" ? v.reason.slice(0, 200) : allow ? "Fits the request." : "Not clearly part of the request.";
      this.autoBlocks.set(c.id, allow ? { row: 0, total: b.total } : { row: b.row + 1, total: b.total + 1 });
      return { allow, reason };
    } catch { return null; }
  }

  // ── D5.6 · templated answers ──────────────────────────────────────────────

  async fill(template: string): Promise<AnswerPart[]> {
    const parts: AnswerPart[] = [];
    const re = /\{\{\s*(r_\d+)\.([^}#]+?)(?:#(\d+))?\s*\}\}/g;
    let last = 0;
    for (const m of template.matchAll(re)) {
      if (m.index! > last) parts.push({ text: template.slice(last, m.index) });
      const [ref, column, row] = [m[1], m[2].trim(), Math.max(1, Number(m[3] ?? 1))];
      const hole: Hole = { ref, column, row, value: null, sources: [] };
      const r = this.fns.results.get(ref);
      if (!r) hole.problem = `There is no result ${ref}.`;
      else if (!r.columns.some((col) => col.name === column)) hole.problem = `${ref} has no column ${column}.`;
      else if (row > r.rows) hole.problem = `${ref} has ${r.rows} row${r.rows === 1 ? "" : "s"}.`;
      else {
        hole.sources = r.sources;
        const rows = await guardedRows(this.fns.ctx().con, `SELECT "${column.replace(/"/g, '""')}" FROM ${ref} LIMIT 1 OFFSET ${row - 1}`, 1);
        const v = rows[0]?.[0];
        hole.value = v === null || v === undefined ? null : typeof v === "bigint" ? String(v) : typeof v === "number" ? String(Math.round(v * 1e6) / 1e6) : String(v);
        hole.cite = await this.cite(ref, column, row).catch(() => undefined);
      }
      parts.push({ hole });
      last = m.index! + m[0].length;
    }
    if (last < template.length) parts.push({ text: template.slice(last) });
    return parts;
  }

  /** Where a result's value comes from: the exact cell when the result's row is a row of the file. */
  private async cite(ref: string, column: string, row: number): Promise<Hole["cite"]> {
    const r = this.fns.results.get(ref);
    if (!r || r.sources.length !== 1) return undefined;
    const rec = this.fns.ctx().ws.list().find((f) => `files/${f.name}` === r.sources[0]);
    if (!rec) return undefined;
    const names = r.columns.map((c) => c.name);
    // The file's table that has every column of the result, with the same types.
    const index = rec.tables.findIndex((t) => r.columns.every((c) => t.columns.some((tc) => tc.name === c.name && tc.type === c.type)));
    const table = rec.tables[index];
    if (!table) return { href: buildRef({ fileId: rec.id }), label: rec.name, exact: false };
    const whole = { href: buildRef({ fileId: rec.id, table: index }), label: table.name, exact: false };
    const col = table.columns.findIndex((c) => c.name === column);
    if (col < 0) return whole;
    const con = this.fns.ctx().con;
    const q = (n: string) => `"${n.replace(/"/g, '""')}"`;
    const vals = (await guardedRows(con, `SELECT ${names.map(q).join(", ")} FROM ${ref} LIMIT 1 OFFSET ${row - 1}`, 1))[0];
    if (!vals) return whole;
    const rel = resolveTable(table.name, this.fns.ctx().ws, this.fns.results);
    const where = names.map((n) => `${q(n)} IS NOT DISTINCT FROM ?`).join(" AND ");
    const hit = await guardedRows(con, `SELECT rn FROM (SELECT row_number() OVER () - 1 AS rn, * FROM ${rel.name}) WHERE ${where} LIMIT 2`, 2, vals.map((v) => (typeof v === "bigint" ? Number(v) : v)));
    // Not found, or not one row only: the value is cited by its table.
    if (hit.length !== 1) return whole;
    const rn = Number(hit[0][0]);
    return { href: buildRef({ fileId: rec.id, table: index, range: { c0: col, r0: rn, c1: col, r1: rn } }), label: `${table.name} · ${colName(col)}${rn + 1}`, exact: true };
  }

  // ── D5.11 · the outbound check ──────────────────────────────────────────

  /** Keep the values of what a call touched (its tables, what its queries read, its result). */
  private async remember(convId: string, params: Record<string, unknown>, out: CallOutcome) {
    const g = this.values.get(convId) ?? new OutboundGuard(this.fns);
    this.values.set(convId, g);
    await g.remember(params, out);
  }

  /**
   * What may hold a value legitimately: the table and column names (the system message), the
   * person's own words and the notes they attached. Not the function catalog. But the fixed
   * words of the functions this conversation used (lookup's "not found", written by its code)
   * are code, not data: the model may say them (K7).
   */
  private allowed(c: Conversation): string {
    const used = new Set(c.turns.flatMap((t) => t.steps.map((s) => s.fn)));
    const words = [...used].map((f) => { const m = this.fns.registry.active(f); return m ? `${m.description}\n${m.result}\n${m.code ?? ""}` : ""; });
    return [c.messages[0]?.role === "system" ? c.messages[0].content : "", ...c.turns.map((t) => t.request), ...c.turns.map((t) => (t as Turn & { allowed?: string }).allowed ?? ""), ...words].join("\n");
  }

  /** Before a model request: is any value we hold in what would be sent? Returns why it was stopped. */
  private async check(c: Conversation, turn: Turn, extra?: string): Promise<string | undefined> {
    turn.check.requests++;
    const g = this.values.get(c.id);
    if (!g) return undefined;
    const sent = extra ?? c.messages.filter((m) => m.role === "tool" || m.role === "assistant").map((m) => (typeof m.content === "string" ? m.content : "") + ("tool_calls" in m && m.tool_calls ? JSON.stringify(m.tool_calls) : "")).join("\n");
    const { blocked, checked } = await g.check(sent, this.allowed(c));
    turn.check.valuesChecked = Math.max(turn.check.valuesChecked ?? 0, checked);
    if (blocked) { turn.check.blocked = blocked; return blocked; }
    return undefined;
  }
}

/** "$s1" in a pipeline step's arguments → the result handle step s1 made. */
function substitute(v: unknown, refs: Record<string, string>): unknown {
  if (typeof v === "string") return /^\$s?\w+$/.test(v) && refs[v.slice(1)] ? refs[v.slice(1)] : v;
  if (Array.isArray(v)) return v.map((x) => substitute(x, refs));
  if (v && typeof v === "object") return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, substitute(x, refs)]));
  return v;
}

/** A function as run mode reads it (shared/command.ts). */
export function cmdFn(m: FunctionManifest): CmdFn {
  return { id: m.id, description: m.description, result: m.result, params: m.params.map((p) => ({ name: p.name, type: p.type, description: p.description, required: !!p.required, ...(p.of ? { of: p.of } : {}), ...(p.values ? { values: p.values } : {}) })) };
}
