import { afterEach, expect, test } from "bun:test";
import * as api from "./settings-api.ts";
import { defaultAppSettings } from "../src/app-settings.ts";
import { getIntegrationInfo } from "../agent/integration-info.ts";
import type { LocalProxyDiscoveryReport } from "../src/network-diagnostics.ts";

const originalFetch = globalThis.fetch;
afterEach(() => { globalThis.fetch = originalFetch; api.resetSharedSettingsCache(); });
function response(value: unknown, status = 200) { globalThis.fetch = (async () => Response.json(value, { status })) as unknown as typeof fetch; }

test("settings calls send same-origin credentials and the local request header", async () => {
  const seen: { path: unknown; init?: RequestInit }[] = [];
  globalThis.fetch = (async (path: unknown, init?: RequestInit) => { seen.push({ path, init }); return Response.json({ ok: true, settings: defaultAppSettings() }); }) as unknown as typeof fetch;
  await api.fetchSettings(); await api.patchSettings({ updates: { channel: "beta" } });
  expect(seen[0]?.path).toBe("/ui/api/settings"); expect(seen[0]?.init?.credentials).toBe("same-origin");
  expect(new Headers(seen[0]?.init?.headers).get("X-Maobu-Settings")).toBe("1");
  expect(seen[1]?.init?.method).toBe("PATCH"); expect(JSON.parse(String(seen[1]?.init?.body))).toEqual({ updates: { channel: "beta" } });
});
test("incomplete success responses fail explicitly instead of crashing panels or enabling actions", async () => {
  response({ ok: true });
  for (const call of [api.fetchSettings, () => api.patchSettings({}), api.fetchLastUpdate, api.checkForUpdate, api.discoverProxies,
    api.fetchFingerprintReports, () => api.measureFingerprint("profile01"), api.fetchIntegrationInfo, api.probeIntegration,
    api.fetchSyncFiles, () => api.createSyncFile("private-test-password"), () => api.previewSyncFile("file", "private-test-password"), () => api.importSyncFile("file", "private-test-password", "a".repeat(64))]) {
    await expect(call()).rejects.toThrow("Settings response was incomplete");
  }
});
test("invalid response envelopes and non-JSON bodies have useful fixed failures", async () => {
  for (const value of [null, [], 123, "bad"]) { response(value); await expect(api.fetchSettings()).rejects.toThrow("invalid response"); }
  globalThis.fetch = (async () => new Response("not-json", { status: 502 })) as unknown as typeof fetch;
  await expect(api.fetchSettings()).rejects.toThrow("invalid response");
  response({ ok: false, error: "Local service unavailable" }, 503); await expect(api.fetchSettings()).rejects.toThrow("Local service unavailable");
});
test("configuration and fingerprint report schemas are checked before rendering", async () => {
  response({ ok: true, settings: { ...defaultAppSettings(), sync: { enabled: true, folder: "/tmp", retainSnapshots: 0 } } });
  await expect(api.fetchSettings()).rejects.toThrow("incomplete");
  response({ ok: true, reports: [{ profileId: "p1", name: "Research", status: "consistent", summary: { pass: 1 }, checks: [] }] });
  await expect(api.fetchFingerprintReports()).rejects.toThrow("incomplete");
  response({ ok: true, reports: [] }); expect(await api.fetchFingerprintReports()).toEqual([]);
});
test("release results accept no check yet and reject executable or foreign web links", async () => {
  response({ ok: true, update: null }); expect(await api.fetchLastUpdate()).toBe(null);
  const update = { status: "available", currentVersion: "0.1.0", repository: "owner/repo", channel: "stable", checkedAt: 100, cached: false,
    latest: { version: "0.2.0", tag: "v0.2.0", name: "Update", notes: "notes", publishedAt: null, url: "https://github.com/owner/repo/releases/tag/v0.2.0", assets: [] } };
  response({ ok: true, update }); expect((await api.fetchLastUpdate())?.latest?.version).toBe("0.2.0");
  for (const url of ["javascript:alert(1)", "https://outside.invalid/release", "https://user@github.com/release"]) {
    response({ ok: true, update: { ...update, latest: { ...update.latest, url } } }); await expect(api.fetchLastUpdate()).rejects.toThrow("incomplete");
  }
});
test("integration resource results and loopback discovery validate their nested lists", async () => {
  const integration = getIntegrationInfo(); response({ ok: true, integration }); expect((await api.fetchIntegrationInfo()).transport).toBe("stdio");
  response({ ok: true, integration: { ...integration, capabilities: [{}] } }); await expect(api.fetchIntegrationInfo()).rejects.toThrow("incomplete");
  response({ ok: true, discovery: { checkedAt: "2026-11-09T00:00:00Z", host: "127.0.0.1", results: [{ host: "127.0.0.1", port: 7890, status: "listening", socks5: "available", latencyMs: 0, suggestions: [{ type: "socks5", evidence: "handshake" }] }] } });
  expect((await api.discoverProxies()).results[0]?.port).toBe(7890);
});

