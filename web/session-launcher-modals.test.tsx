import { expect, spyOn, test } from "bun:test";
import { act, createElement } from "react";
import type { HTMLButtonElement, HTMLInputElement, HTMLTextAreaElement } from "happy-dom";
import { createWebDomHarness } from "../test-fixtures/web-dom.ts";
import type { CookieVaultSummary, UiProfile } from "./api.ts";
import { I18nProvider } from "./i18n.tsx";
import {
  BatchLaunchUrlModal,
  CookieVaultModal,
  estimateBatchLaunchDurationMs,
  formatStaggerDuration,
  parseBatchLaunchUrls,
  PLATFORM_QUICK_FILL_PRESETS,
  STAGGER_DELAY_PRESETS,
} from "./session-launcher-modals.tsx";

function sampleProfile(overrides: Partial<UiProfile> = {}): UiProfile {
  return {
    id: "p_vault_1",
    name: "Growth Alpha",
    engine: "chromium",
    group: "Ops",
    platform: "x.com",
    tags: [],
    proxy: "1.2.3.4:8080",
    timezone: "UTC",
    cookieCount: 5,
    seeded: true,
    screen: "1920x1080",
    has2fa: false,
    running: false,
    ...overrides,
  };
}

async function flushUi(ms = 40): Promise<void> {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, ms));
  });
}

async function setControlValue(
  h: Awaited<ReturnType<typeof createWebDomHarness>>,
  el: HTMLInputElement | HTMLTextAreaElement,
  value: string,
): Promise<void> {
  await act(async () => {
    el.focus();
    const proto = el.tagName === "TEXTAREA"
      ? h.window.HTMLTextAreaElement.prototype
      : h.window.HTMLInputElement.prototype;
    const setter = Object.getOwnPropertyDescriptor(proto, "value")?.set;
    if (setter) setter.call(el, value);
    else el.value = value;
    el.dispatchEvent(new h.window.Event("input", { bubbles: true }));
    el.dispatchEvent(new h.window.Event("change", { bubbles: true }));
    el.dispatchEvent(new h.window.KeyboardEvent("keyup", { bubbles: true }));
  });
}

test("pure batch URL helpers validate lines, enforce 10-URL cap, and compute stagger ETA", () => {
  const parsed = parseBatchLaunchUrls("https://x.com\n\njavascript:alert(1)\nhttp://example.com/a");
  expect(parsed.urls).toEqual(["https://x.com/", "http://example.com/a"]);
  expect(parsed.invalidLines).toEqual(["javascript:alert(1)"]);
  expect(parsed.exceedsLimit).toBe(false);

  const tooMany = parseBatchLaunchUrls(
    Array.from({ length: 11 }, (_, i) => `https://example.com/${i}`).join("\n"),
  );
  expect(tooMany.exceedsLimit).toBe(true);

  expect(estimateBatchLaunchDurationMs(1, 3000)).toBe(0);
  expect(estimateBatchLaunchDurationMs(4, 1500)).toBe(4500);
  expect(formatStaggerDuration(0)).toBe("0ms");
  expect(formatStaggerDuration(500)).toBe("500ms");
  expect(formatStaggerDuration(4500)).toBe("4.5s");
  expect(formatStaggerDuration(65000)).toBe("1m 5s");
  expect(PLATFORM_QUICK_FILL_PRESETS.map((p) => p.label)).toEqual([
    "X", "YouTube", "TikTok", "Reddit", "Amazon", "Shopee", "GitHub",
  ]);
  expect(STAGGER_DELAY_PRESETS.map((p) => p.ms)).toEqual([0, 500, 1500, 3000]);
});

