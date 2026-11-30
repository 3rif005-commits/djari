// K5 · One conversation in the AI panel.
//   D5.4/D5.5  live steps; a call or plan that asks shows the permission prompt
//              (Yes / Yes, and don't ask again for … / Yes, and switch to auto / No + comment)
//   D5.6/D5.8  the answer with its values filled in on this device; each value links
//              to its result and its source cell
//   D5.7       a result card: Insert the answer or the table into the note you're
//              writing in, with undo
//   D5.11      each turn says what the outbound check looked for
//   D5.14      @note attaches a note; what will be sent is shown before it goes
import { useCallback, useEffect, useMemo, useRef, useState, type KeyboardEvent as RKeyboardEvent } from "react";
import { AtSign, Bot, FileText, Send, ShieldCheck, ShieldAlert, Square, Table2 } from "lucide-react";
import { usePanels, useWritingTarget } from "../panels";
import { useSettings } from "../studio/SettingsContext";
import type { Block, Inline } from "../notes/blocks";
import { text } from "../notes/blocks";
import { insertIntoNote, type Inserted } from "../notes/insert";
import { useNotes } from "../notes/NotesContext";
import { openSourceRef } from "../sources/anchors";
import { StepRow } from "../studio/AgentPanel";
import { MODE_LABEL, nextMode, resultRows, type Mode } from "../studio/api";
import { toast } from "../ui/toast";
import { useDraft } from "./AIPanel";
import { answerPrompt, ask, getConversation, previewRequest, runLine, saveAsCisc, setConversationMode, type Attachment, type Choice, type Conversation, type ConversationEvent, type Hole, type Pending, type Turn } from "./api";
import { complete, parse, quote, tokenize, type CmdFn, type Completion } from "../../shared/command";
import { resultKey } from "../panels";
import { acceptedTable, downloadUrl, exportTable } from "../workbench/api";
import { exportToast } from "../workbench/ExportMenu";
import { refreshKept, rememberOpen, useOpenResults } from "../workbench/openResults";
import { CommandView, CompletionList, HelpView, HintLine, recentResults, resolveRef, ReviewView, useRunContext, type CommandActions } from "./RunMode";

/** K7 · A question the line asks before going on: a missing input, y/N, a name. */
interface LinePrompt { label: string; complete?(v: string, cursor: number): Completion; onSubmit(v: string): void; onCancel?(): void }
/** K7 · What run mode adds to the transcript without a server turn: help, errors, a review. */
type LocalBody =
  | { kind: "help"; line: string; fn?: CmdFn }
  | { kind: "error"; line?: string; message: string }
  | { kind: "info"; text: string; mono?: boolean }
  | { kind: "line"; line: string }
  | { kind: "review"; line: string; ref: string };
type Local = { id: number; after: number } & LocalBody;

function undoToast(target: string, inserted: Inserted) {
  toast({
    text: `Added to ${target}`,
    action: { label: "Undo", run: () => { const r = inserted.undo(); return r === "undone" ? `Removed from ${target}.` : r === "edited" ? "Can't undo: the note was edited since." : "Can't undo: that part of the note is gone."; } },
  });
}