test("custom discovery sends the selected IPv6 target and rejects substituted addresses or ports", async () => {
  const options = { host: "::1" as const, ports: [11555, 11556] };
  const row: LocalProxyDiscoveryReport["results"][number] = { host: "::1", port: 11555, status: "listening", socks5: "available", latencyMs: 0, suggestions: [{ type: "socks5", evidence: "handshake" }] };
  const discovery: LocalProxyDiscoveryReport = { host: "::1", checkedAt: "2026-11-09T00:00:00Z", results: [row, { ...row, port: 11556 }] };
  globalThis.fetch = (async (path: unknown, init?: RequestInit) => {
    expect(path).toBe("/ui/api/settings/network/discover");
    expect(init?.method).toBe("POST");
    expect(JSON.parse(String(init?.body))).toEqual(options);
    return Response.json({ ok: true, discovery });
  }) as unknown as typeof fetch;
  expect(await api.discoverProxies(options)).toEqual(discovery);
  for (const invalid of [
    { ...discovery, host: "127.0.0.1" },
    { ...discovery, results: [row, { ...row, port: 11556, host: "outside.invalid" }] },
    { ...discovery, results: [row, { ...row, port: 11557 }] },
    { ...discovery, results: [row, row] },
    { ...discovery, results: [row] },
  ]) {
    response({ ok: true, discovery: invalid });
    await expect(api.discoverProxies(options)).rejects.toThrow("incomplete");
  }
});

test("old settings responses gain a disabled network preference and new network fields stay strict", async () => {
  const { network: _network, ...legacy } = defaultAppSettings();
  response({ ok: true, settings: legacy }); expect((await api.fetchSettings()).network).toEqual({ checkLocalProxyBeforeLaunch: false, chromiumPreloading: "browser-default", chromiumMemorySaver: false });
  response({ ok: true, settings: legacy }); expect((await api.patchSettings({ network: { checkLocalProxyBeforeLaunch: true } })).network).toEqual({ checkLocalProxyBeforeLaunch: false, chromiumPreloading: "browser-default", chromiumMemorySaver: false });
  for (const network of [null, {}, { checkLocalProxyBeforeLaunch: "true" }, { checkLocalProxyBeforeLaunch: true, password: "forbidden" }]) {
    response({ ok: true, settings: { ...legacy, network } }); await expect(api.fetchSettings()).rejects.toThrow("incomplete");
  }
  response({ ok: true, settings: { ...legacy, network: { checkLocalProxyBeforeLaunch: true } } }); expect((await api.fetchSettings()).network.checkLocalProxyBeforeLaunch).toBe(true);
});

test("page preloading responses accept only the two supported intent values and normalize old servers", async () => {
  const settings = defaultAppSettings();
  for (const chromiumPreloading of ["browser-default", "disabled"] as const) {
    response({ ok: true, settings: { ...settings, network: { checkLocalProxyBeforeLaunch: true, chromiumPreloading } } });
    expect((await api.fetchSettings()).network).toEqual({ checkLocalProxyBeforeLaunch: true, chromiumPreloading, chromiumMemorySaver: false });
  }
  for (const chromiumPreloading of [null, 2, "off", true, {}, []]) {
    response({ ok: true, settings: { ...settings, network: { checkLocalProxyBeforeLaunch: false, chromiumPreloading } } });
    await expect(api.fetchSettings()).rejects.toThrow("incomplete");
  }
  response({ ok: true, settings: { ...settings, network: { checkLocalProxyBeforeLaunch: true } } });
  expect((await api.fetchSettings()).network.chromiumPreloading).toBe("browser-default");
});

