import { afterEach, describe, expect, test } from "bun:test";
import { Window } from "happy-dom";
import * as React from "react";
import { act } from "react";
import type { Root } from "react-dom/client";
import { DataSaverSettings } from "./data-saver-settings.tsx";
import { I18nProvider } from "./i18n.tsx";
import {
  computeMemoryAllocation,
  ProfileResourceChip,
  ResourceDashboardDrawer,
  ResourceTopCapsule,
  type ResourceDashboardActions,
} from "./resource-dashboard.tsx";
import {
  formatCpuPercent,
  formatMemoryBytes,
  hibernateProfile,
  hibernateProfilesBatch,
  normalizeMetricsSnapshot,
  trimAllProfilesMemory,
  trimProfileMemory,
  useResourceMonitor,
  watermarkConcurrency,
  type MetricsSnapshot,
} from "./resource-monitor-api.ts";
import { fetchSettings, resetSharedSettingsCache } from "./settings-api.ts";

function makeSnapshot(overrides: Partial<MetricsSnapshot> = {}): MetricsSnapshot {
  return {
    ts: 1_700_000_000_000,
    host: {
      totalBytes: 16 * 1024 ** 3,
      availableBytes: 3 * 1024 ** 3,
      usedBytes: 13 * 1024 ** 3,
      memoryLoadPercent: 81,
    },
    totals: {
      runningProfiles: 2,
      totalProcesses: 11,
      totalRssBytes: 1_500 * 1024 * 1024,
      totalPrivateBytes: 1_100 * 1024 * 1024,
      totalCpuPercent: 16.5,
    },
    watermark: {
      level: "elevated",
      recommendedConcurrency: 2,
      effectiveStartLimit: 2,
      startDelayMs: 1500,
      memoryLoadPercent: 81,
      availableBytes: 3 * 1024 ** 3,
      paused: false,
    },
    profiles: [
      {
        profileId: "p1",
        name: "Heavy Store",
        engine: "chromium",
        pid: 101,
        processCount: 7,
        rssBytes: 1_150 * 1024 * 1024,
        privateBytes: 900 * 1024 * 1024,
        cpuPercent: 4.2,
        startedAt: 1,
      },
      {
        profileId: "p2",
        name: "CPU Runner",
        engine: "firefox",
        pid: 102,
        processCount: 4,
        rssBytes: 350 * 1024 * 1024,
        privateBytes: 200 * 1024 * 1024,
        cpuPercent: 12.3,
        startedAt: 2,
      },
    ],
    hibernatedProfileIds: ["p3"],
    sampleDurationMs: 2,
    ...overrides,
  };
}

async function createHarness(fetchImpl?: typeof fetch) {
  const dom = new Window({ url: "http://127.0.0.1/" });
  dom.localStorage.setItem("aliasmode.shell.language", "en-US");
  dom.document.documentElement.dataset.desktopMotion = "reduced";
  const elemProto = dom.HTMLElement.prototype as unknown as Record<string, unknown>;
  if (typeof elemProto.attachEvent !== "function") elemProto.attachEvent = () => {};
  if (typeof elemProto.detachEvent !== "function") elemProto.detachEvent = () => {};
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
  setGlobal("HTMLInputElement", dom.HTMLInputElement);
  setGlobal("Element", dom.Element);
  setGlobal("Node", dom.Node);
  setGlobal("Event", dom.Event);
  setGlobal("MouseEvent", dom.MouseEvent);
  setGlobal("KeyboardEvent", dom.KeyboardEvent);
  if (fetchImpl) setGlobal("fetch", fetchImpl);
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
    resetSharedSettingsCache();
  };
  return { dom, container, root, flush, cleanup };
}

let dispose: (() => Promise<void>) | null = null;
afterEach(async () => {
  if (dispose) {
    await dispose();
    dispose = null;
  }
});

