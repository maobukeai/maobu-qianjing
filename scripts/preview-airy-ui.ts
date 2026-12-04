/**
 * Isolated UI acceptance fixture, never an application entry point.
 * Uses the production React bundle and real SQLite/UI handlers. Browser lifecycle,
 * proxy checks, location lookups and external extension downloads are simulated
 * here only: this tool never constructs a real Launcher or downloads an engine.
 *
 * bun --no-env-file scripts/preview-airy-ui.ts
 * bun --no-env-file scripts/preview-airy-ui.ts --rows 65
 * bun --no-env-file scripts/preview-airy-ui.ts --frameless
 * bun --no-env-file scripts/preview-airy-ui.ts --frameless --fingerprint-evidence
 * bun --no-env-file scripts/preview-airy-ui.ts --signed-update
 * bun --no-env-file scripts/preview-airy-ui.ts --frameless --runtime-download-progress
 * bun --no-env-file scripts/preview-airy-ui.ts --mcp-connection
 * bun --no-env-file scripts/preview-airy-ui.ts --sync-snapshots
 * bun --no-env-file scripts/preview-airy-ui.ts --smoke
 */
import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { runInNewContext } from "node:vm";
import { AppConfigStore } from "../src/app-config.ts";
import { AppSettingsStore } from "../src/app-settings.ts";
import { getIntegrationInfo } from "../agent/integration-info.ts";
import { buildNewProfile } from "../src/create.ts";
import { createSyncSnapshot, writeSyncSnapshot } from "../src/encrypted-sync.ts";
import type { Launcher } from "../src/launcher.ts";
import { ensureStateDirectories, statePaths } from "../src/paths.ts";
import { ProxyVaultStore } from "../src/proxy-vault/proxy-vault-store.ts";
import { ProfileStore } from "../src/store.ts";
import { ScriptLibrary } from "../src/scripts.ts";
import type { Profile, ProxySpec } from "../src/types.ts";
import { handleUiRequest, type UiRuntimeOptions } from "../src/ui.ts";
import { isStandaloneRequestAuthorized, serveDashboard, STANDALONE_SESSION_HEADER } from "../src/web.ts";
import { rejectUntrustedLocalRequest } from "../src/server.ts";
import { WorkspaceManagement } from "../src/workspace-management.ts";
import { LocalAssistantService } from "../src/local-assistant.ts";
import { AppLockService } from "../src/app-lock.ts";
import { UiEventBus } from "../src/ui/events-bus.ts";
import { MetricsService } from "../src/metrics/metrics-service.ts";
import { ProcessTreeMetricsCollector, type ProcessMetricsBackend } from "../src/metrics/process-metrics.ts";
import { MemoryWatermarkGuard } from "../src/metrics/memory-watermark-guard.ts";

const projectRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const packageVersion = JSON.parse(readFileSync(join(projectRoot, "package.json"), "utf8")).version as string;
function nextQaVersion(current: string): string {
  const match = /^(\d+\.\d+\.)(\d+)/.exec(current);
  return match ? `${match[1]}${Number(match[2]) + 1}-ui-qa` : `${current}-ui-qa`;
}
const FRAMELESS_QA_PATH = "/__qa/desktop-bridge.js";
const FRAMELESS_QA_TAG = `<script data-qa-frameless-bridge src="${FRAMELESS_QA_PATH}"></script>`;
// This fixture-only bridge follows the installed Tauri SDK's core/window/event
// IPC protocol. It only changes in-page state; it cannot control an OS window.
const FRAMELESS_QA_SCRIPT = String.raw`
(() => {
  "use strict";
  const root = document.documentElement;
  const callbacks = new Map(), listeners = new Map();
  let nextCallback = 1, nextEvent = 1, actionCount = 0;
  let maximized = false, focused = true, alwaysOnTop = false, closeToTray = false;
  let closeSession = null, closeIntent = null, nextCloseRequest = 1;
  const scriptCapability = __UI_QA_SCRIPT_CAPABILITY__;
  const signedFixture = __UI_QA_SIGNED_UPDATE__;
  let updateChecks = 0;
  const qaMonitor = {
    id: "mon-primary",
    name: "DISPLAY1 (1920x1080 · Primary)",
    isPrimary: true,
    bounds: { left: 0, top: 0, right: 1920, bottom: 1080 },
    workArea: { left: 0, top: 0, right: 1920, bottom: 1040 },
    dpi: 96,
    scalePercent: 100,
  };
  const qaWindowState = new Map();
  let syncState = {
    supported: true,
    active: false,
    paused: false,
    pausedByUser: false,
    pausedByFocus: false,
    masterProfileId: null,
    slaveProfileIds: [],
    droppedSlaveProfileIds: [],
    syncMouseClick: true,
    syncMouseMove: false,
    syncScroll: true,
    syncKeyboard: true,
    jitterMinMs: 15,
    jitterMaxMs: 85,
    clickPosJitterPx: 2,
    emergencyHotkey: "Ctrl+Shift+F12",
    activeInjectionJobs: 0,
    forwardedEvents: 0,
    lastStopReason: null,
    updatedAtMs: 0,
  };
  function syncSnapshot() {
    return { ...syncState, slaveProfileIds: [...syncState.slaveProfileIds], droppedSlaveProfileIds: [...syncState.droppedSlaveProfileIds], updatedAtMs: Date.now() };
  }
  function defaultRect(index) {
    const col = index % 2, row = Math.floor(index / 2) % 2;
    const left = 40 + col * 920, top = 40 + row * 480;
    return { left, top, right: left + 880, bottom: top + 450 };
  }
  async function readQaWindows() {
    if (typeof fetch !== "function") return [];
    const res = await fetch("/ui/api/windows/registered-launches", { credentials: "same-origin", cache: "no-store", headers: { Accept: "application/json" } });
    if (!res.ok) return [];
    const body = await res.json().catch(() => null);
    const launches = Array.isArray(body && body.launches) ? body.launches : [];
    return launches.map((launch, index) => {
      let saved = qaWindowState.get(launch.profileId);
      if (!saved) {
        saved = {
          hwndHex: "0x" + (0x10000 + index * 16).toString(16),
          rect: defaultRect(index),
          isMinimized: false,
          isMaximized: false,
          isTopmost: false,
        };
        qaWindowState.set(launch.profileId, saved);
      }
      return {
        profileId: launch.profileId,
        name: launch.name,
        displayNo: launch.displayNo || String(index + 1),
        engine: launch.engine || "chromium",
        pid: launch.pid,
        windowPid: launch.pid,
        hwndHex: saved.hwndHex,
        title: launch.windowLabel || launch.name,
        className: launch.engine === "firefox" ? "MozillaWindowClass" : "Chrome_WidgetWin_1",
        rect: saved.rect,
        clientRect: saved.rect,
        isMinimized: saved.isMinimized,
        isMaximized: saved.isMaximized,
        isTopmost: saved.isTopmost,
        monitorId: qaMonitor.id,
        dpi: qaMonitor.dpi,
        windowCount: 1,
      };
    });
  }
  function signedStatus() {
    if (!signedFixture) return { configured: false, status: "disabled", currentVersion: "", endpoint: null, update: null, message: "Signed updates are disabled in the isolated UI fixture." };
    const currentVersion = __UI_QA_APP_VERSION__, version = __UI_QA_NEXT_VERSION__;
    return { configured: true, status: updateChecks ? "available" : "idle", currentVersion, endpoint: "https://updates.example.invalid/latest.json",
      message: updateChecks ? "【模拟更新】发现可用版本。" : "【模拟更新】可信通道已就绪。",
      update: updateChecks ? { version, currentVersion, notes: "【模拟更新】仅用于验收启动提醒和更新设置；未联网、下载或安装。", publishedAt: null } : null };
  }
  window.__MAOBU_FRAMELESS__ = true;
  window.isTauri = true;
  root.setAttribute("data-qa-window-controls", "simulated");
  function state() {
    root.setAttribute("data-qa-window-maximized", String(maximized));
    root.setAttribute("data-qa-window-focused", String(focused));
  }
  function action(name) {
    root.setAttribute("data-qa-window-action", name);
    root.setAttribute("data-qa-window-action-count", String(++actionCount));
    state();
  }
  function reject(message, command) {
    root.setAttribute("data-qa-window-rejected", String(command));
    throw new Error("Frameless QA mock: " + message);
  }
  function unregisterCallback(id) { callbacks.delete(id); }
  function transformCallback(callback, once = false) {
    if (typeof callback !== "function") throw new TypeError("Frameless QA callback must be a function");
    const id = nextCallback++;
    callbacks.set(id, { callback, once });
    return id;
  }
  function runCallback(id, data) {
    const entry = callbacks.get(id);
    if (!entry) return;
    if (entry.once) unregisterCallback(id);
    entry.callback(data);
  }
  function emit(event, payload) {
    for (const [id, listener] of Array.from(listeners)) {
      if (listener.event === event) runCallback(listener.handler, { event, id, payload });
    }
  }
  function removeListener(event, eventId) {
    const listener = listeners.get(eventId);
    if (!listener || listener.event !== event) return;
    listeners.delete(eventId);
    unregisterCallback(listener.handler);
  }
  async function invoke(command, args = {}) {
    if (command === "open_external_resource") { root.setAttribute("data-qa-external-resource", String(args.url)); return; }
    if (command === "agent_runtime_ready") return;
    if (command === "set_window_theme") {
      if (!["light", "dark", "system"].includes(String(args.theme))) reject("invalid window theme", command);
      root.setAttribute("data-qa-window-theme", String(args.theme));
      return;
    }
    if (command === "get_desktop_window_prefs") {
      return { alwaysOnTop, closeToTray, maximized, trayAvailable: true };
    }
    if (command === "set_window_always_on_top") {
      alwaysOnTop = Boolean(args.alwaysOnTop);
      root.setAttribute("data-qa-window-always-on-top", String(alwaysOnTop));
      return { alwaysOnTop, closeToTray, maximized, trayAvailable: true };
    }
    if (command === "set_close_to_tray") {
      closeToTray = Boolean(args.closeToTray);
      root.setAttribute("data-qa-window-close-to-tray", String(closeToTray));
      return { alwaysOnTop, closeToTray, maximized, trayAvailable: true };
    }
    if (command === "system_diagnostic_probe") {
      return {
        platform: "win32",
        arch: "x64",
        osName: "Windows 11",
        osVersion: "10.0.22631",
        osBuild: 22631,
        webview2Version: "130.0.2849.68",
        webview2Channel: "Stable",
        webview2Available: true,
        logicalCpus: 8,
        backdropKind: "mica",
        monitorCount: 1,
      };
    }
    if (command === "window_list_monitors") return [qaMonitor];
    if (command === "window_list_managed") return await readQaWindows();
    if (command === "window_arrange") {
      const req = args.req && typeof args.req === "object" ? args.req : {};
      const wins = await readQaWindows();
      const targetIds = Array.isArray(req.profileIds) && req.profileIds.length ? new Set(req.profileIds) : null;
      const picked = targetIds ? wins.filter((w) => targetIds.has(w.profileId)) : wins;
      const gap = typeof req.gapPx === "number" ? req.gapPx : 8;
      const pad = typeof req.paddingPx === "number" ? req.paddingPx : 8;
      const cols = req.mode === "custom_grid" && typeof req.cols === "number" && req.cols > 0 ? req.cols : Math.max(1, Math.ceil(Math.sqrt(picked.length || 1)));
      const rowsCount = req.mode === "custom_grid" && typeof req.rows === "number" && req.rows > 0 ? req.rows : Math.max(1, Math.ceil((picked.length || 1) / cols));
      const areaW = qaMonitor.workArea.right - qaMonitor.workArea.left - pad * 2;
      const areaH = qaMonitor.workArea.bottom - qaMonitor.workArea.top - pad * 2;
      const arranged = picked.map((w, idx) => {
        const entry = qaWindowState.get(w.profileId);
        let rect;
        if (req.mode === "cascade") {
          const offset = (typeof req.cascadeOffsetPx === "number" ? req.cascadeOffsetPx : 36) * idx;
          rect = { left: pad + offset, top: pad + offset, right: Math.min(1920 - pad, pad + offset + 960), bottom: Math.min(1040 - pad, pad + offset + 640) };
        } else if (req.mode === "gather" && req.gatherAction === "minimize") {
          if (entry) entry.isMinimized = true;
          rect = w.rect;
        } else {
          if (entry && req.restoreMinimized !== false) entry.isMinimized = false;
          const col = idx % cols, row = Math.floor(idx / cols) % rowsCount;
          const tileW = Math.max(240, Math.floor((areaW - gap * (cols - 1)) / cols));
          const tileH = Math.max(180, Math.floor((areaH - gap * (rowsCount - 1)) / rowsCount));
          const left = pad + col * (tileW + gap), top = pad + row * (tileH + gap);
          rect = { left, top, right: left + tileW, bottom: top + tileH };
        }
        if (entry) entry.rect = rect;
        return { profileId: w.profileId, hwndHex: w.hwndHex, monitorId: qaMonitor.id, rect };
      });
      return { ok: true, mode: String(req.mode || "grid"), arranged, skipped: [] };
    }
    if (command === "window_action") {
      const req = args.req && typeof args.req === "object" ? args.req : {};
      const wins = await readQaWindows();
      const byId = new Map(wins.map((w) => [w.profileId, w]));
      const ids = Array.isArray(req.profileIds) ? req.profileIds : [];
      const affected = [], missing = [];
      for (const id of ids) {
        const win = byId.get(id);
        const entry = qaWindowState.get(id);
        if (!win || !entry) { missing.push(String(id)); continue; }
        if (req.action === "minimize") entry.isMinimized = true;
        else if (req.action === "restore" || req.action === "focus") entry.isMinimized = false;
        else if (req.action === "topmost") entry.isTopmost = true;
        else if (req.action === "untopmost") entry.isTopmost = false;
        affected.push(String(id));
      }
      return { ok: true, action: String(req.action || "focus"), affected, missing, failed: [] };
    }
    if (command === "sync_status") return syncSnapshot();
    if (command === "sync_start") {
      const cfg = args.config && typeof args.config === "object" ? args.config : {};
      const masterProfileId = typeof cfg.masterProfileId === "string" && cfg.masterProfileId ? cfg.masterProfileId : null;
      const slaveProfileIds = Array.isArray(cfg.slaveProfileIds) ? cfg.slaveProfileIds.filter((id) => typeof id === "string" && id !== masterProfileId) : [];
      syncState = {
        ...syncState,
        active: !!masterProfileId && slaveProfileIds.length > 0,
        paused: false,
        pausedByUser: false,
        pausedByFocus: false,
        masterProfileId,
        slaveProfileIds,
        syncMouseClick: cfg.syncMouseClick !== false,
        syncMouseMove: cfg.syncMouseMove === true,
        syncScroll: cfg.syncScroll !== false,
        syncKeyboard: cfg.syncKeyboard !== false,
        jitterMinMs: typeof cfg.jitterMinMs === "number" ? cfg.jitterMinMs : 15,
        jitterMaxMs: typeof cfg.jitterMaxMs === "number" ? cfg.jitterMaxMs : 85,
        clickPosJitterPx: typeof cfg.clickPosJitterPx === "number" ? cfg.clickPosJitterPx : 2,
        lastStopReason: null,
      };
      const snap = syncSnapshot();
      emit("maobu-sync-state", snap);
      return snap;
    }
    if (command === "sync_stop") {
      syncState = { ...syncState, active: false, paused: false, pausedByUser: false, pausedByFocus: false, lastStopReason: "user_stopped" };
      const snap = syncSnapshot();
      emit("maobu-sync-state", snap);
      return snap;
    }
    if (command === "sync_pause") {
      const paused = args.paused === true;
      syncState = { ...syncState, paused: syncState.active && paused, pausedByUser: syncState.active && paused };
      const snap = syncSnapshot();
      emit("maobu-sync-state", snap);
      return snap;
    }
    if (command === "sync_update_slaves") {
      const next = Array.isArray(args.profileIds) ? args.profileIds.filter((id) => typeof id === "string" && id !== syncState.masterProfileId) : [];
      syncState = { ...syncState, slaveProfileIds: next };
      const snap = syncSnapshot();
      emit("maobu-sync-state", snap);
      return snap;
    }
    if (command === "sync_inject_texts") {
      const req = args.req && typeof args.req === "object" ? args.req : {};
      const queuedProfiles = Array.isArray(req.targetProfileIds) && req.targetProfileIds.length
        ? req.targetProfileIds.map(String)
        : [syncState.masterProfileId, ...syncState.slaveProfileIds].filter(Boolean);
      return { ok: true, jobId: "qa-inject-1", queuedProfiles, skippedProfiles: [] };
    }
    if (command === "system_trim_process_memory") {
      const ids = Array.isArray(args.profileIds) ? args.profileIds.map(String) : [];
      return ids.map((profileId) => ({
        profileId,
        ok: true,
        processCount: 3,
        trimmedCount: 3,
        beforeRssBytes: 420 * 1024 * 1024,
        afterRssBytes: 290 * 1024 * 1024,
        freedBytes: 130 * 1024 * 1024,
        error: null,
      }));
    }
    if (command === "signed_update_status") return signedStatus();
    if (command === "signed_update_check" && signedFixture) {
      root.setAttribute("data-qa-signed-check-count", String(++updateChecks));
      root.setAttribute("data-qa-signed-check-mode", args.startup === true ? "startup" : "manual");
      return signedStatus();
    }
    if (command === "script_capability") return scriptCapability;
    if (command === "desktop_close_register") {
      closeSession = "f".repeat(64);
      return { sessionId: closeSession };
    }
    if (command === "desktop_close_unregister") {
      if (args.sessionId === closeSession) { closeSession = null; closeIntent = null; }
      return;
    }
    if (command === "desktop_close_resolve") {
      if (!closeIntent || args.sessionId !== closeIntent.sessionId || args.requestId !== closeIntent.requestId || args.deliveryId !== closeIntent.deliveryId) return "stale";
      if (args.decision === "hold") return "holding";
      if (args.decision !== "proceed" && args.decision !== "cancel") return "stale";
      const resolved = { sessionId: closeIntent.sessionId, requestId: closeIntent.requestId, outcome: "cancelled" };
      closeIntent = null;
      root.setAttribute("data-qa-window-close-decision", args.decision);
      if (args.decision === "proceed") queueMicrotask(() => emit("maobu-desktop-close-resolved", resolved));
      return args.decision === "proceed" ? "continuing" : "cancelled";
    }
    if (command === "plugin:event|listen") {
      if (typeof args.event !== "string" || !/^[A-Za-z0-9_:/-]+$/.test(args.event) || !callbacks.has(args.handler)) reject("invalid event listener", command);
      const target = args.target || { kind: "Any" };
      if (!(target.kind === "Any" || ["Window", "AnyLabel"].includes(target.kind) && target.label === "main")) reject("unsupported event target", command);
      const eventId = nextEvent++;
      listeners.set(eventId, { event: args.event, handler: args.handler });
      return eventId;
    }
    if (command === "plugin:event|unlisten") { removeListener(args.event, args.eventId); return; }
    const commands = ["is_maximized", "is_focused", "minimize", "toggle_maximize", "start_dragging", "close"];
    const operation = typeof command === "string" && command.startsWith("plugin:window|") ? command.slice("plugin:window|".length) : "";
    if (!commands.includes(operation)) reject("unsupported command " + String(command), command);
    if (args.label !== "main") reject("unknown window label", command);
    if (operation === "is_maximized") return maximized;
    if (operation === "is_focused") return focused;
    if (operation === "toggle_maximize") {
      maximized = !maximized; action(operation);
      emit("tauri://resize", { width: window.innerWidth, height: window.innerHeight });
    } else if (operation === "minimize") {
      focused = false; action(operation); emit("tauri://blur", null);
    } else if (operation === "close") {
      action(operation);
      if (closeSession) {
        closeIntent = closeIntent ? { ...closeIntent, deliveryId: closeIntent.deliveryId + 1 }
          : { sessionId: closeSession, requestId: (nextCloseRequest++).toString(16).padStart(64, "0"), deliveryId: 1 };
        emit("maobu-desktop-close-intent", closeIntent);
      }
    } else action(operation);
  }
  window.__TAURI_INTERNALS__ = {
    metadata: { currentWindow: { label: "main" }, currentWebview: { windowLabel: "main", label: "main" } },
    invoke, transformCallback, unregisterCallback, runCallback, callbacks
  };
  window.__TAURI_EVENT_PLUGIN_INTERNALS__ = { unregisterListener: removeListener };
  window.addEventListener("resize", () => emit("tauri://resize", { width: window.innerWidth, height: window.innerHeight }));
  window.addEventListener("focus", () => { focused = true; state(); emit("tauri://focus", null); });
  window.addEventListener("blur", () => { focused = false; state(); emit("tauri://blur", null); });
  action("ready");
})();`;

function framelessBridgeSource(scriptCapability: string, signedUpdate = false): string {
  if (!/^[a-f0-9]{64}$/.test(scriptCapability)) throw new Error("Invalid isolated script capability");
  return FRAMELESS_QA_SCRIPT
    .replace("__UI_QA_SCRIPT_CAPABILITY__", JSON.stringify(scriptCapability))
    .replace("__UI_QA_SIGNED_UPDATE__", JSON.stringify(signedUpdate))
    .replace("__UI_QA_APP_VERSION__", JSON.stringify(packageVersion))
    .replace("__UI_QA_NEXT_VERSION__", JSON.stringify(nextQaVersion(packageVersion)));
}

function framelessQaHtml(html: string): string {
  const head = /<head(?:\s[^>]*)?>/i;
  if (!head.test(html)) throw new Error("Production HTML has no head for the isolated frameless QA bridge");
  // An external, same-origin script runs before the UI under the existing CSP.
  return html.replace(head, (tag) => tag + FRAMELESS_QA_TAG);
}

