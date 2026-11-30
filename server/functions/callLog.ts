// D4.8 · The call log: every call, its parameters, what approved it, the mode,
// how long it took and how it ended. One JSON line per call, kept locally in
// <workspace>/.djari/log/calls.jsonl. Results appear as shapes only.
import { appendFile, mkdir, readFile } from "node:fs/promises";
import { dirname } from "node:path";
import type { Executed, Shape } from "./types";

export interface CallEntry {
  at: string;
  fn: string;
  version: number;
  tier: "risc" | "cisc";
  params: Record<string, unknown>;
  mode: string;
  /** "rule: aggregate (.djari/settings.local.json)", "reads need no approval", "you, in the Studio"… */
  approvedBy: string | null;
  status: "ok" | "denied" | "planned" | "asked" | "stopped" | "error";
  ms: number;
  result?: Shape;
  message?: string;
  /** Exactly what ran. */
  executed?: Executed[];
}

export class CallLog {
  constructor(private readonly path: string) {}

  async add(e: CallEntry): Promise<void> {
    await mkdir(dirname(this.path), { recursive: true });
    await appendFile(this.path, JSON.stringify(e) + "\n");
  }

  async recent(limit = 200): Promise<CallEntry[]> {
    let text = "";
    try { text = await readFile(this.path, "utf8"); } catch { return []; }
    const lines = text.split("\n").filter(Boolean).slice(-limit);
    return lines.flatMap((l) => { try { return [JSON.parse(l) as CallEntry]; } catch { return []; } }).reverse();
  }
}
