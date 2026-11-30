// K7 · Run mode: reading a line, and what is offered while typing it.
import { describe, expect, it } from "vitest";
import { complete, expandPattern, parse, quote, readAs, tokenize, usage, type CmdFn, type CmdTable, type CompletionContext } from "./command";

const FNS: CmdFn[] = [
  { id: "lookup", description: "XLOOKUP", params: [
    { name: "source", type: "table", description: "The source.", required: true },
    { name: "source_keys", type: "columns", description: "Keys.", required: true, of: "source" },
    { name: "target", type: "table", description: "The table to look in.", required: true },
    { name: "target_keys", type: "columns", description: "Keys.", required: true, of: "target" },
    { name: "bring", type: "columns", description: "Bring.", required: true, of: "target" },
    { name: "duplicates", type: "string", description: "Dups.", values: ["first", "last", "flag", "all"] },
    { name: "not_found", type: "string", description: "Text." },
    { name: "ignore_case", type: "boolean", description: "Case." },
  ] },
  { id: "compare_values", description: "Compare", params: [
    { name: "tables", type: "tables", description: "Tables.", required: true },
    { name: "columns", type: "columns", description: "One per table.", required: true },
  ] },
  { id: "stack_tables", description: "Stack", params: [{ name: "tables", type: "tables", description: "Tables.", required: true }, { name: "source_column", type: "string", description: "Name." }] },
  { id: "filter_month", description: "Month", params: [{ name: "table", type: "table", description: "T.", required: true }, { name: "column", type: "column", description: "Date.", required: true, of: "table" }, { name: "month", type: "month", description: "YYYY-MM.", required: true }] },
  { id: "limit", description: "First rows", params: [{ name: "table", type: "table", description: "T.", required: true }, { name: "n", type: "number", description: "N.", required: true }] },
];
const TABLES: CmdTable[] = [
  { name: "clients_prod.csv", detail: "7 rows", kind: "file", columns: [{ name: "Nom", type: "text" }, { name: "Ville", type: "text" }, { name: "Email", type: "text" }] },
  { name: "clients_formation.csv", detail: "6 rows", kind: "file", columns: [{ name: "Name", type: "text" }, { name: "City", type: "text" }, { name: "Mail", type: "text" }, { name: "Segment", type: "text" }] },
  { name: "livres_2026-08.csv", detail: "3 rows", kind: "file", columns: [{ name: "Expédié le", type: "date" }, { name: "Titre", type: "text" }] },
  { name: "reviewed names", detail: "kept", kind: "kept", columns: [] },
];
const CTX: CompletionContext = {
  fns: FNS, tables: TABLES,
  columnsOf: (t) => TABLES.find((x) => x.name === t || x.name.replace(/\.csv$/, "") === t || (t.includes("*") && expandPattern(t, [x.name]).length))?.columns ?? null,
};
const at = (line: string) => complete(line, line.length, CTX);

describe("tokenize", () => {
  it("words, quotes, name=value, lists, pipes", () => {
    const st = tokenize('lookup "a b",c x=1 | filter_month $ "Expédié le" 2026-10');
    expect(st).toHaveLength(2);
    expect(st[0].tokens.map((t) => [t.key, t.value, t.items])).toEqual([[undefined, "lookup", ["lookup"]], [undefined, "a b,c", ["a b", "c"]], ["x", "1", ["1"]]]);
    expect(st[1].tokens.map((t) => t.value)).toEqual(["filter_month", "$", "Expédié le", "2026-10"]);
    expect(tokenize('a "open')[0].tokens[1].open).toBe(true);
  });
  it("quote() quotes what needs it", () => {
    expect(quote("Expédié le")).toBe('"Expédié le"');
    expect(quote("Nom")).toBe("Nom");
  });
});

