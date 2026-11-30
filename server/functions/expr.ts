// derive_column's expressions: column names, numbers, + - * / %, parentheses,
// and round(x, n) / abs(x). That is all: no other functions, no SQL text gets
// through. Names with spaces go in double quotes: "unit price" * units.
import { FunctionError } from "./results";

type Tok = { t: "num"; v: string } | { t: "col"; v: string } | { t: "op"; v: string } | { t: "fn"; v: string };

function tokenize(s: string): Tok[] {
  const out: Tok[] = [];
  for (let i = 0; i < s.length;) {
    const c = s[i];
    if (/\s/.test(c)) { i++; continue; }
    if (/[0-9.]/.test(c)) {
      const m = /^\d+(\.\d+)?|^\.\d+/.exec(s.slice(i));
      if (!m) throw new FunctionError("The expression has a number that doesn't read.");
      out.push({ t: "num", v: m[0] }); i += m[0].length; continue;
    }
    if ("+-*/%(),".includes(c)) { out.push({ t: "op", v: c }); i++; continue; }
    if (c === '"') {
      const end = s.indexOf('"', i + 1);
      if (end < 0) throw new FunctionError("A quoted column name isn't closed.");
      out.push({ t: "col", v: s.slice(i + 1, end) }); i = end + 1; continue;
    }
    const m = /^[\p{L}_][\p{L}\p{N}_]*/u.exec(s.slice(i));
    if (!m) throw new FunctionError(`The expression can't use "${c}".`);
    const word = m[0];
    i += word.length;
    const next = s.slice(i).trimStart()[0];
    if (next === "(" ) {
      if (!["round", "abs"].includes(word.toLowerCase())) throw new FunctionError(`The function ${word} isn't allowed (only round and abs).`);
      out.push({ t: "fn", v: word.toLowerCase() });
    } else out.push({ t: "col", v: word });
  }
  return out;
}

const q = (s: string) => `"${s.replace(/"/g, '""')}"`;

/** The expression as SQL, with each column checked against `columns`. */
export function compileExpr(src: string, columns: string[]): { sql: string; used: string[] } {
  if (typeof src !== "string" || !src.trim()) throw new FunctionError("An expression is needed.");
  const toks = tokenize(src);
  let i = 0;
  const used = new Set<string>();
  const peek = () => toks[i];
  const eat = (v?: string) => {
    const t = toks[i];
    if (!t || (v !== undefined && t.v !== v)) throw new FunctionError("The expression doesn't read: check its brackets and operators.");
    i++;
    return t;
  };
  const primary = (): string => {
    const t = peek();
    if (!t) throw new FunctionError("The expression ends too soon.");
    if (t.t === "num") { i++; return t.v; }
    if (t.t === "col") {
      i++;
      const name = columns.find((c) => c === t.v) ?? columns.find((c) => c.toLowerCase() === t.v.toLowerCase());
      if (!name) throw new FunctionError(`There is no column ${t.v}.`);
      used.add(name);
      return q(name);
    }
    if (t.t === "fn") {
      i++; eat("(");
      const a = sum();
      if (t.v === "round") {
        let digits = "0";
        if (peek()?.v === ",") { i++; const d = eat(); if (d.t !== "num") throw new FunctionError("round's second value is a number of digits."); digits = d.v; }
        eat(")");
        return `round(${a}, ${digits})`;
      }
      eat(")");
      return `abs(${a})`;
    }
    if (t.v === "(") { i++; const e = sum(); eat(")"); return `(${e})`; }
    if (t.v === "-") { i++; return `(-${primary()})`; }
    throw new FunctionError("The expression doesn't read: check its brackets and operators.");
  };
  const product = (): string => {
    let a = primary();
    while (peek()?.t === "op" && ["*", "/", "%"].includes(peek()!.v)) {
      const op = eat().v; const b = primary();
      // Division by zero gives empty, not an error.
      a = op === "/" ? `(${a} / NULLIF(${b}, 0))` : `(${a} ${op} ${b})`;
    }
    return a;
  };
  const sum = (): string => {
    let a = product();
    while (peek()?.t === "op" && ["+", "-"].includes(peek()!.v)) { const op = eat().v; a = `(${a} ${op} ${product()})`; }
    return a;
  };
  const sql = sum();
  if (i !== toks.length) throw new FunctionError("The expression has something extra at the end.");
  return { sql, used: [...used] };
}