test("CookieVaultModal renders KPIs, filters domains, prunes expired/domains, and enforces export confirmation", async () => {
  let summary: CookieVaultSummary = {
    profileId: "p_vault_1",
    running: false,
    totalCount: 5,
    pendingCount: 1,
    sessionCount: 1,
    persistentCount: 4,
    expiredCount: 2,
    domainStats: [
      { domain: "x.com", count: 3, secureCount: 3, httpOnlyCount: 2, expiredCount: 1, nextExpiry: 1900000000 },
      { domain: "youtube.com", count: 2, secureCount: 1, httpOnlyCount: 1, expiredCount: 1, nextExpiry: null },
    ],
  };

  const calls: Array<{ path: string; method?: string; body?: Record<string, unknown> }> = [];
  const copied: string[] = [];

  const mockFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const path = String(input);
    const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : undefined;
    if (path.startsWith("/ui/api/shell-language")) {
      return Response.json({ ok: true, language: "en-US" });
    }
    calls.push({ path, method: init?.method, body });
    if (path === "/ui/api/profiles/p_vault_1/cookies/summary") {
      return Response.json({ ok: true, ...summary });
    }
    if (path === "/ui/api/profiles/p_vault_1/cookies/prune") {
      if (body?.mode === "expired") {
        summary = {
          ...summary,
          totalCount: 3,
          pendingCount: 0,
          persistentCount: 2,
          expiredCount: 0,
          domainStats: [
            { domain: "x.com", count: 2, secureCount: 2, httpOnlyCount: 2, expiredCount: 0, nextExpiry: 1900000000 },
            { domain: "youtube.com", count: 1, secureCount: 1, httpOnlyCount: 1, expiredCount: 0, nextExpiry: null },
          ],
        };
        return Response.json({ ok: true, removedCount: 2, remainingCount: 3, summary });
      }
      if (body?.mode === "domains") {
        const drop = new Set((body.domains as string[]) ?? []);
        const kept = summary.domainStats.filter((d) => !drop.has(d.domain));
        const remaining = kept.reduce((acc, d) => acc + d.count, 0);
        const removed = summary.totalCount - remaining;
        summary = { ...summary, totalCount: remaining, domainStats: kept };
        return Response.json({ ok: true, removedCount: removed, remainingCount: remaining, summary });
      }
    }
    if (path === "/ui/api/profiles/p_vault_1/cookies/export") {
      return Response.json({
        ok: true,
        format: body?.format,
        count: 2,
        filename: "cookies-growth-alpha-p_vault_1.txt",
        content: "# Netscape HTTP Cookie File\n.x.com\tTRUE\t/\tTRUE\t1900000000\tsid\tval\n",
      });
    }
    return Response.json({ ok: false, error: "unexpected" }, { status: 404 });
  }) as unknown as typeof fetch;

  const h = await createWebDomHarness({ fetch: mockFetch });
  Object.defineProperty(h.window.navigator, "clipboard", {
    configurable: true,
    value: { writeText: async (text: string) => { copied.push(text); } },
  });

  let changedCount = 0;
  try {
    // 1. Closed modal makes zero requests
    await h.render(
      createElement(I18nProvider, {
        children: createElement(CookieVaultModal, {
          open: false,
          profile: sampleProfile(),
          onClose: () => {},
          onChanged: () => { changedCount++; },
        }),
      }),
    );
    await flushUi();
    expect(calls).toHaveLength(0);

    // 2. Open modal -> renders KPIs and domain rows
    await h.render(
      createElement(I18nProvider, {
        children: createElement(CookieVaultModal, {
          open: true,
          profile: sampleProfile(),
          onClose: () => {},
          onChanged: () => { changedCount++; },
        }),
      }),
    );
    await flushUi();

    expect(h.container.querySelector('[data-slm-kpi="total"]')?.textContent).toBe("5");
    expect(h.container.querySelector('[data-slm-kpi="domains"]')?.textContent).toBe("2");
    expect(h.container.querySelector('[data-slm-kpi="persistence"]')?.textContent).toBe("4 / 1");
    expect(h.container.querySelector('[data-slm-kpi="expired"]')?.textContent).toBe("2");
    expect(h.container.querySelectorAll("[data-slm-domain-row]").length).toBe(2);

    // 3. Live domain search filters table
    const searchInput = h.container.querySelector<HTMLInputElement>("[data-slm-domain-search]")!;
    await setControlValue(h, searchInput, "youtube");
    await flushUi();
    expect(h.container.querySelectorAll("[data-slm-domain-row]").length).toBe(1);
    expect(h.container.querySelector('[data-slm-domain-row="youtube.com"]')).toBeTruthy();

    await setControlValue(h, searchInput, "");
    await flushUi();
    expect(h.container.querySelectorAll("[data-slm-domain-row]").length).toBe(2);

    // 4. Prune expired
    const pruneBtn = h.container.querySelector<HTMLButtonElement>("[data-slm-prune-expired]")!;
    await act(async () => { pruneBtn.click(); });
    await flushUi();
    expect(h.container.querySelector('[data-slm-kpi="expired"]')?.textContent).toBe("0");
    expect(h.container.querySelector('[data-slm-kpi="total"]')?.textContent).toBe("3");
    expect(changedCount).toBe(1);

    // 5. Select youtube.com and remove selected domains
    const ytCheckbox = h.container.querySelector<HTMLInputElement>('[data-slm-domain-row="youtube.com"] input[type="checkbox"]')!;
    await act(async () => { ytCheckbox.click(); });
    await flushUi();
    const removeSelectedBtn = h.container.querySelector<HTMLButtonElement>("[data-slm-remove-selected]")!;
    expect(removeSelectedBtn.disabled).toBe(false);
    await act(async () => { removeSelectedBtn.click(); });
    await flushUi();
    expect(h.container.querySelectorAll("[data-slm-domain-row]").length).toBe(1);
    expect(changedCount).toBe(2);

    // 6. Export panel requires explicit security confirmation before generating
    const generateBtn = h.container.querySelector<HTMLButtonElement>("[data-slm-generate-export]")!;
    expect(generateBtn.disabled).toBe(true);

    const netscapeBtn = h.container.querySelector<HTMLButtonElement>('[data-slm-export-format="netscape"]')!;
    await act(async () => { netscapeBtn.click(); });
    const confirmCheckbox = h.container.querySelector<HTMLInputElement>("[data-slm-export-confirm]")!;
    await act(async () => { confirmCheckbox.click(); });
    await flushUi();
    expect(generateBtn.disabled).toBe(false);

    await act(async () => { generateBtn.click(); });
    await flushUi();

    const exportCall = calls.find((c) => c.path.endsWith("/cookies/export"));
    expect(exportCall?.body).toEqual({ format: "netscape", excludeExpired: false });
    expect(h.container.querySelector("[data-slm-export-result]")).toBeTruthy();

    // Copy & Download buttons work
    const copyBtn = h.container.querySelector<HTMLButtonElement>("[data-slm-copy-export]")!;
    await act(async () => { copyBtn.click(); });
    await flushUi();
    expect(copied[0]).toContain("# Netscape HTTP Cookie File");

    const createUrlSpy = spyOn(URL, "createObjectURL").mockImplementation(() => "blob:cookie-export");
    const revokeUrlSpy = spyOn(URL, "revokeObjectURL").mockImplementation(() => {});
    try {
      const downloadBtn = h.container.querySelector<HTMLButtonElement>("[data-slm-download-export]")!;
      await act(async () => { downloadBtn.click(); });
      expect(createUrlSpy).toHaveBeenCalledTimes(1);
      expect(revokeUrlSpy).toHaveBeenCalledWith("blob:cookie-export");
    } finally {
      createUrlSpy.mockRestore();
      revokeUrlSpy.mockRestore();
    }
  } finally {
    await h.cleanup();
  }
});

