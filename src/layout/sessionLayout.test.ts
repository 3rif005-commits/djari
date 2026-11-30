// D1.2 · Unit tests for every layout function in sessionLayout.ts.
import { describe, expect, it } from "vitest";
import {
  activate, canFloat, closeTab, defaultLayout, dockFloat, fitPanes, floatTab, focusFloat, focusPane, isOpen,
  isTabKey, MAX_FLOAT, moveTab, moveToOtherSide, noteKey, openKeys, openTab, paneOf, parseKey, readLayout,
  reconcile, revealTarget, srcKey, STUDIO, tableKey, type SessionLayout,
} from "./sessionLayout";

const base = () => defaultLayout("home", [srcKey("a"), srcKey("b")]);
// sources a,b | home, other, third
const three = () => openTab(openTab(base(), noteKey("other"), "here", 3), noteKey("third"), "here", 3);

/** The invariants tidy() promises after every operation. */
function sound(l: SessionLayout) {
  expect(l.panes.length).toBeGreaterThan(0);
  expect(l.focus).toBeGreaterThanOrEqual(0);
  expect(l.focus).toBeLessThan(l.panes.length);
  for (const p of l.panes) {
    expect(p.tabs.length).toBeGreaterThan(0);
    expect(p.tabs).toContain(p.active);
  }
  const all = openKeys(l);
  expect(new Set(all).size).toBe(all.length);
}

describe("tab keys", () => {
  it("parses the four kinds", () => {
    expect(parseKey("n:x")).toEqual({ kind: "note", id: "x" });
    expect(parseKey("s:x")).toEqual({ kind: "source", id: "x" });
    expect(parseKey("t:x")).toEqual({ kind: "table", id: "x" });
    expect(parseKey(STUDIO)).toEqual({ kind: "studio", id: "" });
    expect(tableKey("q3")).toBe("t:q3");
  });
  it("refuses strings that are not keys", () => {
    for (const k of ["", "n:", "x:1", "ask", "studio2", "N:1"]) expect(parseKey(k)).toBeNull();
    expect(isTabKey(3)).toBe(false);
    expect(isTabKey("t:1")).toBe(true);
  });
});

describe("defaultLayout", () => {
  it("puts the sources left and the session's note right, writing in the note", () => {
    const l = base();
    expect(l.panes).toEqual([
      { tabs: ["s:a", "s:b"], active: "s:a" },
      { tabs: ["n:home"], active: "n:home" },
    ]);
    expect(l.focus).toBe(1);
    expect(l.target).toBe("home");
    expect(l.members).toEqual(["n:home", "s:a", "s:b"]);
  });
  it("is one pane when there are no sources", () => {
    expect(defaultLayout("home").panes).toEqual([{ tabs: ["n:home"], active: "n:home" }]);
  });
});

describe("paneOf / openKeys / isOpen", () => {
  it("finds where a tab is", () => {
    const l = floatTab(base(), srcKey("a"));
    expect(paneOf(l, "n:home")).toBe(1);
    expect(paneOf(l, "s:a")).toBe(-1);
    expect(isOpen(l, "s:a")).toBe(true);
    expect(isOpen(l, "s:zz")).toBe(false);
    expect(openKeys(l)).toEqual(["s:b", "n:home", "s:a"]);
  });
});

describe("openTab", () => {
  it("opens a new note here, and makes it the writing target", () => {
    const l = openTab(base(), noteKey("old"), "here", 2);
    expect(l.panes[1]).toEqual({ tabs: ["n:home", "n:old"], active: "n:old" });
    expect(l.target).toBe("old");
    expect(l.members).toContain("n:old");
    sound(l);
  });
  it("opens beside: a new pane while there is room", () => {
    const l = openTab(defaultLayout("home"), tableKey("x"), "beside", 2);
    expect(l.panes).toHaveLength(2);
    expect(l.panes[1]).toEqual({ tabs: ["t:x"], active: "t:x" });
    expect(l.focus).toBe(1);
    expect(l.target).toBe("home"); // a table never becomes the target
  });
  it("beside with no room goes to the next pane", () => {
    const l = openTab(base(), srcKey("x"), "beside", 2);
    expect(l.panes[0].tabs).toContain("s:x");
  });
  it("an already open tab is just shown where it is", () => {
    const l = openTab(base(), srcKey("b"), "beside", 2);
    expect(l.panes[0].active).toBe("s:b");
    expect(l.panes[0].tabs).toEqual(["s:a", "s:b"]);
  });
  it("'here' brings an open tab over to the focused pane", () => {
    const l = openTab(base(), srcKey("b"), "here", 2);
    expect(l.panes[1].tabs).toEqual(["n:home", "s:b"]);
    expect(l.panes[0].tabs).toEqual(["s:a"]);
  });
  it("an explicit pane index moves an open tab there", () => {
    const l = openTab(base(), noteKey("home"), 0, 2);
    expect(l.panes).toEqual([{ tabs: ["s:a", "s:b", "n:home"], active: "n:home" }]);
  });
  it("never makes more panes than allowed", () => {
    const l = openTab(base(), STUDIO, 5, 2);
    expect(l.panes).toHaveLength(2);
    expect(l.panes[1].tabs).toContain(STUDIO);
  });
  it("ignores something that is not a tab key", () => {
    const l = base();
    expect(openTab(l, "bogus", "here", 3)).toBe(l);
  });
});