export function Chat({ id, shown, ready, onChange }: { id: string; shown: boolean; ready: boolean; onChange(c: { title: string; mode: Mode; waiting: boolean }): void }) {
  const [conv, setConv] = useState<Conversation | null>(null);
  const [running, setRunning] = useState(false);
  const [input, setInput] = useState("");
  const abort = useRef<AbortController | null>(null);
  const end = useRef<HTMLDivElement>(null);
  const box = useRef<HTMLTextAreaElement>(null);
  const writing = useWritingTarget();
  const panels = usePanels();
  const inserted = useRef(new Set<string>());
  // K7 · run mode
  const ctx = useRunContext(conv);
  const { kept } = useOpenResults();
  const [prompt, setPrompt] = useState<LinePrompt | null>(null);
  const [locals, setLocals] = useState<Local[]>([]);
  const typed = useRef<string[]>([]);
  const addLocal = (e: LocalBody) => setLocals((ls) => [...ls, { ...e, id: Date.now() + Math.random(), after: convRef.current?.turns.length ?? 0 } as Local]);
  const convRef = useRef<Conversation | null>(null);
  convRef.current = conv;

  useEffect(() => { getConversation(id).then(setConv, (e: Error) => toast({ text: e.message, tone: "error" })); }, [id]);
  // A request handed to the panel (AIPanelControls.ask) is typed in, for you to send.
  const draft = useDraft();
  useEffect(() => { const t = draft.take(id); if (t) setInput(t); }, [draft, id]);
  useEffect(() => { if (conv) onChange({ title: conv.title, mode: conv.mode, waiting: conv.turns.at(-1)?.status === "waiting" }); }, [conv?.title, conv?.mode, conv?.turns.at(-1)?.status]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => { if (shown) end.current?.scrollIntoView({ block: "nearest" }); }, [conv, shown]);
  useEffect(() => { if (shown && !running) box.current?.focus(); }, [shown, running]);

  const patchLast = (f: (t: Turn) => Turn) => setConv((c) => (c ? { ...c, turns: c.turns.map((t, i) => (i === c.turns.length - 1 ? f(t) : t)) } : c));

  const onEvent = useCallback((e: ConversationEvent) => {
    switch (e.type) {
      case "turn": setConv((c) => (c ? { ...c, turns: [...c.turns.filter((t) => t.id !== e.turn.id), e.turn] } : c)); break;
      case "step": {
        // The AI made a file: offer it here (online it comes straight down: the folder is on the host).
        const m = e.step.shape?.meta;
        if (e.step.fn === "export_result" && e.step.status === "ok" && typeof m?.file === "string" && !m.test) exportToast(m.file, Number(m.rows ?? 0));
        patchLast((t) => ({ ...t, steps: t.steps.some((s) => s.id === e.step.id) ? t.steps.map((s) => (s.id === e.step.id ? e.step : s)) : [...t.steps, e.step] })); break;
      }
      case "text": patchLast((t) => ({ ...t, texts: [...t.texts, e.text] })); break;
      case "approval": patchLast((t) => ({ ...t, status: "waiting", pending: e.pending })); break;
      case "answer": patchLast((t) => ({ ...t, answer: e.answer })); break;
      case "check": patchLast((t) => ({ ...t, check: e.check })); break;
      case "mode": setConv((c) => (c ? { ...c, mode: e.mode } : c)); break;
      case "error": setConv((c) => {
        // Refused before the request started (an unknown /skill, …): say so.
        if (!c || c.turns.at(-1)?.status !== "running") { toast({ text: e.message, tone: "error" }); return c; }
        return { ...c, turns: c.turns.map((t, i) => (i === c.turns.length - 1 ? { ...t, error: e.message } : t)) };
      }); break;
      case "done": setConv((c) => (c ? { ...c, title: e.conversation.title, mode: e.conversation.mode, turns: c.turns.map((t) => (t.id === e.turn.id ? e.turn : t)) } : c)); break;
    }
  }, []);

  // A step that inserts a result into a note (insert_result_into_note) is done here, once, with undo.
  useEffect(() => {
    for (const t of conv?.turns ?? []) for (const s of t.steps) {
      const key = `${t.id}${s.id}`;
      const meta = s.shape?.meta as { action?: string; note?: string; result?: string } | undefined;
      if (s.fn !== "insert_result_into_note" || s.status !== "ok" || meta?.action !== "insert_into_note" || inserted.current.has(key) || t.status === "done" && !running) continue;
      inserted.current.add(key);
      const reveal = writing && writing.noteId === meta.note ? writing.reveal : undefined;
      insertIntoNote(meta.note!, [{ type: "tableEmbed", spec: { result: meta.result! } }], { reveal }).then((ins) => undoToast(meta.note!, ins), (e: Error) => toast({ text: e.message, tone: "error" }));
    }
  }, [conv, writing, running]);

  async function go(f: (signal: AbortSignal) => Promise<void>) {
    setRunning(true);
    abort.current = new AbortController();
    try { await f(abort.current.signal); }
    catch (e) { if ((e as Error).name !== "AbortError") toast({ text: (e as Error).message, tone: "error" }); else patchLast((t) => ({ ...t, error: "Stopped.", status: "done" })); }
    finally { setRunning(false); abort.current = null; }
  }

  async function send() {
    if (prompt) { const p = prompt; setPrompt(null); setInput(""); p.onSubmit(input); return; }
    const request = input.trim();
    if (!request || running || !conv) return;
    if (request.startsWith("!")) { await runCmd(request); return; }
    if (!ready) return;
    setInput("");
    await go((signal) => ask(conv.id, request, { mode: conv.mode, writingIn: writing?.title }, onEvent, signal));
  }

  // ── K7 · run mode: a line after "!" runs functions here, without the AI ──
  const recent = useMemo(() => recentResults(conv), [conv]);
  const history = useMemo(() => [...new Set([...(conv?.turns ?? []).filter((t) => t.kind === "command").map((t) => `!${t.command!.line}`), ...typed.current])], [conv, prompt]); // eslint-disable-line react-hooks/exhaustive-deps
  const completer = useMemo(() => {
    if (prompt) return prompt.complete ?? null;
    if (!ctx) return null;
    return (v: string, cur: number): Completion | null => {
      if (!v.startsWith("!")) return null;
      const c = complete(v.slice(1), Math.max(0, cur - 1), ctx);
      return { ...c, from: c.from + 1, to: c.to + 1 };
    };
  }, [ctx, prompt]);

  async function runCmd(line: string) {
    if (!conv) return;
    const body = line.replace(/^\s*!/, "").trim();
    typed.current = [...typed.current.filter((x) => x !== `!${body}`), `!${body}`].slice(-50);
    setInput("");
    if (!ctx) { toast({ text: "The functions are still loading." }); return; }
    if (!body) { addLocal({ kind: "help", line: "!" }); return; }
    const p = parse(body, ctx.fns);
    if (p.builtin) { builtin(p.builtin.name, p.builtin.args, `!${body}`); return; }
    if (p.errors.length) { addLocal({ kind: "error", line: `!${body}`, message: p.errors[0] }); return; }
    const miss = p.stages.flatMap((st, i) => st.missing.map((name) => ({ i, name })));
    if (miss.length) { addLocal({ kind: "line", line: `!${body}` }); askMissing(body, miss); return; }
    await execute(body, false);
  }

  async function execute(body: string, confirm: boolean) {
    if (!conv) return;
    await go((signal) => runLine(conv.id, body, confirm, (e) => {
      if (e.type === "confirm") {
        setPrompt({ label: `${e.question} y/N`, onSubmit: (v) => { if (/^y(es)?$/i.test(v.trim())) void execute(body, true); else addLocal({ kind: "info", text: "Nothing was changed." }); } });
        return;
      }
      // Refused before anything ran: said in the transcript, under the line.
      if (e.type === "error") { addLocal({ kind: "error", line: `!${body}`, message: e.message }); return; }
      onEvent(e);
    }, signal));
  }

  /** Ask for each required input left out, one at a time, with completion; then run. */
  function askMissing(body: string, miss: { i: number; name: string }[]) {
    if (!miss.length) { void runCmd(`!${body}`); return; }
    const [m, ...rest] = miss;
    const st = tokenize(body)[m.i];
    let at = st.end;
    while (at > 0 && /\s/.test(body[at - 1])) at--;
    const head = `${body.slice(0, at)} ${m.name}=`;
    const tail = body.slice(at);
    setPrompt({
      label: m.name,
      complete: ctx ? (v, cur) => { const c = complete(head + v + tail, head.length + cur, ctx); return { ...c, from: Math.max(0, c.from - head.length), to: Math.max(0, c.to - head.length) }; } : undefined,
      onSubmit: (v) => {
        const val = v.trim();
        if (!val) { addLocal({ kind: "error", message: `${m.name} is needed (Esc cancels).` }); askMissing(body, miss); return; }
        const next = head + (val.startsWith('"') || !/\s/.test(val) ? val : quote(val)) + tail;
        const p = ctx ? parse(next, ctx.fns) : null;
        if (p?.errors.length) { addLocal({ kind: "error", line: `${m.name} › ${val}`, message: p.errors[0] }); askMissing(body, miss); return; }
        addLocal({ kind: "info", text: `  ${m.name.padEnd(12)} ${val}`, mono: true });
        askMissing(next, rest);
      },
      onCancel: () => addLocal({ kind: "info", text: "Cancelled." }),
    });
  }

  function refOf(arg: string | undefined): string | null {
    const a = (arg ?? "$").trim();
    return resolveRef(a, recent) ?? kept.find((k) => k.name === a)?.ref ?? null;
  }
  function builtin(name: string, args: string[], line: string) {
    if (name === "help") {
      const fn = args[0] ? ctx?.fns.find((f) => f.id === args[0]) : undefined;
      if (args[0] && !fn) { addLocal({ kind: "error", line, message: `There is no function ${args[0]}.` }); return; }
      addLocal({ kind: "help", line, fn });
      return;
    }
    const ref = refOf(args[0]);
    if (!ref) { addLocal({ kind: "error", line, message: args[0] ? `${args[0]} isn't a result of this conversation or a kept table.` : "There is no result yet for $ to stand for." }); return; }
    if (name === "open") { actions.open(ref); addLocal({ kind: "info", text: `Opened ${ref} as a table tab.` }); return; }
    addLocal({ kind: "review", line, ref });
  }

  const actions: CommandActions = {
    open: (ref) => { rememberOpen({ kind: "result", ref, title: ref }); panels.openTab(resultKey(ref), "beside"); },
    exportAs: (ref, format) => { exportTable(ref, format).then((x) => exportToast(x.file, x.rows), (e: Error) => toast({ text: e.message, tone: "error" })); },
    keep: (ref) => setPrompt({ label: "keep as", onSubmit: (v) => { if (v.trim()) void runCmd(`!save_table ${ref} ${quote(v.trim())}`); } }),
    insert: writing ? (ref) => { insertIntoNote(writing.noteId, [{ type: "tableEmbed", spec: { result: ref } }], { reveal: writing.reveal }).then((ins) => undoToast(writing.title, ins), (e: Error) => toast({ text: e.message, tone: "error" })); } : undefined,
    insertTarget: writing?.title,
    review: (ref) => addLocal({ kind: "review", line: `!review ${ref}`, ref }),
    download: (file) => window.location.assign(downloadUrl(file)),
  };
  const reviewed = (ref: string) => (accepted: number) => {
    if (!accepted) { addLocal({ kind: "info", text: "Nothing accepted: no table made." }); return; }
    setPrompt({
      label: "keep the accepted pairs as",
      onSubmit: (v) => {
        const name = v.trim() || undefined;
        acceptedTable(ref, name).then((r) => {
          void refreshKept();
          addLocal({ kind: "info", text: `✓ ${name ?? r.ref} · ${r.rows} pair${r.rows === 1 ? "" : "s"}. Use it: lookup … review=${quote(name ?? r.ref)}`, mono: true });
        }, (e: Error) => addLocal({ kind: "error", message: e.message }));
      },
    });
  };
  const localView = (l: Local) => (
    <div key={l.id} className={`rm-local${l.kind === "info" && l.mono && l.text.startsWith("  ") ? " tight" : ""}`}>
      {"line" in l && l.line && <div className="rm-line"><b className="rm-bang">!</b> {l.line.replace(/^!/, "")}</div>}
      {l.kind === "help" && ctx && <HelpView fn={l.fn} fns={ctx.fns} onUse={(x) => { setInput(x); box.current?.focus(); }} />}
      {l.kind === "error" && <div className="rm-bad">✗ {l.message}</div>}
      {l.kind === "info" && <div className={l.mono ? "rm-mono-line" : "rm-dim"}>{l.text}</div>}
      {l.kind === "review" && <ReviewView refName={l.ref} onDone={reviewed(l.ref)} />}
    </div>
  );

  async function reply(choice: Choice, comment?: string) {
    if (!conv) return;
    patchLast((t) => ({ ...t, status: "running", pending: undefined }));
    await go((signal) => answerPrompt(conv.id, choice, comment, onEvent, signal));
  }

  async function cycleMode() {
    if (!conv) return;
    const mode = nextMode(conv.mode, ready);
    setConv({ ...conv, mode });
    try { await setConversationMode(conv.id, mode); } catch (e) { toast({ text: (e as Error).message, tone: "error" }); }
  }

  if (!conv) return <div className="ai-empty">Loading…</div>;
  const waiting = conv.turns.at(-1)?.status === "waiting";

  return (
    <div className="ai-chat" hidden={!shown}
      onKeyDown={(e) => { if (e.key === "Tab" && e.shiftKey) { e.preventDefault(); void cycleMode(); } if (e.key === "Escape" && running) abort.current?.abort(); }}>
      <div className="ai-turns">
        {conv.turns.length === 0 && (
          <div className="ai-hello">
            <Bot size={20} aria-hidden />
            <p>Ask about your tables. The AI sees names, types and counts, never a value: values are filled in here, on this device.</p>
            <p className="pf-help">Type <kbd>!</kbd> to run a function yourself (no AI), <kbd>@</kbd> to attach a note. <kbd>Shift</kbd>+<kbd>Tab</kbd> changes the mode.</p>
          </div>
        )}
        {conv.turns.map((t, i) => (
          <div key={t.id} className="ai-turn-wrap">
            {locals.filter((l) => l.after === i).map(localView)}
            {t.kind === "command"
              ? <CommandView t={t} last={i === conv.turns.length - 1 && !locals.some((l) => l.after > i)} actions={actions} />
              : <TurnView t={t} convId={conv.id} last={i === conv.turns.length - 1} running={running && i === conv.turns.length - 1} onReply={reply} />}
          </div>
        ))}
        {locals.filter((l) => l.after >= conv.turns.length).map(localView)}
        <div ref={end} />
      </div>
      <Composer value={input} onChange={setInput} onSend={() => void send()} onStop={() => abort.current?.abort()} running={running}
        disabled={waiting} canAsk={ready}
        placeholder={waiting ? "Answer the prompt above first." : !ready ? "No model (put DJARI_MODEL_KEY=… in .env). ! runs a function without it." : "Ask the AI… (@ note · / skill · ! run a function)"}
        box={box} mode={conv.mode} onMode={() => void cycleMode()} writingIn={writing?.title} panels={panels}
        completer={completer} prompt={prompt?.label ?? null} history={history}
        onCancelPrompt={() => { prompt?.onCancel?.(); setPrompt(null); setInput(""); }} />
    </div>
  );
}