test("fingerprint DTOs accept legacy checks and validate optional messages and projected evidence", async () => {
  const check = { id: "hardware_configuration", label: "Measured processors and configuration", status: "warn", detail: "The measured processor count differs from the effective launch policy." };
  const report = { profileId: "profile1", name: "Research", status: "review", summary: { pass: 0, warn: 1, fail: 0, unknown: 0 }, checks: [check] };
  response({ ok: true, reports: [report] }); expect((await api.fetchFingerprintReports())[0]?.checks[0]?.detail).toBe(check.detail);
  const evidence = { kind: "processors" as const, expected: 8, actual: 32, saved: 32, hostAvailable: 8 };
  response({ ok: true, reports: [{ ...report, checks: [{ ...check, evidence }] }] }); expect((await api.fetchFingerprintReports())[0]?.checks[0]?.evidence).toEqual(evidence);
  for (const extra of [{ detailMessage: { kind: "probe-errors", count: "PRIVATE" } }, { evidence: { ...evidence, rawSample: "PRIVATE" } }, { evidence: { kind: "locale", expected: "en-US", actual: "en-US-x-secret" } }]) {
    response({ ok: true, reports: [{ ...report, checks: [{ ...check, ...extra }] }] }); await expect(api.fetchFingerprintReports()).rejects.toThrow("incomplete");
  }
});
test("sync previews reject impossible counts and unknown file formats before enabling import", async () => {
  const preview = { profileCount: 1, sessionCount: 0, newCount: 1, conflictCount: 0, profiles: [{ id: "p1", name: "Research", group: "", conflict: false, hasSession: false }] };
  response({ ok: true, preview, previewHash: "a".repeat(64) }); expect((await api.previewSyncFile("file", "password-for-test")).preview.newCount).toBe(1);
  response({ ok: true, preview: { ...preview, conflictCount: 1 }, previewHash: "a".repeat(64) }); await expect(api.previewSyncFile("file", "password-for-test")).rejects.toThrow("incomplete");
  response({ ok: true, files: [{ fileName: "../../outside", bytes: 123, createdAt: 0, modifiedAt: 0 }] }); await expect(api.fetchSyncFiles()).rejects.toThrow("incomplete");
});

test("network resource settings validate firefoxMemorySaver, dataSaver, and batchLaunchMemoryGuard strictly", async () => {
  api.resetSharedSettingsCache();
  const base = defaultAppSettings();
  const extendedNetwork = {
    checkLocalProxyBeforeLaunch: false,
    chromiumPreloading: "browser-default" as const,
    chromiumMemorySaver: true,
    firefoxMemorySaver: true,
    dataSaver: { enabled: true, blockImages: true, blockMedia: false, blockFonts: true },
    batchLaunchMemoryGuard: { enabled: true, softWatermarkPercent: 75, hardWatermarkPercent: 88, minAvailableMb: 1536 },
  };
  response({ ok: true, settings: { ...base, network: extendedNetwork } });
  expect((await api.fetchSettings()).network).toEqual(extendedNetwork);

  // Align strictly with backend app-settings.ts bounds: soft 30..95, hard 40..99, soft < hard, minAvailableMb 128..65536
  for (const edgeValidGuard of [
    { enabled: true, softWatermarkPercent: 30, hardWatermarkPercent: 40, minAvailableMb: 128 },
    { enabled: true, softWatermarkPercent: 95, hardWatermarkPercent: 99, minAvailableMb: 65536 },
  ]) {
    const edgeNetwork = { ...extendedNetwork, batchLaunchMemoryGuard: edgeValidGuard };
    response({ ok: true, settings: { ...base, network: edgeNetwork } });
    expect((await api.fetchSettings()).network).toEqual(edgeNetwork);
  }

  for (const badNetwork of [
    { ...extendedNetwork, firefoxMemorySaver: "yes" },
    { ...extendedNetwork, dataSaver: { enabled: true, blockImages: true, blockMedia: false, blockFonts: false, extra: true } },
    { ...extendedNetwork, batchLaunchMemoryGuard: { enabled: true, softWatermarkPercent: 29, hardWatermarkPercent: 40, minAvailableMb: 1536 } },
    { ...extendedNetwork, batchLaunchMemoryGuard: { enabled: true, softWatermarkPercent: 75, hardWatermarkPercent: 75, minAvailableMb: 1536 } },
    { ...extendedNetwork, batchLaunchMemoryGuard: { enabled: true, softWatermarkPercent: 90, hardWatermarkPercent: 80, minAvailableMb: 1536 } },
    { ...extendedNetwork, batchLaunchMemoryGuard: { enabled: true, softWatermarkPercent: 75, hardWatermarkPercent: 100, minAvailableMb: 1536 } },
    { ...extendedNetwork, batchLaunchMemoryGuard: { enabled: true, softWatermarkPercent: 75, hardWatermarkPercent: 88, minAvailableMb: 127 } },
    { ...extendedNetwork, batchLaunchMemoryGuard: { enabled: true, softWatermarkPercent: 75, hardWatermarkPercent: 88, minAvailableMb: 65537 } },
  ]) {
    response({ ok: true, settings: { ...base, network: badNetwork } });
    await expect(api.fetchSettings()).rejects.toThrow("incomplete");
  }
});

