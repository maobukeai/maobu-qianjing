import { afterEach, expect, test } from "bun:test";
import { Window } from "happy-dom";
import { resolve } from "node:path";
import * as React from "react";
import { act } from "react";
import type { Root } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import type { RuntimeDownload } from "../src/runtime-download.ts";
import { BrowserRuntimeSettings } from "./browser-runtime-settings.tsx";
import { I18nProvider } from "./i18n.tsx";
import type { BrowserRuntimeInventory } from "./settings-api.ts";

let disposeDom: (() => Promise<void>) | null = null;
afterEach(async () => {
  if (disposeDom) {
    await disposeDom();
    disposeDom = null;
  }
});

async function createSettingsDom(fetchImpl: typeof fetch) {
  const dom = new Window({ url: "http://127.0.0.1/" });
  dom.localStorage.setItem("aliasmode.shell.language", "en-US");
  const prev = new Map<string, PropertyDescriptor | undefined>();
  const setGlobal = (key: string, value: unknown) => {
    prev.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
    Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
  };
  setGlobal("window", dom);
  setGlobal("document", dom.document);
  setGlobal("navigator", dom.navigator);
  setGlobal("localStorage", dom.localStorage);
  setGlobal("HTMLElement", dom.HTMLElement);
  setGlobal("Element", dom.Element);
  setGlobal("Node", dom.Node);
  setGlobal("Event", dom.Event);
  setGlobal("MouseEvent", dom.MouseEvent);
  setGlobal("fetch", fetchImpl);
  setGlobal("IS_REACT_ACT_ENVIRONMENT", true);

  const { createRoot } = await import("react-dom/client");
  const rawContainer = dom.document.createElement("div");
  dom.document.body.appendChild(rawContainer);
  const container = rawContainer as unknown as HTMLElement;
  const root: Root = createRoot(container);

  const flush = async () => {
    await act(async () => {
      await new Promise((r) => setTimeout(r, 20));
    });
  };
  const cleanup = async () => {
    await act(async () => {
      root.unmount();
      await new Promise((r) => setTimeout(r, 15));
    });
    await dom.happyDOM.waitUntilComplete();
    await dom.close();
    for (const [k, desc] of prev) {
      if (desc) Object.defineProperty(globalThis, k, desc);
      else Reflect.deleteProperty(globalThis, k);
    }
  };
  return { container, root, flush, cleanup };
}

test("browser runtime card can render before the catalog is fetched", () => {
  const markup = renderToStaticMarkup(<I18nProvider><BrowserRuntimeSettings /></I18nProvider>);
  expect(markup).toContain("Browser runtimes");
  expect(markup).toContain("Loading…");
  expect(markup).not.toContain("Files found · unverified");
});

for (const scenario of ["refresh", "retry", "unmount", "transfers", "remove"]) {
  test(`browser runtime card ${scenario} (isolated DOM)`, async () => {
    const child = Bun.spawn([process.execPath, resolve(import.meta.dir, "../test-fixtures/browser-runtime-settings-dom.tsx"), scenario], {
      cwd: resolve(import.meta.dir, ".."), stdout: "pipe", stderr: "pipe",
    });
    const [code, stdout, stderr] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
    expect({ code, stderr }).toEqual({ code: 0, stderr: "" });
    expect(stdout).toContain("browser runtime settings fixture passed");
  }, 15000);
}

