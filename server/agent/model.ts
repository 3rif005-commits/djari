// K5 (pulled into K4 for the chat tests) · The model the agent talks to.
// Decision #5 (2026-11-20): while building and testing, an NVIDIA open model
// (Nemotron) through an OpenAI-compatible API with tool calling. Other options later.
//
//   NEBIUS_API_KEY   a Nebius Token Factory key (used first when set), or
//   NVIDIA_API_KEY   a key from build.nvidia.com; both are also read from ./.env
//   DJARI_MODEL      the model name; without it, on Nebius, the first request asks which
//                    models the key can use and picks an NVIDIA Nemotron one
//   DJARI_MODEL_URL  the API's base URL (default: the provider's)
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

export const PROVIDERS = {
  nebius: { label: "Nebius", key: "NEBIUS_API_KEY", url: "https://api.tokenfactory.nebius.com/v1", model: null as string | null },
  nvidia: { label: "NVIDIA", key: "NVIDIA_API_KEY", url: "https://integrate.api.nvidia.com/v1", model: "nvidia/llama-3.3-nemotron-super-49b-v1.5" as string | null },
};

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

/** Among the models a key can use, the NVIDIA Nemotron one to prefer: a chat model, "super" first, then bigger. */
export function pickNemotron(ids: string[]): string | null {
  const chat = ids.filter((id) => /nemotron/i.test(id) && !/embed|rerank|reward|safety|guard|vision|-vl|parse|ocr/i.test(id));
  const size = (id: string) => Number(/(\d+)b/i.exec(id)?.[1]) || 0;
  const tier = (id: string) => (/super/i.test(id) ? 3 : /ultra/i.test(id) ? 2 : /nano|mini|lightning/i.test(id) ? 0 : 1);
  return chat.sort((a, b) => tier(b) - tier(a) || size(b) - size(a))[0] ?? null;
}

export class ModelError extends Error {}

/** The model set up in the environment, or null when there is no key. */
export function modelFromEnv(): Model | null {
  const which = process.env.NEBIUS_API_KEY ? "nebius" : process.env.NVIDIA_API_KEY ? "nvidia" : null;
  if (!which) return null;
  const p = PROVIDERS[which];
  const key = process.env[p.key]!;
  const url = (process.env.DJARI_MODEL_URL || p.url).replace(/\/$/, "");
  const auth = { authorization: `Bearer ${key}` };
  let chosen = process.env.DJARI_MODEL || p.model;
  let picking: Promise<string> | null = null;

  // Which model, when none is named: asked once, from the models this key can use.
  const resolve = (): Promise<string> => {
    if (chosen) return Promise.resolve(chosen);
    picking ??= (async () => {
      let res: Response;
      try { res = await fetch(`${url}/models`, { headers: auth }); }
      catch (e) { throw new ModelError(`${p.label} can't be reached (${url}): ${(e as Error).message}`); }
      if (!res.ok) throw new ModelError(res.status === 401 || res.status === 403 ? `${p.label} refused the key: check ${p.key}.` : `Listing ${p.label}'s models answered ${res.status}.`);
      const ids = (((await res.json()) as { data?: { id: string }[] }).data ?? []).map((m) => m.id);
      const pick = pickNemotron(ids);
      if (!pick) throw new ModelError(`${p.label} offers no NVIDIA Nemotron model to this key; set DJARI_MODEL to one of: ${ids.slice(0, 12).join(", ")}${ids.length > 12 ? ", …" : ""}`);
      chosen = pick;
      model.name = pick;
      return pick;
    })().catch((e) => { picking = null; throw e; });
    return picking;
  };

  const model: Model = {
    name: chosen ?? `a Nemotron model on ${p.label} (chosen on first use)`,
    async complete(messages, tools, signal) {
      const name = await resolve();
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
        throw new ModelError(`${p.label} can't be reached (${url}): ${(e as Error).message}`);
      }
      if (!res.ok) {
        const body = (await res.text()).slice(0, 300);
        throw new ModelError(res.status === 401 || res.status === 403 ? `${p.label} refused the key: check ${p.key}.` : `${p.label} answered ${res.status}: ${body}`);
      }
      const j = (await res.json()) as { choices?: { message?: Reply }[] };
      const msg = j.choices?.[0]?.message;
      if (!msg) throw new ModelError(`${p.label} gave no answer.`);
      return { content: msg.content ?? null, tool_calls: msg.tool_calls?.length ? msg.tool_calls : undefined };
    },
  };
  return model;
}