// ── one request and what came of it ─────────────────────────────────────────

function TurnView({ t, last, running, onReply, convId }: { t: Turn; last: boolean; running: boolean; onReply(c: Choice, comment?: string): void; convId: string }) {
  return (
    <div className="ai-turn">
      <div className="ai-request">
        {t.request}
        {t.attachments.length > 0 && <div className="ai-attached">{t.attachments.map((a) => <span key={a.note} className="chip"><FileText size={11} aria-hidden /> {a.title} · {a.chars.toLocaleString()} characters sent</span>)}</div>}
      </div>
      {t.steps.length > 0 && <ol className="ag-steps">{t.steps.map((s) => <StepRow key={s.id} s={s} fn="" />)}</ol>}
      {t.texts.map((x, i) => <p key={i} className="ag-text">{x}</p>)}
      {t.status === "waiting" && t.pending && last && <Prompt p={t.pending} onReply={onReply} />}
      {running && t.status !== "waiting" && <p className="pf-help ai-working">Working…</p>}
      {t.answer && <AnswerView t={t} convId={convId} />}
      {t.error && <p className="ag-bad">{t.error}</p>}
      <CheckLine c={t.check} />
    </div>
  );
}

function CheckLine({ c }: { c: Turn["check"] }) {
  if (!c?.requests) return null;
  return c.blocked
    ? <p className="ai-check bad"><ShieldAlert size={12} aria-hidden /> {c.blocked}</p>
    : <p className="ai-check"><ShieldCheck size={12} aria-hidden /> Outbound check: {c.requests} request{c.requests === 1 ? "" : "s"} to the model, {c.valuesChecked.toLocaleString()} values looked for, none found.</p>;
}