test("fetchSettingsShared reuses an in-flight or just-resolved read without issuing extra requests", async () => {
  api.resetSharedSettingsCache();
  let calls = 0;
  globalThis.fetch = (async () => {
    calls++;
    await new Promise(resolve => setTimeout(resolve, 10));
    return Response.json({ ok: true, settings: defaultAppSettings() });
  }) as unknown as typeof fetch;

  const [first, shared] = await Promise.all([api.fetchSettings(), api.fetchSettingsShared()]);
  expect(calls).toBe(1);
  expect(shared).toEqual(first);
  const cached = await api.fetchSettingsShared();
  expect(calls).toBe(1);
  expect(cached).toEqual(first);
});

test("leaving one settings card does not cancel the shared read for its siblings", async () => {
  let reads = 0;
  let finish!: (value: Response) => void;
  globalThis.fetch = (async () => {
    reads++;
    return new Promise<Response>(resolve => { finish = resolve; });
  }) as unknown as typeof fetch;
  const first = new AbortController();
  const leaving = api.fetchSettingsShared(first.signal);
  const staying = api.fetchSettingsShared();
  first.abort();
  await expect(leaving).rejects.toThrow();
  finish(Response.json({ ok: true, settings: defaultAppSettings() }));
  expect((await staying).updates.channel).toBe("stable");
  expect(reads).toBe(1);
});

test("a late settings read cannot overwrite a successful save or feed stale values to sibling cards", async () => {
  let finish!: (value: Response) => void;
  let reads = 0;
  const initial = defaultAppSettings();
  const updated = { ...initial, updates: { ...initial.updates, channel: "beta" } };
  globalThis.fetch = (async (_input, init) => {
    if (init?.method === "PATCH") return Response.json({ ok: true, settings: updated });
    if (++reads === 1) return new Promise<Response>(resolve => { finish = resolve; });
    return Response.json({ ok: true, settings: updated });
  }) as typeof fetch;
  const first = api.fetchSettings();
  const sibling = api.fetchSettingsShared();
  await api.patchSettings({ updates: { channel: "beta" } });
  finish(Response.json({ ok: true, settings: initial }));
  expect((await first).updates.channel).toBe("beta");
  expect((await sibling).updates.channel).toBe("beta");
  expect((await api.fetchSettingsShared()).updates.channel).toBe("beta");
  expect(reads).toBe(2);
});

