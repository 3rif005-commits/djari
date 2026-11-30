// The app: K1's panels, with K2's sources, K3's notes, K4's Function Studio and K5's AI panel.
import { useEffect, useMemo, useState } from "react";
import { Bot, FilePlus2, Settings as Gear } from "lucide-react";
import { AIPanel, AIPanelProvider, useAIPanel, useAIPanelState } from "./ai/AIPanel";
import { noteKey, registerViewer, resultKey, usePanels, Workspace, type Catalog } from "./panels";
import { DEMO_HOME, demoItems } from "./demo/catalog";
import { NotesProvider, useNotes } from "./notes/NotesContext";
import { NoteViewer } from "./notes/NoteViewer";
import { sourceItems } from "./sources/catalog";
import { SourcesProvider, useSources } from "./sources/SourcesContext";
import { SourceViewer } from "./sources/SourceViewer";
import { TableView } from "./sources/TableView";
import { UploadButton, UploadLayer } from "./sources/Upload";
import { Settings } from "./studio/Studio";
import { FolderButton } from "./sources/FolderMenu";
import { SettingsProvider, useSettings } from "./studio/SettingsContext";
import { toast, Toasts } from "./ui/toast";
import { ResultTab } from "./workbench/ResultTab";
import { useOpenResults } from "./workbench/openResults";

registerViewer("source", SourceViewer);
registerViewer("table", TableView);
registerViewer("note", NoteViewer);
registerViewer("result", ResultTab);

export function App({ session }: { session: string }) {
  return (
    <SourcesProvider>
      <NotesProvider>
        <Session session={session} />
      </NotesProvider>
    </SourcesProvider>
  );
}

function Session({ session }: { session: string }) {
  const { files, loaded, offline } = useSources();
  const notes = useNotes();
  const opened = useOpenResults();
  const [homeReady, setHomeReady] = useState(false);

  // The session's own note exists before the layout opens (the layout falls back to it).
  useEffect(() => {
    if (!notes.loaded || homeReady) return;
    if (notes.note(DEMO_HOME.id)) { setHomeReady(true); return; }
    notes.create(DEMO_HOME.title, DEMO_HOME.id).then(() => setHomeReady(true), () => {});
  }, [notes, homeReady]);

  const catalog = useMemo<Catalog>(() => ({
    home: DEMO_HOME.id,
    items: [
      ...notes.notes.map((n) => ({ key: noteKey(n.id), kind: "note" as const, title: n.title || "Untitled" })),
      ...demoItems,
      ...sourceItems(files),
      // K7 · results opened as tabs, and kept results.
      ...opened.items.filter((i) => i.kind === "result").map((i) => ({ key: resultKey(i.ref), kind: "result" as const, title: opened.kept.find((k) => k.ref === i.ref)?.name ?? i.title })),
      ...opened.kept.filter((k) => !opened.items.some((i) => i.kind === "result" && i.ref === k.ref)).map((k) => ({ key: resultKey(k.ref), kind: "result" as const, title: k.name })),
    ],
  }), [notes.notes, files, opened]);

  // Wait for both lists: the layout drops tabs the catalog doesn't know.
  if (!loaded || !homeReady) {
    return (
      <div className="boot">
        {offline
          ? <p><strong>Djari's local server isn't running.</strong> Start the app with <code>npm run dev</code>; it starts the server too.</p>
          : <p>Opening the workspace…</p>}
      </div>
    );
  }
  const homeTitle = notes.note(DEMO_HOME.id)?.title || DEMO_HOME.title;
  return <WithAI session={session} title={homeTitle} catalog={catalog} offline={offline} />;
}

function WithAI({ session, title, catalog, offline }: { session: string; title: string; catalog: Catalog; offline: boolean }) {
  const [ai, setAi] = useAIPanelState(session);
  return (
    <AIPanelProvider state={ai} setState={setAi}>
      <SettingsProvider>
      <Workspace session={session} title={title} catalog={catalog} actions={<><AIButton /><NewNoteButton /><UploadButton /><FolderButton /><SettingsButton /></>}
        dock={<AIPanel state={ai} setState={setAi} />} dockAt={ai.open ? ai.placement : null}>
        <UploadLayer />
        <Settings />
        <Toasts />
        {offline && <div className="offline" role="alert">The local server stopped answering. Changes to files won't show until it is back.</div>}
      </Workspace>
      </SettingsProvider>
    </AIPanelProvider>
  );
}

function AIButton() {
  const ai = useAIPanel();
  return (
    <button type="button" className={`ws-open ${ai?.isOpen ? "on" : ""}`} title="The AI panel (Ctrl+J)" onClick={() => ai?.toggle()}>
      <Bot size={13} aria-hidden /> AI <kbd>Ctrl J</kbd>
    </button>
  );
}

/** Settings (functions, skills, model, permissions, call log): over the window, not a tab. */
function SettingsButton() {
  const settings = useSettings();
  return (
    <button type="button" className={`ws-open ${settings.isOpen ? "on" : ""}`} title="Functions, skills, AI model, permissions, call log (Ctrl+,)" onClick={() => (settings.isOpen ? settings.close() : settings.open())}>
      <Gear size={13} aria-hidden /> Settings <kbd>Ctrl ,</kbd>
    </button>
  );
}

function NewNoteButton() {
  const { create } = useNotes();
  const panels = usePanels();
  return (
    <button type="button" className="ws-open" title="Start a new note beside" onClick={async () => {
      try {
        const n = await create("Untitled");
        panels.openTab(noteKey(n.id), "beside");
      } catch (e) { toast({ text: (e as Error).message, tone: "error" }); }
    }}>
      <FilePlus2 size={13} aria-hidden /> New note
    </button>
  );
}
