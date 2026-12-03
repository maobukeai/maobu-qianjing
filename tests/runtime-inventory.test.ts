import { afterEach, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve, sep } from "node:path";
import { defaultChromiumRuntime, managedChromiumLocation } from "../src/aliasmode-chromium.ts";
import { handleFeatureSettingsRequest } from "../src/feature-settings.ts";
import { firefoxBuildForHost, firefoxInstallDirectoryPrefix } from "../src/firefox-install.ts";
import { FIREFOX_MANAGED_RECORD, firefoxManagedDirectory } from "../src/firefox-managed.ts";
import { Launcher } from "../src/launcher.ts";
import { trackRuntimeDownload } from "../src/runtime-download.ts";
import {
  getBrowserRuntimeInventory,
  inspectBrowserRuntimeInventory,
  removeBrowserRuntimeCache,
  verifyBrowserRuntimeCache,
  type BrowserRuntimeInventory,
  type RuntimeInventoryDeployment,
} from "../src/runtime-inventory.ts";
import type { ProfileStore } from "../src/store.ts";
import { serveDashboard } from "../src/web.ts";

const fixtureParent = join(realpathSync(tmpdir()), "maobu-runtime-inventory-tests");
const fixtures: string[] = [];
function fixture() {
  mkdirSync(fixtureParent, { recursive: true });
  const root = mkdtempSync(join(fixtureParent, "inventory-"));
  fixtures.push(root);
  return root;
}
afterEach(() => {
  for (const root of fixtures.splice(0)) {
    if (!resolve(root).startsWith(fixtureParent + sep) || !basename(root).startsWith("inventory-") || realpathSync(root) !== root) {
      throw new Error("Runtime inventory fixture cleanup escaped its parent");
    }
    rmSync(root, { recursive: true, force: true });
  }
});

function deployment(runtimeRoot: string, platform: NodeJS.Platform = "win32", arch = "x64", env: NodeJS.ProcessEnv = {}): RuntimeInventoryDeployment {
  return { runtimeRoot, platform, arch, cloakSource: "managed", firefoxSource: "managed",
    chromiumDefault: defaultChromiumRuntime(platform, arch, env) ? "aliasmode-chromium" : "cloakbrowser" };
}
const states = (inventory: BrowserRuntimeInventory) => inventory.runtimes.map(runtime => runtime.cache);
const fakeStore = new Proxy({} as ProfileStore, { get() { throw new Error("Inventory must not access profile data"); } });
const fakeLauncher = new Proxy({} as Launcher, { get() { throw new Error("Inventory must not invoke a launcher"); } });

test("static catalog reports platform pins and the real omitted-runtime policy without accessing its cache root", () => {
  const expected = [
    ["win32", "x64", [true, true, true], "aliasmode-chromium", "aliasmode-chromium", "146.0.7680.177.5"],
    ["linux", "x64", [true, true, true], "aliasmode-firefox", "aliasmode-chromium", "146.0.7680.177.5"],
    ["darwin", "arm64", [true, true, true], "aliasmode-firefox", "aliasmode-chromium", "145.0.7632.109.2"],
    ["darwin", "x64", [false, true, true], "aliasmode-firefox", "cloakbrowser", "145.0.7632.109.2"],
    ["linux", "arm64", [false, false, false], "aliasmode-firefox", "cloakbrowser", "146.0.7680.177.5"],
    ["win32", "arm64", [false, false, false], "cloakbrowser", "cloakbrowser", "146.0.7680.177.5"],
  ] as const;
  for (const [platform, arch, supported, defaultRuntime, chromiumDefault, cloakPin] of expected) {
    const source = { ...deployment("unused", platform, arch), get runtimeRoot(): string { throw new Error("Static catalog touched the cache root"); } };
    const result = getBrowserRuntimeInventory(source);
    expect(result.host).toEqual({ platform, arch });
    expect(result.checked).toBe(false);
    expect(result.runtimes.map(runtime => runtime.hostSupported)).toEqual([...supported]);
    expect(result.runtimes.map(runtime => runtime.pinnedVersion)).toEqual(["155.0.8059.85-aliasmode.5", cloakPin, "156.0.1-beta.36"]);
    expect(result.defaultRuntime).toBe(defaultRuntime);
    expect(result.chromiumDefault).toBe(chromiumDefault);
    expect(states(result)).toEqual(supported.map(value => value ? "not-checked" : "not-applicable"));
  }
});