describe("moveTab / moveToOtherSide", () => {
  it("moves a source across so two sources sit side by side", () => {
    const l = moveToOtherSide(base(), srcKey("b"), 2);
    expect(l.panes[0]).toEqual({ tabs: ["s:a"], active: "s:a" });
    expect(l.panes[1]).toEqual({ tabs: ["n:home", "s:b"], active: "s:b" });
    expect(l.focus).toBe(1);
  });
  it("moving a pane's last tab removes that pane and keeps the index right", () => {
    let l = openTab(base(), STUDIO, 2, 3); // three panes: sources | note | studio
    l = moveTab(l, noteKey("home"), 2, 3); // the note joins the studio
    expect(l.panes).toHaveLength(2);
    expect(l.panes[1].tabs).toEqual([STUDIO, "n:home"]);
    expect(l.focus).toBe(1);
    sound(l);
  });
  it("moving to the pane it is already in just shows it", () => {
    const l = moveTab(base(), srcKey("b"), 0, 2);
    expect(l.panes[0]).toEqual({ tabs: ["s:a", "s:b"], active: "s:b" });
    expect(l.focus).toBe(0);
  });
  it("from a single pane, ⇄ opens a second pane when there is room", () => {
    const one = defaultLayout("home");
    expect(moveToOtherSide(one, noteKey("home"), 2)).toBe(one); // the only tab: nothing to split
    const two = moveToOtherSide(openTab(one, srcKey("x"), "here", 2), srcKey("x"), 2);
    expect(two.panes).toHaveLength(2);
    expect(two.panes[1].tabs).toEqual(["s:x"]);
  });
  it("⇄ from the last pane goes left", () => {
    const l = moveToOtherSide(base(), noteKey("home"), 2);
    expect(l.panes).toEqual([{ tabs: ["s:a", "s:b", "n:home"], active: "n:home" }]);
  });
  it("a tab that is not in a pane does not move", () => {
    const l = base();
    expect(moveTab(l, "s:zz", 0, 2)).toBe(l);
    expect(moveToOtherSide(l, "s:zz", 2)).toBe(l);
  });
});

describe("closeTab", () => {
  it("shows the neighbour, and an emptied pane goes away", () => {
    let l = closeTab(base(), srcKey("a"));
    expect(l.panes[0]).toEqual({ tabs: ["s:b"], active: "s:b" });
    l = closeTab(l, srcKey("b"));
    expect(l.panes).toEqual([{ tabs: ["n:home"], active: "n:home" }]);
    expect(l.focus).toBe(0);
  });
  it("a closed tab stays in the session", () => {
    expect(closeTab(base(), srcKey("a")).members).toContain("s:a");
  });
  it("never closes the very last tab", () => {
    const l = defaultLayout("home");
    expect(closeTab(l, noteKey("home"))).toBe(l);
  });
  it("closing the target note moves the target to another open note", () => {
    let l = openTab(base(), noteKey("old"), "here", 2);
    l = closeTab(l, noteKey("old"));
    expect(l.target).toBe("home");
  });
  it("with no note left open, the target stays", () => {
    let l = openTab(base(), STUDIO, "here", 2);
    l = closeTab(l, noteKey("home"));
    expect(l.target).toBe("home");
    expect(isOpen(l, "n:home")).toBe(false);
  });
});