test("CookieVaultModal disables pruning controls and shows warning when profile is running", async () => {
  const runningSummary: CookieVaultSummary = {
    profileId: "p_live_1",
    running: true,
    totalCount: 2,
    pendingCount: 0,
    sessionCount: 0,
    persistentCount: 2,
    expiredCount: 1,
    domainStats: [
      { domain: "x.com", count: 2, secureCount: 2, httpOnlyCount: 1, expiredCount: 1, nextExpiry: 1900000000 },
    ],
  };

  const mockFetch = (async (input: RequestInfo | URL) => {
    const path = String(input);
    if (path.startsWith("/ui/api/shell-language")) return Response.json({ ok: true, language: "en-US" });
    if (path.endsWith("/cookies/summary")) return Response.json({ ok: true, ...runningSummary });
    return Response.json({ ok: false }, { status: 404 });
  }) as unknown as typeof fetch;

  const h = await createWebDomHarness({ fetch: mockFetch });
  try {
    await h.render(
      createElement(I18nProvider, {
        children: createElement(CookieVaultModal, {
          open: true,
          profile: sampleProfile({ id: "p_live_1", running: true }),
          onClose: () => {},
          onChanged: () => {},
        }),
      }),
    );
    await flushUi();

    expect(h.container.querySelector("[data-slm-running-warning]")?.textContent).toContain(
      "Close this environment before pruning saved cookies.",
    );
    expect(h.container.querySelector<HTMLButtonElement>("[data-slm-prune-expired]")?.disabled).toBe(true);
    expect(h.container.querySelector<HTMLButtonElement>("[data-slm-remove-selected]")?.disabled).toBe(true);
    expect(h.container.querySelector<HTMLButtonElement>('[data-slm-delete-domain="x.com"]')?.disabled).toBe(true);
  } finally {
    await h.cleanup();
  }
});

