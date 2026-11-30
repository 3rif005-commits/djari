import { act, fireEvent, render, screen, within } from "@testing-library/react";
import { beforeAll, describe, expect, it } from "vitest";
import { noteKey, readLayout, registerViewer, srcKey, STUDIO, tableKey, useWritingTarget, Workspace, type Catalog } from ".";
import { filterItems } from "./OpenPicker";
import { memoryStore, storeKeys } from "./persist";

beforeAll(() => {
  // jsdom has no ResizeObserver; width 0 makes the shell assume `two`.
  globalThis.ResizeObserver ??= class { observe() {} unobserve() {} disconnect() {} } as unknown as typeof ResizeObserver;
});

const catalog: Catalog = {
  home: "home",
  items: [
    { key: noteKey("home"), kind: "note", title: "Home note" },
    { key: noteKey("ideas"), kind: "note", title: "Ideas" },
    { key: srcKey("sales"), kind: "source", title: "sales.csv" },
    { key: tableKey("q3"), kind: "table", title: "budget · Q3" },
    { key: STUDIO, kind: "studio", title: "Function Studio" },
  ],
};

const mount = (store = memoryStore()) =>
  ({ store, ...render(<Workspace session="s1" title="Test" catalog={catalog} initialTabs={[srcKey("sales")]} store={store} />) });

const saved = (store: ReturnType<typeof memoryStore>) => readLayout(store.data[storeKeys("s1").layout])!;

describe("Workspace", () => {
  it("starts from the default layout and saves it (D1.8)", () => {
    const { store } = mount();
    expect(screen.getAllByRole("tab").map((t) => t.textContent)).toEqual(["sales.csv", "Home note"]);
    expect(saved(store).panes).toHaveLength(2);
  });

  it("restores a saved layout after a reload", () => {
    const { store, unmount } = mount();
    fireEvent.click(screen.getByLabelText("Close sales.csv"));
    unmount();
    mount(store);
    expect(screen.getAllByRole("tab").map((t) => t.textContent)).toEqual(["Home note"]);
  });

  it("Ctrl+K opens the picker; Enter opens the choice in the focused pane (D1.6)", () => {
    const { store } = mount();
    fireEvent.keyDown(window, { key: "k", ctrlKey: true });
    const dialog = screen.getByRole("dialog");
    const input = within(dialog).getByRole("combobox");
    fireEvent.change(input, { target: { value: "ideas" } });
    fireEvent.keyDown(input, { key: "Enter" });
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(saved(store).panes[1].tabs).toEqual(["n:home", "n:ideas"]);
    expect(saved(store).target).toBe("ideas");
  });

  it("floats a tab into a window and docks it back (D1.5)", () => {
    const { store } = mount();
    fireEvent.click(screen.getByLabelText("Float sales.csv as a window"));
    expect(screen.getByLabelText("sales.csv (floating window)")).toBeInTheDocument();
    expect(saved(store).floating).toEqual(["s:sales"]);
    fireEvent.click(screen.getByLabelText("Put sales.csv back in a pane"));
    expect(saved(store).floating).toEqual([]);
  });

  it("draws a registered viewer for its kind (D1.9)", () => {
    const undo = registerViewer("source", ({ title }) => <p>viewer for {title}</p>);
    mount();
    expect(screen.getByText("viewer for sales.csv")).toBeInTheDocument();
    act(() => undo());
    expect(screen.queryByText("viewer for sales.csv")).toBeNull();
  });

  it("useWritingTarget names the note being written in (D1.7)", () => {
    const Probe = () => <p>target={useWritingTarget()?.title}</p>;
    const undo = registerViewer("source", () => <Probe />);
    mount();
    expect(screen.getByText("target=Home note")).toBeInTheDocument();
    undo();
  });
});

describe("filterItems", () => {
  it("lists session tabs first, then the rest, filtered by text", () => {
    const rows = filterItems(catalog.items, [noteKey("home"), srcKey("sales")], "");
    expect(rows.map((r) => [r.item.key, r.group])).toEqual([
      ["n:home", "session"], ["s:sales", "session"],
      ["n:ideas", "other"], ["t:q3", "other"], ["studio", "other"],
    ]);
    expect(filterItems(catalog.items, [], "BUDGET").map((r) => r.item.key)).toEqual(["t:q3"]);
  });
});
