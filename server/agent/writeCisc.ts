// D5.12 · Save as CISC: the agent writes a CISC function from a pipeline that
// worked. It writes the implementation itself (usually one query), not the RISC
// calls stitched together. The model sees the request, the steps (functions and
// arguments), the RISC functions' code and the lib API; no value. The function
// lands in the studio as a draft, with the request as its test, to read, test and
// validate there.
import { readHeader } from "../../shared/ciscCode";
import { CISC_BUILTIN } from "../functions/cisc";
import { isFnId } from "../functions/registry";
import { FunctionError } from "../functions/results";
import type { Functions } from "../functions/service";
import { riscSources } from "../functions/source";
import type { FunctionManifest, TestCase } from "../functions/types";
import { columnsText, stripThinking, type AgentStep } from "./agent";
import type { Message } from "./model";

const LIB = `lib.table(name)          the table: { name (to put in FROM), label, columns: [{ name, type }] } (types: text, integer, decimal, date, timestamp, boolean)
lib.column(table, name)  a column of it: { name, type } (an unknown name is an error)
lib.q(name)              a name quoted for SQL
lib.result(sql, params)  run one SELECT (DuckDB SQL, ? for params) and keep its rows: returns a handle "r_12"
lib.read(sql, params)    read up to 1,000 rows, for checks (they stay on this device)
lib.stop(message)        stop with a message (a check failed)
The function must return a handle from lib.result. No other globals: no files, no network.`;

export async function writeCisc(fns: Functions, request: string, steps: AgentStep[]): Promise<FunctionManifest> {
  if (!fns.model) throw new FunctionError("The agent needs a model.");
  const ok = steps.filter((s) => s.status === "ok" && s.fn !== "raise_disclosure");
  if (!ok.length) throw new FunctionError("Nothing ran in this answer, so there is nothing to save.");
  const last = [...ok].reverse().find((s) => s.shape?.columns.length);
  if (!last) throw new FunctionError("This answer made no table, so there is nothing to save.");
  const src = riscSources();
  const used = [...new Set(ok.map((s) => s.fn))];
  const example = CISC_BUILTIN.find((m) => m.id === "totals_by")!.code!;
  // Arguments that were results become "the result of step #n": the code will take tables as inputs.
  const refs = new Map(ok.flatMap((s) => (s.shape ? [[s.shape.ref, s.id] as const] : [])));
  const plan = ok.map((s) => `${s.id} ${s.fn}(${JSON.stringify(s.params, (_k, v) => (typeof v === "string" && refs.has(v) ? `<result of ${refs.get(v)}>` : v))})`).join("\n");

  const messages: Message[] = [
    {
      role: "system",
      content: `You write CISC functions for Djari: one JavaScript function that does a whole job, run in a sandbox, with its own implementation (usually ONE SQL query through lib.result), not a chain of the steps below.
Rules:
- A doc comment first: one sentence saying what it does (the AI reads it to choose it), then @param {table|column of <param>|columns|text|number|boolean} name description, @returns what it gives back, @effect compute.
- Take as inputs (@param) what a person would change: the table, columns, numbers. Never write a data value into the code; you don't know any.
- Check the inputs with lib.column and lib.stop when a type matters.
- Return lib.result(...).
The lib API:
${LIB}

An example:
\`\`\`js
${example}
\`\`\`

The RISC functions the steps used, as they run (for what each step did):
${used.map((u) => `--- ${u}\n${src.risc[u] ?? "(a function added in the studio)"}`).join("\n")}

Answer with the code only, in one \`\`\`js block.`,
    },
    { role: "user", content: `The person asked: "${request}"\nThese steps worked:\n${plan}\nThe last result had columns: ${columnsText(last.shape!.columns)}.\nWrite one CISC function that does this job in one go, with a short snake_case name.` },
  ];

  for (let attempt = 0; attempt < 2; attempt++) {
    const reply = await fns.model.complete(messages, []);
    const text = stripThinking(reply.content);
    const code = (/```(?:js|javascript)?\n([\s\S]*?)```/.exec(text)?.[1] ?? text).trim() + "\n";
    const { header, problems } = readHeader(code);
    let problem = header ? null : problems.map((p) => `line ${p.line}: ${p.message}`).join("; ");
    if (header && !isFnId(header.id)) problem = `the name ${header.id} isn't lowercase letters, digits and _`;
    if (header && fns.registry.entry(header.id)) problem = `the name ${header.id} is taken; choose another`;
    if (header && header.effect === "write") problem = "it must only compute (@effect compute)";
    if (!problem) {
      try { new Function(code); } catch (e) { problem = `the JavaScript doesn't read: ${(e as Error).message}`; }
    }
    if (!problem && header) {
      const test: TestCase = { name: request.length > 40 ? `${request.slice(0, 38)}…` : request, request, expect: { rows: last.shape!.rows, columns: last.shape!.columns.map((c) => c.split(":")[0]) } };
      return fns.registry.saveDraft(header.id, { code, tests: [test], tier: "cisc" });
    }
    messages.push({ role: "assistant", content: reply.content }, { role: "user", content: `That doesn't work: ${problem}. Write it again, the code only.` });
  }
  throw new FunctionError("The AI couldn't write a function that reads; try again.");
}