function scriptLibraryRequest(request: Request): boolean {
  const path = new URL(request.url).pathname;
  return path === "/ui/api/scripts" && ["GET", "POST"].includes(request.method)
    || /^\/ui\/api\/scripts\/[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(path) && ["GET", "PATCH", "DELETE"].includes(request.method)
    || request.method === "GET" && [
      "/ui/api/scripts/run",
      "/ui/api/scripts/python-runtime",
      "/ui/api/scripts/log",
      "/ui/api/scripts/templates",
      "/ui/api/scripts/runs",
      "/ui/api/scripts/recorder/status",
    ].includes(path);
}

const executionDisabled = () => Response.json({ ok: false, error: "Script execution and runtime changes are disabled in the isolated UI fixture" }, { status: 503, headers: { "Cache-Control": "no-store" } });

/** Check the actual installed SDK against an in-memory DOM, without opening UI. */
async function smokeFramelessBridge(script: string, scriptCapability: string, signedUpdate: boolean) {
  const attributes = new Map<string, string>(), browserEvents = new Map<string, () => void>();
  const qaWindow: any = { innerWidth: 1280, innerHeight: 800, addEventListener: (name: string, handler: () => void) => browserEvents.set(name, handler) };
  runInNewContext(script, { window: qaWindow, queueMicrotask, document: { documentElement: { setAttribute: (name: string, value: string) => attributes.set(name, value) } } });
  assert.equal(qaWindow.__MAOBU_FRAMELESS__, true);
  assert.equal(attributes.get("data-qa-window-controls"), "simulated");
  const original = Object.getOwnPropertyDescriptor(globalThis, "window");
  Object.defineProperty(globalThis, "window", { configurable: true, value: qaWindow });
  try {
    const { getCurrentWindow } = await import("@tauri-apps/api/window");
    const current = getCurrentWindow();
    assert.equal(current.label, "main");
    assert.equal(await current.isMaximized(), false);
    assert.equal(await current.isFocused(), true);
    const sizes: number[] = [], focus: boolean[] = [];
    const unresize = await current.onResized(({ payload }) => sizes.push(payload.width));
    const unfocus = await current.onFocusChanged(({ payload }) => focus.push(payload));
    await current.toggleMaximize();
    assert.equal(await current.isMaximized(), true);
    assert.equal(attributes.get("data-qa-window-maximized"), "true");
    assert.deepEqual(sizes, [1280]);
    await current.minimize();
    assert.equal(await current.isFocused(), false);
    assert.deepEqual(focus, [false]);
    browserEvents.get("focus")!();
    assert.equal(await current.isFocused(), true);
    assert.deepEqual(focus, [false, true]);
    await current.startDragging();
    assert.equal(attributes.get("data-qa-window-action"), "start_dragging");
    const bridge = qaWindow.__TAURI_INTERNALS__;
    let intent: { sessionId: string; requestId: string; deliveryId: number } | null = null;
    const unintent = await current.listen<typeof intent>("maobu-desktop-close-intent", ({ payload }) => { intent = payload; });
    const { sessionId } = await bridge.invoke("desktop_close_register");
    await current.close();
    assert.equal(attributes.get("data-qa-window-action"), "close");
    assert(intent);
    const closeRequest: { sessionId: string; requestId: string; deliveryId: number } = intent;
    assert.equal(closeRequest.sessionId, sessionId);
    assert.equal(await bridge.invoke("desktop_close_resolve", { ...closeRequest, decision: "hold" }), "holding");
    assert.equal(await bridge.invoke("desktop_close_resolve", { ...closeRequest, decision: "cancel" }), "cancelled");
    assert.equal(attributes.get("data-qa-window-close-decision"), "cancel");
    assert.equal(await bridge.invoke("desktop_close_resolve", { ...closeRequest, decision: "proceed" }), "stale");
    await bridge.invoke("desktop_close_unregister", { sessionId });
    await unresize(); await unfocus(); await unintent();
    browserEvents.get("resize")!();
    browserEvents.get("blur")!();
    assert.deepEqual(sizes, [1280]);
    assert.deepEqual(focus, [false, true]);
    let called = 0;
    const callback = bridge.transformCallback(() => called++, true);
    bridge.runCallback(callback, null); bridge.runCallback(callback, null);
    assert.equal(called, 1);
    assert.equal(bridge.callbacks.size, 0, "SDK unlisten must release registered callbacks");
    assert.equal(await bridge.invoke("script_capability"), scriptCapability);
    assert.equal((await bridge.invoke("signed_update_status")).configured, signedUpdate);
    if (signedUpdate) {
      assert.equal((await bridge.invoke("signed_update_check", { startup: true })).update.version, nextQaVersion(packageVersion));
      assert.equal(attributes.get("data-qa-signed-check-count"), "1");
      assert.equal(attributes.get("data-qa-signed-check-mode"), "startup");
    }
    await bridge.invoke("set_window_theme", { theme: "dark" });
    assert.equal(attributes.get("data-qa-window-theme"), "dark");
    const diagProbe = await bridge.invoke("system_diagnostic_probe");
    assert.equal(diagProbe.webview2Available, true);
    const monitors = await bridge.invoke("window_list_monitors");
    assert.equal(monitors.length, 1);
    const initialSync = await bridge.invoke("sync_status");
    assert.equal(initialSync.supported, true);
    assert.equal(initialSync.active, false);
    const startedSync = await bridge.invoke("sync_start", { config: { masterProfileId: "uiqa0001", slaveProfileIds: ["uiqa0002"] } });
    assert.equal(startedSync.active, true);
    const stoppedSync = await bridge.invoke("sync_stop");
    assert.equal(stoppedSync.active, false);
    await assert.rejects(bridge.invoke("signed_update_install"), /unsupported command/);
    await assert.rejects(bridge.invoke("open_workspace_location"), /unsupported command/);
    await assert.rejects(bridge.invoke("plugin:window|close", { label: "other-window" }), /unknown window label/);
  } finally {
    if (original) Object.defineProperty(globalThis, "window", original);
    else Reflect.deleteProperty(globalThis, "window");
  }
}
const MAX_CAPTURE_BYTES = 5 * 1024 * 1024;
const MAX_CAPTURE_BASE64 = Math.ceil(MAX_CAPTURE_BYTES / 3) * 4;
const MAX_CAPTURE_FORM_BYTES = MAX_CAPTURE_BASE64 + 64 * 1024;
const captureForm = `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><title>UI QA 截图保存</title></head><body><main>
<h1>仅用于本地 UI 验收的截图保存工具</h1>
<form method="post" action="/__qa/capture" enctype="multipart/form-data">
<label>截图数据<textarea name="image" aria-label="截图数据" required></textarea></label>
<label>截图名称<input name="name" aria-label="截图名称" value="workbench" required maxlength="50" pattern="[A-Za-z0-9_-]+"></label>
<button type="submit">保存截图</button>
</form></main></body></html>`;

class CaptureInputError extends Error {
  constructor(message: string, readonly status = 400) { super(message); }
}

/** The CUA-owned screenshot is supplied through this local form, not an fs API. */
async function captureScreenshot(request: Request, root: string): Promise<Response> {
  const headers = { "Cache-Control": "no-store" };
  if (request.method === "GET") return new Response(captureForm, { headers: { ...headers, "Content-Type": "text/html; charset=utf-8" } });
  if (request.method !== "POST") return new Response("Method not allowed", { status: 405, headers: { ...headers, Allow: "GET, POST" } });
  if (request.headers.get("origin") !== new URL(request.url).origin) {
    return Response.json({ ok: false, error: "同源截图表单请求才可保存" }, { status: 403, headers });
  }
  try {
    const contentType = request.headers.get("content-type") ?? "";
    if (!/^multipart\/form-data(?:;|$)/i.test(contentType)) throw new CaptureInputError("请通过截图表单提交", 415);
    const announced = request.headers.get("content-length");
    if (announced && Number(announced) > MAX_CAPTURE_FORM_BYTES) throw new CaptureInputError("截图不能超过 5 MB", 413);
    const reader = request.body?.getReader();
    if (!reader) throw new CaptureInputError("缺少截图数据");
    const chunks: Uint8Array[] = [];
    let length = 0;
    try {
      for (;;) {
        const chunk = await reader.read();
        if (chunk.done) break;
        length += chunk.value.byteLength;
        if (length > MAX_CAPTURE_FORM_BYTES) {
          await reader.cancel();
          throw new CaptureInputError("截图不能超过 5 MB", 413);
        }
        chunks.push(chunk.value);
      }
    } finally { reader.releaseLock(); }
    const body = new Uint8Array(length);
    let offset = 0;
    for (const chunk of chunks) { body.set(chunk, offset); offset += chunk.byteLength; }
    const form = await new Response(body, { headers: { "Content-Type": contentType } }).formData();
    const name = form.get("name");
    const encoded = form.get("image");
    if (form.getAll("name").length !== 1 || typeof name !== "string" || !/^[A-Za-z0-9_-]{1,50}$/.test(name)) {
      throw new CaptureInputError("截图名称只能是 1–50 位字母、数字、破折号或下划线");
    }
    if (form.getAll("image").length !== 1 || typeof encoded !== "string" || !encoded) throw new CaptureInputError("缺少截图数据");
    if (encoded.length > MAX_CAPTURE_BASE64) throw new CaptureInputError("截图不能超过 5 MB", 413);
    if (encoded.length % 4 || !/^[A-Za-z0-9+/]*={0,2}$/.test(encoded)) throw new CaptureInputError("截图必须是标准 base64");
    const image = Buffer.from(encoded, "base64");
    if (image.length > MAX_CAPTURE_BYTES) throw new CaptureInputError("截图不能超过 5 MB", 413);
    if (image.toString("base64") !== encoded) throw new CaptureInputError("截图 base64 无效");
    if (image.length < 4 || image[0] !== 0xff || image[1] !== 0xd8 || image[2] !== 0xff || image.at(-2) !== 0xff || image.at(-1) !== 0xd9) {
      throw new CaptureInputError("截图必须包含 JPEG 文件头和结束标记");
    }
    const path = resolve(root, `${name}.jpg`);
    if (dirname(path) !== resolve(root)) throw new CaptureInputError("截图名称无效");
    // Exclusive creation also refuses an existing symlink: the tool never follows
    // or overwrites a path somebody placed under the fixture directory.
    try { writeFileSync(path, image, { flag: "wx" }); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EEXIST") throw new CaptureInputError("截图名称已存在，请更换名称", 409);
      throw error;
    }
    return Response.json({ ok: true, path }, { headers });
  } catch (error) {
    return Response.json({ ok: false, error: error instanceof CaptureInputError ? error.message : "截图表单无法读取或保存" }, { status: error instanceof CaptureInputError ? error.status : 400, headers });
  }
}
const examples = [
  { id: "01", name: "Product Hunt · 主账号", group: "海外业务", host: "198.51.100.12", port: "8080", timezone: "America/Los_Angeles", platform: "", country: "US" },
  { id: "02", name: "Amazon · US 运营", group: "海外业务", host: "203.0.113.24", port: "1080", timezone: "America/New_York", platform: "", country: "US" },
  { id: "03", name: "内容发布 · 主号", group: "国内运营", host: "198.51.100.38", port: "8080", timezone: "Asia/Singapore", platform: "", country: "SG" },
  { id: "04", name: "店铺巡检", group: "国内运营", host: "203.0.113.45", port: "8080", timezone: "Asia/Hong_Kong", platform: "", country: "HK" },
  { id: "05", name: "Reddit · Research", group: "海外业务", host: "192.0.2.61", port: "1080", timezone: "Europe/London", platform: "reddit.com", country: "GB" },
  { id: "06", name: "素材采集", group: "国内运营", host: "198.51.100.72", port: "8080", timezone: "Asia/Tokyo", platform: "", country: "JP" },
  { id: "07", name: "新环境 · A", group: "临时测试", host: "", port: "", timezone: "Asia/Shanghai", platform: "", country: "CN" },
  { id: "08", name: "新环境 · B", group: "临时测试", host: "", port: "", timezone: "Europe/Berlin", platform: "", country: "DE" },
] as const;

const syntheticRuntimeDownloads = [
  { runtime: "aliasmode", receivedBytes: 78_000_000, totalBytes: 200_000_000 },
  { runtime: "firefox", receivedBytes: 14_000_000, totalBytes: 0 },
] as const;
const QA_SNAPSHOT_PASSWORD = "synthetic-snapshot-passphrase";

export async function createUiQaFixture(rows = 8, preview: { frameless?: boolean; fingerprintEvidence?: boolean; signedUpdate?: boolean; runtimeDownloadProgress?: boolean; mcpConnection?: boolean; syncSnapshots?: boolean } = {}) {
  if (!Number.isInteger(rows) || rows < 8 || rows > 2000) throw new Error("--rows must be an integer between 8 and 2000");
  const base = join(projectRoot, "reports", "ui-qa");
  mkdirSync(base, { recursive: true });
  const root = mkdtempSync(join(base, "airy-"));
  const paths = statePaths(root);
  const mockIntegration = preview.mcpConnection ? getIntegrationInfo({
    runtimeAvailable: true, helperPath: join(root, "mock-helper", "aliasmode-mcp"), runtimeRoot: join(root, "mock-runtime"),
  }, { isFile: () => true }) : null;
  ensureStateDirectories(paths);
  const frameless = !!(preview.frameless || preview.signedUpdate);
  if (preview.signedUpdate) new AppSettingsStore(join(root, "app-settings.json")).patch({ signedUpdates: { checkOnStartup: true } });
  const store = new ProfileStore(paths.database);
  const appConfig = new AppConfigStore(paths.config);
  appConfig.setMode("local");
  writeFileSync(join(root, "shell.json"), JSON.stringify({ language: "zh-CN" }));
  const logRoot = join(root, "logs");
  mkdirSync(logRoot);
  writeFileSync(join(logRoot, `aliasmode-${new Date().toISOString().slice(0, 10)}.log`), "UI acceptance fixture: all browser lifecycle and network checks are simulated.\n");

  function seed(example: typeof examples[number], index: number): Profile {
    const profile = buildNewProfile({
      engine: "chromium", chromiumRuntime: "aliasmode", name: example.name,
      group: example.group, platform: example.platform, screen: "1440x900",
    }, (id) => !!store.getProfile(id));
    profile.id = `uiqa${String(index + 1).padStart(4, "0")}`;
    profile.name = index < 8 ? example.name : `${example.name} · QA ${index + 1}`;
    profile.timezone = example.timezone;
    profile.proxy = example.host ? { type: example.port === "1080" ? "socks5" : "http", host: example.host, port: example.port, user: "", pass: "" } : null;
    if (index === 0 || index === 2) {
      // RFC 6238 standard Base32 test vector for isolated 2FA authenticator QA; never a real account secret.
      profile.twofa = "JBSWY3DPEHPK3PXP";
    }
    if (index === 0) {
      // Synthetic multi-domain cookie fixtures for isolated Cookie Vault QA (no real session data).
      const nowSec = Math.floor(Date.now() / 1000);
      profile.cookies = [
        { name: "qa_x_auth", value: "qa_synthetic_x_auth", domain: ".x.com", path: "/", expires: nowSec + 86_400 * 30, httpOnly: true, secure: true, sameSite: "None" },
        { name: "qa_x_session", value: "qa_synthetic_x_session", domain: "x.com", path: "/", secure: true },
        { name: "qa_gh_sess", value: "qa_synthetic_gh_sess", domain: ".github.com", path: "/", expires: nowSec + 86_400 * 14, httpOnly: true, secure: true, sameSite: "Lax" },
        { name: "qa_gh_expired", value: "qa_synthetic_gh_expired", domain: ".github.com", path: "/", expires: nowSec - 7200, secure: true },
        { name: "qa_shop_sid", value: "qa_synthetic_shop_sid", domain: ".shopify.com", path: "/", expires: nowSec + 86_400 * 7, httpOnly: true, secure: true, sameSite: "Lax" },
        { name: "qa_shop_cart", value: "qa_synthetic_shop_cart", domain: "shopify.com", path: "/" },
        { name: "qa_amz_ubid", value: "qa_synthetic_amz_ubid", domain: ".amazon.com", path: "/", expires: nowSec + 86_400 * 21, secure: true },
        { name: "qa_amz_stale", value: "qa_synthetic_amz_stale", domain: ".amazon.com", path: "/", expires: nowSec - 86_400 },
      ];
    }
    store.upsertProfile(profile);
    return profile;
  }
  const initial = Array.from({ length: rows }, (_, index) => seed(examples[index % examples.length]!, index));

  // Seed isolated Proxy Vault entries (ingested bound proxies + unbound healthy pool + 1 redundant duplicate + 1 failed)
  // so Proxy Fleet Intelligence, Smart 1:1 Auto-Match, Dedupe, Export, and Batch Matrix Factory are rich in previews.
  const vault = new ProxyVaultStore(store);
  vault.ingestFromProfiles({ defaultGroup: "已绑定资产" });
  const ingestedList = vault.list().items;
  ingestedList.forEach((entry, idx) => {
    const matched = examples.find((row) => row.host === entry.host);
    vault.recordCheckResult(entry.id, {
      status: "working",
      latencyMs: 58 + (idx % 4) * 18,
      ip: entry.host,
      country: matched?.country ?? "US",
      region: matched?.country === "JP" ? "Tokyo" : matched?.country === "GB" ? "London" : matched?.country === "SG" ? "Singapore" : "California",
      city: matched?.country === "JP" ? "Tokyo" : matched?.country === "GB" ? "London" : matched?.country === "SG" ? "Singapore" : "San Jose",
      rotating: false,
      exitComparison: "different",
    });
  });
  const unboundVaultSeeds = [
    { name: "US-West · 住宅独享 #1", group: "高速独享", type: "socks5", host: "198.51.100.101", port: "1080", latencyMs: 46, country: "US", region: "California", city: "Los Angeles" },
    { name: "US-East · 住宅独享 #2", group: "高速独享", type: "socks5", host: "198.51.100.102", port: "1080", latencyMs: 64, country: "US", region: "New York", city: "New York" },
    { name: "JP-Tokyo · 静态独享 #3", group: "高速独享", type: "http", host: "203.0.113.103", port: "8080", latencyMs: 52, country: "JP", region: "Tokyo", city: "Tokyo" },
    { name: "SG-Central · 静态独享 #4", group: "住宅静态", type: "http", host: "203.0.113.104", port: "8080", latencyMs: 74, country: "SG", region: "Central", city: "Singapore" },
    { name: "DE-Frankfurt · 静态独享 #5", group: "住宅静态", type: "socks5", host: "192.0.2.105", port: "1080", latencyMs: 92, country: "DE", region: "Hesse", city: "Frankfurt" },
    { name: "GB-London · 静态独享 #6", group: "住宅静态", type: "socks5", host: "192.0.2.106", port: "1080", latencyMs: 108, country: "GB", region: "England", city: "London" },
  ] as const;
  for (const item of unboundVaultSeeds) {
    const createdVault = vault.create({
      name: item.name,
      group: item.group,
      type: item.type,
      host: item.host,
      port: item.port,
    });
    vault.recordCheckResult(createdVault.id, {
      status: "working",
      latencyMs: item.latencyMs,
      ip: item.host,
      country: item.country,
      region: item.region,
      city: item.city,
      rotating: false,
      exitComparison: "different",
    });
  }
  // One redundant unbound duplicate copy for Dedupe preview & verification.
  vault.create({
    name: "US-West · 冗余重复副本",
    group: "高速独享",
    type: "socks5",
    host: "198.51.100.101",
    port: "1080",
  });
  // One failed proxy so risk filters display non-zero actionable items.
  const failedVault = vault.create({
    name: "备用故障节点 · 待替换",
    group: "待清理",
    type: "http",
    host: "192.0.2.250",
    port: "8080",
  });
  vault.recordCheckResult(failedVault.id, {
    status: "failed",
    reason: "Synthetic connection timeout",
    latencyMs: null,
  });
  if (preview.syncSnapshots) {
    const folder = join(root, "isolated-snapshots");
    for (const profile of initial.slice(0, 2)) await writeSyncSnapshot(folder, createSyncSnapshot([profile]), QA_SNAPSHOT_PASSWORD);
    const newProfile = { ...initial[0]!, id: "uiqa-sync-receipt", name: "【模拟】快照恢复验收", proxy: null };
    await writeSyncSnapshot(folder, createSyncSnapshot([initial[0]!, newProfile]), QA_SNAPSHOT_PASSWORD);
    new AppSettingsStore(join(root, "app-settings.json")).patch({ sync: { enabled: true, folder } });
  }
  if (preview.fingerprintEvidence) {
    // Explicitly synthetic observations & fleet anomalies for UI layout, radar,
    // and translation QA. They receive no local capture provenance and never
    // count as a verified real browser identity.
    const verified = initial[2]!;
    verified.platformOs = "windows";
    verified.locale = "en-SG";
    verified.timezone = "Asia/Singapore";
    verified.fpObserved = {
      ua: "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/155.0.0.0 Safari/537.36",
      platform: "Win32", uaChPlatform: "Windows", language: "en-SG", languages: "en-SG,en", hardwareConcurrency: 8,
      timezone: "Asia/Singapore", screen: "1440x900", availableScreen: "1440x860",
      webglVendor: "Google Inc. (NVIDIA)", webglRenderer: "ANGLE (NVIDIA, NVIDIA GeForce RTX 4070 Direct3D11 vs_5_0 ps_5_0, D3D11)",
      canvas: "a".repeat(64), audio: "b".repeat(64), capturedAt: new Date().toISOString(), errors: "{}",
    };
    store.upsertProfile(verified);

    // Synthetic seed collision + legacy CloakBrowser runtime + geo-locale drift on stopped rows
    // so the Anti-Association Fleet Radar renders rich score, findings, and one-click heal actions.
    const collisionA = initial[3]!;
    const collisionB = initial[4]!;
    collisionB.fingerprintSeed = collisionA.fingerprintSeed;
    collisionB.chromiumRuntime = undefined;
    store.upsertProfile(collisionB);

    const driftProfile = initial[5]!;
    driftProfile.timezone = "Asia/Tokyo";
    driftProfile.locale = "ru-RU";
    store.upsertProfile(driftProfile);

    const sample = initial.at(-1)!;
    sample.name = "【模拟采样】指纹差异展示";
    sample.platformOs = "windows"; sample.locale = "zh-CN"; sample.timezone = "Asia/Shanghai";
    sample.hardware = { ...sample.hardware, cores: 8 };
    sample.fpObserved = {
      ua: "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/155.0.0.0 Safari/537.36",
      platform: "Win32", uaChPlatform: "Windows", language: "en-US", languages: "en-US,en", hardwareConcurrency: 2,
      timezone: "America/New_York", screen: "1280x720", availableScreen: "1280x680", webglVendor: "UI QA fixture", webglRenderer: "Synthetic layout evidence",
      canvas: "0".repeat(64), audio: "1".repeat(64), capturedAt: new Date().toISOString(), errors: "{}",
    };
    store.upsertProfile(sample);
  }
  for (const group of new Set(examples.map(example => example.group))) store.createGroup(group);
  const scriptCapability = randomBytes(32).toString("hex");
  const desktopBridge = frameless ? framelessBridgeSource(scriptCapability, preview.signedUpdate) : null;
  const library = new ScriptLibrary(root);
  const fixtureScript = await library.save({ name: "验收示例 · 不执行", description: "仅用于隔离脚本库列表验收；此 fixture 禁止执行脚本。", language: "javascript", source: "// Isolated UI library fixture. Never executed.\nvoid 0;\n" });
  const sessionDirectory = join(paths.profiles, initial[0]!.id);
  mkdirSync(sessionDirectory, { recursive: true });
  writeFileSync(join(sessionDirectory, "qa-session.bin"), "Synthetic UI acceptance session; no real login information.\n");

  // Fake launch rows exist only in this newly-created store. No process is spawned,
  // scanned, focused or killed; no WebSocket/CDP connection is ever attempted.
  let nextSyntheticPid = 910_000;
  function start(id: string) {
    const profile = store.getProfile(id);
    if (!profile) throw new Error("No such fixture profile");
    const existing = store.getLaunch(id);
    if (existing) {
      return { port: existing.debugPort, ws: existing.ws, reattached: true };
    }
    const syntheticPid = nextSyntheticPid++;
    store.recordLaunch({
      profileId: id, engine: profile.engine ?? "chromium", pid: syntheticPid, debugPort: 0,
      ws: `ws://127.0.0.1:0/ui-qa/${id}`, startedAt: Date.now(),
      persona: structuredClone(profile),
    });
    return { port: 0, ws: `ws://127.0.0.1:0/ui-qa/${id}`, reattached: false };
  }
  start(initial[0]!.id);
  start(initial[1]!.id);
  let assertWritable = () => {};
  const launcher = {
    setWorkspaceMaintenanceGuard: (guard: () => void) => { assertWritable = guard; },
    start: async (id: string) => { assertWritable(); return start(id); },
    navigate: async () => {},
    stop: async (id: string) => { store.clearLaunch(id); return true; },
    reconcileOrphans: async () => {},
    captureLocalSession: async () => false,
    certifiedActive: async (id: string) => !!store.getLaunch(id),
    cacheCleanupSettled: async () => {},
    profileDeletionBlocked: (id: string) => !!store.getLaunch(id),
    removeUserDataDir: () => true,
    bringToFront: async () => {},
    clearCache: async () => ({ cleared: true }),
    dataDriveFreeBytes: () => 120 * 1024 ** 3,
    prefetchFirefoxFontPacks: () => {},
  } as unknown as Launcher;

  // Real local extension and trash registries make secondary pages inspectable.
  // These inert manifests are fixture-owned and never loaded in a browser engine.
  for (const [id, name] of [["aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", "页面助手 · 验收示例"], ["bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb", "Cookie 工具 · 验收示例"]]) {
    const loadDir = join(paths.extensions, id!);
    mkdirSync(loadDir, { recursive: true });
    writeFileSync(join(loadDir, "manifest.json"), JSON.stringify({ manifest_version: 3, name, version: "1.0.0" }));
    store.addExtension({ id: id!, name: name!, loadDir });
  }
  const archived = { ...structuredClone(initial[6]!), id: "uiqatrash", name: "旧环境 · 归档示例" };
  store.upsertProfile(archived);
  store.trashProfile(archived.id);

  const health = {
    version: packageVersion,
    root, instance: randomBytes(32).toString("hex"),
  };
  const eventBus = new UiEventBus({
    workspaceId: health.instance,
    launcher,
    store,
  });
  // Synthetic in-memory process metrics backend for the isolated UI fixture:
  // computes realistic RSS/CPU from store.listLaunches() without scanning any OS processes.
  const trimmedSyntheticRss = new Map<number, number>();
  const syntheticMetricsBackend: ProcessMetricsBackend = {
    supportsWorkingSetTrim: true,
    cpuCount: () => 8,
    readHostMemory: () => {
      const totalBytes = 16 * 1024 ** 3;
      const browserRss = store.listLaunches().reduce((sum, launch, idx) => {
        const base = trimmedSyntheticRss.get(launch.pid) ?? (380 + (idx % 4) * 75) * 1024 * 1024;
        return sum + base;
      }, 0);
      const usedBytes = Math.min(totalBytes - 2 * 1024 ** 3, 6 * 1024 ** 3 + browserRss);
      const availableBytes = Math.max(0, totalBytes - usedBytes);
      return {
        totalBytes,
        availableBytes,
        usedBytes,
        memoryLoadPercent: Math.round((usedBytes / totalBytes) * 100),
      };
    },
    listProcessEdges: () => {
      const edges: Array<{ pid: number; parentPid: number }> = [];
      for (const launch of store.listLaunches()) {
        if (launch.pid <= 0) continue;
        edges.push({ pid: launch.pid, parentPid: 0 });
        edges.push({ pid: launch.pid * 10 + 1, parentPid: launch.pid });
        edges.push({ pid: launch.pid * 10 + 2, parentPid: launch.pid });
      }
      return edges;
    },
    readProcessStats: (pid) => {
      const launch = store.listLaunches().find((l) => l.pid === pid || l.pid * 10 + 1 === pid || l.pid * 10 + 2 === pid);
      if (!launch) return null;
      const isRoot = pid === launch.pid;
      const fullRss = trimmedSyntheticRss.get(launch.pid) ?? 420 * 1024 * 1024;
      const rssBytes = isRoot ? Math.round(fullRss * 0.45) : Math.round(fullRss * 0.275);
      return {
        pid,
        rssBytes,
        privateBytes: Math.round(rssBytes * 0.8),
        cpuTime100ns: null,
        creationTime100ns: 1n,
        directCpuPercent: isRoot ? 1.8 : 0.9,
      };
    },
    emptyWorkingSet: (pid) => {
      const launch = store.listLaunches().find((l) => l.pid === pid);
      if (!launch) return false;
      const current = trimmedSyntheticRss.get(launch.pid) ?? 420 * 1024 * 1024;
      trimmedSyntheticRss.set(launch.pid, Math.max(120 * 1024 * 1024, Math.round(current * 0.65)));
      return true;
    },
  };
  const collector = new ProcessTreeMetricsCollector({ backend: syntheticMetricsBackend });
  const metricsService = new MetricsService({
    store,
    launcher,
    collector,
    watermarkGuard: new MemoryWatermarkGuard({ readHostMemory: () => collector.readHostMemory() }),
    purgeCdpMemory: async () => false,
  });
  store.onMutation = (event) => {
    if (event.kind === "lifecycle" && event.running) {
      metricsService.clearHibernated(event.profileId);
    }
    eventBus.handleStoreMutation(event);
  };
  // Browser GET fetches omit Origin. Use the real session authorization hook,
  // rather than treating an Origin/Referer as a credential or mocking the API.
  // A unique cookie name avoids replacing other loopback apps' session cookies.
  const workspaceSession = randomBytes(32).toString("hex");
  const workspaceCookieName = `maobu_ui_qa_${randomBytes(8).toString("hex")}`;
  const management = new WorkspaceManagement({ home: root, paths, store, launcher, authorizeSession(request) {
    const prefix = `${workspaceCookieName}=`;
    const supplied = request.headers.get("cookie")?.split(";").map(part => part.trim()).find(part => part.startsWith(prefix))?.slice(prefix.length);
    const headers = new Headers();
    if (supplied) headers.set(STANDALONE_SESSION_HEADER, supplied);
    return isStandaloneRequestAuthorized(new Request(request.url, { headers }), workspaceSession);
  } });
  const options: UiRuntimeOptions = {
    paths, appConfig, health, workspaceManagement: management,
    events: eventBus,
    metrics: metricsService,
    appLock: new AppLockService({ home: root }),
    // The test UI never scans real listeners. Only these synthetic endpoints reply.
    discoverLocalProxies: async ({ host = "127.0.0.1", ports = [] } = {}) => ({
      host, checkedAt: new Date().toISOString(), results: ports.map(port => host === "::1" && port === 18080
        ? { host, port, status: "listening", latencyMs: 1, socks5: "available", suggestions: [{ type: "socks5", evidence: "handshake" }] }
        : { host, port, status: "closed", latencyMs: null, socks5: "unknown", suggestions: [] }),
    }),
    runtimeInventory: { runtimeRoot: join(root, "runtimes"), platform: process.platform, arch: process.arch,
      chromiumDefault: process.platform === "darwin" && process.arch !== "arm64" ? "cloakbrowser" : "aliasmode-chromium", cloakSource: "managed", firefoxSource: "managed" },
    assistant: new LocalAssistantService({ transport: async (_endpoint, request) => {
      if (request.path === "/api/tags") return { models: [
        { name: "ui-qa-local:latest", size: 0, details: { parameter_size: "QA", quantization_level: "SIMULATED" } },
        { name: "ui-qa-remote:cloud", remote_host: "https://never-contacted.invalid", remote_model: "fixture" },
      ] };
      const input = request.body as { model?: string; messages?: Array<{ role: string; content: string }> };
      const prompt = input.messages?.filter(message => message.role === "user").at(-1)?.content ?? "";
      await new Promise<void>((resolve, reject) => {
        const cancelled = () => { clearTimeout(timer); reject(new Error("UI fixture request cancelled")); };
        const timer = setTimeout(() => { request.signal?.removeEventListener("abort", cancelled); resolve(); }, /cancel|取消/i.test(prompt) ? 6000 : 350);
        if (request.signal?.aborted) cancelled(); else request.signal?.addEventListener("abort", cancelled, { once: true });
      });
      const content = prompt.includes("长回复验收")
        ? ["【长回复验收：起点】", ...Array.from({ length: 36 }, (_, index) => `第 ${index + 1} 项：在独立工作区核对环境名称、分组、代理和设置，记录观察结果。`), "【长回复验收：终点】"].join("\n\n")
        : "【UI 验收模拟回复】\n\n这条回复由隔离测试夹具提供，没有连接真实模型。\n\n可将浏览器工作拆为：\n1. 明确目标环境和自有测试网站。\n2. 检查代理、时区和语言。\n3. 使用 MCP 客户端执行检查，并保存结果。\n\n真实应用会将你提交的消息发送给所选本机 Ollama 模型服务。";
      return { model: input.model, done: true, message: { role: "assistant", content }, prompt_eval_count: 12, eval_count: 48 };
    }, remote: {
      async listModels(connection) {
        if (connection.endpoint !== "https://ui-qa-model.example.com/v1" || connection.provider !== "openai-compatible" || connection.apiKey !== "synthetic-model-key") throw new Error("Unknown synthetic API connection");
        return ["ui-qa-api-chat", "ui-qa-api-small"];
      },
      async chat(connection, input) {
        if (connection.endpoint !== "https://ui-qa-model.example.com/v1" || connection.provider !== "openai-compatible" || connection.apiKey !== "synthetic-model-key" || input.model !== "ui-qa-api-chat") throw new Error("Unknown synthetic API connection");
        return { content: "【API 模型验收回复】已通过设置中保存的 API 服务收到本条消息。", promptTokens: 12, completionTokens: 24 };
      },
    } }),
    proxyCheck: async (proxy: ProxySpec) => ({
      status: "working", attempts: 3, successes: 3, ip: proxy.host,
      country: examples.find((row) => row.host === proxy.host)?.country ?? "US", rotating: false,
    }),
    // GeoIP's injected transport never uses the network, including for new/edited proxies.
    timezoneFetch: async () => ({ json: async () => ({
      status: "success", timezone: "Asia/Shanghai", countryCode: "CN", country_code: "CN",
      query: "192.0.2.1", ip: "192.0.2.1",
    }) }),
    extensionFetch: async () => { throw new Error("UI QA fixture is offline; use a local ZIP/CRX instead of downloading an extension."); },
    setCookies: async () => {},
  };

  // Let the production server build/serve its actual HTML, React, CSS, fonts and
  // brand assets. The outer loopback-only acceptance entry injects test hooks into
  // the real UI handlers; none of those hooks are added to production source.
  let production: ReturnType<typeof serveDashboard> | undefined;
  let server: ReturnType<typeof Bun.serve> | undefined;
  let closed = false;
  async function close() {
    if (closed) return;
    closed = true;
    await server?.stop(true);
    await production?.stopScripts();
    await management.settled();
    await production?.stop(true);
    metricsService.close();
    eventBus.closeAll();
    for (const launch of store.listLaunches()) store.clearLaunch(launch.profileId);
    store.close();
  }
  try {
    // The inner port must be as inert as the outer port, even for a local client
    // holding the fixture capability. Wrap only synchronous server construction;
    // no production source or long-lived global method is changed.
    const serve = Bun.serve;
    try {
      Bun.serve = new Proxy(serve, { apply(target, receiver, argumentsList) {
        const options = argumentsList[0], handler = options.fetch;
        return Reflect.apply(target, receiver, [{ ...options, fetch(request: Request, server: unknown) {
          const path = new URL(request.url).pathname;
          if (request.headers.has("upgrade") || path.startsWith("/api/") || path.startsWith("/ui/api/") && !scriptLibraryRequest(request) || request.method !== "GET" && !scriptLibraryRequest(request)) return executionDisabled();
          return handler(request, server);
        } }]);
      } });
      production = serveDashboard({ launcher, store, paths, appConfig, health, workspaceManagement: management, workspaceHome: root, agentNonce: scriptCapability, port: 0, log: () => {} });
    } finally { Bun.serve = serve; }
    const sourceOrigin = `http://127.0.0.1:${production.port}`;
    server = Bun.serve({
      hostname: "127.0.0.1", port: 0, development: false, idleTimeout: 0,
      async fetch(request, runtime) {
        const boundary = rejectUntrustedLocalRequest(request, { port: runtime.port, requireHost: true, clientAddress: runtime.requestIP(request)?.address });
        if (boundary) return boundary;
        const url = new URL(request.url);
        const origin = request.headers.get("origin");
        if (origin && origin !== url.origin) return Response.json({ error: "Cross-origin fixture access is forbidden" }, { status: 403 });
        if (url.pathname === FRAMELESS_QA_PATH) {
          if (!desktopBridge || request.method !== "GET") return new Response(null, { status: 404 });
          return new Response(desktopBridge, { headers: {
            "Content-Type": "text/javascript; charset=utf-8",
            "Cache-Control": "no-store",
            "Cross-Origin-Resource-Policy": "same-origin",
            "X-Content-Type-Options": "nosniff",
          } });
        }
        if (url.pathname === "/__qa/capture") return captureScreenshot(request, root);
        if (preview.runtimeDownloadProgress && url.pathname === "/ui/api/runtime-downloads" && request.method === "GET") {
          return Response.json({ downloads: syntheticRuntimeDownloads }, { headers: { "Cache-Control": "no-store", "X-Maobu-UI-QA": "simulated-runtime-downloads" } });
        }
        if (mockIntegration && (url.pathname === "/ui/api/settings/integrations" || url.pathname === "/ui/api/settings/integrations/probe") && request.headers.get("X-Maobu-Settings") !== "1") {
          return Response.json({ ok: false, error: "Local settings request header is required" }, { status: 403 });
        }
        if (mockIntegration && request.method === "GET" && url.pathname === "/ui/api/settings/integrations") {
          return Response.json({ ok: true, integration: mockIntegration }, { headers: { "Cache-Control": "no-store", "X-Maobu-UI-QA": "simulated-mcp-setup" } });
        }
        if (mockIntegration && request.method === "POST" && url.pathname === "/ui/api/settings/integrations/probe") {
          const tools = mockIntegration.tools.map(tool => tool.name);
          return Response.json({ ok: true, probe: { checkedAt: Date.now(), status: "connected", connectionVerified: true, message: "Isolated MCP handshake fixture; no process was started", toolCount: tools.length, tools, server: { name: "aliasmode", version: mockIntegration.version } } }, { headers: { "Cache-Control": "no-store", "X-Maobu-UI-QA": "simulated-mcp-probe" } });
        }
        if (/^\/ui\/api\/settings\/fingerprints\/[^/]+\/measure$/.test(url.pathname)) return Response.json({ ok: false, error: "Live fingerprint capture is disabled in the isolated UI fixture" }, { status: 503, headers: { "Cache-Control": "no-store" } });
        if (request.method !== "GET" && /^\/ui\/api\/[^/]*runtime[^/]*(?:\/|$)/.test(url.pathname)) {
          return Response.json({ ok: false, error: "Runtime installation is disabled in the isolated UI fixture" }, { status: 503, headers: { "Cache-Control": "no-store" } });
        }
        if (url.pathname === "/ui/api/scripts" || url.pathname.startsWith("/ui/api/scripts/")) {
          // Only library operations and read-only status reach the real handlers.
          // A valid capability never grants execution or runtime-download access.
          if (!scriptLibraryRequest(request)) return executionDisabled();
          const headers = new Headers(request.headers);
          for (const name of ["host", "connection", "content-length", "transfer-encoding"]) headers.delete(name);
          if (origin) headers.set("origin", sourceOrigin);
          // Browser GETs usually carry Referer without Origin. Validate the
          // outside fixture context before mapping its port to the real server.
          const referer = request.headers.get("referer");
          if (referer !== null) {
            try { if (new URL(referer).origin !== url.origin) return Response.json({ error: "Cross-origin fixture access is forbidden" }, { status: 403 }); }
            catch { return Response.json({ error: "Invalid fixture request context" }, { status: 403 }); }
            headers.set("referer", `${sourceOrigin}/`);
          }
          const response = await fetch(`${sourceOrigin}${url.pathname}${url.search}`, { method: request.method, headers, body: request.method === "GET" ? undefined : await request.arrayBuffer(), signal: request.signal, redirect: "error" });
          response.headers.set("X-Maobu-UI-QA", "isolated-script-library; execution-disabled");
          return response;
        }
        if (url.pathname.startsWith("/ui/api/")) {
          const response = await management.dispatch(request, async () => await handleUiRequest(request, launcher, store, options)
            ?? Response.json({ error: "Unknown isolated UI route" }, { status: 404 }));
          if (response) {
            response.headers.set("X-Maobu-UI-QA", "simulated-browser-lifecycle");
            return response;
          }
        }
        if (request.method !== "GET" || url.pathname.startsWith("/api/")) {
          return Response.json({ error: "Only the isolated UI is available in this fixture" }, { status: 404 });
        }
        // Only local production assets are forwarded; external URLs and the
        // compatibility API cannot cause an unexpected real browser operation.
        const response = await fetch(`${sourceOrigin}${url.pathname}${url.search}`, { signal: request.signal, redirect: "error" });
        if (url.pathname === "/" && response.ok) {
          const headers = new Headers(response.headers);
          headers.set("Cache-Control", "no-store");
          headers.append("Set-Cookie", `${workspaceCookieName}=${workspaceSession}; HttpOnly; SameSite=Strict; Path=/ui/api`);
          if (frameless) {
            for (const name of ["Content-Length", "Content-Encoding", "ETag", "Last-Modified"]) headers.delete(name);
            headers.set("X-Maobu-Frameless-QA", "simulated-window-controls");
            return new Response(framelessQaHtml(await response.text()), { status: response.status, headers });
          }
          return new Response(response.body, { status: response.status, headers });
        }
        return response;
      },
    });
    return { root, url: `http://127.0.0.1:${server.port}`, productionOrigin: sourceOrigin, store, management, close, rows, scriptCapability, fixtureScriptId: fixtureScript.id, frameless, signedUpdate: !!preview.signedUpdate, runtimeDownloadProgress: !!preview.runtimeDownloadProgress, mcpConnection: !!mockIntegration, syncSnapshots: !!preview.syncSnapshots, windowControls: frameless ? "simulated" as const : "unavailable" as const };
  } catch (error) {
    await close();
    throw error;
  }
}

async function smoke(fixture: Awaited<ReturnType<typeof createUiQaFixture>>) {
  let capability = "";
  let sessionCookie = "";
  const request = (path: string, options?: RequestInit) => {
    const headers = new Headers(options?.headers);
    if (sessionCookie && !headers.has("cookie")) headers.set("cookie", sessionCookie);
    if (capability && !headers.has("X-Maobu-Workspace-Capability")) headers.set("X-Maobu-Workspace-Capability", capability);
    if (/^\/ui\/api\/settings(?:\/|$)/.test(path)) headers.set("X-Maobu-Settings", "1");
    return fetch(fixture.url + path, { ...options, headers, signal: AbortSignal.timeout(10_000) });
  };
  const read = async (path: string) => {
    const response = await request(path);
    assert.equal(response.status, 200, path);
    return response.json();
  };
  const send = async (method: string, path: string, body: unknown = {}, expected = 200) => {
    const response = await request(path, { method, headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    assert.equal(response.status, expected, `${path}: ${response.status === expected ? "" : await response.clone().text()}`);
    const result = await response.json();
    if (expected < 400) assert.notEqual(result.ok, false, path);
    return result;
  };
  const post = (path: string, body: unknown = {}, expected = 200) => send("POST", path, body, expected);
  const waitJob = async (id: string) => {
    const deadline = Date.now() + 20_000;
    while (Date.now() < deadline) {
      const { job } = await read(`/ui/api/workspace/jobs/${id}`);
      if (["succeeded", "failed"].includes(job.status)) {
        assert.equal(job.status, "succeeded", JSON.stringify(job));
        return job;
      }
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    throw new Error(`Fixture workspace job ${id} timed out`);
  };
  const health = await read("/ui/api/health");
  assert.equal(health.root, fixture.root);
  const appMode = await read("/ui/api/app-mode");
  assert.equal(appMode.eventsStream, true);
  assert.equal(appMode.appLockAvailable, true);
  const sseRes = await request("/ui/api/events", { headers: { Accept: "text/event-stream" } });
  assert.equal(sseRes.status, 200);
  await sseRes.body?.cancel().catch(() => {});
  const metricsSnap = await read("/ui/api/metrics/snapshot");
  assert.equal(metricsSnap.snapshot.profiles.length, 2);
  assert(metricsSnap.snapshot.totals.totalRssBytes > 0);
  const metricsStreamRes = await request("/ui/api/metrics/stream", { headers: { Accept: "text/event-stream" } });
  assert.equal(metricsStreamRes.status, 200);
  await metricsStreamRes.body?.cancel().catch(() => {});
  const policyBefore = await read("/ui/api/profiles/uiqa0001/resource-policy");
  assert.equal(policyBefore.policy.memorySaverMode, "inherit");
  const policyAfter = await send("PATCH", "/ui/api/profiles/uiqa0001/resource-policy", { memorySaverMode: "on" });
  assert.equal(policyAfter.policy.memorySaverMode, "on");
  assert.equal(policyAfter.effective.memorySaver, true);
  assert.equal((await request("/ui/api/workspaces")).status, 401, "Workspace metadata requires a capability");
  assert.equal((await request("/ui/api/workspace/capability")).status, 401, "Capability bootstrap requires a fixture session");
  const browserContext = { referer: `${fixture.url}/`, "sec-fetch-site": "same-origin", accept: "application/json" };
  assert.equal((await request("/ui/api/workspace/capability", { headers: browserContext })).status, 401, "Same-origin browser headers do not replace a session");
  const bootstrap = await request("/");
  assert.equal(bootstrap.status, 200);
  const cookie = bootstrap.headers.get("set-cookie");
  assert.match(cookie ?? "", /^maobu_ui_qa_[a-f0-9]{16}=[a-f0-9]{64}; HttpOnly; SameSite=Strict; Path=\/ui\/api$/);
  sessionCookie = cookie!.split(";")[0]!;
  await bootstrap.arrayBuffer();
  const browserBootstrap = await request("/ui/api/workspace/capability", { headers: browserContext });
  assert.equal(browserBootstrap.status, 200, "Browser GET without Origin must authorize its established session");
  capability = (await browserBootstrap.json()).token;
  assert.match(capability, /^[a-f0-9]{64}$/);
  assert.equal((await request("/ui/api/workspace/capability", { headers: { ...browserContext, cookie: "" } })).status, 401, "Missing session remains unauthorized");
  assert.equal((await request("/ui/api/workspace/capability", { headers: { ...browserContext, cookie: sessionCookie.replace(/=[a-f0-9]+$/, "=" + "0".repeat(64)) } })).status, 401, "Incorrect session remains unauthorized");
  const untrustedContexts: HeadersInit[] = [{ origin: "https://outside.invalid" }, { referer: "https://outside.invalid/" }, { referer: "invalid referer" }, { "sec-fetch-site": "cross-site" }];
  for (const headers of untrustedContexts) {
    assert.equal((await request("/ui/api/workspace/capability", { headers })).status, 403, "A valid session never bypasses the production request boundary");
  }
  assert.equal((await request("/ui/api/workspaces", { headers: { "X-Maobu-Workspace-Capability": "0".repeat(64) } })).status, 401, "A browser session does not replace the workspace capability");
  const catalog = await read("/ui/api/workspaces");
  assert.equal(catalog.currentId, "default");
  assert.equal(catalog.activeId, "default");
  assert.equal(catalog.workspaces.length, 1);
  await send("PATCH", "/ui/api/workspaces/default", { name: "验收工作区", color: "#628ac7", icon: "globe" });
  const separate = (await post("/ui/api/workspaces", { name: "验收独立客户", icon: "briefcase", color: "#638f77" }, 201)).workspace;
  assert.match(separate.id, /^ws_[a-f0-9]{32}$/);
  await send("PATCH", `/ui/api/workspaces/${separate.id}`, { name: "验收独立客户 · 更新" });
  await post("/ui/api/workspaces", { name: "验收独立客户 · 更新" }, 400);
  await post(`/ui/api/workspaces/${separate.id}/archive`, { archived: true });
  await post(`/ui/api/workspaces/${separate.id}/activate`, {}, 404);
  await post(`/ui/api/workspaces/${separate.id}/archive`, { archived: false });
  await post("/ui/api/workspaces/default/archive", { archived: true }, 400);
  await post(`/ui/api/workspaces/${separate.id}/activate`, { closeRunning: false }, 423);
  assert.equal((await read("/ui/api/workspace/overview")).runningCount, 2);
  let roster = await read("/ui/api/profiles");
  assert.equal(roster.profiles.length, fixture.rows);
  assert.equal(roster.profiles.filter((profile: { running: boolean }) => profile.running).length, 2);
  const html = await request("/");
  assert.equal(html.status, 200);
  const sourceHtml = await html.text();
  assert(sourceHtml.includes("<title>猫步·千境</title>"));
  assert.equal(sourceHtml.includes(FRAMELESS_QA_TAG), fixture.frameless);
  const bridge = await request(FRAMELESS_QA_PATH);
  assert.equal(bridge.status, fixture.frameless ? 200 : 404);
  if (fixture.frameless) {
    assert.equal(html.headers.get("X-Maobu-Frameless-QA"), "simulated-window-controls");
    assert(sourceHtml.indexOf(FRAMELESS_QA_TAG) < sourceHtml.indexOf("<title>"));
    assert.doesNotMatch(sourceHtml, new RegExp(fixture.scriptCapability));
    assert.match(html.headers.get("Content-Security-Policy") ?? "", /(?:^|;)\s*script-src 'self'(?:;|$)/);
    assert.match(bridge.headers.get("Content-Type") ?? "", /^text\/javascript\b/);
    assert.equal(bridge.headers.get("Cross-Origin-Resource-Policy"), "same-origin");
    assert.equal((await request(FRAMELESS_QA_PATH, { headers: { origin: "https://outside.invalid" } })).status, 403);
    await smokeFramelessBridge(await bridge.text(), fixture.scriptCapability, fixture.signedUpdate);
  }
  await post("/ui/api/profiles/uiqa0003/open");
  await post("/ui/api/profiles/uiqa0001/close");
  roster = await read("/ui/api/profiles");
  assert.equal(roster.profiles.find((profile: { id: string }) => profile.id === "uiqa0003").running, true);
  assert.equal(roster.profiles.find((profile: { id: string }) => profile.id === "uiqa0001").running, false);
  const created = await post("/ui/api/profiles", { name: "验收新建环境", group: "临时测试", engine: "chromium", chromiumRuntime: "aliasmode" });
  const previewBp = await post("/ui/api/fingerprints/preview", { archetype: "win-workstation-rtx", engine: "chromium", timezone: "Asia/Tokyo", locale: "ja-JP" });
  assert.equal(previewBp.blueprint.archetype, "win-workstation-rtx");
  assert.equal(previewBp.blueprint.dnaColors.length, 6);
  const regenOne = await post(`/ui/api/profiles/${created.id}/regenerate-fingerprint`, {});
  assert.equal(regenOne.id, created.id);
  assert.notEqual(regenOne.fingerprintSeed, regenOne.previousSeed);
  const regenBatch = await post("/ui/api/profiles/regenerate-fingerprint", { ids: [created.id] });
  assert.equal(regenBatch.regenerated.length, 1);
  const fpOverview = await read("/ui/api/settings/fingerprints");
  assert(typeof fpOverview.fleet?.score === "number" && Array.isArray(fpOverview.fleet?.findings));
  const healRes = await post("/ui/api/settings/fingerprints/heal", { action: "heal-all" });
  assert.equal(healRes.action, "heal-all");
  assert(typeof healRes.fleet?.score === "number");
  const totpRes = await read("/ui/api/profiles/uiqa0001/totp");
  assert.match(totpRes.code ?? "", /^\d{6}$/);
  assert.equal(totpRes.period, 30);
  assert(typeof totpRes.secondsRemaining === "number" && totpRes.secondsRemaining >= 1 && totpRes.secondsRemaining <= 30);
  const cookieSummary = await read("/ui/api/profiles/uiqa0001/cookies/summary");
  assert.equal(cookieSummary.ok, true);
  assert.equal(cookieSummary.profileId, "uiqa0001");
  assert.equal(cookieSummary.totalCount, 8);
  assert.equal(cookieSummary.expiredCount, 2);
  assert.equal(cookieSummary.domainStats.length, 4);
  assert(!JSON.stringify(cookieSummary).includes("qa_synthetic_"), "Cookie summary must never expose cookie values");
  const cookieExportJson = await post("/ui/api/profiles/uiqa0001/cookies/export", { format: "json", excludeExpired: true });
  assert.equal(cookieExportJson.format, "json");
  assert.equal(cookieExportJson.count, 6);
  assert.equal(JSON.parse(cookieExportJson.content).length, 6);
  const cookieExportNetscape = await post("/ui/api/profiles/uiqa0001/cookies/export", { format: "netscape", excludeExpired: false });
  assert.equal(cookieExportNetscape.format, "netscape");
  assert.equal(cookieExportNetscape.count, 8);
  assert(cookieExportNetscape.content.includes("# Netscape HTTP Cookie File"));
  const batchOpenRes = await post("/ui/api/profiles/open-url-batch", {
    ids: ["uiqa0001", "uiqa0003"],
    urls: ["https://x.com", "https://github.com"],
    staggerMs: 0,
  });
  assert.equal(batchOpenRes.succeededCount, 2);
  assert.equal(batchOpenRes.failedCount, 0);
  assert.equal(batchOpenRes.results.find((r: { id: string }) => r.id === "uiqa0001")?.started, true);
  assert.equal(batchOpenRes.results.find((r: { id: string }) => r.id === "uiqa0003")?.started, false);
  await post("/ui/api/profiles/uiqa0001/close");
  const batchPreview = await post("/ui/api/profiles/batch-create", {
    count: 3,
    namePattern: "QA-Matrix-{index}",
    startNumber: 1,
    engine: "chromium",
    chromiumRuntime: "aliasmode",
    archetypeMode: "diverse-desktop",
    proxyBindMode: "vault-1to1",
    dryRun: true,
  });
  assert.equal(batchPreview.rows.length, 3);
  assert.equal(batchPreview.summary.uniqueSeeds, 3);
  const batchReal = await post("/ui/api/profiles/batch-create", {
    count: 2,
    namePattern: "QA-BatchReal-{index}",
    startNumber: 1,
    engine: "chromium",
    chromiumRuntime: "aliasmode",
    archetypeMode: "diverse-desktop",
    proxyBindMode: "none",
    dryRun: false,
  });
  assert.equal(batchReal.createdIds?.length, 2);
  const batchCreatedIds = batchReal.createdIds as string[];
  await post("/ui/api/profiles/delete", { ids: batchCreatedIds });
  await post("/ui/api/trash/purge", { ids: batchCreatedIds });
  const vaultIntel = await read("/ui/api/proxy-vault/intel");
  assert(typeof vaultIntel.intel?.isolationScore === "number");
  const autoMatchPreview = await post("/ui/api/proxy-vault/auto-match", { dryRun: true });
  assert(Array.isArray(autoMatchPreview.pairs) && autoMatchPreview.pairs.length >= 1);
  const dedupePreview = await post("/ui/api/proxy-vault/dedupe", { dryRun: true });
  assert(dedupePreview.duplicateGroups >= 1 && Array.isArray(dedupePreview.removableIds) && dedupePreview.removableIds.length >= 1);
  const exportPreview = await post("/ui/api/proxy-vault/export", { format: "redacted" });
  assert(exportPreview.count >= 6);
  await post(`/ui/api/profiles/${created.id}/update`, { set: { name: "验收编辑环境", group: "国内运营", proxy: "192.0.2.99:8080", proxyType: "http" } });
  assert.equal((await read(`/ui/api/profiles/${created.id}`)).profile.name, "验收编辑环境");
  await post("/ui/api/proxy/check", { proxy: { type: "http", host: "192.0.2.99", port: "8080" } });
  await post("/ui/api/profiles/delete", { ids: [created.id] });
  assert((await read("/ui/api/trash")).profiles.some((profile: { id: string }) => profile.id === created.id));
  await post("/ui/api/trash/restore", { ids: [created.id] });
  assert.equal((await read("/ui/api/profiles")).profiles.length, fixture.rows + 1);
  assert.equal((await read("/ui/api/extensions")).extensions.length, 2);
  const groupDefaults = await read("/ui/api/groups/extensions");
  assert.deepEqual(groupDefaults.groups.map((group: { name: string }) => group.name).sort(), [...new Set(examples.map(example => example.group))].sort(), "All three fixture groups must be editable in extension defaults");
  assert.deepEqual((await read("/ui/api/runtime-downloads")).downloads, fixture.runtimeDownloadProgress ? syntheticRuntimeDownloads : []);
  if (fixture.mcpConnection) {
    const setup = await read("/ui/api/settings/integrations");
    assert.equal(setup.integration.status, "ready");
    const probe = await request("/ui/api/settings/integrations/probe", { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
    assert.equal(probe.headers.get("X-Maobu-UI-QA"), "simulated-mcp-probe");
    assert.equal((await probe.json()).probe.toolCount, setup.integration.tools.length);
  }
  if (fixture.syncSnapshots) {
    const { files } = await read("/ui/api/settings/sync/files");
    assert.equal(files.length, 3);
    const reviewCounts = [];
    for (const file of files) {
      const review = await request("/ui/api/settings/sync/preview", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ fileName: file.fileName, password: QA_SNAPSHOT_PASSWORD }) });
      assert.equal(review.status, 200);
      const { preview } = await review.json();
      assert.equal(preview.conflictCount, 1);
      reviewCounts.push(preview.newCount);
    }
    assert.deepEqual(reviewCounts.sort((a, b) => a - b), [0, 0, 1]);
  }
  const script = await request("/ui/api/scripts/run", { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
  assert.equal(script.status, 503, "The browser fixture must not execute scripts");
  assert.match(fixture.scriptCapability, /^[a-f0-9]{64}$/);
  assert.notEqual(fixture.scriptCapability, health.instance);
  assert.notEqual(fixture.scriptCapability, capability);
  const scriptRequest = (path: string, options: RequestInit = {}, token = fixture.scriptCapability) => {
    const headers = new Headers(options.headers);
    headers.set("authorization", `Bearer ${token}`);
    headers.set("origin", fixture.url);
    if (options.body) headers.set("content-type", "application/json");
    return request(path, { ...options, headers });
  };
  assert.equal((await request("/ui/api/scripts")).status, 401, "Script source requires its own fixture capability");
  assert.equal((await scriptRequest("/ui/api/scripts", {}, "invalid-fixture-token")).status, 401);
  assert.equal((await request("/ui/api/scripts", { headers: { origin: "https://outside.invalid", authorization: `Bearer ${fixture.scriptCapability}` } })).status, 403);
  assert.equal((await request("/ui/api/scripts", { headers: { referer: `${fixture.url}/`, authorization: `Bearer ${fixture.scriptCapability}`, "sec-fetch-site": "same-origin" } })).status, 200, "Browser GET context maps only after same-origin validation");
  for (const referer of ["https://outside.invalid/", "not a valid URL"]) {
    assert.equal((await request("/ui/api/scripts", { headers: { referer, authorization: `Bearer ${fixture.scriptCapability}` } })).status, 403, "Foreign or malformed Referer is never rewritten into a trusted origin");
  }
  const scriptList = await scriptRequest("/ui/api/scripts");
  assert.equal(scriptList.status, 200);
  const library = await scriptList.json();
  assert.equal(library.scripts.length, 1);
  assert.equal(library.scripts[0].id, fixture.fixtureScriptId);
  assert.equal(library.scripts[0].source, undefined, "Library summaries do not expose source text");
  const scriptInput = { name: "脚本库 CRUD 验收", description: "保存在隔离库中，不执行。", language: "javascript", source: "void 0;\n" };
  const addedResponse = await scriptRequest("/ui/api/scripts", { method: "POST", body: JSON.stringify(scriptInput) });
  assert.equal(addedResponse.status, 200);
  const addedScript = (await addedResponse.json()).script;
  assert.equal(addedScript.revision, 1);
  const scriptPath = `/ui/api/scripts/${addedScript.id}`;
  assert.equal((await (await scriptRequest(scriptPath)).json()).script.source, scriptInput.source);
  const editedResponse = await scriptRequest(scriptPath, { method: "PATCH", body: JSON.stringify({ ...scriptInput, name: "脚本库 CRUD · 已编辑", expectedRevision: addedScript.revision }) });
  assert.equal(editedResponse.status, 200, editedResponse.status === 200 ? undefined : await editedResponse.clone().text());
  const editedScript = (await editedResponse.json()).script;
  assert.equal(editedScript.revision, 2);
  assert.equal(editedScript.name, "脚本库 CRUD · 已编辑");
  assert.equal((await scriptRequest(scriptPath, { method: "DELETE", body: JSON.stringify({ expectedRevision: editedScript.revision }) })).status, 200);
  assert.equal((await scriptRequest(scriptPath)).status, 404);
  const runStatus = await scriptRequest("/ui/api/scripts/run");
  assert.equal(runStatus.status, 200);
  assert.equal((await runStatus.json()).run, null);
  const templateRes = await scriptRequest("/ui/api/scripts/templates");
  assert.equal(templateRes.status, 200);
  assert.equal((await templateRes.json()).templates.length, 7);
  assert.equal((await scriptRequest("/ui/api/scripts/python-runtime")).status, 200);
  for (const path of ["/ui/api/scripts/run", "/ui/api/scripts/stop", "/ui/api/scripts/python-runtime", "/ui/api/runtime/install", "/ui/api/runtimes/python/install"]) {
    const blocked = await scriptRequest(path, { method: "POST", body: JSON.stringify({ scriptId: fixture.fixtureScriptId, profileIds: ["uiqa0001"], inputs: {}, useCredentials: false }) });
    assert.equal(blocked.status, 503, `${path} must remain disabled even with a valid script capability`);
    const innerBlocked = await fetch(fixture.productionOrigin + path, { method: "POST", headers: { authorization: `Bearer ${fixture.scriptCapability}`, "content-type": "application/json" }, body: JSON.stringify({ scriptId: fixture.fixtureScriptId, profileIds: ["uiqa0001"], inputs: {}, useCredentials: false }), signal: AbortSignal.timeout(10_000) });
    assert.equal(innerBlocked.status, 503, `The internal production port must also block ${path}`);
  }
  assert.equal((await (await scriptRequest("/ui/api/scripts/run")).json()).run, null, "Blocked actions must not create a script run");
  assert.equal(JSON.parse(readFileSync(join(fixture.root, "custom-scripts", "local.json"), "utf8")).length, 1);

  // Use real close routes, maintenance checks, snapshot/archive handlers and the
  // capability-protected download. No native restart or browser process is faked.
  for (const profile of (await read("/ui/api/profiles")).profiles) {
    if (profile.running) await post(`/ui/api/profiles/${profile.id}/close`);
  }
  assert.equal((await read("/ui/api/workspace/overview")).runningCount, 0);
  const backupPassword = "isolated-ui-qa-backup-password";
  const backup = await waitJob((await post("/ui/api/workspace/backups", { password: backupPassword }, 202)).job.id);
  const records = (await read("/ui/api/workspace/backups")).backups;
  assert.equal(records.length, 1);
  assert.equal(records[0].path, undefined, "API must not expose arbitrary local backup paths");
  assert.equal(records[0].id, backup.result.backupId);
  assert.equal(records[0].encrypted, true);
  const download = await request(`/ui/api/workspace/backups/${records[0].id}/download`);
  assert.equal(download.status, 200);
  const archive = Buffer.from(await download.arrayBuffer());
  const sha256 = createHash("sha256").update(archive).digest("hex");
  assert.equal(download.headers.get("X-Backup-SHA256"), sha256);
  assert.equal(records[0].sha256, sha256);
  assert.equal(Number(download.headers.get("Content-Length")), archive.length);
  const restored = await waitJob((await post("/ui/api/workspace/restore", { backupId: records[0].id, name: "验收恢复副本", password: backupPassword }, 202)).job.id);
  const restoredId = restored.result.workspaceId;
  assert.match(restoredId, /^ws_[a-f0-9]{32}$/);
  const restoredRoot = fixture.management.catalog.pathFor(restoredId);
  const restoredStore = new ProfileStore(join(restoredRoot, "profiles.sqlite"));
  try {
    assert.equal(restoredStore.count(), fixture.rows + 1);
    assert.equal(restoredStore.getProfile(created.id)?.name, "验收编辑环境");
    assert.equal(restoredStore.listLaunches().length, 0);
    for (const extension of restoredStore.listExtensions()) assert(extension.loadDir.startsWith(join(restoredRoot, "extensions")));
  } finally { restoredStore.close(); }
  assert.equal(readFileSync(join(restoredRoot, "profiles", "uiqa0001", "qa-session.bin"), "utf8"), readFileSync(join(fixture.root, "profiles", "uiqa0001", "qa-session.bin"), "utf8"));
  assert.equal(fixture.store.count(), fixture.rows + 1);
  assert.equal((await read("/ui/api/workspaces")).currentId, "default");
  const activation = await post(`/ui/api/workspaces/${separate.id}/activate`, {});
  assert.equal(activation.restartRequired, true);
  assert.equal((await read("/ui/api/workspaces")).activeId, separate.id);
  await post("/ui/api/workspaces/activation/cancel");
  assert.equal((await read("/ui/api/workspaces")).activeId, "default");
  const savedCatalog = JSON.parse(readFileSync(join(fixture.root, "desktop-workspaces.json"), "utf8"));
  assert.equal(savedCatalog.workspaces.find((item: { id: string }) => item.id === "default").name, "验收工作区");

  const capture = await request("/__qa/capture");
  assert.equal(capture.status, 200);
  const formHtml = await capture.text();
  for (const text of ['aria-label="截图数据"', 'aria-label="截图名称"', 'value="workbench"', "保存截图"]) assert(formHtml.includes(text));
  const saveCapture = (name: string, image: string, origin: string | null = fixture.url) => {
    const body = new FormData(); body.set("name", name); body.set("image", image);
    return request("/__qa/capture", { method: "POST", headers: origin ? { origin } : {}, body });
  };
  // Header-shaped fixture bytes test the route's JPEG marker contract; this is
  // deliberately not presented as an actual application screenshot.
  const jpeg = Buffer.from("ffd8ffe000104a46494600010100000100010000ffd9", "hex");
  const encoded = jpeg.toString("base64");
  assert.equal((await saveCapture("missing-origin", encoded, null)).status, 403);
  assert.equal((await saveCapture("foreign-origin", encoded, "https://outside.invalid")).status, 403);
  const outside = resolve(fixture.root, "..", "outside-capture.jpg");
  const outsideExisted = existsSync(outside);
  for (const name of ["../outside-capture", "a/b", "a\\b", "..", "a".repeat(51)]) assert.equal((await saveCapture(name, encoded)).status, 400);
  assert.equal(existsSync(outside), outsideExisted, "Capture must not write outside its fixture root");
  assert.equal((await saveCapture("bad-base64", "not base64")).status, 400);
  assert.equal((await saveCapture("not-jpeg", Buffer.from("PNG").toString("base64"))).status, 400);
  const tooLarge = Buffer.alloc(MAX_CAPTURE_BYTES + 1);
  tooLarge.set([0xff, 0xd8, 0xff]); tooLarge.set([0xff, 0xd9], tooLarge.length - 2);
  assert.equal((await saveCapture("too-large", tooLarge.toString("base64"))).status, 413);
  const saved = await saveCapture("smoke-capture", encoded);
  assert.equal(saved.status, 200);
  const result = await saved.json();
  assert.equal(result.ok, true);
  assert.equal(result.path, join(fixture.root, "smoke-capture.jpg"));
  assert.deepEqual(readFileSync(result.path), jpeg);
  assert.equal((await saveCapture("smoke-capture", encoded)).status, 409, "Existing files must not be overwritten");
}

if (import.meta.main) {
  const rowIndex = process.argv.indexOf("--rows");
  const fixture = await createUiQaFixture(rowIndex < 0 ? 8 : Number(process.argv[rowIndex + 1]), { frameless: process.argv.includes("--frameless"), fingerprintEvidence: process.argv.includes("--fingerprint-evidence"), signedUpdate: process.argv.includes("--signed-update"), runtimeDownloadProgress: process.argv.includes("--runtime-download-progress"), mcpConnection: process.argv.includes("--mcp-connection"), syncSnapshots: process.argv.includes("--sync-snapshots") });
  const stop = () => { void fixture.close().then(() => process.exit(0)); };
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
  console.log(JSON.stringify({ fixture: "isolated-ui-qa", url: fixture.url, root: fixture.root, rows: fixture.rows, running: 2, browserLifecycle: "simulated", proxyChecks: "simulated", proxyDiscovery: "simulated; [::1]:18080 is the only fixture listener", signedUpdates: fixture.signedUpdate ? "simulated check; install disabled" : "disabled", scripts: "isolated library CRUD enabled; execution and runtime installation disabled", runtimeDownloads: fixture.runtimeDownloadProgress ? "simulated transfer progress; no downloads" : "idle", mcpConnection: fixture.mcpConnection ? "simulated setup and handshake; no helper process" : "setup info only", syncSnapshots: fixture.syncSnapshots ? "three encrypted files with synthetic profiles" : "disabled", frameless: fixture.frameless, windowControls: fixture.windowControls, externalResources: "simulated", fingerprintMeasurements: process.argv.includes("--fingerprint-evidence") ? "synthetic layout observations without local provenance" : "not sampled" }));
  if (process.argv.includes("--smoke")) {
    try {
      await smoke(fixture);
      console.log("UI QA smoke passed: production HTML, isolated data, script capability/library CRUD and group defaults, execution/runtime rejection, lifecycle, workspace catalog, real backup/download SHA/restore, proxy, trash, capture validation and no engine downloads.");
    } finally {
      await fixture.close();
    }
  }
}