describe("activate / focusPane", () => {
  it("clicking a note tab makes it the target and focuses its pane", () => {
    const l = activate(openTab(base(), noteKey("old"), 0, 2), 0, noteKey("old"));
    expect(l.focus).toBe(0);
    expect(l.target).toBe("old");
  });
  it("clicking a tab that is not in that pane does nothing", () => {
    const l = base();
    expect(activate(l, 0, noteKey("home"))).toBe(l);
  });
  it("clicking into a pane that shows a note makes that note the target", () => {
    let l = openTab(base(), noteKey("old"), 0, 2); // old note on the left
    l = focusPane(activate(l, 1, noteKey("home")), 0);
    expect(l.target).toBe("old");
  });
  it("focusing a pane that shows a source leaves the target alone", () => {
    const l = focusPane(base(), 0);
    expect(l.focus).toBe(0);
    expect(l.target).toBe("home");
    expect(focusPane(l, 0)).toBe(l);
    expect(focusPane(l, 9)).toBe(l);
  });
});

describe("revealTarget (writing target rule)", () => {
  it("reopens the target note beside when something is sent to it", () => {
    let l = openTab(base(), STUDIO, "here", 2);
    l = closeTab(l, noteKey("home"));
    const r = revealTarget(l, 2);
    expect(isOpen(r, "n:home")).toBe(true);
    expect(r.target).toBe("home");
  });
  it("does nothing when the target is already on screen", () => {
    const l = base();
    expect(revealTarget(l, 2)).toBe(l);
  });
});

describe("fitPanes", () => {
  it("folds a third pane into the second on a narrower window", () => {
    const l = fitPanes(openTab(base(), STUDIO, 2, 3), 2);
    expect(l.panes).toHaveLength(2);
    expect(l.panes[1].tabs).toEqual(["n:home", STUDIO]);
    sound(l);
  });
  it("down to one pane keeps every tab", () => {
    const l = fitPanes(openTab(base(), STUDIO, 2, 3), 1);
    expect(l.panes).toEqual([{ tabs: ["s:a", "s:b", "n:home", STUDIO], active: "s:a" }]);
    expect(l.focus).toBe(0);
  });
  it("leaves a layout that fits alone", () => {
    const l = base();
    expect(fitPanes(l, 3)).toBe(l);
  });
});

describe("reconcile", () => {
  it("drops tabs whose thing is gone and never leaves zero panes", () => {
    const l = reconcile(base(), (k) => k.startsWith("n:"), "home");
    expect(l.panes).toEqual([{ tabs: ["n:home"], active: "n:home" }]);
    expect(l.members).toEqual(["n:home"]);
    const none = reconcile(base(), () => false, "home");
    expect(none.panes).toEqual([{ tabs: ["n:home"], active: "n:home" }]);
  });
  it("drops a table tab whose file was deleted", () => {
    const l = reconcile(openTab(base(), tableKey("q3"), 0, 2), (k) => k !== "t:q3", "home");
    expect(isOpen(l, "t:q3")).toBe(false);
  });
  it("repairs a target note that was trashed", () => {
    const l = reconcile(three(), (k) => k !== "n:third", "home");
    expect(l.target).toBe("home");
  });
});

describe("readLayout", () => {
  it("reads back what it wrote, and refuses junk", () => {
    const l = openTab(base(), noteKey("old"), "beside", 3);
    expect(readLayout(JSON.stringify(l))).toEqual(l);
    expect(readLayout(null)).toBeNull();
    expect(readLayout("{nope")).toBeNull();
    expect(readLayout(JSON.stringify({ panes: 3 }))).toBeNull();
    expect(readLayout(JSON.stringify({ panes: [], target: "home" }))).toBeNull();
  });
  it("drops bad keys, duplicates and extra panes, and repairs focus and active", () => {
    const raw = {
      panes: [
        { tabs: ["n:home", "bogus", 7, "n:home"], active: "gone" },
        { tabs: ["s:a"], active: "s:a" },
        { tabs: ["s:b"], active: "s:b" },
        { tabs: ["s:c"], active: "s:c" },
      ],
      focus: 9,
      target: "home",
      floating: ["s:a", "t:x"],
    };
    const l = readLayout(JSON.stringify(raw))!;
    expect(l.panes).toEqual([
      { tabs: ["n:home"], active: "n:home" },
      { tabs: ["s:a"], active: "s:a" },
      { tabs: ["s:b"], active: "s:b" },
    ]);
    expect(l.focus).toBe(2);
    expect(l.floating).toEqual(["t:x"]);
    expect(l.members).toEqual(["n:home", "s:a", "s:b", "t:x"]);
    sound(l);
  });
});

