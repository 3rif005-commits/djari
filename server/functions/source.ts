// The exact source of each built-in RISC function, read from risc.ts itself, so
// the studio shows the code that runs, never a summary (transparency).
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

export interface Sources { risc: Record<string, string>; helpers: string }

let cached: Sources | null = null;

export function riscSources(): Sources {
  if (cached) return cached;
  const src = readFileSync(fileURLToPath(new URL("./risc.ts", import.meta.url)), "utf8");
  const start = src.indexOf("export const RISC: Risc[] = [");
  const end = src.indexOf("\n];", start);
  const body = src.slice(start, end);
  const starts = [...body.matchAll(/\n  \{\n    manifest: manifest\(/g)].map((m) => m.index! + 1);
  const risc: Record<string, string> = {};
  starts.forEach((s, i) => {
    const block = body.slice(s, i + 1 < starts.length ? starts[i + 1] : body.length).replace(/,\s*$/, "");
    const id = /id: "([a-z_]+)"/.exec(block)?.[1];
    // Dedent the two levels of array indentation.
    if (id) risc[id] = block.split("\n").map((l) => l.replace(/^ {2}/, "")).join("\n");
  });
  const helpers = src.slice(src.indexOf("const q = "), src.indexOf("export const RISC: Risc[]")).trimEnd();
  cached = { risc, helpers };
  return cached;
}
