// @vitest-environment node
// K7 · Run mode: a line typed after "!" in the AI panel runs functions on this device,
// without the AI; the model later sees only what was run and the results' shapes.
import { copyFile, mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createServer, type Djari } from "./app";
import type { ConversationEvent } from "./agent/conversation";
import type { Message, Model } from "./agent/model";

const FIX = join(import.meta.dirname, "..", "fixtures", "k7");
let root: string, d: Djari;

beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), "djari-run-"));
  process.env.DJARI_HOME = join(root, "home");
  await mkdir(join(root, "files"), { recursive: true });
  for (const f of ["clients_prod.csv", "clients_formation.csv", "livres_2026-08.csv", "livres_2026-09.csv"]) await copyFile(join(FIX, f), join(root, "files", f));
  d = await createServer(root);
  await d.queue.idle();
});
afterAll(async () => { await d.app.close(); await rm(root, { recursive: true, force: true }); });

const run = async (id: string, line: string, confirm = false) => {
  const events: ConversationEvent[] = [];
  const turn = await d.conversations.command(id, line, { confirm, onEvent: (e) => events.push(e) });
  return { turn, events };
};

describe("run mode", () => {
  it("one function: no AI, read back with every input named, its result kept for the next request", async () => {
    const c = await d.conversations.create();
    const { turn } = await run(c.id, '!lookup clients_prod Nom,Ville clients_formation Name,City Segment duplicates=flag not_found="(absent)"');
    expect(turn).toMatchObject({ kind: "command", status: "done", command: { line: expect.stringContaining("lookup"), read: ['lookup(source clients_prod, source_keys [Nom, Ville], target clients_formation, target_keys [Name, City], bring [Segment], duplicates flag, not_found (absent))'] } });
    expect(turn!.steps).toMatchObject([{ fn: "lookup", status: "ok", shape: { rows: 7 } }]);
    const conv = d.conversations.get(c.id)!;
    expect(conv.ran).toHaveLength(1);
    expect(conv.ran![0]).toMatch(/^lookup\(.*\) → r_\d+: 7 rows; columns id \(text\), Nom \(text\)/);
    expect(conv.ran![0]).not.toMatch(/Élodie|Dupont|exemple\.fr/);
    const log = await d.functions.log.recent(1);
    expect(log[0]).toMatchObject({ fn: "lookup", approvedBy: "you, in the AI panel", status: "ok" });
  });

  it("a pipeline: a pattern of tables, each result handed on, then $ for the last result", async () => {
    const c = await d.conversations.create();
    const { turn } = await run(c.id, 'stack_tables livres_* | filter_month "Expédié le" 2026-09 | export_result csv separator=; name="Livres septembre"');
    expect(turn!.command!.expanded).toEqual(["livres_* is livres_2026-08.csv, livres_2026-09.csv"]);
    expect(turn!.steps.map((s) => [s.fn, s.status, s.shape?.rows])).toEqual([["stack_tables", "ok", 6], ["filter_month", "ok", 3], ["export_result", "ok", 0]]);
    expect(turn!.steps[1].params.table).toBe(turn!.steps[0].shape!.ref);
    expect(turn!.steps[2].shape?.meta).toMatchObject({ file: "Livres septembre.csv", rows: 3, format: "csv" });
    expect(await readFile(join(root, "exports", "Livres septembre.csv"), "utf8")).toContain(";");
    const { turn: t2 } = await run(c.id, "limit $ 1");
    expect(t2!.steps[0].params.table).toBe(turn!.steps[1].shape!.ref); // $: the last table result (the export made none)
    const { turn: t3 } = await run(c.id, "limit $2 2");
    expect(t3!.steps[0].params.table).toBe(turn!.steps[1].shape!.ref);
  });

  it("what can't run says why, and runs nothing", async () => {
    const c = await d.conversations.create();
    await expect(run(c.id, "looup clients_prod")).rejects.toThrow("There is no function looup. Did you mean lookup?");
    await expect(run(c.id, "lookup clients_prod")).rejects.toThrow("lookup needs source_keys, target, target_keys, bring.");
    await expect(run(c.id, "limit $ 2")).rejects.toThrow("There is no result yet for $ to stand for.");
    await expect(run(c.id, "stack_tables nothing_*")).rejects.toThrow("No table matches nothing_*.");
    await expect(run(c.id, "help lookup")).rejects.toThrow("help is done in the panel");
    expect(d.conversations.get(c.id)!.turns).toHaveLength(0);
  });

  it("your deny rules apply to you too", async () => {
    const c = await d.conversations.create();
    await d.functions.settings.addRule("deny", "limit", "local");
    try { await expect(run(c.id, "limit clients_prod 2")).rejects.toThrow(/^Denied/); }
    finally { await d.functions.settings.removeRule("deny", "limit", "local"); }
  });

  it("replacing something kept asks first (confirm), then runs", async () => {
    const c = await d.conversations.create();
    await run(c.id, 'save_table clients_prod "kept clients"');
    const first = await run(c.id, 'save_table clients_formation "kept clients"');
    expect(first.turn).toBeNull();
    expect(first.events).toEqual([{ type: "confirm", question: expect.stringMatching(/kept clients.*Go ahead\?$/) }]);
    const second = await run(c.id, 'save_table clients_formation "kept clients"', true);
    expect(second.turn!.steps[0].status).toBe("ok");
  });

  it("then the AI builds on it: it is told the call and the shape, and may say the function's own words", async () => {
    const sent: Message[][] = [];
    let n = 0;
    const model: Model = {
      name: "scripted",
      async complete(messages) {
        sent.push(structuredClone(messages));
        const lastTool = [...messages].reverse().find((m) => m.role === "tool");
        if (n++ === 0) {
          const ref = /→ (r_\d+)/.exec(String(messages.find((m) => m.role === "user")!.content))![1];
          return { content: null, tool_calls: [{ id: "a", type: "function", function: { name: "filter", arguments: JSON.stringify({ table: ref, column: "status", op: "eq", value: "not found" }) } }] };
        }
        const r = /"ref":"(r_\d+)"/.exec(String(lastTool?.content))?.[1];
        return { content: `Not found: {{${r}.Nom}} and {{${r}.Nom#2}}.` };
      },
    };
    d.functions.model = model;
    try {
      const c = await d.conversations.create("bypassPermissions");
      await run(c.id, "lookup clients_prod Nom,Ville clients_formation Name,City Segment");
      const turn = await d.conversations.ask(c.id, "Which clients were not found?");
      expect(String(sent[0].find((m) => m.role === "user")!.content)).toMatch(/^Before this, I ran these functions myself[\s\S]*lookup\(source clients_prod[\s\S]*Which clients were not found\?$/);
      expect(turn.check.blocked).toBeUndefined(); // "not found" is lookup's own word, not data
      expect(turn.answer!.parts.flatMap((p) => ("hole" in p ? [p.hole.value] : []))).toEqual(["Sophie Bernard", "Luc Petit"]); // 3 are not found; the answer names the first two
      for (const m of sent.flat()) expect(JSON.stringify(m)).not.toMatch(/Sophie|Hugo|Luc Petit|exemple\.fr/);
      expect(d.conversations.get(c.id)!.ran).toEqual([]);
    } finally { d.functions.model = null; }
  });
});