describe("parse", () => {
  it("positional words fill the inputs in order; name= sets any; lists and choices", () => {
    const p = parse('lookup clients_prod Nom,Ville clients_formation Name,City Segment,Mail duplicates=flag not_found="(absent)" ignore_case=no', FNS);
    expect(p.errors).toEqual([]);
    expect(p.stages[0].params).toEqual({ source: "clients_prod", source_keys: ["Nom", "Ville"], target: "clients_formation", target_keys: ["Name", "City"], bring: ["Segment", "Mail"], duplicates: "flag", not_found: "(absent)", ignore_case: false });
    expect(readAs(p.stages[0])).toBe('lookup(source clients_prod, source_keys [Nom, Ville], target clients_formation, target_keys [Name, City], bring [Segment, Mail], duplicates flag, not_found (absent), ignore_case no)');
  });
  it("what is left out is listed as missing", () => {
    expect(parse("lookup clients_prod", FNS).stages[0].missing).toEqual(["source_keys", "target", "target_keys", "bring"]);
    expect(parse("lookup target=clients_formation clients_prod", FNS).stages[0].params).toEqual({ target: "clients_formation", source: "clients_prod" });
  });
  it("a pipeline: the previous result fills the first table input not given", () => {
    const p = parse('stack_tables livres_* | filter_month "Expédié le" 2026-10 | limit 5', FNS);
    expect(p.errors).toEqual([]);
    expect(p.stages.map((s) => [s.fn, s.piped, s.params])).toEqual([
      ["stack_tables", undefined, { tables: ["livres_*"] }],
      ["filter_month", "table", { table: "$", column: "Expédié le", month: "2026-10" }],
      ["limit", "table", { table: "$", n: 5 }],
    ]);
  });
  it("errors say what to do", () => {
    expect(parse("looup x", FNS).errors).toEqual(["There is no function looup. Did you mean lookup?"]);
    expect(parse("lookup a b c d e duplicates=often", FNS).errors).toEqual(["duplicates is first, last, flag or all."]);
    expect(parse("filter_month t Date 2026-13", FNS).errors).toEqual(["month is a month written YYYY-MM, like 2026-10."]);
    expect(parse("limit t lots", FNS).errors).toEqual(['n is a number, not "lots".']);
    expect(parse("limit t 5 6", FNS).errors).toEqual(['limit takes 2 inputs; "6" is one too many.']);
    expect(parse("limit t 5 nn=3", FNS).errors).toEqual(["limit has no input nn. Did you mean n?"]);
    expect(parse("help lookup", FNS).builtin).toEqual({ name: "help", args: ["lookup"] });
  });
  it("patterns expand to tables in name order", () => {
    expect(expandPattern("livres_*", ["livres_2026-09.csv", "clients_prod.csv", "livres_2026-08.csv", "livres_2026-10.xlsx · Octobre"])).toEqual(["livres_2026-08.csv", "livres_2026-09.csv", "livres_2026-10.xlsx · Octobre"]);
  });
  it("usage lines", () => {
    expect(usage(FNS[0])).toEqual(["lookup <source> <source_keys> <target> <target_keys> <bring>", "[duplicates=first|last|flag|all]", "[not_found=string]", "[ignore_case=yes|no]"]);
  });
});

describe("complete", () => {
  it("functions, then the panel's words", () => {
    expect(at("lo").items.map((i) => i.label)).toEqual(["lookup"]);
    expect(at("").items.map((i) => i.label)).toEqual(["lookup", "compare_values", "stack_tables", "filter_month", "limit", "help", "open", "review"]);
  });
  it("a table input offers $ and tables; the hint says which input", () => {
    const c = at("lookup clients_prod Nom,Ville clients_fo");
    expect(c.items[0]).toMatchObject({ label: "clients_formation.csv", insert: "clients_formation.csv " });
    expect(c.hint).toMatchObject({ current: "target", given: { source: "clients_prod", source_keys: "Nom,Ville" }, missing: ["target_keys", "bring"] });
    expect(c.from).toBe("lookup clients_prod Nom,Ville ".length);
  });
  it("columns of the input named by of; the next item of a list", () => {
    expect(at("lookup clients_prod ").items.slice(0, 3).map((i) => i.label)).toEqual(["Nom", "Ville", "Email"]);
    const c = at("lookup clients_prod Nom,V");
    expect(c.items.map((i) => i.label)).toEqual(["Ville"]);
    expect(c.from).toBe("lookup clients_prod Nom,".length);
  });
  it("one column per table (compare_values)", () => {
    const c = at("compare_values clients_prod,clients_formation Email,");
    expect(c.items.map((i) => i.label)).toContain("Mail");
    expect(c.help).toMatch(/one column per table/);
  });
  it("after |, columns come from the previous step's table; quoted when needed", () => {
    const c = at("stack_tables livres_* | filter_month Exp");
    expect(c.items[0]).toMatchObject({ label: "Expédié le", insert: '"Expédié le" ' });
    expect(c.hint?.given).toEqual({ table: "| result" });
  });
  it("choices, yes/no, and inputs by name", () => {
    expect(at("lookup a b c d e duplicates=f").items.map((i) => i.label)).toEqual(["first", "flag"]);
    expect(at("lookup a b c d e ign").items.map((i) => i.label)).toEqual(["ignore_case="]);
    expect(at("lookup a b c d e ignore_case=").items.map((i) => i.label)).toEqual(["yes", "no"]);
  });
});