// ── D5.5 · the permission prompt ─────────────────────────────────────────────

function Prompt({ p, onReply }: { p: Pending; onReply(c: Choice, comment?: string): void }) {
  const opts: { choice: Choice; label: string }[] = [
    { choice: "yes", label: p.plan ? "Yes, run the plan" : "Yes" },
    ...(p.rules.length ? [{ choice: "always" as Choice, label: `Yes, and don't ask again for ${p.rules.join(", ")}` }] : []),
    { choice: "auto", label: "Yes, and switch to auto" },
    { choice: "no", label: "No, and tell the AI what to do differently" },
  ];
  const [sel, setSel] = useState(0);
  const [commenting, setCommenting] = useState(false);
  const [comment, setComment] = useState("");
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => { ref.current?.focus(); }, []);
  const pick = (i: number) => { const o = opts[i]; if (o.choice === "no" && !commenting) { setCommenting(true); setSel(i); return; } onReply(o.choice, o.choice === "no" ? comment : undefined); };
  const onKey = (e: RKeyboardEvent) => {
    if (commenting) return;
    if (e.key === "ArrowDown") { e.preventDefault(); setSel((s) => (s + 1) % opts.length); }
    else if (e.key === "ArrowUp") { e.preventDefault(); setSel((s) => (s - 1 + opts.length) % opts.length); }
    else if (e.key === "Enter") { e.preventDefault(); pick(sel); }
    else if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); onReply("no"); }
    else if (e.key === "Tab" && !e.shiftKey) { e.preventDefault(); setSel(opts.length - 1); setCommenting(true); }
    else if (/^[1-4]$/.test(e.key) && Number(e.key) <= opts.length) { e.preventDefault(); pick(Number(e.key) - 1); }
  };
  return (
    <div className="ai-prompt" tabIndex={0} ref={ref} onKeyDown={onKey} role="dialog" aria-label="Permission">
      <p className="ai-prompt-q"><b>{p.kind === "disclosure" ? "Let the AI see more of this file?" : p.plan ? "Run this plan?" : p.kind === "pipeline" ? `Run these ${p.steps.length} steps?` : "Run this?"}</b> <span className="pf-help">{p.reason}</span></p>
      <ol className="ai-prompt-steps">
        {p.steps.map((s, i) => (
          <li key={i}><code>{s.fn}</code><span className="ag-args">({Object.entries(s.params).map(([k, v]) => `${k}: ${typeof v === "string" ? v : JSON.stringify(v)}`).join(", ")})</span>
            {s.protected?.length ? <span className="ag-bad"> · protected: {s.protected.join("; ")}</span> : <span className="pf-help"> · {s.reason}</span>}</li>
        ))}
      </ol>
      <ul className="ai-options" role="listbox">
        {opts.map((o, i) => (
          <li key={o.choice} role="option" aria-selected={i === sel} className={i === sel ? "on" : ""} onClick={() => pick(i)} onMouseEnter={() => setSel(i)}>
            <span className="ai-opt-n">{i + 1}.</span> {o.label}
          </li>
        ))}
      </ul>
      {commenting ? (
        <div className="ai-comment">
          <input autoFocus value={comment} placeholder="What should the AI do instead? (Enter to send, Esc to go back)" onChange={(e) => setComment(e.target.value)}
            onKeyDown={(e) => { if (e.key === "Enter") { e.preventDefault(); onReply("no", comment); } if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); setCommenting(false); ref.current?.focus(); } }} />
        </div>
      ) : <p className="pf-help ai-keys"><kbd>↑</kbd><kbd>↓</kbd> <kbd>Enter</kbd> or <kbd>1</kbd>–<kbd>{opts.length}</kbd> · <kbd>Esc</kbd> No · <kbd>Tab</kbd> No, with a comment</p>}
    </div>
  );
}

