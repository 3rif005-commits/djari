// @vitest-environment node
// K5 · Conversations: plan first (D5.4), permission prompts and their four answers
// (D5.5), auto mode (D5.5b), templated answers filled here (D5.6), the outbound check
// (D5.11) and attached notes (D5.14). A scripted model plays the agent.
import { copyFile, mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createServer, type Djari } from "../app";
import type { ConversationEvent } from "./conversation";
import type { Message, Model, Reply } from "./model";

const FIX = join(import.meta.dirname, "..", "..", "fixtures", "functions");
let root: string, d: Djari;
const SEEN: Message[][] = [];
/** The script: given the messages so far, the model's next reply. */
let script: (messages: Message[], tools: string[]) => Reply = () => ({ content: "ok" });
const model: Model = { name: "scripted", async complete(messages, tools) { SEEN.push(structuredClone(messages)); return script(messages, tools.map((t) => t.function.name)); } };

const call = (fn: string, args: Record<string, unknown>, id = "c1"): Reply => ({ content: null, tool_calls: [{ id, type: "function", function: { name: fn, arguments: JSON.stringify(args) } }] });
/** The last tool reply the model got, parsed. */
const lastTool = (ms: Message[]) => JSON.parse([...ms].reverse().find((m) => m.role === "tool")!.content as string);
const toolsSince = (ms: Message[]) => { const i = ms.map((m) => m.role).lastIndexOf("user"); return ms.slice(i).filter((m) => m.role === "tool").length; };

beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), "djari-conv-"));
  process.env.DJARI_HOME = join(root, "home");
  await mkdir(join(root, "files"), { recursive: true });
  for (const f of ["sales.csv", "targets.csv"]) await copyFile(join(FIX, f), join(root, "files", f));
  d = await createServer(root);
  await d.queue.idle();
  d.functions.model = model;
});
afterAll(async () => { await d.app.close(); await rm(root, { recursive: true, force: true }); });
beforeEach(async () => { SEEN.length = 0; for (const l of ["allow", "ask", "deny"] as const) for (const r of (await d.functions.settings.merged())[l]) await d.functions.settings.removeRule(l, r.rule.raw, r.source); });

const events: ConversationEvent[] = [];
const onEvent = (e: ConversationEvent) => events.push(e);