test("supports per-card SHA-256 verification, corrupted re-download, and inline transfer pause/resume/cancel", async () => {
  const catalog: BrowserRuntimeInventory = {
    host: { platform: "win32", arch: "x64" },
    defaultRuntime: "aliasmode-chromium",
    chromiumDefault: "aliasmode-chromium",
    checked: false,
    runtimes: [
      { id: "aliasmode-chromium", pinnedVersion: "155.0.8059.85-aliasmode.5", hostSupported: true, source: "managed", cache: "not-checked" },
      { id: "cloakbrowser", pinnedVersion: "146.0.7680.177.5", hostSupported: true, source: "managed", cache: "not-checked" },
      { id: "aliasmode-firefox", pinnedVersion: "156.0.1-beta.36", hostSupported: true, source: "managed", cache: "not-checked" },
    ],
  };
  const inspected: BrowserRuntimeInventory = {
    ...catalog,
    checked: true,
    runtimes: [
      { ...catalog.runtimes[0]!, cache: "present-unverified", sizeBytes: 203_500_000 },
      { ...catalog.runtimes[1]!, cache: "corrupted", sizeBytes: 100_000 },
      { ...catalog.runtimes[2]!, cache: "missing" },
    ],
  };
  const verifiedChromium: BrowserRuntimeInventory = {
    ...inspected,
    runtimes: [
      { ...inspected.runtimes[0]!, cache: "verified" },
      inspected.runtimes[1]!,
      inspected.runtimes[2]!,
    ],
  };

  const calls: Array<{ path: string; body?: unknown }> = [];
  const fakeFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const path = String(input);
    if (path === "/ui/api/shell-language") return Response.json({ language: "en-US" });
    const parsedBody = typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
    calls.push({ path, body: parsedBody });
    if (path === "/ui/api/settings/runtimes") return Response.json({ ok: true, inventory: catalog });
    if (path === "/ui/api/settings/runtimes/inspect") return Response.json({ ok: true, inventory: inspected });
    if (path === "/ui/api/settings/runtimes/verify") return Response.json({ ok: true, inventory: verifiedChromium });
    if (path === "/ui/api/settings/runtimes/install") {
      return Response.json({ ok: true, started: true, id: parsedBody?.id, downloads: [] }, { status: 202 });
    }
    if (path === "/ui/api/runtime-downloads/pause" || path === "/ui/api/runtime-downloads/resume" || path === "/ui/api/runtime-downloads/cancel") {
      return Response.json({ ok: true, count: 1, downloads: [] });
    }
    return Response.json({ ok: false, error: "Not found" }, { status: 404 });
  }) as typeof fetch;

  const h = await createSettingsDom(fakeFetch);
  disposeDom = h.cleanup;

  const renderWith = async (downloads: readonly RuntimeDownload[] = []) => {
    await act(async () => {
      h.root.render(<I18nProvider><BrowserRuntimeSettings downloads={downloads} /></I18nProvider>);
    });
    await h.flush();
  };

  const clickIn = async (scope: ParentNode, label: string) => {
    const btn = Array.from(scope.querySelectorAll<HTMLButtonElement>("button")).find(item => item.textContent?.trim() === label);
    expect(btn).toBeDefined();
    await act(async () => { btn!.click(); });
    await h.flush();
  };

  await renderWith([]);
  // Header Verify integrity button is visible once catalog loads.
  expect(h.container.textContent).toContain("Verify integrity");

  await clickIn(h.container, "Refresh local cache");
  const chromiumCard = h.container.querySelector('[data-browser-runtime="aliasmode-chromium"]')!;
  const cloakCard = h.container.querySelector('[data-browser-runtime="cloakbrowser"]')!;
  const firefoxCard = h.container.querySelector('[data-browser-runtime="aliasmode-firefox"]')!;

  // Inspect shows Verify SHA-256 on present-unverified, Integrity mismatch + Download runtime + Remove cache on corrupted, Download runtime on missing.
  expect(chromiumCard.textContent).toContain("Verify SHA-256");
  expect(cloakCard.textContent).toContain("Integrity mismatch");
  expect(cloakCard.textContent).toContain("Download runtime");
  expect(cloakCard.textContent).toContain("Remove cache");
  expect(firefoxCard.textContent).toContain("Download runtime");

  // Click Verify SHA-256 on Chromium -> transitions to SHA-256 verified badge and remains removable.
  await clickIn(chromiumCard, "Verify SHA-256");
  expect(calls.at(-1)).toEqual({ path: "/ui/api/settings/runtimes/verify", body: { id: "aliasmode-chromium" } });
  expect(chromiumCard.textContent).toContain("SHA-256 verified");
  expect(chromiumCard.textContent).toContain("Remove cache");
  expect(chromiumCard.querySelector(".runtime-cache-verified")).not.toBeNull();

  // Click Download runtime on Firefox -> calls /ui/api/settings/runtimes/install.
  await clickIn(firefoxCard, "Download runtime");
  expect(calls.at(-1)).toEqual({ path: "/ui/api/settings/runtimes/install", body: { id: "aliasmode-firefox" } });
  expect(h.container.textContent).toContain("Browser runtime download started.");

  // Inline Pause, Resume, and Cancel controls inside active transfer card.
  await renderWith([{ runtime: "firefox", receivedBytes: 20_000_000, totalBytes: 100_000_000, status: "downloading" }]);
  await clickIn(firefoxCard, "Pause");
  expect(calls.at(-1)).toEqual({ path: "/ui/api/runtime-downloads/pause", body: { runtime: "firefox" } });

  await renderWith([{ runtime: "firefox", receivedBytes: 20_000_000, totalBytes: 100_000_000, status: "paused" }]);
  expect(firefoxCard.textContent).toContain("Download paused");
  await clickIn(firefoxCard, "Resume");
  expect(calls.at(-1)).toEqual({ path: "/ui/api/runtime-downloads/resume", body: { runtime: "firefox" } });

  await clickIn(firefoxCard, "Cancel");
  expect(calls.at(-1)).toEqual({ path: "/ui/api/runtime-downloads/cancel", body: { runtime: "firefox" } });
});
