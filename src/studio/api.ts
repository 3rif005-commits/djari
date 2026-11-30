// K4 · The studio's calls to the local server. Types mirror server/functions.
import type { ColumnType } from "../../shared/types";
import { ApiError } from "../sources/api";

export type Effect = "read" | "compute" | "write";
export type Mode = "default" | "acceptEdits" | "plan" | "auto" | "dontAsk" | "bypassPermissions";
export const MODE_LABEL: Record<Mode, string> = {
  default: "Manual", acceptEdits: "Accept note edits", plan: "Plan", auto: "Auto", dontAsk: "Don't ask", bypassPermissions: "Bypass permissions",
};
/** Shift+Tab: default → acceptEdits → plan → default (auto joins in K5). */
/** Shift+Tab: default → acceptEdits → plan (→ auto when the AI has a model). */
export const nextMode = (m: Mode, auto = false): Mode => {
  const cycle: Mode[] = ["default", "acceptEdits", "plan", ...(auto ? ["auto" as Mode] : [])];
  const i = cycle.indexOf(m);
  return i < 0 ? "default" : cycle[(i + 1) % cycle.length];
};

export interface ParamSpec { name: string; type: string; description: string; required?: boolean; of?: string; values?: string[] }
/** A test: a request to the agent, done when it uses the function (with this many rows / these columns, if given). */
export interface TestCase {
  name: string;
  request: string;
  expect: { rows?: number; columns?: string[]; stop?: string };
}
export interface Manifest {
  id: string; tier: "risc" | "cisc"; description: string; params: ParamSpec[]; result: string; effect: Effect;
  version: number; status: "draft" | "validated"; tests: TestCase[]; code?: string; implementation?: string; builtIn: boolean;
}
export interface Decision { decision: "allow" | "ask" | "deny" | "plan"; reason: string; rule?: { raw: string; source: string; list: string }; protected?: string[] }
export interface Entry {
  id: string; tier: "risc" | "cisc"; builtIn: boolean; active: Manifest | null; draft: Manifest | null;
  versions: { version: number; status: string; at: string }[]; now: Decision;
}
export interface Column { name: string; type: ColumnType }
export interface ResultInfo { ref: string; kind: "data" | "meta" | "grouped" | "action"; rows: number; columns: Column[]; fn: string; meta?: Record<string, unknown>; action?: { kind: string; noteId: string; result: string }; savedAs?: string }
export interface Shape { ref: string; rows: number; columns: string[]; meta?: Record<string, unknown> }
export interface Executed { sql: string; params: unknown[] }
export interface TraceStep { id: string; fn: string; ms: number; status: "ok" | "error" | "stopped"; result?: { ref: string; kind: string; rows: number; columns: Column[] }; message?: string; args?: Record<string, unknown>; sql?: Executed[] }
export type Outcome =
  | { status: "ok"; result: ResultInfo; shape: Shape; decision: Decision; trace?: TraceStep[]; ms: number; executed: Executed[] }
  | { status: "stopped"; stopped: { step: string; message: string }; decision: Decision; trace: TraceStep[]; ms: number; executed: Executed[] }
  | { status: "needs_approval" | "denied" | "planned"; decision: Decision }
  | { status: "error"; message: string; executed?: Executed[] };
export interface TestResult { name: string; pass: boolean; message: string; ms: number; run?: AgentRun }

// ── the agent (D4.12 chat tests) ──
export interface AgentStep {
  id: string; fn: string; params: Record<string, unknown>;
  status: "running" | "ok" | "stopped" | "error" | "denied" | "needs_approval" | "planned";
  version?: number; draft?: boolean; shape?: Shape; message?: string; ms?: number; executed?: Executed[];
}
export interface AgentRun { request: string; model: string; steps: AgentStep[]; answer: string | null; error?: string; ms: number }
export type AgentEvent =
  | { type: "start"; model: string; functions: string[] }
  | { type: "step"; step: AgentStep }
  | { type: "text"; text: string }
  | { type: "answer"; text: string }
  | { type: "error"; message: string }
  | { type: "done"; run: AgentRun };