// ── D5.6–D5.8 · the answer, its values and the result card ─────────────────────

/** The little markdown models write in answers: `code` and **bold**. */
function spans(t: string): { text: string; mark?: "code" | "bold" }[] {
  return t.split(/(`[^`\n]+`|\*\*[^*\n]+\*\*)/).filter(Boolean).map((x) =>
    x.startsWith("`") && x.endsWith("`") && x.length > 2 ? { text: x.slice(1, -1), mark: "code" as const }
      : x.startsWith("**") && x.endsWith("**") && x.length > 4 ? { text: x.slice(2, -2), mark: "bold" as const } : { text: x });
}
function Rich({ t }: { t: string }) {
  return <>{spans(t).map((x, i) => (x.mark === "code" ? <code key={i}>{x.text}</code> : x.mark === "bold" ? <b key={i}>{x.text}</b> : <span key={i}>{x.text}</span>))}</>;
}

function ValueChip({ h }: { h: Hole }) {
  const panels = usePanels();
  if (h.problem || h.value === null) return <span className="ai-value bad" title={h.problem ?? "empty"}>{h.problem ? "?" : "(empty)"}</span>;
  const where = `${h.ref} · ${h.column}${h.row > 1 ? ` · row ${h.row}` : ""}${h.cite ? ` · ${h.cite.exact ? "from" : "from the table"} ${h.cite.label}` : ""}`;
  return (
    <button type="button" className="ai-value" title={`${where}${h.cite ? " (click to open)" : ""}`} onClick={() => { if (h.cite) openSourceRef(h.cite.href, panels); }}>
      {h.value}
    </button>
  );
}

function AnswerView({ t, convId }: { t: Turn; convId: string }) {
  const writing = useWritingTarget();
  const settings = useSettings();
  const [saving, setSaving] = useState(false);
  const worked = t.steps.filter((s) => s.status === "ok" && s.shape?.columns.length).length > 0 && !t.error;
  async function asCisc() {
    setSaving(true);
    try {
      const m = await saveAsCisc(convId, t.id);
      toast({ text: `The AI wrote ${m.id}: a draft in Settings › Functions, to read and test before it's used.`, action: { label: "Open", run: () => { settings.open("cisc", m.id); } } });
    } catch (e) { toast({ text: (e as Error).message, tone: "error" }); } finally { setSaving(false); }
  }
  const a = t.answer!;
  const refs = useMemo(() => {
    const fromHoles = a.parts.flatMap((p) => ("hole" in p && !p.hole.problem ? [p.hole.ref] : []));
    const lastData = [...t.steps].reverse().find((s) => s.status === "ok" && s.shape && s.shape.columns.length)?.shape?.ref;
    return [...new Set(fromHoles.length ? fromHoles : lastData ? [lastData] : [])];
  }, [a, t.steps]);

  async function insert(blocks: Block[]) {
    if (!writing) return;
    try { undoToast(writing.title, await insertIntoNote(writing.noteId, blocks, { reveal: writing.reveal })); }
    catch (e) { toast({ text: (e as Error).message, tone: "error" }); }
  }
  const answerBlock = (): Block => ({
    type: "paragraph",
    content: a.parts.flatMap((p): Inline[] => ("text" in p ? spans(p.text).map((x) => text(x.text, x.mark ? [x.mark] : undefined)) : [p.hole.cite && p.hole.value !== null ? { type: "source", label: p.hole.value, ref: p.hole.cite.href } : text(p.hole.value ?? "")])).filter((x) => x.type !== "text" || x.text),
  });

  return (
    <div className="ai-answer">
      <div className="ag-answer">{a.parts.map((p, i) => ("text" in p ? <Rich key={i} t={p.text} /> : <ValueChip key={i} h={p.hole} />))}</div>
      {refs.map((r) => <ResultCard key={r} refName={r} onInsert={() => void insert([{ type: "tableEmbed", spec: { result: r } }])} target={writing?.title} />)}
      <div className="ai-actions">
        {writing && <button type="button" className="btn small" onClick={() => void insert([answerBlock()])}><FileText size={12} aria-hidden /> Insert the answer into {writing.title}</button>}
        {worked && <button type="button" className="btn small ghost" disabled={saving} onClick={() => void asCisc()} title="The AI writes one function that does this job, for the Function Studio">{saving ? "Writing…" : "Save as CISC"}</button>}
      </div>
    </div>
  );
}

