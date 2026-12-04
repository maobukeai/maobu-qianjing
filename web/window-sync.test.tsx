import { afterEach, describe, expect, test } from "bun:test";
import { Window } from "happy-dom";
import * as React from "react";
import { act } from "react";
import type { Root } from "react-dom/client";
import { I18nProvider } from "./i18n.tsx";
import {
  hasNativeSyncEventHost,
  IDLE_SYNC_STATUS,
  normalizeSyncStatus,
  renderSafeTextTemplate,
  useWindowSyncState,
  type ManagedWindowInfo,
  type MonitorInfo,
  type SyncStatusSnapshot,
} from "./window-control-api.ts";
import {
  DEFAULT_WINDOW_SYNC_PREFS,
  persistWindowSyncPrefs,
  readWindowSyncPrefs,
  SyncEmergencyBar,
  WINDOW_SYNC_PREFS_STORAGE_KEY,
  WindowSyncPanel,
  type WindowControlBackend,
} from "./window-sync-panel.tsx";

async function createDom() {
  const dom = new Window({ url: "http://127.0.0.1/" });
  dom.localStorage.setItem("aliasmode.shell.language", "en-US");
  dom.document.documentElement.dataset.desktopMotion = "reduced";
  const htmlProto = dom.HTMLElement.prototype as unknown as Record<string, unknown>;
  if (typeof htmlProto.attachEvent !== "function") {
    htmlProto.attachEvent = () => {};
  }
  if (typeof htmlProto.detachEvent !== "function") {
    htmlProto.detachEvent = () => {};
  }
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
  setGlobal("HTMLTextAreaElement", dom.HTMLTextAreaElement);
  setGlobal("HTMLSelectElement", dom.HTMLSelectElement);
  setGlobal("Element", dom.Element);
  setGlobal("Node", dom.Node);
  setGlobal("Event", dom.Event);
  setGlobal("MouseEvent", dom.MouseEvent);
  setGlobal("PointerEvent", dom.PointerEvent ?? dom.MouseEvent);
  setGlobal("KeyboardEvent", dom.KeyboardEvent);
  setGlobal("CustomEvent", dom.CustomEvent);
  setGlobal("MutationObserver", dom.MutationObserver);
  setGlobal("IS_REACT_ACT_ENVIRONMENT", true);

  const { createRoot } = await import("react-dom/client");
  const rawContainer = dom.document.createElement("div");
  dom.document.body.appendChild(rawContainer);
  const container = rawContainer as unknown as HTMLElement;
  const root: Root = createRoot(container);

  const flush = async () => {
    await act(async () => {
      await new Promise((r) => setTimeout(r, 15));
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
  return { dom, container, root, flush, cleanup };
}

function setInputValue(dom: Window, el: HTMLInputElement, value: string) {
  el.focus();
  const setter = Object.getOwnPropertyDescriptor(dom.HTMLInputElement.prototype, "value")?.set;
  if (setter) setter.call(el, value);
  else el.value = value;
  el.dispatchEvent(new dom.Event("input", { bubbles: true }) as unknown as Event);
  el.dispatchEvent(new dom.Event("change", { bubbles: true }) as unknown as Event);
  el.dispatchEvent(new dom.KeyboardEvent("keyup", { bubbles: true }) as unknown as Event);
}

const SAMPLE_MONITORS: MonitorInfo[] = [
  {
    id: "mon_1",
    name: "Display 1",
    isPrimary: true,
    bounds: { left: 0, top: 0, right: 2560, bottom: 1440 },
    workArea: { left: 0, top: 0, right: 2560, bottom: 1400 },
    dpi: 120,
    scalePercent: 125,
  },
  {
    id: "mon_2",
    name: "Display 2",
    isPrimary: false,
    bounds: { left: 2560, top: 0, right: 4480, bottom: 1080 },
    workArea: { left: 2560, top: 0, right: 4480, bottom: 1040 },
    dpi: 96,
    scalePercent: 100,
  },
];

const SAMPLE_WINDOWS: ManagedWindowInfo[] = [
  {
    profileId: "p1",
    name: "Alpha Shop",
    displayNo: "101",
    engine: "chromium",
    pid: 1001,
    windowPid: 1001,
    hwndHex: "0x10010",
    title: "#101 Alpha Shop",
    className: "Chrome_WidgetWin_1",
    rect: { left: 0, top: 0, right: 800, bottom: 600 },
    clientRect: { left: 0, top: 0, right: 784, bottom: 560 },
    isMinimized: false,
    isMaximized: false,
    isTopmost: false,
    monitorId: "mon_1",
    dpi: 120,
    windowCount: 1,
  },
  {
    profileId: "p2",
    name: "Beta Shop",
    displayNo: "102",
    engine: "firefox",
    pid: 1002,
    windowPid: 1002,
    hwndHex: "0x10020",
    title: "#102 Beta Shop",
    className: "MozillaWindowClass",
    rect: { left: 800, top: 0, right: 1600, bottom: 600 },
    clientRect: { left: 0, top: 0, right: 784, bottom: 560 },
    isMinimized: false,
    isMaximized: false,
    isTopmost: false,
    monitorId: "mon_1",
    dpi: 120,
    windowCount: 1,
  },
];

let dispose: (() => Promise<void>) | null = null;
afterEach(async () => {
  if (dispose) {
    await dispose();
    dispose = null;
  }
});

describe("Window layout & safe synchronizer UI", () => {
  test("renderSafeTextTemplate substitutes only safe placeholders and hasNativeSyncEventHost ignores bare invoke stubs", () => {
    expect(renderSafeTextTemplate("Row {{index}} - {{name}} (#{{customNo}})", { name: "Alpha", customNo: "42" }, 3))
      .toBe("Row 3 - Alpha (#42)");
    expect(hasNativeSyncEventHost({ __TAURI_INTERNALS__: { invoke: async () => {} } })).toBe(false);
    expect(hasNativeSyncEventHost({ __MAOBU_BACKDROP__: "mica", __TAURI_INTERNALS__: { invoke: async () => {} } })).toBe(true);
    expect(hasNativeSyncEventHost({ __TAURI_INTERNALS__: { invoke: async () => {}, transformCallback: () => 1 } })).toBe(true);
    expect(normalizeSyncStatus(null)).toEqual(IDLE_SYNC_STATUS);
  });

  test("degrades gracefully in non-desktop browser environments without throwing", async () => {
    const h = await createDom();
    dispose = h.cleanup;
    const unavailableBackend: WindowControlBackend = {
      isAvailable: () => false,
      listMonitors: async () => { throw new Error("should not call"); },
      listManagedWindows: async () => { throw new Error("should not call"); },
      arrangeWindows: async () => ({ arranged: [], skipped: [] }),
      runWindowAction: async () => ({ affected: [], missing: [] }),
      fetchSyncStatus: async () => IDLE_SYNC_STATUS,
      startWindowSync: async () => IDLE_SYNC_STATUS,
      stopWindowSync: async () => IDLE_SYNC_STATUS,
      pauseWindowSync: async () => IDLE_SYNC_STATUS,
      updateSyncSlaves: async () => IDLE_SYNC_STATUS,
      injectSyncTexts: async () => ({ queuedProfiles: [], skippedProfiles: [] }),
    };

    await act(async () => {
      h.root.render(
        <I18nProvider>
          <WindowSyncPanel
            open
            onClose={() => {}}
            profiles={[]}
            syncState={IDLE_SYNC_STATUS}
            onSyncStateChange={() => {}}
            backend={unavailableBackend}
          />
        </I18nProvider>,
      );
    });
    await h.flush();

    expect(h.container.querySelector("[data-window-sync-unavailable]")).toBeTruthy();
    expect(h.container.textContent).toContain("Desktop app required");
    const smartGridBtn = [...h.container.querySelectorAll<HTMLButtonElement>("button")].find(
      (b) => b.textContent?.includes("Smart grid"),
    )!;
    expect(smartGridBtn.disabled).toBe(true);
  });

  test("SyncEmergencyBar hides when inactive and exposes Pause + Ctrl+Shift+F12 emergency stop when active", async () => {
    const h = await createDom();
    dispose = h.cleanup;
    const events: string[] = [];

    const activeState: SyncStatusSnapshot = {
      ...IDLE_SYNC_STATUS,
      supported: true,
      active: true,
      masterProfileId: "p1",
      slaveProfileIds: ["p2", "p3"],
      emergencyHotkey: "Ctrl+Shift+F12",
    };

    let pushEvent!: (next: SyncStatusSnapshot) => void;
    function Harness() {
      const { syncState } = useWindowSyncState(true, async (listener) => {
        pushEvent = listener;
        return () => {};
      });
      return (
        <SyncEmergencyBar
          state={syncState}
          profiles={[{ id: "p1", name: "Alpha Shop" }]}
          onOpenPanel={() => events.push("open")}
          onPauseToggle={(paused) => events.push(`pause:${paused}`)}
          onEmergencyStop={() => events.push("stop")}
        />
      );
    }

    await act(async () => {
      h.root.render(<I18nProvider><Harness /></I18nProvider>);
    });
    await h.flush();
    expect(h.container.querySelector("[data-sync-emergency-bar]")).toBeNull();

    await act(async () => { pushEvent(activeState); });
    const bar = h.container.querySelector<HTMLElement>("[data-sync-emergency-bar]")!;
    expect(bar).toBeTruthy();
    expect(bar.textContent).toContain("Alpha Shop → 2 slaves");
    expect(bar.textContent).toContain("Ctrl+Shift+F12");

    await act(async () => {
      [...bar.querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent?.trim() === "Pause")!.click();
      bar.querySelector<HTMLButtonElement>(".sync-emergency-stop-btn")!.click();
    });
    expect(events).toEqual(["pause:true", "stop"]);
  });

  test("arranges windows, starts/stops sync with jitter, and dispatches differentiated text injection", async () => {
    const h = await createDom();
    dispose = h.cleanup;
    const calls: Array<{ name: string; arg?: unknown }> = [];
    let currentStatus: SyncStatusSnapshot = { ...IDLE_SYNC_STATUS, supported: true };

    const mockBackend: WindowControlBackend = {
      isAvailable: () => true,
      listMonitors: async () => SAMPLE_MONITORS,
      listManagedWindows: async () => SAMPLE_WINDOWS,
      arrangeWindows: async (req) => {
        calls.push({ name: "arrange", arg: req });
        return { arranged: [{}, {}], skipped: [] };
      },
      runWindowAction: async (req) => {
        calls.push({ name: "action", arg: req });
        return { affected: req.profileIds, missing: [] };
      },
      fetchSyncStatus: async () => currentStatus,
      startWindowSync: async (config) => {
        calls.push({ name: "sync_start", arg: config });
        currentStatus = {
          ...currentStatus,
          active: true,
          masterProfileId: config.masterProfileId,
          slaveProfileIds: config.slaveProfileIds,
        };
        return currentStatus;
      },
      stopWindowSync: async () => {
        calls.push({ name: "sync_stop" });
        currentStatus = { ...currentStatus, active: false, masterProfileId: null, slaveProfileIds: [] };
        return currentStatus;
      },
      pauseWindowSync: async (paused) => {
        calls.push({ name: "sync_pause", arg: paused });
        currentStatus = { ...currentStatus, paused, pausedByUser: paused };
        return currentStatus;
      },
      updateSyncSlaves: async (ids) => {
        calls.push({ name: "sync_update_slaves", arg: ids });
        currentStatus = { ...currentStatus, slaveProfileIds: ids };
        return currentStatus;
      },
      injectSyncTexts: async (req) => {
        calls.push({ name: "inject", arg: req });
        return { queuedProfiles: req.targetProfileIds ?? [], skippedProfiles: [] };
      },
    };

    function StatefulHarness() {
      const [status, setStatus] = React.useState<SyncStatusSnapshot>(currentStatus);
      return (
        <WindowSyncPanel
          open
          onClose={() => {}}
          profiles={[
            { id: "p1", name: "Alpha Shop", running: true, customNo: "101" },
            { id: "p2", name: "Beta Shop", running: true, customNo: "102" },
          ]}
          syncState={status}
          onSyncStateChange={setStatus}
          backend={mockBackend}
        />
      );
    }

    await act(async () => {
      h.root.render(<I18nProvider><StatefulHarness /></I18nProvider>);
    });
    await h.flush();

    expect(h.container.textContent).toContain("Display 1");
    expect(h.container.textContent).toContain("2 managed browser windows");

    // Trigger Smart grid
    const gridBtn = [...h.container.querySelectorAll<HTMLButtonElement>("button")].find(
      (b) => b.textContent?.includes("Smart grid"),
    )!;
    await act(async () => { gridBtn.click(); });
    await h.flush();
    expect(calls.some((c) => c.name === "arrange" && (c.arg as { mode: string }).mode === "grid")).toBe(true);

    // Select slave window (Beta Shop) and start sync
    const slaveCheckbox = h.container.querySelector<HTMLInputElement>(".wsync-slave-item input[type='checkbox']")!;
    await act(async () => { slaveCheckbox.click(); });

    const startSyncBtn = [...h.container.querySelectorAll<HTMLButtonElement>("button")].find(
      (b) => b.textContent?.includes("Start sync"),
    )!;
    await act(async () => { startSyncBtn.click(); });
    await h.flush();
    expect(calls.some((c) => c.name === "sync_start")).toBe(true);
    const startArg = calls.find((c) => c.name === "sync_start")!.arg as Record<string, unknown>;
    expect(startArg.masterProfileId).toBe("p1");
    expect(startArg.slaveProfileIds).toEqual(["p2"]);
    expect(startArg.jitterMinMs).toBe(15);
    expect(startArg.jitterMaxMs).toBe(85);

    // Switch text injection to Safe template mode & inject
    const templateTab = [...h.container.querySelectorAll<HTMLButtonElement>(".wsync-mode-tabs button")].find(
      (b) => b.textContent?.trim() === "Safe template",
    )!;
    await act(async () => { templateTab.click(); });
    expect(h.container.querySelector(".wsync-preview-list")?.textContent).toContain("Account-1 (Alpha Shop)");

    const injectBtn = [...h.container.querySelectorAll<HTMLButtonElement>("button")].find(
      (b) => b.textContent?.includes("Inject text to 2 windows"),
    )!;
    await act(async () => { injectBtn.click(); });
    await h.flush();
    expect(calls.some((c) => c.name === "inject" && (c.arg as { mode: string }).mode === "template")).toBe(true);

    // Emergency stop
    const stopBtn = [...h.container.querySelectorAll<HTMLButtonElement>("button")].find(
      (b) => b.textContent?.includes("Emergency stop"),
    )!;
    await act(async () => { stopBtn.click(); });
    await h.flush();
    expect(calls.some((c) => c.name === "sync_stop")).toBe(true);
  });

  test("persists layout/sync prefs, renders monitor DPI badges, quick presets, and running slave helpers", async () => {
    const h = await createDom();
    dispose = h.cleanup;
    const arrangeCalls: unknown[] = [];

    persistWindowSyncPrefs({
      ...DEFAULT_WINDOW_SYNC_PREFS,
      customCols: "3",
      customRows: "2",
      gapPx: "12",
      syncMouseMove: true,
      jitterMinMs: "25",
    });
    expect(readWindowSyncPrefs()).toMatchObject({
      customCols: "3",
      customRows: "2",
      gapPx: "12",
      syncMouseMove: true,
      jitterMinMs: "25",
    });

    const mockBackend: WindowControlBackend = {
      isAvailable: () => true,
      listMonitors: async () => SAMPLE_MONITORS,
      listManagedWindows: async () => SAMPLE_WINDOWS,
      arrangeWindows: async (req) => {
        arrangeCalls.push(req);
        return { arranged: [{}, {}], skipped: [] };
      },
      runWindowAction: async (req) => ({ affected: req.profileIds, missing: [] }),
      fetchSyncStatus: async () => ({ ...IDLE_SYNC_STATUS, supported: true }),
      startWindowSync: async () => ({ ...IDLE_SYNC_STATUS, supported: true, active: true }),
      stopWindowSync: async () => ({ ...IDLE_SYNC_STATUS, supported: true }),
      pauseWindowSync: async () => ({ ...IDLE_SYNC_STATUS, supported: true }),
      updateSyncSlaves: async () => ({ ...IDLE_SYNC_STATUS, supported: true }),
      injectSyncTexts: async () => ({ queuedProfiles: [], skippedProfiles: [] }),
    };

    await act(async () => {
      h.root.render(
        <I18nProvider>
          <WindowSyncPanel
            open
            onClose={() => {}}
            profiles={[
              { id: "p1", name: "Alpha Shop", running: true, customNo: "101" },
              { id: "p2", name: "Beta Shop", running: true, customNo: "102" },
            ]}
            syncState={{ ...IDLE_SYNC_STATUS, supported: true }}
            onSyncStateChange={() => {}}
            backend={mockBackend}
          />
        </I18nProvider>,
      );
    });
    await h.flush();

    // Monitor DPI badges
    const badges = [...h.container.querySelectorAll<HTMLButtonElement>(".wsync-monitor-badge")];
    expect(badges).toHaveLength(2);
    expect(badges[0]!.textContent).toContain("Primary · 125%");
    expect(badges[1]!.textContent).toContain("100% DPI");

    // Click second monitor badge to switch monitor target
    await act(async () => { badges[1]!.click(); });
    await h.flush();

    // Click 4×3 Grid quick preset
    const preset4x3 = [...h.container.querySelectorAll<HTMLButtonElement>(".wsync-quick-chip")].find(
      (b) => b.textContent?.trim() === "4×3 Grid",
    )!;
    expect(preset4x3).toBeTruthy();
    await act(async () => { preset4x3.click(); });
    await h.flush();

    expect(arrangeCalls[0]).toMatchObject({
      mode: "custom_grid",
      monitor: "mon_2",
      cols: 4,
      rows: 3,
      gapPx: 12,
    });
    const stored = JSON.parse(h.dom.localStorage.getItem(WINDOW_SYNC_PREFS_STORAGE_KEY) ?? "{}") as Record<string, unknown>;
    expect(stored.monitorTarget).toBe("mon_2");
    expect(stored.customCols).toBe("4");
    expect(stored.customRows).toBe("3");

    // Select all running slaves / Clear slaves quick buttons
    const selectAllSlaves = [...h.container.querySelectorAll<HTMLButtonElement>("button")].find(
      (b) => b.textContent?.trim() === "Select all running slaves",
    )!;
    const clearSlaves = [...h.container.querySelectorAll<HTMLButtonElement>("button")].find(
      (b) => b.textContent?.trim() === "Clear slaves",
    )!;
    expect(selectAllSlaves).toBeTruthy();
    expect(clearSlaves).toBeTruthy();
    await act(async () => { selectAllSlaves.click(); });
    expect(h.container.textContent).toContain("Slave windows (1 selected)");
    await act(async () => { clearSlaves.click(); });
    expect(h.container.textContent).toContain("Slave windows (0 selected)");
  });

  test("renders interactive monitor tile blueprint with real aspect ratio, pixel math, master/slave/empty slots, and live form updates", async () => {
    const h = await createDom();
    dispose = h.cleanup;

    const mockBackend: WindowControlBackend = {
      isAvailable: () => true,
      listMonitors: async () => SAMPLE_MONITORS,
      listManagedWindows: async () => SAMPLE_WINDOWS,
      arrangeWindows: async () => ({ arranged: [], skipped: [] }),
      runWindowAction: async () => ({ affected: [], missing: [] }),
      fetchSyncStatus: async () => ({ ...IDLE_SYNC_STATUS, supported: true }),
      startWindowSync: async () => ({ ...IDLE_SYNC_STATUS, supported: true, active: true }),
      stopWindowSync: async () => ({ ...IDLE_SYNC_STATUS, supported: true }),
      pauseWindowSync: async () => ({ ...IDLE_SYNC_STATUS, supported: true }),
      updateSyncSlaves: async () => ({ ...IDLE_SYNC_STATUS, supported: true }),
      injectSyncTexts: async () => ({ queuedProfiles: [], skippedProfiles: [] }),
    };

    await act(async () => {
      h.root.render(
        <I18nProvider>
          <WindowSyncPanel
            open
            onClose={() => {}}
            profiles={[
              { id: "p1", name: "Alpha Shop", running: true, customNo: "101" },
              { id: "p2", name: "Beta Shop", running: true, customNo: "102" },
            ]}
            syncState={{ ...IDLE_SYNC_STATUS, supported: true }}
            onSyncStateChange={() => {}}
            backend={mockBackend}
          />
        </I18nProvider>,
      );
    });
    await h.flush();

    const bp = h.container.querySelector<HTMLElement>("[data-tile-blueprint]")!;
    expect(bp).toBeTruthy();
    // Primary monitor workArea is 2560x1400 @ 125%; default 2x2, gap 8, pad 8 -> 1268 x 688 px
    expect(bp.dataset.monitorWidth).toBe("2560");
    expect(bp.dataset.monitorHeight).toBe("1400");
    expect(bp.dataset.monitorScale).toBe("125");
    expect(bp.dataset.tileWidth).toBe("1268");
    expect(bp.dataset.tileHeight).toBe("688");
    expect(bp.querySelector("[data-blueprint-monitor-spec]")?.textContent).toContain("2560×1400 · 125%");
    expect(bp.querySelector("[data-blueprint-tile-size]")?.textContent).toContain("1268 × 688 px");

    const screen = bp.querySelector<HTMLElement>(".wsync-bp-screen")!;
    expect(screen.style.aspectRatio).toBe("2560 / 1400");

    // 4 slots total: 1 master, 1 slave, 2 empty
    const cells = [...bp.querySelectorAll<HTMLElement>("[data-blueprint-cell]")];
    expect(cells).toHaveLength(4);
    expect(cells[0]!.dataset.cellRole).toBe("master");
    expect(cells[0]!.textContent).toContain("★ Master");
    expect(cells[0]!.textContent).toContain("Alpha Shop");
    expect(cells[1]!.dataset.cellRole).toBe("slave");
    expect(cells[1]!.textContent).toContain("#1");
    expect(cells[1]!.textContent).toContain("Beta Shop");
    expect(cells[2]!.dataset.cellRole).toBe("empty");
    expect(cells[2]!.textContent).toContain("Empty");
    expect(cells[3]!.dataset.cellRole).toBe("empty");

    // Switch monitor to Display 2 (1920x1040 @ 100%)
    const monitorBadges = [...h.container.querySelectorAll<HTMLButtonElement>(".wsync-monitor-badge")];
    await act(async () => { monitorBadges[1]!.click(); });
    await h.flush();
    expect(bp.dataset.monitorWidth).toBe("1920");
    expect(bp.dataset.monitorHeight).toBe("1040");
    expect(bp.querySelector("[data-blueprint-monitor-spec]")?.textContent).toContain("1920×1040 · 100%");
    expect(screen.style.aspectRatio).toBe("1920 / 1040");
    // 1920 - 16 - 8 = 1896 -> 948; 1040 - 16 - 8 = 1016 -> 508
    expect(bp.dataset.tileWidth).toBe("948");
    expect(bp.dataset.tileHeight).toBe("508");

    // Modify gapPx & paddingPx via form inputs (with focus + input/change/keyup)
    const gapInput = [...h.container.querySelectorAll<HTMLLabelElement>("label.fld")]
      .find((l) => l.textContent?.includes("Gap (px)"))!
      .querySelector<HTMLInputElement>("input")!;
    const padInput = [...h.container.querySelectorAll<HTMLLabelElement>("label.fld")]
      .find((l) => l.textContent?.includes("Padding (px)"))!
      .querySelector<HTMLInputElement>("input")!;

    await act(async () => {
      setInputValue(h.dom, gapInput, "20");
      setInputValue(h.dom, padInput, "10");
    });
    await h.flush();
    // 1920 - 20 - 20 = 1880 -> 940; 1040 - 20 - 20 = 1000 -> 500
    expect(bp.dataset.tileWidth).toBe("940");
    expect(bp.dataset.tileHeight).toBe("500");
    expect(bp.querySelector("[data-blueprint-tile-size]")?.textContent).toContain("940 × 500 px");
  });

  test("visual grid preset pills update blueprint, highlight active match, persist prefs, and handle fallback monitor & overflow", async () => {
    const h = await createDom();
    dispose = h.cleanup;

    const fourProfiles = [
      { id: "p1", name: "Alpha Shop", running: true, customNo: "101" },
      { id: "p2", name: "Beta Shop", running: true, customNo: "102" },
      { id: "p3", name: "Gamma Extra Long Storefront", running: true, customNo: "103" },
      { id: "p4", name: "Delta Shop", running: true, customNo: "104" },
    ];

    const emptyMonitorBackend: WindowControlBackend = {
      isAvailable: () => true,
      listMonitors: async () => [],
      listManagedWindows: async () => [],
      arrangeWindows: async () => ({ arranged: [], skipped: [] }),
      runWindowAction: async () => ({ affected: [], missing: [] }),
      fetchSyncStatus: async () => ({ ...IDLE_SYNC_STATUS, supported: true }),
      startWindowSync: async () => ({ ...IDLE_SYNC_STATUS, supported: true, active: true }),
      stopWindowSync: async () => ({ ...IDLE_SYNC_STATUS, supported: true }),
      pauseWindowSync: async () => ({ ...IDLE_SYNC_STATUS, supported: true }),
      updateSyncSlaves: async () => ({ ...IDLE_SYNC_STATUS, supported: true }),
      injectSyncTexts: async () => ({ queuedProfiles: [], skippedProfiles: [] }),
    };

    await act(async () => {
      h.root.render(
        <I18nProvider>
          <WindowSyncPanel
            open
            onClose={() => {}}
            profiles={fourProfiles}
            syncState={{ ...IDLE_SYNC_STATUS, supported: true }}
            onSyncStateChange={() => {}}
            backend={emptyMonitorBackend}
          />
        </I18nProvider>,
      );
    });
    await h.flush();

    const bp = h.container.querySelector<HTMLElement>("[data-tile-blueprint]")!;
    // Falls back to 1920x1080 @ 100% when monitors list is empty
    expect(bp.dataset.monitorWidth).toBe("1920");
    expect(bp.dataset.monitorHeight).toBe("1080");
    expect(bp.querySelector("[data-blueprint-monitor-spec]")?.textContent).toContain("1920×1080 · 100%");

    const presetButtons = [...bp.querySelectorAll<HTMLButtonElement>("[data-grid-preset]")];
    expect(presetButtons.map((b) => b.textContent?.trim())).toEqual([
      "2×1 Split",
      "2×2 Quad",
      "3×2 Matrix",
      "4×2 Wide",
      "3×3 Wall",
    ]);

    // Default 2x2 hits "2×2 Quad"
    const quadBtn = presetButtons.find((b) => b.dataset.gridPreset === "2x2")!;
    expect(quadBtn.getAttribute("aria-pressed")).toBe("true");
    expect(quadBtn.classList.contains("is-active")).toBe(true);

    // Click "3×2 Matrix" -> 6 cells, persists customCols=3 customRows=2
    const matrixBtn = presetButtons.find((b) => b.dataset.gridPreset === "3x2")!;
    await act(async () => { matrixBtn.click(); });
    await h.flush();

    expect(matrixBtn.getAttribute("aria-pressed")).toBe("true");
    expect(quadBtn.getAttribute("aria-pressed")).toBe("false");
    expect(bp.querySelectorAll("[data-blueprint-cell]")).toHaveLength(6);
    expect(bp.dataset.cols).toBe("3");
    expect(bp.dataset.rows).toBe("2");
    expect(bp.textContent).toContain("4/6 slots");

    let stored = JSON.parse(h.dom.localStorage.getItem(WINDOW_SYNC_PREFS_STORAGE_KEY) ?? "{}") as Record<string, unknown>;
    expect(stored.customCols).toBe("3");
    expect(stored.customRows).toBe("2");

    // Click "2×1 Split" -> 2 slots for 4 running windows -> shows "+2 overflow"
    const splitBtn = presetButtons.find((b) => b.dataset.gridPreset === "2x1")!;
    await act(async () => { splitBtn.click(); });
    await h.flush();

    expect(splitBtn.getAttribute("aria-pressed")).toBe("true");
    expect(bp.querySelectorAll("[data-blueprint-cell]")).toHaveLength(2);
    expect(bp.textContent).toContain("2/2 slots");
    expect(bp.textContent).toContain("+2 overflow");

    // Click "4×2 Wide" & "3×3 Wall"
    const wideBtn = presetButtons.find((b) => b.dataset.gridPreset === "4x2")!;
    await act(async () => { wideBtn.click(); });
    await h.flush();
    expect(bp.querySelectorAll("[data-blueprint-cell]")).toHaveLength(8);
    expect(wideBtn.getAttribute("aria-pressed")).toBe("true");

    const wallBtn = presetButtons.find((b) => b.dataset.gridPreset === "3x3")!;
    await act(async () => { wallBtn.click(); });
    await h.flush();
    expect(bp.querySelectorAll("[data-blueprint-cell]")).toHaveLength(9);
    expect(wallBtn.getAttribute("aria-pressed")).toBe("true");

    stored = JSON.parse(h.dom.localStorage.getItem(WINDOW_SYNC_PREFS_STORAGE_KEY) ?? "{}") as Record<string, unknown>;
    expect(stored.customCols).toBe("3");
    expect(stored.customRows).toBe("3");
  });

  test("renders sync status breathing pill, master/slave role tags, and differentiated text preview card", async () => {
    const h = await createDom();
    dispose = h.cleanup;

    const liveStatus: SyncStatusSnapshot = {
      ...IDLE_SYNC_STATUS,
      supported: true,
      active: true,
      masterProfileId: "p1",
      slaveProfileIds: ["p2"],
      forwardedEvents: 14,
    };

    const mockBackend: WindowControlBackend = {
      isAvailable: () => true,
      listMonitors: async () => SAMPLE_MONITORS,
      listManagedWindows: async () => SAMPLE_WINDOWS,
      arrangeWindows: async () => ({ arranged: [], skipped: [] }),
      runWindowAction: async () => ({ affected: [], missing: [] }),
      fetchSyncStatus: async () => liveStatus,
      startWindowSync: async () => liveStatus,
      stopWindowSync: async () => ({ ...IDLE_SYNC_STATUS, supported: true }),
      pauseWindowSync: async (paused) => ({ ...liveStatus, paused, pausedByUser: paused }),
      updateSyncSlaves: async () => liveStatus,
      injectSyncTexts: async () => ({ queuedProfiles: [], skippedProfiles: [] }),
    };

    function LiveHarness() {
      const [status, setStatus] = React.useState<SyncStatusSnapshot>(liveStatus);
      return (
        <WindowSyncPanel
          open
          onClose={() => {}}
          profiles={[
            { id: "p1", name: "Alpha Shop", running: true, customNo: "101" },
            { id: "p2", name: "Beta Shop", running: true, customNo: "102" },
          ]}
          syncState={status}
          onSyncStateChange={setStatus}
          backend={mockBackend}
        />
      );
    }

    await act(async () => {
      h.root.render(<I18nProvider><LiveHarness /></I18nProvider>);
    });
    await h.flush();

    const statusPill = h.container.querySelector<HTMLElement>("[data-sync-status-pill]")!;
    expect(statusPill).toBeTruthy();
    expect(statusPill.classList.contains("is-live")).toBe(true);
    expect(statusPill.querySelector(".sync-status-dot.is-live")).toBeTruthy();
    expect(statusPill.textContent).toContain("Active · 14 events forwarded");

    // Selected slave row & blueprint synced slave cell
    const slaveRow = h.container.querySelector<HTMLElement>(".wsync-slave-item")!;
    expect(slaveRow.classList.contains("is-selected")).toBe(true);
    expect(slaveRow.querySelector(".wsync-role-tag.is-slave.is-active")?.textContent).toBe("#1");
    expect(h.container.querySelector("[data-blueprint-cell='1']")?.classList.contains("is-synced")).toBe(true);

    // Switch to template tab and verify preview card
    const templateTab = [...h.container.querySelectorAll<HTMLButtonElement>(".wsync-mode-tabs button")].find(
      (b) => b.textContent?.trim() === "Safe template",
    )!;
    await act(async () => { templateTab.click(); });
    const previewCard = h.container.querySelector<HTMLElement>(".wsync-preview-card")!;
    expect(previewCard).toBeTruthy();
    expect(previewCard.textContent).toContain("Preview (2 windows)");
    expect(previewCard.querySelector(".wsync-preview-list")?.textContent).toContain("Account-2 (Beta Shop)");
  });
});
