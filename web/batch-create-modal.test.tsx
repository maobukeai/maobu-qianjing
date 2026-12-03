import { expect, test } from "bun:test";
import { act, createElement } from "react";
import type { HTMLButtonElement, HTMLInputElement, HTMLSelectElement } from "happy-dom";
import { createWebDomHarness } from "../test-fixtures/web-dom.ts";
import type { BatchCreatePreviewRow, BatchCreateProfilesResponse } from "./api.ts";
import { BatchCreateModal, clampBatchCount, clampBatchStartNumber, parseBatchTags } from "./batch-create-modal.tsx";
import { I18nProvider } from "./i18n.tsx";

function buildMockResponse(body: Record<string, unknown>, rollIndex: number): BatchCreateProfilesResponse {
  const count = Number(body.count ?? 5);
  const startNumber = Number(body.startNumber ?? 1);
  const pattern = String(body.namePattern ?? "Env-{index}");
  const proxyBindMode = String(body.proxyBindMode ?? "none");
  const dryRun = body.dryRun === true;
  const rows: BatchCreatePreviewRow[] = Array.from({ length: count }, (_, i) => {
    const index = startNumber + i;
    const pad = count >= 100 ? 3 : 2;
    const os = i % 2 === 0 ? "windows" : "macos";
    const name = pattern
      .replaceAll("{index}", String(index).padStart(pad, "0"))
      .replaceAll("{platform}", String(body.platform ?? ""))
      .replaceAll("{os}", os);
    const seedHex = ((0x10000000 + rollIndex * 0x1000 + i + 1) >>> 0)
      .toString(16)
      .toUpperCase()
      .padStart(8, "0");
    const risk =
      proxyBindMode === "vault-1to1" && i >= 2
        ? "unassigned"
        : proxyBindMode === "vault-round-robin"
          ? "same_platform_shared"
          : "none";
    const hasProxy = proxyBindMode !== "none" && risk !== "unassigned";
    return {
      index,
      name,
      engine: body.engine === "firefox" ? "firefox" : "chromium",
      archetype: os === "windows" ? "win-workstation-rtx" : "mac-apple-silicon",
      platformOs: os,
      screen: os === "windows" ? "2560x1440" : "1512x982",
      cores: os === "windows" ? 16 : 10,
      seedHex,
      dnaColors: ["#2563EB", "#7C3AED", "#DB2777", "#EA580C", "#059669", "#0891B2"],
      timezone: hasProxy ? "Asia/Tokyo" : "UTC",
      locale: hasProxy ? "ja-JP" : "en-US",
      proxySummary: hasProxy ? `JP-0${i + 1} (socks5://203.0.113.${i + 1}:1080)` : null,
      proxyExitCountry: hasProxy ? "JP" : null,
      risk,
    };
  });
  const assignedProxies = rows.filter((r) => r.proxySummary !== null).length;
  const sharedRiskCount = rows.filter(
    (r) => r.risk === "shared_proxy" || r.risk === "same_platform_shared",
  ).length;
  return {
    ok: true,
    dryRun,
    ...(dryRun ? {} : { createdIds: rows.map((_, i) => `p_created_${i + 1}`) }),
    summary: {
      total: rows.length,
      uniqueSeeds: rows.length,
      assignedProxies,
      unassignedProxies: rows.length - assignedProxies,
      sharedRiskCount,
    },
    rows,
  };
}

async function flushUi(ms = 90): Promise<void> {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, ms));
  });
}

test("pure batch helper functions clamp bounds and parse tags", () => {
  expect(clampBatchCount(0)).toBe(1);
  expect(clampBatchCount(250)).toBe(100);
  expect(clampBatchCount(12.9)).toBe(12);
  expect(clampBatchStartNumber(-5)).toBe(1);
  expect(clampBatchStartNumber(120000)).toBe(99999);
  expect(parseBatchTags("vip, wave1，VIP\nops")).toEqual(["vip", "wave1", "ops"]);
});