describe("Resource monitoring, dashboard drawer, chips & DataSaverSettings", () => {
  test("formats memory/CPU cleanly and derives bounded watermark concurrency", () => {
    expect(formatMemoryBytes(0)).toBe("0 MB");
    expect(formatMemoryBytes(420 * 1024 * 1024)).toBe("420 MB");
    expect(formatMemoryBytes(1.5 * 1024 ** 3)).toBe("1.5 GB");
    expect(formatCpuPercent(12.34)).toBe("12.3%");
    expect(watermarkConcurrency(null)).toBe(4);
    expect(watermarkConcurrency(makeSnapshot())).toBe(2);
    expect(normalizeMetricsSnapshot({ invalid: true })).toBeNull();
  });

  test("useResourceMonitor sends zero requests when idle or eventsStream is off, and streams via fetch+ReadableStream when active", async () => {
    const requested: string[] = [];
    const sample = makeSnapshot();
    const fakeFetch = (async (input: RequestInfo | URL) => {
      const path = new URL(String(input), "http://127.0.0.1").pathname;
      requested.push(path);
      if (path === "/ui/api/shell-language") return Response.json({ ok: true, language: "en-US" });
      if (path === "/ui/api/metrics/stream") {
        const payload = `event: metrics\ndata: ${JSON.stringify(sample)}\n\n`;
        return new Response(
          new ReadableStream({
            start(controller) {
              controller.enqueue(new TextEncoder().encode(payload));
            },
          }),
          { headers: { "Content-Type": "text/event-stream" } },
        );
      }
      if (path === "/ui/api/metrics/snapshot") {
        return Response.json({ ok: true, snapshot: sample });
      }
      return Response.json({ ok: false }, { status: 404 });
    }) as typeof fetch;

    const h = await createHarness(fakeFetch);
    dispose = h.cleanup;

    function MonitorHarness({ runningCount, eventsStream, panelOpen }: { runningCount: number; eventsStream: boolean; panelOpen: boolean }) {
      const monitor = useResourceMonitor({ enabled: true, runningCount, eventsStream, panelOpen });
      return (
        <div>
          <ResourceTopCapsule runningCount={runningCount} snapshot={monitor.snapshot} open={panelOpen} onToggle={() => {}} />
          <ProfileResourceChip metrics={monitor.byProfileId.get("p1")} />
          <ProfileResourceChip hibernated={monitor.hibernatedIds.has("p3")} />
        </div>
      );
    }

    // 1. Stopped / zero running -> zero metrics requests
    await act(async () => {
      h.root.render(<I18nProvider><MonitorHarness runningCount={0} eventsStream={true} panelOpen={false} /></I18nProvider>);
    });
    await h.flush();
    expect(requested.filter((p) => p.startsWith("/ui/api/metrics"))).toHaveLength(0);

    // 2. Running > 0, but eventsStream = false and drawer closed -> zero metrics requests (protects legacy fixtures)
    await act(async () => {
      h.root.render(<I18nProvider><MonitorHarness runningCount={2} eventsStream={false} panelOpen={false} /></I18nProvider>);
    });
    await h.flush();
    expect(requested.filter((p) => p.startsWith("/ui/api/metrics"))).toHaveLength(0);

    // 3. Running > 0 and eventsStream = true -> streams via fetch + ReadableStream and renders chips
    await act(async () => {
      h.root.render(<I18nProvider><MonitorHarness runningCount={2} eventsStream={true} panelOpen={false} /></I18nProvider>);
    });
    await h.flush();
    expect(requested).toContain("/ui/api/metrics/stream");
    expect(h.container.querySelector(".resource-top-capsule.wm-elevated")).toBeTruthy();
    expect(h.container.querySelector(".profile-resource-chip.is-heavy")?.textContent).toContain("1.1 GB");
    expect(h.container.querySelector(".profile-resource-chip.is-hibernated")?.textContent).toContain("Hibernated");
  });

  test("a temporary metrics service outage reconnects instead of disabling telemetry", async () => {
    let attempts = 0;
    const sample = makeSnapshot();
    const h = await createHarness((async (input: RequestInfo | URL) => {
      expect(String(input)).toBe("/ui/api/metrics/stream");
      if (++attempts === 1) return Response.json({ ok: false }, { status: 503 });
      const sampleFrame = new TextEncoder().encode(`event: metrics.snapshot\ndata: ${JSON.stringify(sample)}\n\n`);
      return new Response(new ReadableStream({ start(controller) { controller.enqueue(sampleFrame); } }),
        { headers: { "Content-Type": "text/event-stream" } });
    }) as typeof fetch);
    dispose = h.cleanup;
    function Harness() {
      const monitor = useResourceMonitor({ enabled: true, eventsStream: true, runningCount: 2, panelOpen: false });
      return <output>{monitor.unsupported ? "unsupported" : monitor.streaming ? "live" : monitor.reconnecting ? "retrying" : "waiting"}</output>;
    }
    await act(async () => { h.root.render(<Harness />); });
    expect(h.container.textContent).toBe("retrying");
    await act(async () => { await Bun.sleep(1650); });
    expect(attempts).toBe(2);
    expect(h.container.textContent).toBe("live");
  });

  test("an earlier snapshot read cannot replace a newer live sample", async () => {
    const sample = makeSnapshot({ ts: 200 });
    let replyToRead!: (response: Response) => void;
    const h = await createHarness((async (input: RequestInfo | URL) => {
      if (String(input) === "/ui/api/metrics/snapshot") {
        return new Promise<Response>(resolve => { replyToRead = resolve; });
      }
      expect(String(input)).toBe("/ui/api/metrics/stream");
      const frame = new TextEncoder().encode(`event: metrics.snapshot\ndata: ${JSON.stringify(sample)}\n\n`);
      return new Response(new ReadableStream({ start(controller) { controller.enqueue(frame); } }),
        { headers: { "Content-Type": "text/event-stream" } });
    }) as typeof fetch);
    dispose = h.cleanup;
    function Harness() {
      const monitor = useResourceMonitor({ enabled: true, eventsStream: true, runningCount: 2, panelOpen: true });
      return <output>{monitor.snapshot?.ts}</output>;
    }
    await act(async () => { h.root.render(<Harness />); });
    expect(h.container.textContent).toBe("200");
    expect(replyToRead).toBeDefined();
    await act(async () => { replyToRead(Response.json({ ok: true, snapshot: makeSnapshot({ ts: 100 }) })); });
    expect(h.container.textContent).toBe("200");
  });

  test("stream headers without a valid sample never show live telemetry and release the stalled stream", async () => {
    let cancelled = 0;
    const h = await createHarness((async (input: RequestInfo | URL) => {
      expect(String(input)).toBe("/ui/api/metrics/stream");
      const stream = new ReadableStream({
        start(controller) { controller.enqueue(new TextEncoder().encode(": keepalive\n\n")); },
        cancel() { cancelled++; },
      });
      return new Response(stream, { headers: { "Content-Type": "text/event-stream" } });
    }) as typeof fetch);
    dispose = h.cleanup;
    function Harness() {
      const monitor = useResourceMonitor({ enabled: true, eventsStream: true, runningCount: 2, panelOpen: false, sampleTimeoutMs: 110 });
      return <output>{monitor.streaming ? "live" : monitor.reconnecting ? "retrying" : "waiting"}</output>;
    }
    await act(async () => { h.root.render(<Harness />); });
    expect(h.container.textContent).toBe("waiting");
    await act(async () => { await Bun.sleep(180); });
    expect(cancelled).toBe(1);
    expect(h.container.textContent).toBe("retrying");
  });

  test("ResourceDashboardDrawer ranks by RAM/CPU and invokes Trim, Trim All, Hibernate, and Wake", async () => {
    const h = await createHarness();
    dispose = h.cleanup;
    const called: string[] = [];
    const sample = makeSnapshot();

    const actions: ResourceDashboardActions = {
      trimProfile: async (id) => {
        called.push(`trim:${id}`);
        return { ok: true, results: [], totalFreedBytes: 120 * 1024 * 1024, skipped: false };
      },
      trimAll: async () => {
        called.push("trim:all");
        return { ok: true, results: [], totalFreedBytes: 240 * 1024 * 1024 };
      },
      hibernate: async (id) => {
        called.push(`hib:${id}`);
        return { ok: true, hibernated: [id], failed: [], outcome: "unsaved" };
      },
      hibernateAll: async () => {
        called.push("hib:all");
        return { ok: true, hibernated: ["p1"], failed: [{ profileId: "p2", error: "stop failed" }], skippedCount: 0, unsavedCount: 1 };
      },
      wake: async (id) => {
        called.push(`wake:${id}`);
        return { ok: true };
      },
    };

    const monitor = {
      snapshot: sample,
      byProfileId: new Map(sample.profiles.map((p) => [p.profileId, p])),
      hibernatedIds: new Set(sample.hibernatedProfileIds),
      streaming: true,
      reconnecting: false,
      unsupported: false,
      refreshNow: async () => { called.push("refresh"); },
    };

    await act(async () => {
      h.root.render(
        <I18nProvider>
          <ResourceDashboardDrawer
            open
            onClose={() => {}}
            profiles={[
              { id: "p1", name: "Heavy Store", engine: "chromium", running: true },
              { id: "p2", name: "CPU Runner", engine: "firefox", running: true },
              { id: "p3", name: "Sleeping Store", engine: "chromium", running: false },
            ]}
            monitor={monitor}
            onRefreshRoster={async () => { called.push("roster"); }}
            actions={actions}
          />
        </I18nProvider>,
      );
    });

    const rows = () => [...h.container.querySelectorAll<HTMLElement>('[role="listitem"] strong')].map((el) => el.textContent);
    expect(rows()).toEqual(["Heavy Store", "CPU Runner"]);

    // Sort by CPU -> CPU Runner rises to first
    const sortCpuBtn = [...h.container.querySelectorAll<HTMLButtonElement>("button")].find(
      (b) => b.textContent?.trim() === "Sort by CPU",
    )!;
    await act(async () => { sortCpuBtn.click(); });
    expect(rows()).toEqual(["CPU Runner", "Heavy Store"]);

    // Trigger Trim All
    const trimAllBtn = [...h.container.querySelectorAll<HTMLButtonElement>("button")].find(
      (b) => b.textContent?.trim() === "Trim all memory",
    )!;
    await act(async () => { trimAllBtn.click(); });
    await h.flush();
    expect(called).toContain("trim:all");
    expect(h.container.textContent).toContain("240 MB");

    const button = (label: string) => [...h.container.querySelectorAll<HTMLButtonElement>("button")].find(b => b.textContent?.trim() === label)!;
    await act(async () => { button("Hibernate").click(); });
    expect(h.container.querySelector(".tools-notice")?.textContent).toBe("Hibernated CPU Runner, but its session could not be saved.");
    await act(async () => { button("Hibernate all").click(); });
    expect(h.container.querySelector(".tools-notice")?.textContent).toContain("Hibernated 1, skipped 0, failed 1.");
    expect(h.container.querySelector(".tools-notice")?.textContent).toContain("Unsaved sessions (1).");

    // Trigger Wake on hibernated p3
    const wakeBtn = [...h.container.querySelectorAll<HTMLButtonElement>("button")].find(
      (b) => b.textContent?.trim() === "Wake",
    )!;
    await act(async () => { wakeBtn.click(); });
    await h.flush();
    expect(called).toContain("wake:p3");
  });

  test("DataSaverSettings reuses sibling GET /ui/api/settings read without extra request and patches new resource settings", async () => {
    let getCount = 0;
    const patches: unknown[] = [];
    const baseSettings = {
      version: 1,
      updates: { repository: "", channel: "stable", checkOnStartup: false },
      sync: { enabled: false, folder: "", retainSnapshots: 10 },
      network: { checkLocalProxyBeforeLaunch: false, chromiumPreloading: "browser-default", chromiumMemorySaver: false },
      signedUpdates: { checkOnStartup: false },
    };

    const fakeFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const path = new URL(String(input), "http://127.0.0.1").pathname;
      if (path === "/ui/api/shell-language") return Response.json({ ok: true, language: "en-US" });
      if (path === "/ui/api/settings" && (init?.method ?? "GET") === "GET") {
        getCount++;
        return Response.json({ ok: true, settings: baseSettings });
      }
      if (path === "/ui/api/settings" && init?.method === "PATCH") {
        const body = JSON.parse(String(init.body));
        patches.push(body);
        return Response.json({
          ok: true,
          settings: {
            ...baseSettings,
            network: { ...baseSettings.network, ...body.network },
          },
        });
      }
      return Response.json({ ok: false }, { status: 404 });
    }) as typeof fetch;

    const h = await createHarness(fakeFetch);
    dispose = h.cleanup;

    // Simulate a sibling card reading settings first -> DataSaverSettings shares it (0 extra GETs!)
    await fetchSettings();
    expect(getCount).toBe(1);

    await act(async () => {
      h.root.render(<I18nProvider><DataSaverSettings /></I18nProvider>);
    });
    await h.flush();
    expect(getCount).toBe(1);

    // Toggle Firefox memory saver & Data saver
    const switches = [...h.container.querySelectorAll<HTMLInputElement>('input[role="switch"]')];
    expect(switches).toHaveLength(3);
    await act(async () => {
      switches[0]!.click(); // firefoxMemorySaver = true
      switches[1]!.click(); // dataSaver.enabled = true (auto enables images + media)
    });

    const saveBtn = [...h.container.querySelectorAll<HTMLButtonElement>("button")].find(
      (b) => b.textContent?.trim() === "Save resource preferences",
    )!;
    expect(saveBtn.disabled).toBe(false);
    await act(async () => { saveBtn.click(); });
    await h.flush();

    expect(patches).toHaveLength(1);
    expect(patches[0]).toEqual({
      network: {
        firefoxMemorySaver: true,
        dataSaver: { enabled: true, blockImages: true, blockMedia: true, blockFonts: false },
        batchLaunchMemoryGuard: { enabled: true, softWatermarkPercent: 75, hardWatermarkPercent: 88, minAvailableMb: 1536 },
      },
    });
  });

  test("trim and hibernate API clients parse canonical w3-backend-resources responses", async () => {
    const fakeFetch = (async (input: RequestInfo | URL) => {
      const path = new URL(String(input), "http://127.0.0.1").pathname;
      if (path === "/ui/api/profiles/p1/trim-memory") {
        return Response.json({
          ok: true,
          result: {
            profileId: "p1",
            engine: "chromium",
            running: true,
            cdpPurged: true,
            workingSetTrimmed: true,
            trimmedProcesses: 5,
            beforeRssBytes: 600 * 1024 ** 2,
            afterRssBytes: 420 * 1024 ** 2,
            reclaimedBytes: 180 * 1024 ** 2,
          },
        });
      }
      if (path === "/ui/api/metrics/trim-all") {
        return Response.json({
          ok: true,
          trimmedProfiles: 2,
          totalBeforeRssBytes: 1100 * 1024 ** 2,
          totalAfterRssBytes: 750 * 1024 ** 2,
          totalReclaimedBytes: 350 * 1024 ** 2,
          results: [
            { profileId: "p1", beforeRssBytes: 600 * 1024 ** 2, afterRssBytes: 420 * 1024 ** 2, reclaimedBytes: 180 * 1024 ** 2 },
            { profileId: "p2", beforeRssBytes: 500 * 1024 ** 2, afterRssBytes: 330 * 1024 ** 2, reclaimedBytes: 170 * 1024 ** 2 },
          ],
        });
      }
      if (path === "/ui/api/profiles/p2/hibernate") {
        return Response.json({
          ok: true,
          profileId: "p2",
          status: "not_running",
          sessionCaptured: false,
          stopped: false,
          hibernated: false,
        });
      }
      if (path === "/ui/api/profiles/hibernate-batch") {
        return Response.json({
          ok: true,
          hibernatedCount: 1,
          skippedCount: 1,
          failedCount: 1,
          results: [
            { profileId: "p1", status: "hibernated", sessionCaptured: true, stopped: true, hibernated: true },
            { profileId: "p2", status: "not_running", sessionCaptured: false, stopped: false, hibernated: false },
            { profileId: "p3", status: "stop_failed", sessionCaptured: true, stopped: false, hibernated: false },
          ],
        });
      }
      return Response.json({ ok: false }, { status: 404 });
    }) as typeof fetch;

    const h = await createHarness(fakeFetch);
    dispose = h.cleanup;

    const singleTrim = await trimProfileMemory("p1");
    expect(singleTrim.totalFreedBytes).toBe(180 * 1024 ** 2);
    expect(singleTrim.results).toHaveLength(1);
    expect(singleTrim.results[0]?.freedBytes).toBe(180 * 1024 ** 2);

    const allTrim = await trimAllProfilesMemory();
    expect(allTrim.totalFreedBytes).toBe(350 * 1024 ** 2);
    expect(allTrim.results).toHaveLength(2);
    expect(allTrim.results[1]?.freedBytes).toBe(170 * 1024 ** 2);

    const idleHibernate = await hibernateProfile("p2");
    expect(idleHibernate.hibernated).toEqual([]);
    expect(idleHibernate.outcome).toBe("skipped");

    const batchHibernate = await hibernateProfilesBatch({ all: true });
    expect(batchHibernate.hibernated).toEqual(["p1"]);
    expect(batchHibernate.failed).toEqual([{ profileId: "p3", error: "Hibernate failed" }]);
    expect(batchHibernate.skippedCount).toBe(1);
    expect(batchHibernate.unsavedCount).toBe(0);
  });

  test("resource action receipts distinguish stopped environments and failed session captures", async () => {
    let response: Record<string, unknown> = {};
    const h = await createHarness((async () => Response.json({ ok: true, ...response })) as unknown as typeof fetch);
    dispose = h.cleanup;
    response = { result: { running: false, cdpPurged: false, workingSetTrimmed: false } };
    expect((await trimProfileMemory("p1")).skipped).toBe(true);
    response = { result: { running: true, cdpPurged: false, workingSetTrimmed: false } };
    await expect(trimProfileMemory("p1")).rejects.toThrow("Could not trim browser memory.");
    response = { status: "hibernated", hibernated: true, sessionCaptured: false };
    expect((await hibernateProfile("p1")).outcome).toBe("unsaved");
    response.sessionCaptured = true;
    expect((await hibernateProfile("p1")).outcome).toBe("saved");
    response = { hibernated: ["p1"] };
    expect((await hibernateProfile("p1")).outcome).toBe("hibernated");
    response = { status: "not_running", hibernated: true, sessionCaptured: false };
    expect((await hibernateProfile("p1")).outcome).toBe("skipped");
    response = { results: [
      { profileId: "p1", status: "hibernated", hibernated: true, sessionCaptured: false },
      { profileId: "p2", status: "not_running", hibernated: true, sessionCaptured: false },
    ] };
    const batch = await hibernateProfilesBatch({ all: true });
    expect(batch.hibernated).toEqual(["p1"]);
    expect(batch.skippedCount).toBe(1);
    expect(batch.unsavedCount).toBe(1);
  });

  test("computeMemoryAllocation partitions browser, system other, and available RAM summing to 100%", () => {
    const sample = makeSnapshot();
    const alloc = computeMemoryAllocation(sample.host, sample.totals.totalRssBytes);
    expect(alloc.browserBytes).toBe(sample.totals.totalRssBytes);
    expect(alloc.availableBytes).toBe(sample.host.availableBytes);
    expect(alloc.browserBytes + alloc.systemOtherBytes + alloc.availableBytes).toBe(sample.host.totalBytes);
    expect(Math.round(alloc.browserPct + alloc.systemOtherPct + alloc.availablePct)).toBe(100);

    // Zero host total edge case
    const zero = computeMemoryAllocation({ totalBytes: 0, availableBytes: 0 }, 512);
    expect(zero.browserPct).toBe(0);
    expect(zero.availablePct).toBe(100);
  });

  test("ResourceDashboardDrawer shows 3-segment RAM bar, conditional search (>= 3), and Focus window action", async () => {
    const h = await createHarness();
    dispose = h.cleanup;
    const focused: string[] = [];
    const baseActions: ResourceDashboardActions = {
      trimProfile: async () => ({ ok: true, results: [], totalFreedBytes: 0, skipped: false }),
      trimAll: async () => ({ ok: true, results: [], totalFreedBytes: 0 }),
      hibernate: async (id) => ({ ok: true, hibernated: [id], failed: [], outcome: "saved" }),
      hibernateAll: async () => ({ ok: true, hibernated: [], failed: [], skippedCount: 0, unsavedCount: 0 }),
      wake: async () => ({ ok: true }),
    };

    // 1. With 2 total environments (< 3) and no desktop/focus action: search & Focus window are hidden
    const smallSample = makeSnapshot({
      hibernatedProfileIds: [],
      watermark: {
        ...makeSnapshot().watermark,
        level: "critical",
      },
    });
    const smallMonitor = {
      snapshot: smallSample,
      byProfileId: new Map(smallSample.profiles.map((p) => [p.profileId, p])),
      hibernatedIds: new Set<string>(),
      streaming: true,
      reconnecting: false,
      unsupported: false,
      refreshNow: async () => {},
    };

    await act(async () => {
      h.root.render(
        <I18nProvider>
          <ResourceDashboardDrawer
            open
            onClose={() => {}}
            profiles={[
              { id: "p1", name: "Heavy Store", engine: "chromium", running: true },
              { id: "p2", name: "CPU Runner", engine: "firefox", running: true },
            ]}
            monitor={smallMonitor}
            onRefreshRoster={async () => {}}
            actions={baseActions}
          />
        </I18nProvider>,
      );
    });

    const ramBar = h.container.querySelector<HTMLElement>("[data-resdash-ram-bar]")!;
    expect(ramBar).toBeTruthy();
    expect(ramBar.dataset.watermark).toBe("critical");
    expect(ramBar.querySelector('[data-ram-segment="browser"]')?.className).toContain("wm-critical");
    expect(ramBar.querySelector('[data-ram-segment="system"]')).toBeTruthy();
    expect(ramBar.querySelector('[data-ram-segment="available"]')).toBeTruthy();
    expect(h.container.querySelector('input[aria-label="Filter environments by name"]')).toBeNull();
    expect([...h.container.querySelectorAll("button")].some((b) => b.textContent?.trim() === "Focus window")).toBe(false);

    // 2. With 3 total environments (2 running + 1 hibernated) and actions.focus provided: search & Focus window appear
    const fullSample = makeSnapshot();
    const fullMonitor = {
      snapshot: fullSample,
      byProfileId: new Map(fullSample.profiles.map((p) => [p.profileId, p])),
      hibernatedIds: new Set(fullSample.hibernatedProfileIds),
      streaming: true,
      reconnecting: false,
      unsupported: false,
      refreshNow: async () => {},
    };
    const focusActions: ResourceDashboardActions = {
      ...baseActions,
      focus: async (id) => { focused.push(id); },
    };

    await act(async () => {
      h.root.render(
        <I18nProvider>
          <ResourceDashboardDrawer
            open
            onClose={() => {}}
            profiles={[
              { id: "p1", name: "Heavy Store", engine: "chromium", running: true },
              { id: "p2", name: "CPU Runner", engine: "firefox", running: true },
              { id: "p3", name: "Sleeping Store", engine: "chromium", running: false },
            ]}
            monitor={fullMonitor}
            onRefreshRoster={async () => {}}
            actions={focusActions}
          />
        </I18nProvider>,
      );
    });

    const searchInput = h.container.querySelector<HTMLInputElement>('input[aria-label="Filter environments by name"]')!;
    expect(searchInput).toBeTruthy();
    const focusBtns = [...h.container.querySelectorAll<HTMLButtonElement>("button")].filter(
      (b) => b.textContent?.trim() === "Focus window",
    );
    expect(focusBtns).toHaveLength(2);
    await act(async () => { focusBtns[0]!.click(); });
    await h.flush();
    expect(focused).toEqual(["p1"]);
    expect(h.container.querySelector(".tools-notice")?.textContent).toContain("Heavy Store");

    // Filter by name narrows running rows
    await act(async () => {
      searchInput.focus();
      Object.getOwnPropertyDescriptor(h.dom.HTMLInputElement.prototype, "value")!.set!.call(searchInput, "CPU");
      searchInput.dispatchEvent(new h.dom.Event("input", { bubbles: true }) as unknown as Event);
      searchInput.dispatchEvent(new h.dom.Event("change", { bubbles: true }) as unknown as Event);
      searchInput.dispatchEvent(new h.dom.KeyboardEvent("keyup", { bubbles: true }) as unknown as Event);
    });
    const visibleRunning = [...h.container.querySelectorAll<HTMLElement>('[role="listitem"] strong')].map((el) => el.textContent);
    expect(visibleRunning).toEqual(["CPU Runner"]);

    // 3. When Tauri desktop bridge is available without actions.focus, Focus window invokes runWindowAction("focus")
    const invoked: Array<{ cmd: string; args: unknown }> = [];
    (h.dom as unknown as { __TAURI_INTERNALS__?: { invoke: (cmd: string, args?: unknown) => Promise<unknown> } }).__TAURI_INTERNALS__ = {
      invoke: async (cmd, args) => {
        invoked.push({ cmd, args });
        return { affected: ["p2"], missing: [] };
      },
    };
    await act(async () => {
      h.root.render(
        <I18nProvider>
          <ResourceDashboardDrawer
            open
            onClose={() => {}}
            profiles={[
              { id: "p1", name: "Heavy Store", engine: "chromium", running: true },
              { id: "p2", name: "CPU Runner", engine: "firefox", running: true },
              { id: "p3", name: "Sleeping Store", engine: "chromium", running: false },
            ]}
            monitor={fullMonitor}
            onRefreshRoster={async () => {}}
            actions={baseActions}
          />
        </I18nProvider>,
      );
    });
    const desktopFocusBtn = [...h.container.querySelectorAll<HTMLButtonElement>("button")].find(
      (b) => b.textContent?.trim() === "Focus window",
    )!;
    expect(desktopFocusBtn).toBeTruthy();
    await act(async () => { desktopFocusBtn.click(); });
    await h.flush();
    expect(invoked).toEqual([{ cmd: "window_action", args: { req: { action: "focus", profileIds: ["p2"] } } }]);
  });
});
