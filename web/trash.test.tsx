import { expect, test } from "bun:test";
import { Window } from "happy-dom";
import { act, createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { TrashProfileView } from "../src/proxy-tools-types.ts";
import { I18nProvider } from "./i18n.tsx";
import { filterTrash, filterTrashByAge, TrashPage } from "./trash.tsx";
import { proxyResultPage } from "./proxies.tsx";
import { folderScope } from "../src/folders.ts";

const profiles: TrashProfileView[] = Array.from({ length: 8000 }, (_, i) => ({
  id: `p${i}`, name: `Profile ${i}`, group: i % 9 ? `Folder ${i % 9}` : "",
  trashedAt: 1000, canRestore: true, canPurge: true,
}));

test("Trash filters the complete selection by folder and name or ID before paging", () => {
  const folder = filterTrash(profiles, ["Folder 1"], "");
  expect(folder.length).toBeGreaterThan(800);
  expect(folder.every((p) => p.group === "Folder 1")).toBe(true);
  expect(proxyResultPage(folder, 0).items).toHaveLength(50);
  expect(filterTrash(profiles, [""], "").every((p) => p.group === "")).toBe(true);
  expect(filterTrash(profiles, null, " P7999 ").map((p) => p.id)).toEqual(["p7999"]);
  expect(filterTrash(profiles, null, "PROFILE 7999").map((p) => p.id)).toEqual(["p7999"]);
  expect(filterTrash(profiles, ["Folder 2"], "p7999")).toEqual([]);
});

test("Trash folder scope includes every profile across pages and remains independent of search", () => {
  const folders = ["Folder 1", "Folder 2"];
  const scope = filterTrash(profiles, folders, "");
  expect(scope).toHaveLength(profiles.filter((p) => folders.includes(p.group)).length);
  expect(scope.length).toBeGreaterThan(1700);
  expect(new Set(scope.map((p) => p.group))).toEqual(new Set(folders));
  expect(filterTrash(profiles, folders, "Profile 10").length).toBeLessThan(scope.length);
  expect(filterTrash(profiles, [], "")).toEqual([]);
});

test("Trash parent scope includes explicit descendants but not literal slash roots", () => {
  const folders = [{ name: "Parent" }, { name: "Parent/Child", parentName: "Parent" }, { name: "Parent/Literal" }];
  const rows = folders.map(({ name }, i) => ({ ...profiles[i]!, group: name }));
  expect(filterTrash(rows, [...folderScope(folders, "Parent")], "").map((row) => row.group)).toEqual(["Parent", "Parent/Child"]);
});

test("Trash stays mounted but hidden during page navigation", () => {
  const inactive = renderToStaticMarkup(createElement(I18nProvider, null, createElement(TrashPage, { active: false, onChanged: async () => {} })));
  const active = renderToStaticMarkup(createElement(I18nProvider, null, createElement(TrashPage, { active: true, onChanged: async () => {} })));
  expect(inactive).toContain('hidden=""');
  expect(active).not.toContain('hidden=""');
  expect(active).not.toContain('class="trash-search"');
  expect(active).not.toContain("data-trash-age-bar");
});

test("filterTrashByAge and filterTrash ageFilter bucket items accurately by trashedAt", () => {
  const DAY = 24 * 60 * 60 * 1000;
  const now = 1_750_000_000_000;
  const rows: TrashProfileView[] = [
    { id: "recent-1h", name: "Recent One", group: "Ops", trashedAt: now - 60 * 60 * 1000, canRestore: true, canPurge: true },
    { id: "edge-24h", name: "Edge 24h", group: "Ops", trashedAt: now - DAY, canRestore: true, canPurge: true },
    { id: "mid-3d", name: "Mid 3d", group: "Ops", trashedAt: now - 3 * DAY, canRestore: true, canPurge: true },
    { id: "edge-7d", name: "Edge 7d", group: "Archive", trashedAt: now - 7 * DAY, canRestore: true, canPurge: true },
    { id: "old-14d", name: "Old 14d", group: "Ops", trashedAt: now - 14 * DAY, canRestore: true, canPurge: true },
  ];

  expect(filterTrashByAge(rows, "all", now).map((p) => p.id)).toEqual(["recent-1h", "edge-24h", "mid-3d", "edge-7d", "old-14d"]);
  expect(filterTrashByAge(rows, "24h", now).map((p) => p.id)).toEqual(["recent-1h", "edge-24h"]);
  expect(filterTrashByAge(rows, "7d_plus", now).map((p) => p.id)).toEqual(["edge-7d", "old-14d"]);

  // Combined folder + search + ageFilter
  expect(filterTrash(rows, ["Ops"], "", "7d_plus", now).map((p) => p.id)).toEqual(["old-14d"]);
  expect(filterTrash(rows, ["Ops"], "recent", "24h", now).map((p) => p.id)).toEqual(["recent-1h"]);
  expect(filterTrash(rows, ["Archive"], "", "24h", now)).toEqual([]);
});

test("TrashPage renders age filter pills and summary badges only after loading non-empty trash", async () => {
  const DAY = 24 * 60 * 60 * 1000;
  const now = Date.now();
  const sample: TrashProfileView[] = [
    { id: "t-new", name: "Fresh Profile", group: "Shop", trashedAt: now - 2 * 60 * 60 * 1000, canRestore: true, canPurge: true },
    { id: "t-mid", name: "Mid Profile", group: "Shop", trashedAt: now - 3 * DAY, canRestore: true, canPurge: true },
    { id: "t-old", name: "Aged Profile", group: "Shop", trashedAt: now - 10 * DAY, canRestore: true, canPurge: true },
  ];
  const dom = new Window({ url: "http://127.0.0.1/" });
  dom.localStorage.setItem("aliasmode.shell.language", "en-US");
  const prev = new Map<string, PropertyDescriptor | undefined>();
  const setGlobal = (key: string, value: unknown) => {
    prev.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
    Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
  };
  const fakeFetch = Object.assign(async (input: RequestInfo | URL) => {
    const path = new URL(String(input), "http://127.0.0.1").pathname;
    if (path === "/ui/api/shell-language") return Response.json({ ok: true, language: "en-US" });
    if (path === "/ui/api/trash") return Response.json({ ok: true, profiles: sample });
    return Response.json({ ok: false }, { status: 404 });
  }, { preconnect: globalThis.fetch.preconnect });
  setGlobal("window", dom);
  setGlobal("document", dom.document);
  setGlobal("navigator", dom.navigator);
  setGlobal("localStorage", dom.localStorage);
  setGlobal("HTMLElement", dom.HTMLElement);
  setGlobal("HTMLInputElement", dom.HTMLInputElement);
  setGlobal("Element", dom.Element);
  setGlobal("Node", dom.Node);
  setGlobal("Event", dom.Event);
  setGlobal("MouseEvent", dom.MouseEvent);
  setGlobal("fetch", fakeFetch);
  setGlobal("IS_REACT_ACT_ENVIRONMENT", true);

  const { createRoot } = await import("react-dom/client");
  const rawContainer = dom.document.createElement("div");
  dom.document.body.appendChild(rawContainer);
  const container = rawContainer as unknown as HTMLElement;
  const root = createRoot(container);
  try {
    await act(async () => {
      root.render(createElement(I18nProvider, null, createElement(TrashPage, { active: true, onChanged: async () => {} })));
    });
    await act(async () => { await new Promise((r) => setTimeout(r, 30)); });

    expect(container.querySelector("[data-trash-age-bar]")).toBeTruthy();
    expect(container.querySelector('[data-trash-summary="visible"]')?.textContent).toContain("3");
    expect(container.querySelector('[data-trash-summary="aged"]')?.textContent).toContain("1");

    const rowIds = () => [...container.querySelectorAll<HTMLElement>("tr[data-trash-id]")].map((tr) => tr.dataset.trashId);
    expect(rowIds()).toEqual(["t-new", "t-mid", "t-old"]);

    const pill24h = container.querySelector<HTMLButtonElement>('button[data-trash-age="24h"]')!;
    await act(async () => { pill24h.click(); });
    expect(pill24h.getAttribute("aria-pressed")).toBe("true");
    expect(rowIds()).toEqual(["t-new"]);

    const pill7d = container.querySelector<HTMLButtonElement>('button[data-trash-age="7d_plus"]')!;
    await act(async () => { pill7d.click(); });
    expect(pill7d.getAttribute("aria-pressed")).toBe("true");
    expect(rowIds()).toEqual(["t-old"]);

    const resetBtn = [...container.querySelectorAll<HTMLButtonElement>("button")].find(
      (b) => b.textContent?.trim() === "Reset Trash filters",
    )!;
    await act(async () => { resetBtn.click(); });
    expect(rowIds()).toEqual(["t-new", "t-mid", "t-old"]);
  } finally {
    await act(async () => { root.unmount(); await new Promise((r) => setTimeout(r, 15)); });
    await dom.happyDOM.waitUntilComplete();
    await dom.close();
    for (const [k, desc] of prev) {
      if (desc) Object.defineProperty(globalThis, k, desc);
      else Reflect.deleteProperty(globalThis, k);
    }
  }
});