function ResultCard({ refName, onInsert, target }: { refName: string; onInsert(): void; target?: string }) {
  const [rows, setRows] = useState<{ columns: { name: string }[]; rows: (string | null)[][]; total?: number } | null>(null);
  useEffect(() => { resultRows(refName, 5).then(setRows, () => setRows(null)); }, [refName]);
  if (!rows) return null;
  return (
    <div className="ai-result">
      <div className="ai-result-head"><Table2 size={12} aria-hidden /> <code>{refName}</code> <span className="pf-help">on this device only</span>
        <span className="ws-spacer" />{target && <button type="button" className="btn small" onClick={onInsert}>Insert table into {target}</button>}</div>
      <div className="preview-scroll">
        <table><thead><tr>{rows.columns.map((c) => <th key={c.name}>{c.name}</th>)}</tr></thead>
          <tbody>{rows.rows.map((r, i) => <tr key={i}>{r.map((v, j) => <td key={j}>{v}</td>)}</tr>)}</tbody></table>
      </div>
    </div>
  );
}

// ── the composer: @ notes, what will be sent, mode ───────────────────────────

function Composer({ value, onChange, onSend, onStop, running, disabled, canAsk, placeholder, box, mode, onMode, writingIn, completer, prompt, history, onCancelPrompt }: {
  value: string; onChange(v: string): void; onSend(): void; onStop(): void; running: boolean; disabled: boolean; canAsk: boolean; placeholder: string;
  box: React.RefObject<HTMLTextAreaElement>; mode: Mode; onMode(): void; writingIn?: string; panels: ReturnType<typeof usePanels>;
  /** K7 · run mode: completion for the line, a question being asked, the lines run before. */
  completer: ((v: string, cursor: number) => Completion | null) | null; prompt: string | null; history: string[]; onCancelPrompt(): void;
}) {
  const { notes } = useNotes();
  const runMode = prompt !== null || value.trimStart().startsWith("!");
  const [cursor, setCursor] = useState(0);
  const [sel, setSel] = useState(0);
  const [moved, setMoved] = useState(false);
  const [closed, setClosed] = useState(false);
  const [hist, setHist] = useState(-1);
  const comp = useMemo(() => (runMode && completer ? completer(value, cursor) : null), [runMode, completer, value, cursor]);
  const items = !closed && comp ? comp.items : [];
  useEffect(() => { setSel(0); setMoved(false); setClosed(false); }, [value, prompt]);
  const track = (el: HTMLTextAreaElement) => setCursor(el.selectionStart ?? el.value.length);
  const apply = (i: number) => {
    if (!comp) return;
    const it = comp.items[i];
    const next = value.slice(0, comp.from) + it.insert + value.slice(comp.to);
    const at = comp.from + it.insert.length;
    onChange(next);
    setCursor(at);
    window.requestAnimationFrame(() => { box.current?.setSelectionRange(at, at); box.current?.focus(); });
  };
  const [preview, setPreview] = useState<{ attachments: Attachment[]; text: string } | null>(null);
  const [showSent, setShowSent] = useState(false);
  const [pickAt, setPickAt] = useState(0);
  // The @word being typed, for note suggestions.
  const at = runMode ? null : /(^|\s)@([a-z0-9-]*)$/i.exec(value);
  const suggestions = at ? notes.filter((n) => `${n.id} ${n.title}`.toLowerCase().includes(at[2].toLowerCase())).slice(0, 6) : [];
  useEffect(() => { setPickAt(0); }, [at?.[2]]);
  useEffect(() => {
    if (!/@[a-z0-9]/i.test(value)) { setPreview(null); return; }
    const h = window.setTimeout(() => { previewRequest(value).then(setPreview, () => setPreview(null)); }, 250);
    return () => window.clearTimeout(h);
  }, [value]);
  const choose = (id: string) => { onChange(value.replace(/@([a-z0-9-]*)$/i, `@${id} `)); box.current?.focus(); };

  return (
    <div className="ai-composer">
      {preview && preview.attachments.length > 0 && (
        <div className="ai-sending">
          {preview.attachments.map((a) => <span key={a.note} className="chip"><AtSign size={11} aria-hidden /> {a.title}: {a.chars.toLocaleString()} characters will be sent</span>)}
          <button type="button" className="link-btn" onClick={() => setShowSent((x) => !x)}>{showSent ? "Hide" : "Show exactly what will be sent"}</button>
          {showSent && <pre className="ai-sent">{preview.text}</pre>}
        </div>
      )}
      {runMode && comp && !closed && <HintLine c={comp} />}
      {runMode && comp && items.length > 0 && <CompletionList c={comp} sel={sel} onPick={apply} />}
      {suggestions.length > 0 && (
        <ul className="ai-suggest" role="listbox">
          {suggestions.map((n, i) => <li key={n.id} role="option" aria-selected={i === pickAt} className={i === pickAt ? "on" : ""} onMouseDown={(e) => { e.preventDefault(); choose(n.id); }}><FileText size={12} aria-hidden /> {n.title || n.id} <span className="pf-help">@{n.id}</span></li>)}
        </ul>
      )}
      <div className={`ag-input${runMode ? " rm-input" : ""}`}>
        {prompt !== null ? <span className="rm-prompt">{prompt} ›</span> : runMode ? null : null}
        <textarea ref={box} rows={runMode ? 1 : 2} value={value} placeholder={prompt !== null ? "" : placeholder} disabled={disabled} spellCheck={!runMode}
          aria-label={prompt ?? (runMode ? "Run a function" : "Ask the AI")}
          onChange={(e) => { onChange(e.target.value); track(e.target); setHist(-1); }}
          onSelect={(e) => track(e.currentTarget)}
          onKeyDown={(e) => {
            if (runMode) {
              if (items.length && e.key === "Tab" && !e.shiftKey) { e.preventDefault(); apply(sel); return; }
              // While the list shows, ↑ ↓ move in it (history: from an empty box, or after Esc).
              if (items.length && (e.key === "ArrowDown" || e.key === "ArrowUp") && hist < 0) {
                e.preventDefault(); setMoved(true); setSel((x) => (x + (e.key === "ArrowDown" ? 1 : -1) + items.length) % items.length); return;
              }
              if (e.key === "Enter" && !e.shiftKey && items.length && moved) { e.preventDefault(); apply(sel); return; }
              if (e.key === "Escape") {
                e.preventDefault(); e.stopPropagation();
                if (items.length) setClosed(true); else if (prompt !== null) onCancelPrompt(); else onChange("");
                return;
              }
            }
            // ↑ ↓: lines run before (run mode, or an empty box).
            if ((e.key === "ArrowUp" || e.key === "ArrowDown") && prompt === null && history.length && (!value || hist >= 0 || runMode && !items.length)) {
              e.preventDefault();
              const i = e.key === "ArrowUp" ? (hist < 0 ? history.length - 1 : Math.max(0, hist - 1)) : hist < 0 ? -1 : hist + 1;
              if (i >= history.length || i < 0) { setHist(-1); onChange(""); return; }
              setHist(i); onChange(history[i]); setCursor(history[i].length);
              return;
            }
            if (suggestions.length && (e.key === "ArrowDown" || e.key === "ArrowUp")) { e.preventDefault(); setPickAt((p) => (p + (e.key === "ArrowDown" ? 1 : -1) + suggestions.length) % suggestions.length); return; }
            if (suggestions.length && (e.key === "Enter" || (e.key === "Tab" && !e.shiftKey))) { e.preventDefault(); choose(suggestions[pickAt].id); return; }
            if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); onSend(); }
          }} />
        {running ? <button type="button" className="btn" onClick={onStop} aria-label="Stop"><Square size={13} aria-hidden /></button>
          : <button type="button" className="btn primary" disabled={disabled || (!runMode && (!canAsk || !value.trim()))} onClick={onSend} aria-label={runMode ? "Run" : "Send"}><Send size={13} aria-hidden /></button>}
      </div>
      <div className="ai-status">
        {prompt !== null ? <><span className="rm-chip">{prompt}</span><span className="pf-help">Enter: go on · Tab completes · Esc cancels</span></>
          : runMode ? <><span className="rm-chip">run mode</span><span className="pf-help">runs here, the AI isn't involved · Tab completes · ↑ earlier lines · Esc leaves</span></>
          : <><button type="button" className={`mode-chip mode-${mode}`} onClick={onMode} title="Shift+Tab changes the mode">{MODE_LABEL[mode]} <kbd>⇧ Tab</kbd></button>
            {writingIn && <span className="pf-help">Inserts go to <b>{writingIn}</b></span>}</>}
      </div>
    </div>
  );
}

