// K4 · CISC functions are raw code (JavaScript), run in a sandbox (server/functions/sandbox.ts).
// Shared by the server and the studio: readHeader reads what a function says about
// itself in its doc comment (name, what it does, inputs, what it gives back,
// effect). The AI reads this. (In K5 the agent writes new CISC functions itself,
// from a RISC pipeline that worked; you read, edit, test and validate them.)
//
//   /**
//    * The n rows with the highest value in a number column.
//    * @param {table} table The table.
//    * @param {column of table} column The number column to rank by.
//    * @param {number} n How many rows.
//    * @returns A table of n rows, highest first.
//    * @effect compute
//    */
//   function find_highest(input, lib) { … return lib.result(`SELECT …`); }
//
// Types: table, tables (several), column of <table>, columns of <table>, text, number,
// boolean, month (YYYY-MM), note, choice a|b|c. [name] in brackets: optional.

export type HeaderType = "table" | "tables" | "column" | "columns" | "string" | "number" | "boolean" | "note" | "month";
/** values: a choice, written {choice a|b|c} (K7). */
export interface HeaderParam { name: string; type: HeaderType; description: string; required: boolean; of?: string; values?: string[] }
export interface Header {
  id: string;
  description: string;
  params: HeaderParam[];
  result: string;
  effect: "read" | "compute" | "write";
}
export interface CodeProblem { line: number; message: string }

const TYPES: Record<string, HeaderType> = { table: "table", tables: "tables", column: "column", columns: "columns", text: "string", string: "string", number: "number", boolean: "boolean", note: "note", list: "columns", month: "month" };

const lineOf = (code: string, index: number) => code.slice(0, index).split("\n").length;

export function readHeader(code: string): { header?: Header; problems: CodeProblem[] } {
  const problems: CodeProblem[] = [];
  const fn = /function\s+([a-z][a-z0-9_]*)\s*\(\s*([a-z_]\w*)?\s*(?:,\s*([a-z_]\w*))?\s*\)/i.exec(code);
  if (!fn) return { problems: [{ line: 1, message: "The code needs a function: function my_function(input, lib) { … }." }] };
  const id = fn[1];
  if (!/^[a-z][a-z0-9_]{1,40}$/.test(id)) problems.push({ line: lineOf(code, fn.index), message: "The function's name is lowercase letters, digits and _, starting with a letter." });
  const docs = [...code.slice(0, fn.index).matchAll(/\/\*\*([\s\S]*?)\*\//g)];
  const doc = docs[docs.length - 1];
  if (!doc) return { problems: [...problems, { line: lineOf(code, fn.index), message: "Put a /** … */ comment above the function: what it does, its @param inputs, @returns." }] };
  const docLine = lineOf(code, doc.index!);
  const lines = doc[1].split("\n").map((l) => l.replace(/^\s*\*\s?/, ""));
  const description: string[] = [];
  const params: HeaderParam[] = [];
  let result = "", effect: Header["effect"] = "compute", inTags = false;
  lines.forEach((l, i) => {
    const t = l.trim();
    const at = docLine + i;
    if (!t.startsWith("@")) { if (!inTags && t) description.push(t); return; }
    inTags = true;
    let m = /^@param\s+\{([^}]+)\}\s+(\[?)([a-z_]\w*)\]?\s*(.*)$/i.exec(t);
    if (m) {
      const typeText = m[1].trim();
      const choice = /^choice\s+(.+)$/i.exec(typeText);
      if (choice) {
        const values = choice[1].split("|").map((v) => v.trim()).filter(Boolean);
        if (values.length < 2) { problems.push({ line: at, message: `@param {choice a|b}: list two values or more, separated by |.` }); return; }
        params.push({ name: m[3], type: "string", description: m[4].trim(), required: m[2] !== "[", values });
        return;
      }
      const tm = /^(table|tables|column|columns|text|string|number|boolean|note|list|month)(?:\s+of\s+([a-z_]\w*))?$/i.exec(typeText);
      if (!tm) { problems.push({ line: at, message: `@param {${typeText}}: the type is table, tables, column (of a table input), columns, text, number, boolean, month, note or choice a|b|c.` }); return; }
      params.push({ name: m[3], type: TYPES[tm[1].toLowerCase()], description: m[4].trim(), required: m[2] !== "[", ...(tm[2] ? { of: tm[2] } : {}) });
      return;
    }
    m = /^@returns?\s+(.*)$/i.exec(t);
    if (m) { result = m[1].trim(); return; }
    m = /^@effect\s+(read|compute|write)\s*$/i.exec(t);
    if (m) { effect = m[1].toLowerCase() as Header["effect"]; return; }
    problems.push({ line: at, message: `Unknown tag ${t.split(/\s/)[0]}. Tags: @param {type} name what it is · @returns what · @effect read, compute or write.` });
  });
  if (!description.length) problems.push({ line: docLine, message: "Start the comment with what the function does (the AI reads it)." });
  const names = params.map((p) => p.name);
  if (new Set(names).size !== names.length) problems.push({ line: docLine, message: "Two @param have the same name." });
  for (const p of params) if (p.of && !params.some((q) => q.name === p.of && q.type === "table")) problems.push({ line: docLine, message: `${p.name} is a column of ${p.of}, which isn't a table input.` });
  if (problems.length) return { problems };
  return { header: { id, description: description.join(" "), params, result: result || "A table.", effect }, problems };
}
