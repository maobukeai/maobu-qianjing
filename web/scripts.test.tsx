import { expect, test } from "bun:test";
import { act } from "react";
import type { HTMLButtonElement, HTMLInputElement } from "happy-dom";
import { renderToStaticMarkup } from "react-dom/server";
import { createWebDomHarness } from "../test-fixtures/web-dom.ts";
import { I18nProvider } from "./i18n.tsx";
import { ScriptRunPanel, ScriptsPage } from "./scripts.tsx";

test("scripts page exposes local file import without hosted catalog or publishing", () => {
  const originalWindow = Object.getOwnPropertyDescriptor(globalThis, "window");
  Object.defineProperty(globalThis, "window", {
    configurable: true, value: { __TAURI_INTERNALS__: { invoke: async () => "test-capability" } },
  });
  try {
    const html = renderToStaticMarkup(<I18nProvider><ScriptsPage onViewRun={() => {}} /></I18nProvider>);
    expect(html).toContain("Import script");
    expect(html).toContain("No scripts yet.");
    expect(html).toContain(".js,.mjs,.py");
    for (const removed of ["Public library", "Publish", "Cloud", "Sign in"]) expect(html).not.toContain(removed);
  } finally {
    if (originalWindow) Object.defineProperty(globalThis, "window", originalWindow);
    else Reflect.deleteProperty(globalThis, "window");
  }
});

test("script run panel defaults to 10 parallel browsers without an upper limit", () => {
  const originalWindow = Object.getOwnPropertyDescriptor(globalThis, "window");
  Object.defineProperty(globalThis, "window", {
    configurable: true, value: { __TAURI_INTERNALS__: { invoke: async () => "test-capability" } },
  });
  try {
    const html = renderToStaticMarkup(<I18nProvider><ScriptRunPanel open selectedProfiles={[]} onClose={() => {}} /></I18nProvider>);
    const field = html.match(/<input[^>]*type="number"[^>]*>/)?.[0];
    expect(field).toBeDefined();
    expect(field).toContain('value="10"');
    expect(field).toContain('min="1"');
    expect(field).toContain('step="1"');
    expect(field).not.toContain('max=');
    expect(field).not.toContain('disabled=');
  } finally {
    if (originalWindow) Object.defineProperty(globalThis, "window", originalWindow);
    else Reflect.deleteProperty(globalThis, "window");
  }
});