test("Launcher snapshots its real cache root and configured sources without exposing executable paths", () => {
  const key = "CLOAKBROWSER_BINARY_PATH";
  const previous = process.env[key];
  process.env[key] = "private-configured-cloak-path";
  try {
    const runtimeRoot = join(fixture(), "shared-home", "runtimes");
    const launcher = new Launcher({ store: { listLaunches: () => [] } as unknown as ProfileStore,
      chromiumRuntimeRoot: runtimeRoot, hostPlatform: "darwin", hostArch: "arm64", firefoxBinaryPath: "private-configured-firefox-path" });
    const snapshot = launcher.browserRuntimeDeployment;
    expect(snapshot.runtimeRoot).toBe(runtimeRoot);
    expect(Object.isFrozen(snapshot)).toBe(true);
    expect(snapshot.chromiumDefault).toBe("cloakbrowser");
    const inventory = getBrowserRuntimeInventory(snapshot);
    expect(inventory.defaultRuntime).toBe("aliasmode-firefox");
    expect(inventory.runtimes.map(row => row.source)).toEqual(["managed", "configured", "configured"]);
    expect(states(inventory)).toEqual(["not-checked", "not-applicable", "not-applicable"]);
    expect(JSON.stringify(inventory)).not.toContain("private-configured-");
    expect(existsSync(runtimeRoot)).toBe(false);
  } finally {
    if (previous === undefined) delete process.env[key]; else process.env[key] = previous;
  }
});

test("explicit inspection leaves a missing cache root absent and skips UNC roots", async () => {
  const runtimeRoot = join(fixture(), "shared-home", "runtimes");
  const result = await inspectBrowserRuntimeInventory(deployment(runtimeRoot));
  expect(result.checked).toBe(true);
  expect(states(result)).toEqual(["missing", "missing", "missing"]);
  expect(existsSync(dirname(runtimeRoot))).toBe(false);
  const network = await inspectBrowserRuntimeInventory(deployment("\\\\not-a-local-host.invalid\\private-share\\runtimes"));
  expect(states(network)).toEqual(["not-checked", "not-checked", "not-checked"]);
  expect(JSON.stringify(network)).not.toContain("private-share");
});

function putChromium(root: string, runtime: "aliasmode" | "cloakbrowser", directoryOnly = false) {
  const location = managedChromiumLocation(runtime, "win32", "x64")!;
  const path = join(root, location.directory, location.executable);
  if (directoryOnly) mkdirSync(path, { recursive: true });
  else { mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, "synthetic, deliberately unverified bytes"); }
  return path;
}
function firefoxFixture(root: string) {
  const build = firefoxBuildForHost("win32", "x64");
  const directory = join(root, firefoxManagedDirectory("win32", "x64"));
  const installParent = join(directory, "browser");
  mkdirSync(installParent, { recursive: true });
  const installed = basename(mkdtempSync(join(installParent, firefoxInstallDirectoryPrefix("win32", "x64"))));
  const record = join(directory, FIREFOX_MANAGED_RECORD);
  const relative = `browser/${installed}/${build.executablePath}`;
  const executable = join(directory, relative);
  mkdirSync(dirname(executable), { recursive: true });
  writeFileSync(executable, "synthetic Firefox bytes");
  writeFileSync(record, JSON.stringify({ path: relative.replaceAll("/", "\\"), sha256: build.executableSha256 }));
  return { build, directory, record, executable, relative };
}

