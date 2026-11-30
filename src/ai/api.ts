// K5 · The AI panel's calls to the local server (server/agent/conversation.ts).
import type { AgentStep, Mode } from "../studio/api";

export interface Hole { ref: string; column: string; row: number; value: string | null; sources: string[]; problem?: string; cite?: { href: string; label: string; exact: boolean } }
export type AnswerPart = { text: string } | { hole: Hole };
export interface PendingStep { fn: string; params: Record<string, unknown>; decision: string; reason: string; protected?: string[] }
export interface Pending { kind: "call" | "pipeline" | "disclosure"; plan: boolean; reason: string; steps: PendingStep[]; rules: string[] }
export interface OutboundCheck { requests: number; valuesChecked: number; blocked?: string }
export interface Attachment { note: string; title: string; chars: number }
export interface Turn {
  id: string; request: string; mode: Mode; attachments: Attachment[]; steps: AgentStep[]; texts: string[];
  answer?: { template: string; parts: AnswerPart[] }; error?: string; status: "running" | "waiting" | "done"; pending?: Pending; check: OutboundCheck;
  /** K7 · A line run with "!": how it read, the patterns it expanded. */
  kind?: "command"; command?: { line: string; read: string[]; expanded: string[] };
}
export interface Conversation { id: string; title: string; created: string; updated: string; mode: Mode; turns: Turn[] }
export interface ConversationInfo { id: string; title: string; updated: string; mode: Mode; turns: number; waiting: boolean }
export type Choice = "yes" | "always" | "auto" | "no";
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

async function json<T>(r: Response): Promise<T> {
  const body = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error((body as { error?: string }).error ?? `The local server answered ${r.status}.`);
  return body as T;
}
const send = <T,>(method: string, url: string, body?: unknown) =>
  fetch(url, { method, headers: body === undefined ? {} : { "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) }).then(json<T>);

export const listConversations = () => fetch("/api/conversations").then(json<ConversationInfo[]>);
export const getConversation = (id: string) => fetch(`/api/conversations/${id}`).then(json<Conversation>);
export const createConversation = (mode?: Mode) => send<Conversation>("POST", "/api/conversations", { mode });
export const deleteConversation = (id: string) => send("DELETE", `/api/conversations/${id}`);
export const setConversationMode = (id: string, mode: Mode) => send<{ mode: Mode }>("PUT", `/api/conversations/${id}/mode`, { mode });
export const previewRequest = (request: string) => send<{ attachments: Attachment[]; text: string }>("POST", "/api/conversations-preview", { request });

/** POST and read the events as they come, one JSON per line. */
async function streamed(url: string, body: unknown, onEvent: (e: ConversationEvent) => void, signal?: AbortSignal): Promise<void> {
  const res = await fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body), signal });
  if (!res.ok || !res.body) { await json(res); return; }
  const reader = res.body.getReader();
  const dec = new TextDecoder();
  let buf = "";
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    buf += dec.decode(value, { stream: true });
    let i;
    while ((i = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, i).trim();
      buf = buf.slice(i + 1);
      if (line) onEvent(JSON.parse(line) as ConversationEvent);
    }
  }
}
export const ask = (id: string, request: string, o: { mode?: Mode; writingIn?: string }, onEvent: (e: ConversationEvent) => void, signal?: AbortSignal) =>
  streamed(`/api/conversations/${id}/ask`, { request, ...o }, onEvent, signal);
export const answerPrompt = (id: string, choice: Choice, comment: string | undefined, onEvent: (e: ConversationEvent) => void, signal?: AbortSignal) =>
  streamed(`/api/conversations/${id}/answer`, { choice, comment }, onEvent, signal);
export const saveAsCisc = (id: string, turn: string) => send<{ id: string; version: number }>("POST", `/api/conversations/${id}/cisc`, { turn });
/** K7 · Run a line typed after "!" (no AI); confirm: yes to replacing something kept. */
export const runLine = (id: string, line: string, confirm: boolean, onEvent: (e: ConversationEvent) => void, signal?: AbortSignal) =>
  streamed(`/api/conversations/${id}/run`, { line, confirm }, onEvent, signal);