test("runtime verify, install, and download control helpers send expected payloads and validate responses", async () => {
  const verifiedInventory = {
    host: { platform: "win32", arch: "x64" },
    defaultRuntime: "aliasmode-chromium",
    chromiumDefault: "aliasmode-chromium",
    checked: true,
    runtimes: [
      { id: "aliasmode-chromium", pinnedVersion: "155.0.8059.85-aliasmode.5", hostSupported: true, source: "managed", cache: "verified", sizeBytes: 203_500_000 },
      { id: "cloakbrowser", pinnedVersion: "146.0.7680.177.5", hostSupported: true, source: "managed", cache: "corrupted", sizeBytes: 120_000 },
      { id: "aliasmode-firefox", pinnedVersion: "156.0.1-beta.36", hostSupported: true, source: "managed", cache: "missing" },
    ],
  };

  const calls: Array<{ path: string; method?: string; body?: string; header?: string | null }> = [];
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const path = String(input);
    const headers = new Headers(init?.headers);
    calls.push({ path, method: init?.method, body: typeof init?.body === "string" ? init.body : undefined, header: headers.get("X-Maobu-Settings") });
    if (path === "/ui/api/settings/runtimes/verify") {
      return Response.json({ ok: true, inventory: verifiedInventory });
    }
    if (path === "/ui/api/settings/runtimes/install") {
      return Response.json({
        ok: true,
        started: true,
        id: "aliasmode-firefox",
        downloads: [{ runtime: "firefox", receivedBytes: 0, totalBytes: 1000, status: "downloading" }],
      }, { status: 202 });
    }
    if (path === "/ui/api/runtime-downloads/pause") {
      return Response.json({
        ok: true,
        count: 1,
        downloads: [{ runtime: "firefox", receivedBytes: 500, totalBytes: 1000, status: "paused" }],
      });
    }
    return Response.json({ ok: false, error: "Not found" }, { status: 404 });
  }) as typeof fetch;

  const verified = await api.verifyBrowserRuntimeCache("aliasmode-chromium");
  expect(verified.runtimes[0]?.cache).toBe("verified");
  expect(verified.runtimes[1]?.cache).toBe("corrupted");
  expect(calls[0]).toEqual({
    path: "/ui/api/settings/runtimes/verify",
    method: "POST",
    body: JSON.stringify({ id: "aliasmode-chromium" }),
    header: "1",
  });

  const installed = await api.installBrowserRuntime("aliasmode-firefox");
  expect(installed.started).toBe(true);
  expect(installed.id).toBe("aliasmode-firefox");
  expect(installed.downloads).toHaveLength(1);
  expect(calls[1]).toEqual({
    path: "/ui/api/settings/runtimes/install",
    method: "POST",
    body: JSON.stringify({ id: "aliasmode-firefox" }),
    header: "1",
  });

  const paused = await api.controlRuntimeDownload("pause", "firefox");
  expect(paused.count).toBe(1);
  expect(paused.downloads[0]?.status).toBe("paused");
  expect(calls[2]).toEqual({
    path: "/ui/api/runtime-downloads/pause",
    method: "POST",
    body: JSON.stringify({ runtime: "firefox" }),
    header: null,
  });

  // Incomplete or invalid payloads are rejected strictly.
  response({ ok: true, started: true, id: "aliasmode-chromium", downloads: [] });
  await expect(api.installBrowserRuntime("aliasmode-firefox")).rejects.toThrow("incomplete");
  response({ ok: true, count: -1, downloads: [] });
  await expect(api.controlRuntimeDownload("cancel", "aliasmode")).rejects.toThrow("incomplete");
});

