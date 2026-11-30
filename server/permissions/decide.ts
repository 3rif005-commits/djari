// D4.7c · Modes and the decision for one call or one pipeline (P3).
//
//   deny rule matches            → deny, in every mode
//   protected action             → ask, in every mode (dontAsk: deny); allow rules can't pre-approve it
//   ask rule matches             → ask (dontAsk: deny), in every mode, bypassPermissions included
//   plan, not a read             → plan: proposed, not run, until the plan is approved
//   bypassPermissions            → allow
//   allow rule matches           → allow
//   no rule: read                → allow
//   no rule: acceptEdits, a write to a note → allow
//   no rule: compute / write     → ask (dontAsk: deny)
// `auto` (a classifier) arrives in K5.
import type { Effect } from "../functions/types";
import { firstMatch, type Call, type Env, type SourcedRule } from "./rules";

export type Mode = "default" | "acceptEdits" | "plan" | "auto" | "dontAsk" | "bypassPermissions";
export const MODES: Mode[] = ["default", "acceptEdits", "plan", "auto", "dontAsk", "bypassPermissions"];
export const MODE_LABEL: Record<Mode, string> = {
  default: "Manual", acceptEdits: "Accept note edits", plan: "Plan", auto: "Auto", dontAsk: "Don't ask", bypassPermissions: "Bypass permissions",
};

export interface Rules { allow: SourcedRule[]; ask: SourcedRule[]; deny: SourcedRule[] }

export interface FnFacts {
  id: string;
  effect: Effect;
  /** Protected actions this call would take ("replace the saved table q3"). */
  protected: string[];
  /** A write that only changes a note of this session (acceptEdits lets it run). */
  notesOnly?: boolean;
}

export type Verdict = "allow" | "ask" | "deny" | "plan";
export interface Decision {
  decision: Verdict;
  /** In words: why. */
  reason: string;
  rule?: { raw: string; source: string; list: string };
  protected?: string[];
}

const SCOPE_FILE: Record<string, string> = { user: "~/.djari/settings.json", shared: ".djari/settings.json", local: ".djari/settings.local.json" };
const why = (r: SourcedRule) => ({ raw: r.rule.raw, source: SCOPE_FILE[r.source], list: r.list });

export function decide(fn: FnFacts, call: Call, rules: Rules, mode: Mode, env: Env): Decision {
  const asked = (reason: string, rule?: SourcedRule): Decision =>
    mode === "dontAsk" ? { decision: "deny", reason: `${reason} (Don't ask mode refuses what would ask)`, ...(rule ? { rule: why(rule) } : {}) }
      : { decision: "ask", reason, ...(rule ? { rule: why(rule) } : {}) };

  const deny = firstMatch(rules.deny, call, env);
  if (deny) return { decision: "deny", reason: `Denied by ${deny.rule.raw}`, rule: why(deny) };

  if (fn.protected.length) {
    const d = asked(`Protected: ${fn.protected.join("; ")}. This always asks.`);
    return { ...d, protected: fn.protected };
  }

  const ask = firstMatch(rules.ask, call, env);
  if (ask) return asked(`Asks because of ${ask.rule.raw}`, ask);

  if (mode === "plan" && fn.effect !== "read") return { decision: "plan", reason: "Plan mode: proposed, not run, until you approve the plan." };
  if (mode === "bypassPermissions") return { decision: "allow", reason: "Bypass permissions mode." };

  const allow = firstMatch(rules.allow, call, env);
  if (allow) return { decision: "allow", reason: `Allowed by ${allow.rule.raw}`, rule: why(allow) };

  if (fn.effect === "read") return { decision: "allow", reason: "Reads need no approval." };
  if (mode === "acceptEdits" && fn.notesOnly) return { decision: "allow", reason: "Accept note edits mode." };
  return asked(fn.effect === "write" ? "Writes ask unless a rule allows them." : "Computing a new result asks unless a rule allows it.");
}

export interface StepDecision extends Decision { step: number; fn: string }
export interface PipelineDecision { decision: Verdict; reason: string; steps: StepDecision[]; needApproval: number[] }

/** A pipeline runs without a prompt only if every step is allowed; a deny or ask on any step applies to the whole. */
export function decidePipeline(steps: { fn: FnFacts; call: Call }[], rules: Rules, mode: Mode, env: Env): PipelineDecision {
  const each = steps.map((s, i) => ({ ...decide(s.fn, s.call, rules, mode, env), step: i, fn: s.fn.id }));
  const denied = each.find((d) => d.decision === "deny");
  if (denied) return { decision: "deny", reason: `Step ${denied.step + 1} (${denied.fn}): ${denied.reason}`, steps: each, needApproval: [] };
  if (each.some((d) => d.decision === "plan")) return { decision: "plan", reason: "Plan mode: proposed, not run, until you approve the plan.", steps: each, needApproval: [] };
  const ask = each.filter((d) => d.decision === "ask").map((d) => d.step);
  if (ask.length) return { decision: "ask", reason: `${ask.length} step${ask.length > 1 ? "s" : ""} need${ask.length > 1 ? "" : "s"} approval.`, steps: each, needApproval: ask };
  return { decision: "allow", reason: "Every step is allowed.", steps: each, needApproval: [] };
}

/** Shift+Tab: default → acceptEdits → plan (→ auto when it's on). dontAsk and bypassPermissions are never in the cycle. */
export function nextMode(mode: Mode, autoEnabled = false): Mode {
  const cycle: Mode[] = ["default", "acceptEdits", "plan", ...(autoEnabled ? ["auto" as Mode] : [])];
  const i = cycle.indexOf(mode);
  return i < 0 ? "default" : cycle[(i + 1) % cycle.length];
}

/** "Yes, and don't ask again": one rule per step that asked, at most 5. */
export function rulesToSave(steps: { fn: FnFacts; call: Call; raw: Record<string, unknown> }[]): string[] {
  const out: string[] = [];
  for (const s of steps) {
    const t = s.raw.table;
    const rule = typeof t === "string" && t && !/[(),]/.test(t) ? `${s.fn.id}(table:${t})` : s.fn.id;
    if (!out.includes(rule)) out.push(rule);
  }
  return out.slice(0, 5);
}

/** P1 · A file's disclosure level: the highest `Disclose(file:…, level:n)` allow rule (0–2); a deny rule pins it to 0. */
export function disclosureLevel(path: string, rules: Rules, env: Env): number {
  const call: Call = { fn: "Disclose", params: {}, paths: [path] };
  if (firstMatch(rules.deny.filter((r) => r.rule.fn === "Disclose" && !r.rule.pairs.some((p) => p.key === "level")), call, env)) return 0;
  let level = 0;
  for (const r of rules.allow.filter((x) => x.rule.fn === "Disclose")) {
    const lv = Number(r.rule.pairs.find((p) => p.key === "level")?.pattern);
    const one = { ...r, rule: { ...r.rule, pairs: r.rule.pairs.filter((p) => p.key !== "level") } };
    if (Number.isInteger(lv) && firstMatch([one], call, env)) level = Math.max(level, Math.min(2, lv));
  }
  return level;
}
