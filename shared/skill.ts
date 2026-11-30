// D5.9 · A skill, as one text: a header, then the instructions (like Claude Code's SKILL.md).
//
//   ---
//   name: region_report
//   when: When the person asks how one region is doing.
//   functions: filter, totals_by, find_highest
//   ---
//   Instructions for the AI, in plain words.
//
// The name is its trigger in the AI panel (/region_report). Shared by the server
// and the studio (live problems while editing).

export interface SkillHeader { id: string; when: string; functions: string[]; instructions: string }
export interface SkillProblem { line: number; message: string }

export const isSkillId = (s: string) => /^[a-z][a-z0-9_-]{1,40}$/.test(s);

export function readSkill(text: string, known?: (fn: string) => boolean): { skill?: SkillHeader; problems: SkillProblem[] } {
  const problems: SkillProblem[] = [];
  const lines = text.replace(/\r\n/g, "\n").split("\n");
  if (lines[0]?.trim() !== "---") return { problems: [{ line: 1, message: "Start with a --- line, then name:, when: and functions:, then ---." }] };
  const end = lines.findIndex((l, i) => i > 0 && l.trim() === "---");
  if (end < 0) return { problems: [{ line: lines.length, message: "Close the header with a --- line." }] };
  const fields: Record<string, { value: string; line: number }> = {};
  for (let i = 1; i < end; i++) {
    const m = /^([a-z]+):\s*(.*)$/.exec(lines[i].trim());
    if (!lines[i].trim()) continue;
    if (!m) { problems.push({ line: i + 1, message: "A header line is name: value." }); continue; }
    if (!["name", "when", "functions"].includes(m[1])) { problems.push({ line: i + 1, message: `${m[1]} isn't a field (name, when, functions).` }); continue; }
    fields[m[1]] = { value: m[2].trim(), line: i + 1 };
  }
  const id = fields.name?.value ?? "";
  if (!id) problems.push({ line: 2, message: "name: is needed (it is also the trigger, /name)." });
  else if (!isSkillId(id)) problems.push({ line: fields.name.line, message: "A name is lowercase letters, digits, _ or -, starting with a letter." });
  const when = fields.when?.value ?? "";
  if (!when) problems.push({ line: fields.name?.line ?? 2, message: "when: is needed: when should the AI use this skill?" });
  const functions = (fields.functions?.value ?? "").split(",").map((x) => x.trim()).filter(Boolean);
  if (!functions.length) problems.push({ line: fields.functions?.line ?? 2, message: "functions: lists the functions the skill may use, separated by commas." });
  if (known) for (const f of functions) if (!known(f)) problems.push({ line: fields.functions!.line, message: `There is no function ${f}.` });
  const instructions = lines.slice(end + 1).join("\n").trim();
  if (!instructions) problems.push({ line: end + 2, message: "Write the instructions below the header." });
  return problems.length ? { problems } : { skill: { id, when, functions, instructions }, problems };
}

export function skillText(s: SkillHeader): string {
  return `---\nname: ${s.id}\nwhen: ${s.when}\nfunctions: ${s.functions.join(", ")}\n---\n${s.instructions}\n`;
}