test("fingerprint fleet summary, heal, and single/batch regenerate endpoints validate contracts strictly", async () => {
  const sampleReport: api.FingerprintReport = {
    profileId: "p1",
    name: "Shop Alpha",
    running: false,
    status: "review",
    summary: { pass: 3, warn: 1, fail: 0, unknown: 0 },
    checks: [{ id: "geo_locale_coherence", label: "Geo-locale coherence", status: "warn", detail: "Timezone and locale diverge." }],
  };
  const sampleFleet: api.FingerprintFleetSummary = {
    score: 82,
    grade: "A",
    totalProfiles: 4,
    uniqueSeeds: 3,
    seedCollisionCount: 1,
    geoLocaleMismatchCount: 1,
    legacyEngineCount: 1,
    sharedProxySamePlatformCount: 0,
    unverifiedCount: 2,
    findings: [
      {
        code: "seed_collision",
        severity: "critical",
        profileIds: ["p1", "p2"],
        detail: "2 profiles share the same fingerprint seed.",
        healAction: "reseed-collisions",
      },
      {
        code: "geo_locale_mismatch",
        severity: "warning",
        profileIds: ["p1"],
        detail: "Locale does not match timezone.",
        healAction: "align-locales",
      },
    ],
    healable: {
      reseedCollisions: 1,
      alignLocales: 1,
      upgradeChromium155: 1,
      runningBlocked: 0,
    },
  };

  // Legacy response without fleet remains valid and omits fleet
  response({ ok: true, reports: [sampleReport] });
  const withoutFleet = await api.fetchFingerprintReportsWithFleet();
  expect(withoutFleet.reports).toEqual([sampleReport]);
  expect(withoutFleet.fleet).toBeUndefined();

  // Single-request response with fleet parses both reports and fleet
  const calls: Array<{ path: string; method?: string; body?: string; settingsHeader: string | null }> = [];
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const path = String(input);
    const headers = new Headers(init?.headers);
    calls.push({ path, method: init?.method, body: typeof init?.body === "string" ? init.body : undefined, settingsHeader: headers.get("X-Maobu-Settings") });
    if (path === "/ui/api/settings/fingerprints") {
      return Response.json({ ok: true, reports: [sampleReport], fleet: sampleFleet });
    }
    if (path === "/ui/api/settings/fingerprints/heal") {
      return Response.json({
        ok: true,
        action: "heal-all",
        reseededCount: 1,
        alignedLocaleCount: 1,
        upgradedEngineCount: 1,
        skippedRunningCount: 0,
        fleet: { ...sampleFleet, score: 100, grade: "S+", uniqueSeeds: 4, seedCollisionCount: 0, geoLocaleMismatchCount: 0, legacyEngineCount: 0, findings: [], healable: { reseedCollisions: 0, alignLocales: 0, upgradeChromium155: 0, runningBlocked: 0 } },
      });
    }
    if (path === "/ui/api/profiles/p1/regenerate-fingerprint") {
      return Response.json({
        ok: true,
        id: "p1",
        previousSeed: 1001,
        fingerprintSeed: 20491029,
        seedHex: "0138A6E5",
        platformOs: "windows",
        screen: "1920x1080",
        locale: "en-US",
      });
    }
    if (path === "/ui/api/profiles/regenerate-fingerprint") {
      return Response.json({
        ok: true,
        regenerated: [{
          id: "p1",
          previousSeed: 1001,
          fingerprintSeed: 30491029,
          seedHex: "01D13EE5",
          platformOs: "windows",
          screen: "1920x1080",
          locale: "en-US",
        }],
        skippedRunning: ["p2"],
        missing: [],
      });
    }
    return Response.json({ ok: false, error: "Not found" }, { status: 404 });
  }) as unknown as typeof fetch;

  const withFleet = await api.fetchFingerprintReportsWithFleet();
  expect(withFleet.fleet?.score).toBe(82);
  expect(withFleet.fleet?.grade).toBe("A");
  expect(calls[0]).toEqual({ path: "/ui/api/settings/fingerprints", method: "GET", body: undefined, settingsHeader: "1" });

  const healed = await api.healFingerprintFleet("heal-all");
  expect(healed.reseededCount).toBe(1);
  expect(healed.fleet.grade).toBe("S+");
  expect(calls[1]).toEqual({ path: "/ui/api/settings/fingerprints/heal", method: "POST", body: JSON.stringify({ action: "heal-all" }), settingsHeader: "1" });

  const regen = await api.regenerateProfileFingerprint("p1", { archetype: "win-workstation-rtx", alignLocale: true });
  expect(regen.seedHex).toBe("0138A6E5");
  expect(calls[2]).toEqual({
    path: "/ui/api/profiles/p1/regenerate-fingerprint",
    method: "POST",
    body: JSON.stringify({ archetype: "win-workstation-rtx", alignLocale: true }),
    settingsHeader: null,
  });

  const batch = await api.regenerateProfilesFingerprintBatch(["p1", "p2"]);
  expect(batch.regenerated).toHaveLength(1);
  expect(batch.skippedRunning).toEqual(["p2"]);
  expect(calls[3]).toEqual({
    path: "/ui/api/profiles/regenerate-fingerprint",
    method: "POST",
    body: JSON.stringify({ ids: ["p1", "p2"] }),
    settingsHeader: null,
  });

  // Malformed payloads are rejected strictly
  response({ ok: true, reports: [sampleReport], fleet: { ...sampleFleet, score: 150 } });
  await expect(api.fetchFingerprintReportsWithFleet()).rejects.toThrow("incomplete");

  response({ ok: true, action: "invalid", reseededCount: 0, alignedLocaleCount: 0, upgradedEngineCount: 0, skippedRunningCount: 0, fleet: sampleFleet });
  await expect(api.healFingerprintFleet("heal-all")).rejects.toThrow("incomplete");

  response({ ok: true, id: "p1", previousSeed: -1, fingerprintSeed: 12, seedHex: "0000000C", platformOs: "windows", screen: "1920x1080", locale: "en-US" });
  await expect(api.regenerateProfileFingerprint("p1")).rejects.toThrow("incomplete");

  response({ ok: false, error: "Profile is running" }, 409);
  await expect(api.regenerateProfileFingerprint("p1")).rejects.toThrow("Profile is running");
});