test("fixed candidates distinguish found files, an incomplete cache, and uninspected configured sources", async () => {
  const root = join(fixture(), "shared-home", "runtimes");
  const source = deployment(root);
  putChromium(root, "aliasmode");
  putChromium(root, "cloakbrowser", true);
  firefoxFixture(root);
  expect(states(getBrowserRuntimeInventory(source))).toEqual(["not-checked", "not-checked", "not-checked"]);
  expect(states(await inspectBrowserRuntimeInventory(source))).toEqual(["present-unverified", "incomplete", "present-unverified"]);
  const configured = await inspectBrowserRuntimeInventory({ ...source, cloakSource: "bundled", firefoxSource: "configured" });
  expect(states(configured)).toEqual(["present-unverified", "not-applicable", "not-applicable"]);
});

test("Firefox records must be bounded and point to the exact pinned installer layout", async () => {
  const root = join(fixture(), "runtimes");
  const source = deployment(root);
  const firefox = firefoxFixture(root);
  const sha256 = firefox.build.executableSha256;
  for (const invalid of ["not-json", " ".repeat(4097), "null", "[]",
    JSON.stringify({ path: firefox.relative, sha256: "a".repeat(64) }),
    JSON.stringify({ path: firefox.relative, sha256, unexpected: true }),
    JSON.stringify({ path: firefox.executable, sha256 }),
    JSON.stringify({ path: `../${firefox.relative}`, sha256 }),
    JSON.stringify({ path: firefox.relative.replace("aliasmode.exe", "other.exe"), sha256 }),
    JSON.stringify({ path: firefox.relative.replace("aliasmode.exe", "../aliasmode.exe"), sha256 }),
  ]) {
    writeFileSync(firefox.record, invalid);
    const row = (await inspectBrowserRuntimeInventory(source)).runtimes[2]!;
    expect(row.cache).toBe("incomplete");
    expect(JSON.stringify(row)).not.toContain(sha256);
  }
});

test("cache checks stop at linked components rather than inspecting their target", async () => {
  const home = fixture();
  const root = join(home, "runtimes");
  const outside = join(home, "not-the-cache");
  const firefox = firefoxFixture(root);
  mkdirSync(outside);
  writeFileSync(join(outside, firefox.build.executablePath), "outside the fixed runtime path");
  const installed = dirname(firefox.executable);
  if (!resolve(installed).startsWith(home + sep) || realpathSync(installed) !== installed) throw new Error("Unsafe link fixture setup");
  rmSync(installed, { recursive: true });
  symlinkSync(outside, installed, process.platform === "win32" ? "junction" : "dir");
  expect((await inspectBrowserRuntimeInventory(deployment(root))).runtimes[2]?.cache).toBe("unreadable");
  const linkedParent = join(home, "linked-parent");
  symlinkSync(root, linkedParent, process.platform === "win32" ? "junction" : "dir");
  expect(states(await inspectBrowserRuntimeInventory(deployment(join(linkedParent, "missing-child"))))).toEqual(["unreadable", "unreadable", "unreadable"]);
});