test("BatchCreateModal stays idle while closed, renders live DNA matrix preview, re-rolls, and commits", async () => {
  const calls: Array<{ path: string; body?: Record<string, unknown> }> = [];
  let rollCounter = 0;

  const mockFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const path = String(input);
    if (path.startsWith("/ui/api/shell-language")) {
      return Response.json({ ok: true, language: "en-US" });
    }
    if (path.startsWith("/ui/api/proxy-vault")) {
      calls.push({ path });
      return Response.json({ ok: true, entries: [], groups: ["Tier1", "US-Residential"] });
    }
    if (path === "/ui/api/profiles/batch-create") {
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
      calls.push({ path, body });
      if (body.dryRun) rollCounter++;
      return Response.json(buildMockResponse(body, rollCounter));
    }
    return Response.json({ ok: true });
  }) as unknown as typeof fetch;

  const h = await createWebDomHarness({ fetch: mockFetch });
  try {
    let createdResult: BatchCreateProfilesResponse | undefined;
    let closedCount = 0;

    // 1. Closed state makes zero batch-create preview requests
    await h.render(
      createElement(I18nProvider, {
        children: createElement(BatchCreateModal, {
          open: false,
          groups: ["Ops", "Growth"],
          onClose: () => { closedCount++; },
          onCreated: (res) => { createdResult = res; },
        }),
      }),
    );
    await flushUi(30);
    expect(calls.filter((c) => c.path === "/ui/api/profiles/batch-create")).toHaveLength(0);

    // 2. Open modal -> automatic live preview fetch
    await h.render(
      createElement(I18nProvider, {
        children: createElement(BatchCreateModal, {
          open: true,
          groups: ["Ops", "Growth"],
          onClose: () => { closedCount++; },
          onCreated: (res) => { createdResult = res; },
        }),
      }),
    );
    await flushUi();

    const batchCallsAfterOpen = calls.filter((c) => c.path === "/ui/api/profiles/batch-create");
    expect(batchCallsAfterOpen.length).toBeGreaterThanOrEqual(1);
    expect(batchCallsAfterOpen[0]!.body?.dryRun).toBe(true);
    expect(batchCallsAfterOpen[0]!.body?.count).toBe(10);

    // Renders 10 rows with 6-color DNA spectrum and #seedHex
    const rows = h.container.querySelectorAll("tbody tr.bcm-row");
    expect(rows.length).toBe(10);
    expect(h.container.querySelectorAll(".bcm-dna-bar").length).toBe(10);
    expect(h.container.querySelectorAll(".bcm-dna-bar")[0]!.querySelectorAll("span").length).toBe(6);
    const firstSeedBeforeReroll = h.container.querySelector(".bcm-seed-hex")?.textContent;
    expect(firstSeedBeforeReroll).toBe("#10001001");

    // 3. Click count preset "5"
    const pill5 = [...h.container.querySelectorAll<HTMLButtonElement>(".bcm-pill")].find(
      (btn) => btn.textContent?.trim() === "5",
    )!;
    await act(async () => {
      pill5.click();
    });
    await flushUi();
    expect(h.container.querySelectorAll("tbody tr.bcm-row").length).toBe(5);

    // 4. Click placeholder token pill "{os}"
    const osTokenBtn = [...h.container.querySelectorAll<HTMLButtonElement>(".bcm-token-pill")].find(
      (btn) => btn.textContent?.trim() === "{os}",
    )!;
    await act(async () => {
      osTokenBtn.click();
    });
    await flushUi();
    const patternInput = h.container.querySelector<HTMLInputElement>("#bcm-name-pattern")!;
    expect(patternInput.value).toContain("{os}");

    // 5. Switch proxy bind mode to "1:1 Exclusive" -> shows vault group input & risk badges
    const exclusiveBtn = [...h.container.querySelectorAll<HTMLButtonElement>(".bcm-seg-btn")].find(
      (btn) => btn.textContent?.trim() === "1:1 Exclusive",
    )!;
    await act(async () => {
      exclusiveBtn.click();
    });
    await flushUi();
    expect(h.container.querySelector("#bcm-vault-group")).toBeTruthy();
    expect(h.container.textContent).toContain("Isolated");
    expect(h.container.textContent).toContain("Unassigned");
    expect(h.container.textContent).toContain("2 proxies bound");
    expect(h.container.textContent).toContain("3 unassigned");

    // 6. Change archetype selector to diverse-mac
    const archetypeSelect = h.container.querySelector<HTMLSelectElement>("#bcm-archetype")!;
    await act(async () => {
      archetypeSelect.value = "diverse-mac";
      archetypeSelect.dispatchEvent(new h.window.Event("change", { bubbles: true }));
    });
    await flushUi();
    expect(
      calls.filter((c) => c.path === "/ui/api/profiles/batch-create").at(-1)?.body?.archetypeMode,
    ).toBe("diverse-mac");

    // 7. Click "Re-roll matrix" -> fresh seedHex rendered
    const seedBeforeReroll = h.container.querySelector(".bcm-seed-hex")?.textContent;
    const rerollBtn = h.container.querySelector<HTMLButtonElement>("[data-bcm-reroll]")!;
    await act(async () => {
      rerollBtn.click();
    });
    await flushUi();
    const seedAfterReroll = h.container.querySelector(".bcm-seed-hex")?.textContent;
    expect(seedAfterReroll).not.toBe(seedBeforeReroll);

    // 8. Click submit button -> dryRun: false, onCreated & onClose called
    const submitBtn = h.container.querySelector<HTMLButtonElement>("[data-bcm-submit]")!;
    await act(async () => {
      submitBtn.click();
    });
    await flushUi();
    const lastCall = calls.filter((c) => c.path === "/ui/api/profiles/batch-create").at(-1);
    expect(lastCall?.body?.dryRun).toBe(false);
    expect(lastCall?.body?.count).toBe(5);
    expect(createdResult?.createdIds).toHaveLength(5);
    expect(closedCount).toBe(1);
  } finally {
    await h.cleanup();
  }
});

test("BatchCreateModal surfaces submit errors inline without closing the dialog", async () => {
  const mockFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const path = String(input);
    if (path.startsWith("/ui/api/shell-language")) {
      return Response.json({ ok: true, language: "en-US" });
    }
    if (path === "/ui/api/profiles/batch-create") {
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
      if (body.dryRun) {
        return Response.json(buildMockResponse(body, 1));
      }
      return Response.json({ ok: false, error: "SQLite write failed" }, { status: 400 });
    }
    return Response.json({ ok: true });
  }) as unknown as typeof fetch;

  const h = await createWebDomHarness({ fetch: mockFetch });
  try {
    let closed = 0;
    let created = 0;
    await h.render(
      createElement(I18nProvider, {
        children: createElement(BatchCreateModal, {
          open: true,
          groups: [],
          onClose: () => { closed++; },
          onCreated: () => { created++; },
        }),
      }),
    );
    await flushUi();

    const submitBtn = h.container.querySelector<HTMLButtonElement>("[data-bcm-submit]")!;
    await act(async () => {
      submitBtn.click();
    });
    await flushUi();

    expect(closed).toBe(0);
    expect(created).toBe(0);
    expect(h.container.querySelector('[role="alert"]')?.textContent).toContain("SQLite write failed");
  } finally {
    await h.cleanup();
  }
});