test("BatchLaunchUrlModal supports quick-fill pills, URL validation, stagger ETA, and per-env launch receipts", async () => {
  const calls: Array<{ path: string; body?: Record<string, unknown> }> = [];
  const profiles: UiProfile[] = [
    sampleProfile({ id: "p1", name: "Cold Env", running: false }),
    sampleProfile({ id: "p2", name: "Live Env", running: true }),
    sampleProfile({ id: "p3", name: "Broken Env", running: false }),
  ];

  const mockFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const path = String(input);
    if (path.startsWith("/ui/api/shell-language")) return Response.json({ ok: true, language: "en-US" });
    if (path === "/ui/api/profiles/open-url-batch") {
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
      calls.push({ path, body });
      return Response.json({
        ok: true,
        succeededCount: 2,
        failedCount: 1,
        results: [
          { id: "p1", ok: true, started: true },
          { id: "p2", ok: true, started: false },
          { id: "p3", ok: false, error: "Proxy handshake timed out" },
        ],
      });
    }
    return Response.json({ ok: false }, { status: 404 });
  }) as unknown as typeof fetch;

  const h = await createWebDomHarness({ fetch: mockFetch });
  let completedCount = 0;
  try {
    await h.render(
      createElement(I18nProvider, {
        children: createElement(BatchLaunchUrlModal, {
          open: true,
          profiles,
          onClose: () => {},
          onCompleted: () => { completedCount++; },
        }),
      }),
    );
    await flushUi();

    // 1. Quick-fill X and GitHub pills
    const xPill = h.container.querySelector<HTMLButtonElement>('[data-slm-platform-pill="x"]')!;
    const ghPill = h.container.querySelector<HTMLButtonElement>('[data-slm-platform-pill="github"]')!;
    await act(async () => { xPill.click(); });
    await act(async () => { ghPill.click(); });
    await flushUi();

    const textarea = h.container.querySelector<HTMLTextAreaElement>("[data-slm-urls-input]")!;
    expect(textarea.value).toContain("https://x.com");
    expect(textarea.value).toContain("https://github.com");

    // 2. Invalid URL triggers inline warning and disables launch
    await setControlValue(h, textarea, "https://x.com\njavascript:alert(1)");
    await flushUi();
    expect(h.container.querySelector("[data-slm-url-validation-error]")).toBeTruthy();
    expect(h.container.querySelector<HTMLButtonElement>("[data-slm-launch-submit]")?.disabled).toBe(true);

    // 3. Restore valid URLs and select 1.5s stagger -> ETA for 3 envs is 3s
    await setControlValue(h, textarea, "https://x.com\nhttps://github.com");
    const stagger1500 = h.container.querySelector<HTMLButtonElement>('[data-slm-stagger-pill="1500"]')!;
    await act(async () => { stagger1500.click(); });
    await flushUi();
    expect(h.container.querySelector("[data-slm-eta-badge]")?.textContent).toContain("3s");

    // 4. Launch and inspect per-environment receipts
    const launchBtn = h.container.querySelector<HTMLButtonElement>("[data-slm-launch-submit]")!;
    expect(launchBtn.disabled).toBe(false);
    await act(async () => { launchBtn.click(); });
    await flushUi();

    expect(calls).toHaveLength(1);
    expect(calls[0]!.body).toEqual({
      ids: ["p1", "p2", "p3"],
      urls: ["https://x.com/", "https://github.com/"],
      staggerMs: 1500,
    });
    expect(completedCount).toBe(1);
    expect(h.container.querySelector("[data-slm-batch-summary]")?.textContent).toContain("2 succeeded, 1 failed");
    expect(h.container.querySelector('[data-slm-receipt-row="p1"]')?.textContent).toContain("Started & opened");
    expect(h.container.querySelector('[data-slm-receipt-row="p2"]')?.textContent).toContain("Opened in new tab");
    expect(h.container.querySelector('[data-slm-receipt-row="p3"]')?.textContent).toContain("Proxy handshake timed out");
  } finally {
    await h.cleanup();
  }
});