test("real dashboard settings routes guard static GET and explicit cache POST before accessing local paths", async () => {
  const root = join(fixture(), "workspace-home", "runtimes");
  putChromium(root, "aliasmode");
  let reads = 0;
  const source = { ...deployment(root), get runtimeRoot() { reads++; return root; } };
  const server = serveDashboard({ port: 0, store: fakeStore, launcher: fakeLauncher, runtimeInventory: source, log: () => {} });
  const origin = `http://127.0.0.1:${server.port}`;
  const path = `${origin}/ui/api/settings/runtimes`;
  const settingsHeader = { "X-Maobu-Settings": "1", Origin: origin };
  const post = (body: string, headers = settingsHeader, suffix = "") => fetch(`${path}/inspect${suffix}`, {
    method: "POST", headers: { "Content-Type": "application/json", ...headers }, body,
  });
  try {
    expect((await fetch(path)).status).toBe(403);
    expect((await post("{}", { ...settingsHeader, Origin: "https://outside.invalid" })).status).toBe(403);
    expect((await fetch(`${path}/inspect`, { headers: settingsHeader })).status).toBe(405);
    const rejected = await post('{"runtimeRoot":"private-request-path"}');
    expect(rejected.status).toBe(400);
    expect(await rejected.text()).not.toContain("private-request-path");
    expect((await post("{}", settingsHeader, "?runtimeRoot=ignored")).status).toBe(400);
    expect((await post("[]")).status).toBe(400);
    expect(reads).toBe(0);
    const listed = await fetch(path, { headers: settingsHeader });
    expect(listed.status).toBe(200);
    expect(listed.headers.get("cache-control")).toBe("no-store");
    const catalog = await listed.json() as { inventory: BrowserRuntimeInventory };
    expect(catalog.inventory.checked).toBe(false);
    expect(states(catalog.inventory)).toEqual(["not-checked", "not-checked", "not-checked"]);
    expect(reads).toBe(0);
    const inspected = await post("{}");
    expect(inspected.status).toBe(200);
    const json = await inspected.text();
    const checked = JSON.parse(json) as { inventory: BrowserRuntimeInventory };
    expect(checked.inventory.checked).toBe(true);
    expect(states(checked.inventory)).toEqual(["present-unverified", "missing", "missing"]);
    expect(json).not.toContain("workspace-home");
    expect(json).not.toContain("chrome.exe");
    expect(reads).toBe(1);
  } finally { server.stop(true); }
});

test("inspection reports cache byte sizes and removal deletes only unlinked inactive managed runtimes", async () => {
  const home = fixture();
  const root = join(home, "runtimes");
  const source = deployment(root);
  const chromiumExe = putChromium(root, "aliasmode");
  const firefox = firefoxFixture(root);

  const before = await inspectBrowserRuntimeInventory(source);
  expect(before.runtimes[0]?.sizeBytes).toBeGreaterThan(0);
  expect(before.runtimes[2]?.sizeBytes).toBeGreaterThan(0);

  // Blocked when an active browser or active download uses this runtime.
  await expect(removeBrowserRuntimeCache(source, "aliasmode-chromium", { runningBinaries: [chromiumExe] }))
    .rejects.toThrow("Close running browsers using this runtime before removing its cache.");
  await expect(removeBrowserRuntimeCache(source, "aliasmode-firefox", {
    activeDownloads: [{ runtime: "firefox", receivedBytes: 10, totalBytes: 100 }],
  })).rejects.toThrow("Wait for the browser download to finish before removing this cache.");
  expect(existsSync(chromiumExe)).toBe(true);

  // Linked folder outside the runtime root must stay untouched.
  const outside = join(home, "outside-keep");
  mkdirSync(outside);
  writeFileSync(join(outside, "keep.txt"), "safe");
  symlinkSync(outside, join(dirname(chromiumExe), "ext-link"), process.platform === "win32" ? "junction" : "dir");

  const afterRemove = await removeBrowserRuntimeCache(source, "aliasmode-chromium");
  expect(afterRemove.runtimes[0]?.cache).toBe("missing");
  expect(afterRemove.runtimes[0]?.sizeBytes).toBeUndefined();
  expect(existsSync(dirname(chromiumExe))).toBe(false);
  expect(existsSync(join(outside, "keep.txt"))).toBe(true);
  expect(existsSync(firefox.executable)).toBe(true);
});