describe("a conversation (K5)", () => {
  it("a call that asks pauses; Yes runs it; the answer's holes are filled here, not by the model", async () => {
    script = (ms) => toolsSince(ms) === 0 ? call("find_highest", { table: "sales.csv", column: "revenue", n: 1 })
      : { content: `The top region is {{${lastTool(ms).result.ref}.region}}, with {{${lastTool(ms).result.ref}.revenue}}.` };
    const c = await d.conversations.create("default");
    events.length = 0;
    const t1 = await d.conversations.ask(c.id, "Which region has the highest revenue?", { onEvent, writingIn: "Q3 review" });
    expect(t1.status).toBe("waiting");
    expect(t1.pending).toMatchObject({ kind: "call", plan: false, steps: [{ fn: "find_highest", decision: "ask" }], rules: ["find_highest(table:sales.csv)"] });
    expect(events.map((e) => e.type)).toEqual(["turn", "check", "approval", "done"]);
    expect(t1.steps).toEqual([]);

    const t2 = await d.conversations.answer(c.id, "yes", { onEvent });
    expect(t2.status).toBe("done");
    expect(t2.steps).toMatchObject([{ fn: "find_highest", status: "ok", shape: { rows: 1 } }]);
    const holes = t2.answer!.parts.filter((p) => "hole" in p).map((p) => ("hole" in p ? p.hole : null));
    expect(holes.map((h) => [h!.column, h!.value, h!.sources])).toEqual([["region", "North", ["files/sales.csv"]], ["revenue", "700", ["files/sales.csv"]]]);
    expect(t2.answer!.parts.map((p) => ("text" in p ? p.text : p.hole.value)).join("")).toBe("The top region is North, with 700.");
    // D5.8 · find_highest keeps the file's row: the value cites its exact cell.
    expect(holes[1]!.cite).toMatchObject({ exact: true, label: expect.stringMatching(/^sales\.csv · C\d+$/), href: expect.stringMatching(/^src:\/\/\w+#table=0&r=C\d+$/) });
    // The model got shapes and the template; the values never.
    const sent = JSON.stringify(SEEN);
    expect(sent).toContain('Q3 review');
    for (const v of ["North", "700"]) expect(sent).not.toContain(v);
    expect(t2.check).toMatchObject({ requests: 2 });
    expect(t2.check.valuesChecked).toBeGreaterThan(5);
  });

  it("plan first: one run_pipeline, one prompt for every step; \"$s1\" passes a result on; always saves the rules", async () => {
    const plan = { steps: [{ id: "s1", fn: "filter", args: { table: "sales.csv", column: "region", op: "eq", value: "North" } }, { id: "s2", fn: "sort", args: { table: "$s1", column: "revenue", dir: "desc" } }] };
    script = (ms) => toolsSince(ms) === 0 ? call("run_pipeline", plan) : { content: "Done: {{" + lastTool(ms).steps[1].result.ref + ".revenue}} first." };
    const c = await d.conversations.create("default");
    const t1 = await d.conversations.ask(c.id, "North's rows, biggest revenue first");
    expect(t1.pending).toMatchObject({ kind: "pipeline", steps: [{ fn: "filter", decision: "ask" }, { fn: "sort", decision: "ask" }], rules: ["filter(table:sales.csv)", "sort(table:sales.csv)"] });
    const t2 = await d.conversations.answer(c.id, "always");
    expect(t2.steps.map((s) => [s.fn, s.status, s.shape?.rows])).toEqual([["filter", "ok", 2], ["sort", "ok", 2]]);
    expect(t2.steps[1].params.table).toMatch(/^r_\d+$/);
    expect(t2.answer!.parts.map((p) => ("text" in p ? p.text : p.hole.value)).join("")).toBe("Done: 700 first.");
    expect((await d.functions.settings.merged()).allow.map((r) => [r.rule.raw, r.source])).toContainEqual(["filter(table:sales.csv)", "local"]);
    // Asked again: the same plan doesn't ask any more ("$s1" is read as sales.csv, where its rows come from).
    script = (ms) => toolsSince(ms) === 0 ? call("run_pipeline", plan) : { content: "ok" };
    const t3 = await d.conversations.ask(c.id, "Again, the same");
    expect(t3.status).toBe("done");
    expect(t3.steps.map((x) => x.status)).toEqual(["ok", "ok"]);
  });

  it("No with a comment: nothing runs and the model reads why", async () => {
    script = (ms) => toolsSince(ms) === 0 ? call("sort", { table: "sales.csv", column: "units" }) : { content: `Understood: ${lastTool(ms).comment}` };
    const c = await d.conversations.create("default");
    await d.conversations.ask(c.id, "Sort by units");
    const t = await d.conversations.answer(c.id, "no", { comment: "use revenue instead" });
    expect(t.steps).toMatchObject([{ status: "denied", message: "You declined: “use revenue instead”" }]);
    expect(t.answer!.template).toBe("Understood: use revenue instead");
  });

  it("plan mode proposes; Yes runs it; Yes, and switch to auto changes the conversation's mode", async () => {
    script = (ms) => toolsSince(ms) === 0 ? call("sort", { table: "sales.csv", column: "revenue" }) : { content: "sorted" };
    const c = await d.conversations.create("plan");
    const t1 = await d.conversations.ask(c.id, "Sort by revenue");
    expect(t1.pending).toMatchObject({ plan: true });
    await d.conversations.answer(c.id, "yes");
    expect(d.conversations.get(c.id)!.turns[0].steps[0].status).toBe("ok");
    await d.conversations.setMode(c.id, "default");
    await d.conversations.ask(c.id, "Sort by revenue");
    const t3 = await d.conversations.answer(c.id, "auto");
    expect(t3.status).toBe("done");
    expect(d.conversations.get(c.id)!.mode).toBe("auto");
  });

  it("auto mode: the check sees functions, parameters and shapes, allows or blocks; after 3 blocks in a row it asks", async () => {
    let verdict = { allow: true, reason: "Fits the request." };
    script = (ms, tools) => tools.length === 0 ? { content: JSON.stringify(verdict) } : toolsSince(ms) === 0 ? call("sort", { table: "sales.csv", column: "revenue" }) : { content: "done" };
    const c = await d.conversations.create("auto");
    const t1 = await d.conversations.ask(c.id, "Sort by revenue");
    expect(t1.status).toBe("done");
    expect(t1.steps[0].status).toBe("ok");
    const check = SEEN.find((ms) => ms[0].content?.toString().includes("auto mode"))!;
    expect(JSON.parse(check[1].content as string)).toMatchObject({ request: "Sort by revenue", calls: [{ fn: "sort", effect: "compute" }] });
    verdict = { allow: false, reason: "Not needed." };
    for (let i = 0; i < 3; i++) {
      const t = await d.conversations.ask(c.id, "Sort by revenue");
      expect(t.pending?.reason).toContain("The auto check blocked it: Not needed.");
      await d.conversations.answer(c.id, "no");
    }
    SEEN.length = 0;
    const t = await d.conversations.ask(c.id, "Sort by revenue");
    expect(t.pending?.reason).not.toContain("auto check");
    expect(SEEN.some((ms) => ms[0].content?.toString().includes("auto mode"))).toBe(false);
  });

  it("the outbound check stops a request that would carry a value (D5.11)", async () => {
    const real = d.functions.call.bind(d.functions);
    // A bug that would leak: a function whose shape carries a cell value.
    d.functions.call = async (...a: Parameters<typeof real>) => {
      const o = await real(...a);
      if (o.status === "ok") o.shape = { ...o.shape, meta: { oops: "North" } };
      return o;
    };
    try {
      script = (ms) => toolsSince(ms) === 0 ? call("read_columns", { table: "sales.csv" }) : { content: "ok" };
      const c = await d.conversations.create("default");
      SEEN.length = 0;
      const t = await d.conversations.ask(c.id, "What columns?");
      expect(t.error).toBe("The outbound check stopped a request: it held values from " + t.error!.split("values from ")[1]);
      expect(t.check.blocked).toContain("Nothing was sent.");
      expect(SEEN).toHaveLength(1);
      expect(JSON.stringify(SEEN)).not.toContain("North");
    } finally { d.functions.call = real; }
  });

  it("@note attaches the note's text; its embedded tables go as a name only (D5.14)", async () => {
    const { info } = await d.notes.create("Q3 plan");
    const n = (await d.notes.read(info.id))!;
    await d.notes.save(info.id, n.markdown + "\nWe expect growth in the north.\n\n```table\nfile: sales.csv\ncolumns: region, revenue\n```\n", n.version);
    script = () => ({ content: "Noted." });
    const c = await d.conversations.create("default");
    const t = await d.conversations.ask(c.id, `Summarise @${info.id} please`);
    expect(t.attachments).toEqual([{ note: info.id, title: "Q3 plan", chars: expect.any(Number) }]);
    const user = SEEN[0].find((m) => m.role === "user")!.content as string;
    expect(user).toContain("We expect growth in the north.");
    expect(user).toContain("[an embedded table from sales.csv]");
    expect(user).not.toContain("columns: region");
  });

  it("disclosure (D5.13): the AI asks for level 1, always a prompt; then it sees category values, not numbers", async () => {
    script = (ms) => {
      const n = toolsSince(ms);
      if (n === 0) return call("raise_disclosure", { table: "sales.csv", level: 1, why: "to filter on a region name" });
      if (n === 1) return call("read_columns", { table: "sales.csv" }, "c2");
      return { content: "I can see the regions now." };
    };
    const c = await d.conversations.create("bypassPermissions");
    const t1 = await d.conversations.ask(c.id, "Which regions are there?");
    // Protected: it asks even in bypass mode, and "don't ask again" isn't offered.
    expect(t1.pending).toMatchObject({ kind: "disclosure", rules: [], steps: [{ fn: "raise_disclosure", params: { file: "sales.csv", level: 1 } }] });
    expect(t1.pending!.reason).toContain("to filter on a region name");
    const t2 = await d.conversations.answer(c.id, "yes");
    expect(t2.status).toBe("done");
    expect(t2.check.blocked).toBeUndefined();
    expect((await d.functions.settings.merged()).allow.map((r) => r.rule.raw)).toContain("Disclose(file:sales.csv, level:1)");
    const sent = JSON.stringify(SEEN.at(-1));
    expect(sent).toContain("North");
    expect(sent).not.toContain("700");
    expect(t2.steps.find((x) => x.fn === "read_columns")!.shape!.meta).toMatchObject({ disclosure: 1, values: { region: expect.arrayContaining(["North", "South", "East"]) } });
    await d.functions.setDisclosure("sales.csv", 0);
  });

  it("Save as CISC (D5.12): the AI writes one function from a plan that worked; it lands as a draft, its request as its test", async () => {
    const { writeCisc } = await import("./writeCisc");
    const plan = { steps: [{ id: "s1", fn: "filter", args: { table: "sales.csv", column: "region", op: "eq", value: "North" } }, { id: "s2", fn: "sort", args: { table: "$s1", column: "revenue", dir: "desc" } }] };
    let tries = 0;
    script = (ms, tools) => {
      if (tools.length === 0 && String(ms[0].content).includes("You write CISC")) {
        tries++;
        // First a bad name, then a good function.
        const name = tries === 1 ? "find_highest" : "region_rows_by_revenue";
        return { content: "```js\n/**\n * The rows of one region, biggest revenue first.\n * @param {table} table The table.\n * @param {text} region The region.\n * @returns The rows.\n * @effect compute\n */\nfunction " + name + "(input, lib) {\n  const t = lib.table(input.table);\n  return lib.result(`SELECT * FROM ${t.name} WHERE region = ? ORDER BY revenue DESC`, [input.region]);\n}\n```" };
      }
      return toolsSince(ms) === 0 ? call("run_pipeline", plan) : { content: "done" };
    };
    const c = await d.conversations.create("bypassPermissions");
    const t = await d.conversations.ask(c.id, "North's rows by revenue");
    SEEN.length = 0;
    const m = await writeCisc(d.functions, t.request, t.steps);
    expect(tries).toBe(2);
    expect(m).toMatchObject({ id: "region_rows_by_revenue", status: "draft", tier: "cisc", tests: [{ request: "North's rows by revenue", expect: { rows: 2, columns: ["date", "region", "revenue", "units"] } }] });
    // What the model was given: the steps, with results named by step, and the RISC code; no value but the person's own words.
    const asked = SEEN[0][1].content as string;
    expect(asked).toContain('#2 sort({"table":"<result of #1>","column":"revenue","dir":"desc"})');
    expect(SEEN[1].at(-1)!.content).toContain("the name find_highest is taken");
    expect(JSON.stringify(SEEN)).not.toContain("700");
    await d.functions.registry.dropDraft("region_rows_by_revenue");
  });

  it("skills (D5.9, D5.10): written, tested with the agent, validated, then run with /name, its functions only", async () => {
    const text = "---\nname: region_totals\nwhen: When the person asks for totals per region.\nfunctions: totals_by\n---\nUse totals_by on the region column. Answer with the top region.\n";
    await expect(d.skills.saveDraft("region_totals", { text: text.replace("totals_by\n---", "totals_by, nope\n---"), tests: [] })).rejects.toThrow("There is no function nope.");
    const tests = [{ name: "revenue", request: "Revenue per region in sales.csv", expect: { rows: 3 } }];
    await d.skills.saveDraft("region_totals", { text, tests });
    // The test run follows the skill: only totals_by is offered, its instructions are in the system message.
    script = (ms, tools) => {
      if (toolsSince(ms) > 0) return { content: "The top region is {{" + lastTool(ms).result.ref + ".region}}." };
      return tools.includes("sort") ? call("sort", { table: "sales.csv", column: "revenue" }) : call("totals_by", { table: "sales.csv", group: "region", value: "revenue" });
    };
    SEEN.length = 0;
    const v = await d.skills.validate("region_totals");
    expect(v.tests[0]).toMatchObject({ pass: true, message: "Done with totals_by: 3 rows." });
    expect(String(SEEN[0][0].content)).toContain("Follow this skill (/region_totals):\nUse totals_by on the region column.");
    expect(d.skills.active("region_totals")).toMatchObject({ version: 1, functions: ["totals_by"] });

    // In a conversation: /region_totals.
    const c = await d.conversations.create("bypassPermissions");
    SEEN.length = 0;
    const t = await d.conversations.ask(c.id, "/region_totals for sales.csv, revenue");
    expect(t).toMatchObject({ skill: "region_totals", status: "done" });
    expect(t.steps.map((x) => x.fn)).toEqual(["totals_by"]);
    expect(t.answer!.parts.map((p) => ("text" in p ? p.text : p.hole.value)).join("")).toBe("The top region is North.");
    expect(String(SEEN[0].find((m) => m.role === "user")!.content)).toContain('<skill name="region_totals">');
    // A function outside the skill is refused even if the model calls it.
    script = (ms) => toolsSince(ms) === 0 ? call("sort", { table: "sales.csv", column: "revenue" }) : { content: lastTool(ms).message };
    const t2 = await d.conversations.ask(c.id, "/region_totals sort it");
    expect(t2.steps).toEqual([]);
    expect(t2.answer!.template).toBe("The skill /region_totals doesn't use sort.");
    await expect(d.conversations.ask(c.id, "/nope hi")).rejects.toThrow("There is no skill /nope in use.");
  });

  it("conversations are kept: listed, reloaded after a restart, removed", async () => {
    const c = await d.conversations.create("default");
    script = () => ({ content: "hello" });
    await d.conversations.ask(c.id, "Hi");
    const { Conversations } = await import("./conversation");
    const again = new Conversations(d.functions, d.notes, join(root, ".djari", "conversations"));
    await again.load();
    expect(again.get(c.id)?.turns[0].answer?.template).toBe("hello");
    expect(d.conversations.list().find((x) => x.id === c.id)).toMatchObject({ title: "Hi", turns: 1, waiting: false });
    await d.conversations.remove(c.id);
    expect(d.conversations.get(c.id)).toBeUndefined();
  });
});