export const getAgent = () => fetch("/api/agent").then(json<{ model: string | null; ready: boolean }>);
/** Ask the agent; each event arrives as it happens. Resolves with the whole run. */
export async function askAgent(request: string, draftOf: string | undefined, onEvent: (e: AgentEvent) => void, signal?: AbortSignal, skill?: { skill: string; skillDraft: boolean }): Promise<AgentRun> {
  const res = await fetch("/api/agent/run", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ request, draftOf, ...skill }), signal });
  if (!res.ok || !res.body) throw new Error(((await res.json().catch(() => ({}))) as { error?: string }).error ?? `The agent failed (${res.status}).`);
  const reader = res.body.getReader();
  const dec = new TextDecoder();
  let buf = "", run: AgentRun | null = null;
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    buf += dec.decode(value, { stream: true });
    let i;
    while ((i = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, i).trim(); buf = buf.slice(i + 1);
      if (!line) continue;
      const e = JSON.parse(line) as AgentEvent;
      if (e.type === "done") run = e.run;
      onEvent(e);
    }
  }
  if (!run) throw new Error("The agent stopped before finishing.");
  return run;
}
export interface CallEntry { at: string; fn: string; version: number; tier: string; params: Record<string, unknown>; mode: string; approvedBy: string | null; status: string; ms: number; result?: Shape; message?: string; executed?: Executed[] }
export interface Permissions {
  rules: { list: "allow" | "ask" | "deny"; rule: string; scope: "user" | "shared" | "local" }[];
  defaultMode: Mode; modeFrom: string; files: Record<string, string>; problems: string[];
  disclosure: { file: string; level: number }[];
}

async function json<T>(res: Response): Promise<T> {
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw Object.assign(new ApiError((body as { error?: string }).error ?? `The local server answered ${res.status}.`, res.status), { body });
  return body as T;
}
const send = <T,>(method: string, url: string, body?: unknown) =>
  fetch(url, { method, headers: body === undefined ? {} : { "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) }).then(json<T>);

export const listFunctions = () => fetch("/api/functions").then(json<Entry[]>);
export const callFunction = (id: string, params: Record<string, unknown>, o: { mode?: Mode; approve?: boolean; draft?: boolean }) => send<Outcome>("POST", `/api/functions/${id}/call`, { params, ...o });
export const saveDraft = (id: string, d: { code: string; tests: TestCase[]; tier?: "risc" | "cisc" }) => send<Manifest>("PUT", `/api/functions/${id}/draft`, d);
export const dropDraft = (id: string) => send("DELETE", `/api/functions/${id}/draft`);
export const runTests = (id: string, draft: boolean) => send<TestResult[]>("POST", `/api/functions/${id}/tests`, { draft });
export const validate = (id: string) => send<{ manifest: Manifest; tests: TestResult[] }>("POST", `/api/functions/${id}/validate`, {});
export const restore = (id: string, version: number) => send<Entry>("POST", `/api/functions/${id}/restore`, { version });
export const resultRows = (ref: string, limit = 50) => fetch(`/api/results/${ref}/rows?limit=${limit}`).then(json<{ columns: Column[]; rows: (string | null)[][] }>);
export const getResult = (ref: string) => fetch(`/api/results/${ref}`).then(json<ResultInfo & { shape: Shape }>);
export const getPermissions = () => fetch("/api/permissions").then(json<Permissions>);
export const addRule = (list: string, rule: string, scope: string) => send("POST", "/api/permissions/rules", { list, rule, scope });
export const removeRule = (list: string, rule: string, scope: string) => send("DELETE", "/api/permissions/rules", { list, rule, scope });
export const setDefaultMode = (mode: Mode, scope: string) => send("PUT", "/api/permissions/mode", { mode, scope });
export interface SettingsFileText { scope: "user" | "shared" | "local"; path: string; exists: boolean; text: string }
export const getSettingsFiles = () => fetch("/api/permissions/files").then(json<SettingsFileText[]>);
export const putSettingsFile = (scope: string, text: string) => send("PUT", `/api/permissions/files/${scope}`, { text });
export const setDisclosure = (file: string, level: number) => send("PUT", "/api/permissions/disclosure", { file, level });
export const getSources = () => fetch("/api/functions-source").then(json<{ risc: Record<string, string>; helpers: string }>);
export const listCalls = () => fetch("/api/calls?limit=200").then(json<CallEntry[]>);

// ── D5.9 / D5.10 · skills ──
export interface SkillVersion { id: string; when: string; functions: string[]; instructions: string; version: number; status: "draft" | "validated"; text: string; tests: TestCase[]; at: string }
export interface SkillEntry { id: string; active: SkillVersion | null; draft: SkillVersion | null; versions: { version: number; status: string; at: string }[] }
export const listSkills = () => fetch("/api/skills").then(json<SkillEntry[]>);
export const saveSkillDraft = (id: string, d: { text: string; tests: TestCase[] }) => send<SkillVersion>("PUT", `/api/skills/${id}/draft`, d);
export const dropSkillDraft = (id: string) => send("DELETE", `/api/skills/${id}/draft`);
export const runSkillTests = (id: string, draft: boolean) => send<TestResult[]>("POST", `/api/skills/${id}/tests`, { draft });
export const validateSkill = (id: string) => send<{ skill: SkillVersion; tests: TestResult[] }>("POST", `/api/skills/${id}/validate`);
export const restoreSkill = (id: string, version: number) => send("POST", `/api/skills/${id}/restore`, { version });