test("POST /ui/api/settings/runtimes/remove validates requests, blocks running launches, and updates cache state", async () => {
  const root = join(fixture(), "workspace-home", "runtimes");
  const source = deployment(root);
  const chromiumExe = putChromium(root, "aliasmode");
  const firefox = firefoxFixture(root);
  let launches: Array<{ binaryPath?: string; engine?: "chromium" | "firefox" }> = [
    { binaryPath: chromiumExe, engine: "chromium" },
  ];
  const launchStore = { listLaunches: () => launches } as unknown as ProfileStore;
  const server = serveDashboard({ port: 0, store: launchStore, launcher: fakeLauncher, runtimeInventory: source, log: () => {} });
  const origin = `http://127.0.0.1:${server.port}`;
  const settingsHeader = { "X-Maobu-Settings": "1", Origin: origin, "Content-Type": "application/json" };
  try {
    expect((await fetch(`${origin}/ui/api/settings/runtimes/remove`, { method: "GET", headers: settingsHeader })).status).toBe(405);
    expect((await fetch(`${origin}/ui/api/settings/runtimes/remove`, {
      method: "POST", headers: settingsHeader, body: JSON.stringify({ id: "unknown-runtime" }),
    })).status).toBe(400);

    const blocked = await fetch(`${origin}/ui/api/settings/runtimes/remove`, {
      method: "POST", headers: settingsHeader, body: JSON.stringify({ id: "aliasmode-chromium" }),
    });
    expect(blocked.status).toBe(409);
    expect(existsSync(chromiumExe)).toBe(true);

    launches = [];
    const removed = await fetch(`${origin}/ui/api/settings/runtimes/remove`, {
      method: "POST", headers: settingsHeader, body: JSON.stringify({ id: "aliasmode-firefox" }),
    });
    expect(removed.status).toBe(200);
    const body = await removed.json() as { ok: boolean; inventory: BrowserRuntimeInventory };
    expect(body.ok).toBe(true);
    expect(body.inventory.runtimes[2]?.cache).toBe("missing");
    expect(existsSync(firefox.executable)).toBe(false);
  } finally { server.stop(true); }
});

test("verifyBrowserRuntimeCache distinguishes verified vs corrupted hashes with symlink/UNC guards and no path/hash leaks", async () => {
  const home = fixture();
  const root = join(home, "workspace-secret-root", "runtimes");
  const source = deployment(root);
  const chromiumExe = putChromium(root, "aliasmode");
  putChromium(root, "cloakbrowser");
  const firefox = firefoxFixture(root);

  const syntheticChromiumHash = createHash("sha256").update("synthetic, deliberately unverified bytes").digest("hex");
  const syntheticFirefoxHash = createHash("sha256").update("synthetic Firefox bytes").digest("hex");

  // Without hash overrides, synthetic bytes mismatch pinned hashes -> corrupted.
  const tampered = await verifyBrowserRuntimeCache(source);
  expect(tampered.checked).toBe(true);
  expect(states(tampered)).toEqual(["corrupted", "corrupted", "corrupted"]);
  expect(JSON.stringify(tampered)).not.toContain("workspace-secret-root");
  expect(JSON.stringify(tampered)).not.toContain(syntheticChromiumHash);
  expect(JSON.stringify(tampered)).not.toContain(firefox.build.executableSha256);

  // Single-target verify hashes only the targeted runtime and keeps others stat-only.
  const single = await verifyBrowserRuntimeCache(source, "aliasmode-chromium", {
    expectedSha256ById: { "aliasmode-chromium": syntheticChromiumHash },
  });
  expect(states(single)).toEqual(["verified", "present-unverified", "present-unverified"]);
  expect(single.runtimes[0]?.sizeBytes).toBeGreaterThan(0);

  // Verify all with matching hashes for chromium + firefox and mismatch for cloakbrowser.
  const mixed = await verifyBrowserRuntimeCache(source, undefined, {
    expectedSha256ById: {
      "aliasmode-chromium": syntheticChromiumHash,
      "aliasmode-firefox": syntheticFirefoxHash,
    },
  });
  expect(states(mixed)).toEqual(["verified", "corrupted", "verified"]);

  // UNC roots are skipped safely without touching the network.
  const network = await verifyBrowserRuntimeCache(deployment("\\\\not-a-local-host.invalid\\private-share\\runtimes"));
  expect(states(network)).toEqual(["not-checked", "not-checked", "not-checked"]);
  expect(JSON.stringify(network)).not.toContain("private-share");

  // Symlinked/junctioned runtime directory fails closed as unreadable.
  const linkedParent = join(home, "linked-verify-parent");
  symlinkSync(root, linkedParent, process.platform === "win32" ? "junction" : "dir");
  expect(states(await verifyBrowserRuntimeCache(deployment(linkedParent)))).toEqual(["unreadable", "unreadable", "unreadable"]);

  // Fast stat-only inspect still returns present-unverified without reading executable bytes.
  expect(existsSync(chromiumExe)).toBe(true);
  expect(states(await inspectBrowserRuntimeInventory(source))).toEqual(["present-unverified", "present-unverified", "present-unverified"]);
});