test("ScriptsPage sidebar search filters saved scripts alongside language pills without disturbing unsaved drafts", async () => {
  const records = [
    {
      id: "s1",
      name: "Cookie Warmup Custom",
      description: "Browses European storefronts",
      language: "javascript" as const,
      source: "export default async () => {};",
      revision: 1,
      createdAt: "2026-11-22T00:00:00Z",
      updatedAt: "2026-11-22T00:00:00Z",
    },
    {
      id: "s2",
      name: "Order Export Bot",
      description: "Python CSV helper",
      language: "python" as const,
      source: "async def run(ctx): pass",
      revision: 1,
      createdAt: "2026-11-22T00:00:00Z",
      updatedAt: "2026-11-22T00:00:00Z",
    },
    {
      id: "s3",
      name: "Inventory Sync",
      description: "Checks storefront SKU counts",
      language: "javascript" as const,
      source: "export default async () => {};",
      revision: 1,
      createdAt: "2026-11-22T00:00:00Z",
      updatedAt: "2026-11-22T00:00:00Z",
    },
  ];

  const fakeFetch = Object.assign(async (input: RequestInfo | URL, init?: RequestInit) => {
    const path = String(input);
    const method = init?.method ?? "GET";
    if (path === "/ui/api/shell-language") return Response.json({ ok: true, language: "en-US" });
    if (path === "/ui/api/scripts/python-runtime") return Response.json({ ok: true, python: { state: "ready", totalBytes: 0, receivedBytes: 0 } });
    if (path === "/ui/api/scripts/run" && method === "GET") return Response.json({ ok: true, run: null });
    if (path === "/ui/api/scripts" && method === "GET") {
      return Response.json({ ok: true, scripts: records.map(({ source: _s, ...summary }) => summary) });
    }
    const found = records.find((item) => path === `/ui/api/scripts/${item.id}` && method === "GET");
    if (found) return Response.json({ ok: true, script: found });
    return Response.json({ ok: false, error: `unhandled ${method} ${path}` }, { status: 404 });
  }, { preconnect: globalThis.fetch.preconnect });

  const dom = await createWebDomHarness({ fetch: fakeFetch });
  Object.defineProperty(dom.window, "__TAURI_INTERNALS__", {
    configurable: true,
    value: { invoke: async () => "test-capability" },
  });

  try {
    await dom.render(<I18nProvider><ScriptsPage onViewRun={() => {}} /></I18nProvider>);
    const deadline = Date.now() + 2500;
    while (dom.container.querySelectorAll(".script-row").length !== 3 && Date.now() < deadline) {
      await dom.flush();
    }
    expect(dom.container.querySelectorAll(".script-row").length).toBe(3);

    // Open first script and edit its title to create an unsaved draft.
    await act(async () => {
      dom.container.querySelector<HTMLButtonElement>('[data-script-id="s1"]')!.click();
    });
    const detailDeadline = Date.now() + 2500;
    while (!dom.container.querySelector(".script-detail") && Date.now() < detailDeadline) {
      await dom.flush();
    }
    const titleInput = dom.container.querySelector<HTMLInputElement>(".script-meta-grid input.input")!;
    await act(async () => {
      titleInput.focus();
      Object.getOwnPropertyDescriptor(dom.window.HTMLInputElement.prototype, "value")!.set!.call(titleInput, "Cookie Warmup Draft");
      titleInput.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
      titleInput.dispatchEvent(new dom.window.Event("change", { bubbles: true }));
      titleInput.dispatchEvent(new dom.window.KeyboardEvent("keyup", { bubbles: true }));
    });
    expect(dom.container.textContent).toContain("Your changes are not saved yet.");

    // Search by description keyword "storefront" -> matches s1 and s3.
    const searchInput = dom.container.querySelector<HTMLInputElement>(".scripts-search-input")!;
    await act(async () => {
      searchInput.focus();
      Object.getOwnPropertyDescriptor(dom.window.HTMLInputElement.prototype, "value")!.set!.call(searchInput, "storefront");
      searchInput.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
      searchInput.dispatchEvent(new dom.window.Event("change", { bubbles: true }));
      searchInput.dispatchEvent(new dom.window.KeyboardEvent("keyup", { bubbles: true }));
    });
    expect([...dom.container.querySelectorAll<HTMLButtonElement>(".script-row")].map((el) => el.dataset.scriptId)).toEqual(["s1", "s3"]);

    // Combine search with Python language filter -> 0 matches -> shows empty filter notice, while unsaved draft remains intact.
    const pyBtn = [...dom.container.querySelectorAll<HTMLButtonElement>(".scripts-lang-chip")].find((b) => b.textContent?.includes("Python"))!;
    await act(async () => { pyBtn.click(); });
    expect(dom.container.querySelectorAll(".script-row").length).toBe(0);
    expect(dom.container.textContent).toContain("No scripts match the current filter.");
    expect(dom.container.textContent).toContain("Your changes are not saved yet.");

    // Clear search -> Python script s2 reappears.
    const clearSearchBtn = dom.container.querySelector<HTMLButtonElement>(".scripts-search-clear")!;
    await act(async () => { clearSearchBtn.click(); });
    expect([...dom.container.querySelectorAll<HTMLButtonElement>(".script-row")].map((el) => el.dataset.scriptId)).toEqual(["s2"]);
  } finally {
    await dom.cleanup();
  }
});
