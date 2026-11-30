// K5 (pulled into K4 for the chat tests) · The model the agent talks to:
// any OpenAI-compatible API with tool calling, set by three settings
// (also read from ./.env):
//
//   DJARI_MODEL_KEY  the provider's API key
//   DJARI_MODEL_URL  the API's base URL (usually ends in /v1)
//   DJARI_MODEL      the model name, e.g. Qwen/Qwen3.8-27B
//
// The model only ever receives what the agent puts in messages: the request, table
// and column names with types and row counts, and result shapes. Never values.
import { readFileSync } from "node:fs";

export interface ToolCall { id: string; type: "function"; function: { name: string; arguments: string } }
export type Message =
  | { role: "system" | "user"; content: string }
  | { role: "assistant"; content: string | null; tool_calls?: ToolCall[] }
  | { role: "tool"; tool_call_id: string; content: string };
export interface Tool { type: "function"; function: { name: string; description: string; parameters: Record<string, unknown> } }
export interface Reply { content: string | null; tool_calls?: ToolCall[] }
export interface Model { name: string; complete(messages: Message[], tools: Tool[], signal?: AbortSignal): Promise<Reply> }

/** What to put in .env when the model isn't set up. */
export const MODEL_HELP = "The agent needs a model: put DJARI_MODEL_KEY=…, DJARI_MODEL_URL=… and DJARI_MODEL=… in the project's .env file (or the environment) and restart.";

/** Read KEY=value lines from a .env file into process.env (values already set win). */
export function loadDotEnv(path: string): void {
  let text: string;
  try { text = readFileSync(path, "utf8"); } catch { return; }
  for (const line of text.split(/\r?\n/)) {
    if (line.trim().startsWith("#")) continue;
    const m = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$/.exec(line);
    if (!m) continue;
    const v = m[2].replace(/^(['"])(.*)\1$/, "$2");
    if (process.env[m[1]] === undefined) process.env[m[1]] = v;
  }
}

export class ModelError extends Error {}

/** The model set up in the environment, or null when a setting is missing. */
export function modelFromEnv(): Model | null {
  const key = process.env.DJARI_MODEL_KEY, base = process.env.DJARI_MODEL_URL, name = process.env.DJARI_MODEL;
  if (!key || !base || !name) return null;
  const url = base.replace(/\/$/, "");
  const label = (() => { try { return new URL(url).host; } catch { return url; } })();
  const auth = { authorization: `Bearer ${key}` };

  const model: Model = {
    name,
    async complete(messages, tools, signal) {
      let res: Response;
      try {
        res = await fetch(`${url}/chat/completions`, {
          method: "POST",
          signal,
          headers: { "content-type": "application/json", ...auth },
          // No tools: leave both fields out (some servers refuse an empty list).
          body: JSON.stringify({ model: name, messages, ...(tools.length ? { tools, tool_choice: "auto" } : {}), temperature: 0, max_tokens: 2048 }),
        });
      } catch (e) {
        if ((e as Error).name === "AbortError") throw e;
        throw new ModelError(`${label} can't be reached (${url}): ${(e as Error).message}`);
      }
      if (!res.ok) {
        const body = (await res.text()).slice(0, 300);
        throw new ModelError(res.status === 401 || res.status === 403 ? `${label} refused the key: check DJARI_MODEL_KEY.` : `${label} answered ${res.status}: ${body}`);
      }
      const j = (await res.json()) as { choices?: { message?: Reply }[] };
      const msg = j.choices?.[0]?.message;
      if (!msg) throw new ModelError(`${label} gave no answer.`);
      return { content: msg.content ?? null, tool_calls: msg.tool_calls?.length ? msg.tool_calls : undefined };
    },
  };
  return model;
}