test("POST /ui/api/settings/runtimes/verify enforces guards, validates input, and verifies caches", async () => {
  const root = join(fixture(), "workspace-verify", "runtimes");
  const source = deployment(root);
  putChromium(root, "aliasmode");
  const server = serveDashboard({ port: 0, store: fakeStore, launcher: fakeLauncher, runtimeInventory: source, log: () => {} });
  const origin = `http://127.0.0.1:${server.port}`;
  const settingsHeader = { "X-Maobu-Settings": "1", Origin: origin, "Content-Type": "application/json" };
  try {
    expect((await fetch(`${origin}/ui/api/settings/runtimes/verify`, { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" })).status).toBe(403);
    expect((await fetch(`${origin}/ui/api/settings/runtimes/verify`, { method: "GET", headers: settingsHeader })).status).toBe(405);
    expect((await fetch(`${origin}/ui/api/settings/runtimes/verify?foo=1`, { method: "POST", headers: settingsHeader, body: "{}" })).status).toBe(400);
    expect((await fetch(`${origin}/ui/api/settings/runtimes/verify`, { method: "POST", headers: settingsHeader, body: JSON.stringify({ id: "bad-id" }) })).status).toBe(400);
    expect((await fetch(`${origin}/ui/api/settings/runtimes/verify`, { method: "POST", headers: settingsHeader, body: JSON.stringify({ id: "aliasmode-chromium", extra: true }) })).status).toBe(400);

    const res = await fetch(`${origin}/ui/api/settings/runtimes/verify`, {
      method: "POST", headers: settingsHeader, body: JSON.stringify({ id: "aliasmode-chromium" }),
    });
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("no-store");
    const raw = await res.text();
    const parsed = JSON.parse(raw) as { ok: boolean; inventory: BrowserRuntimeInventory };
    expect(parsed.ok).toBe(true);
    expect(parsed.inventory.checked).toBe(true);
    expect(states(parsed.inventory)).toEqual(["corrupted", "missing", "missing"]);
    expect(raw).not.toContain("workspace-verify");
    expect(raw).not.toContain("chrome.exe");

    const allRes = await fetch(`${origin}/ui/api/settings/runtimes/verify`, {
      method: "POST", headers: settingsHeader, body: "{}",
    });
    expect(allRes.status).toBe(200);
    const allParsed = await allRes.json() as { ok: boolean; inventory: BrowserRuntimeInventory };
    expect(states(allParsed.inventory)).toEqual(["corrupted", "missing", "missing"]);
  } finally { server.stop(true); }
});

test("POST /ui/api/settings/runtimes/install validates requests, blocks conflicts, and starts async download cleanly", async () => {
  const root = join(fixture(), "workspace-install", "runtimes");
  const source = deployment(root);
  const makeRequest = (body: unknown, suffix = "", method = "POST") => new Request(`http://127.0.0.1:50401/ui/api/settings/runtimes/install${suffix}`, {
    method,
    headers: {
      Origin: "http://127.0.0.1:50401",
      "X-Maobu-Settings": "1",
      ...(method === "POST" ? { "Content-Type": "application/json" } : {}),
    },
    ...(method === "POST" ? { body: JSON.stringify(body) } : {}),
  });

  // Rejects bad method, query params, extra fields, unsupported host, and non-managed source.
  expect((await handleFeatureSettingsRequest(makeRequest({}, "", "GET"), fakeStore, { runtimeInventory: source }))?.status).toBe(405);
  expect((await handleFeatureSettingsRequest(makeRequest({ id: "aliasmode-chromium" }, "?extra=1"), fakeStore, { runtimeInventory: source }))?.status).toBe(400);
  expect((await handleFeatureSettingsRequest(makeRequest({ id: "aliasmode-chromium", extra: true }), fakeStore, { runtimeInventory: source }))?.status).toBe(400);
  expect((await handleFeatureSettingsRequest(makeRequest({ id: "unknown" }), fakeStore, { runtimeInventory: source }))?.status).toBe(400);
  expect((await handleFeatureSettingsRequest(makeRequest({ id: "aliasmode-chromium" }), fakeStore, {
    runtimeInventory: deployment(root, "win32", "arm64"),
  }))?.status).toBe(400);
  expect((await handleFeatureSettingsRequest(makeRequest({ id: "aliasmode-firefox" }), fakeStore, {
    runtimeInventory: { ...source, firefoxSource: "configured" },
  }))?.status).toBe(409);

  // Rejects with 409 when the same runtime family already has an active download.
  await trackRuntimeDownload("firefox", join(root, ".firefox-active.part"), 1000, async () => {
    const busyRes = await handleFeatureSettingsRequest(makeRequest({ id: "aliasmode-firefox" }), fakeStore, {
      runtimeInventory: source,
      installRuntime: async () => { throw new Error("Should not start while active download exists"); },
    });
    expect(busyRes?.status).toBe(409);
  });

  // Starts async install and blocks duplicate concurrent request until it settles.
  let resolveInstall!: () => void;
  const startedIds: string[] = [];
  const firstRes = await handleFeatureSettingsRequest(makeRequest({ id: "aliasmode-chromium" }), fakeStore, {
    runtimeInventory: source,
    installRuntime: async (_dep, id) => {
      startedIds.push(id);
      await new Promise<void>(resolvePromise => { resolveInstall = resolvePromise; });
    },
  });
  expect(firstRes?.status).toBe(202);
  expect(firstRes?.headers.get("cache-control")).toBe("no-store");
  const firstBody = await firstRes!.json() as { ok: boolean; started: boolean; id: string; downloads: unknown[] };
  expect(firstBody).toEqual({ ok: true, started: true, id: "aliasmode-chromium", downloads: [] });

  const duplicateRes = await handleFeatureSettingsRequest(makeRequest({ id: "aliasmode-chromium" }), fakeStore, {
    runtimeInventory: source,
    installRuntime: async () => {},
  });
  expect(duplicateRes?.status).toBe(409);

  await Bun.sleep(10);
  expect(startedIds).toEqual(["aliasmode-chromium"]);
  resolveInstall();
  await Bun.sleep(10);

  // Handles async install rejection cleanly without unhandled promise rejection, then releases the slot.
  const failRes = await handleFeatureSettingsRequest(makeRequest({ id: "aliasmode-chromium" }), fakeStore, {
    runtimeInventory: source,
    installRuntime: async () => { throw new Error("simulated network failure at C:\\Users\\Secret\\file"); },
  });
  expect(failRes?.status).toBe(202);
  await Bun.sleep(15);

  const retryRes = await handleFeatureSettingsRequest(makeRequest({ id: "aliasmode-chromium" }), fakeStore, {
    runtimeInventory: source,
    installRuntime: async () => {},
  });
  expect(retryRes?.status).toBe(202);
  await Bun.sleep(10);
});