describe("floating tabs", () => {
  it("a note leaves its pane and is the one written in", () => {
    const l = floatTab(three(), noteKey("other"));
    expect(l.floating).toEqual(["n:other"]);
    expect(l.panes[1].tabs).toEqual(["n:home", "n:third"]);
    expect(l.target).toBe("other");
  });
  it("never leaves the panes empty", () => {
    const one = defaultLayout("home");
    expect(canFloat(one, noteKey("home"))).toBe(false);
    expect(floatTab(one, noteKey("home"))).toBe(one);
  });
  it("the studio and tables float too", () => {
    const l = floatTab(openTab(base(), STUDIO, "here", 2), STUDIO);
    expect(l.floating).toEqual([STUDIO]);
    expect(floatTab(openTab(base(), tableKey("q"), 0, 2), "t:q").floating).toEqual(["t:q"]);
  });
  it("a source floats too, and leaves the writing target alone", () => {
    const l = floatTab(base(), srcKey("a"));
    expect(l.floating).toEqual(["s:a"]);
    expect(l.panes[0]).toEqual({ tabs: ["s:b"], active: "s:b" });
    expect(l.target).toBe("home");
    expect(focusFloat(l, srcKey("a"))).toBe(l);
  });
  it("a pane holding only it goes away", () => {
    const l = floatTab(base(), noteKey("home"));
    expect(l.panes).toEqual([{ tabs: ["s:a", "s:b"], active: "s:a" }]);
  });
  it("several float at once, the newest in front", () => {
    let l = floatTab(three(), noteKey("other"));
    l = floatTab(l, srcKey("a"));
    l = floatTab(l, noteKey("third"));
    expect(l.floating).toEqual(["n:other", "s:a", "n:third"]);
    expect(l.target).toBe("third");
  });
  it("a click brings one to the front and, for a note, makes it the one written in", () => {
    let l = floatTab(floatTab(three(), noteKey("other")), noteKey("third"));
    l = focusFloat(l, noteKey("other"));
    expect(l.floating).toEqual(["n:third", "n:other"]);
    expect(l.target).toBe("other");
    expect(focusFloat(l, noteKey("other"))).toBe(l);
    expect(focusFloat(l, "s:nope")).toBe(l);
  });
  it("past the limit the oldest goes back to where the new one left", () => {
    let l = defaultLayout("home", ["a", "b", "c", "d", "e"].map(srcKey));
    for (const id of ["a", "b", "c", "d"]) l = floatTab(l, srcKey(id));
    expect(l.floating).toHaveLength(MAX_FLOAT);
    l = floatTab(l, srcKey("e"));
    expect(l.floating).toEqual(["s:b", "s:c", "s:d", "s:e"]);
    expect(l.panes[0].tabs).toContain("s:a");
    sound(l);
  });
  it("docks one back as the shown tab of a pane, the others stay floating", () => {
    const l = floatTab(floatTab(three(), noteKey("other")), srcKey("a"));
    const d = dockFloat(l, noteKey("other"), 0, 3);
    expect(d.floating).toEqual(["s:a"]);
    expect(d.panes[0].active).toBe("n:other");
    expect(d.focus).toBe(0);
    expect(dockFloat(d, "s:nope", 0, 3)).toBe(d);
  });
  it("opening a floating tab keeps it floating; an explicit pane docks it", () => {
    const f = { ...floatTab(three(), noteKey("other")), target: "home" };
    const here = openTab(f, noteKey("other"), "here", 3);
    expect(here.floating).toEqual(["n:other"]);
    expect(here.target).toBe("other");
    expect(openTab(f, noteKey("other"), 1, 3).floating).toEqual([]);
  });
  it("closing one hands writing to an open note", () => {
    const f = floatTab(three(), noteKey("other"));
    const closed = closeTab(f, noteKey("other"));
    expect(closed.floating).toEqual([]);
    expect(closed.target).toBe("home");
  });
  it("drops those whose thing is gone, and docks one when nothing else is left", () => {
    const f = floatTab(three(), noteKey("other"));
    expect(reconcile(f, (k) => k !== "n:other", "home").floating).toEqual([]);
    const only = reconcile(f, (k) => k === "n:other", "home");
    expect(only.floating).toEqual([]);
    expect(only.panes).toEqual([{ tabs: ["n:other"], active: "n:other" }]);
  });
  it("survives a reload", () => {
    const f = floatTab(floatTab(three(), noteKey("other")), srcKey("a"));
    expect(readLayout(JSON.stringify(f))).toEqual(f);
  });
});
