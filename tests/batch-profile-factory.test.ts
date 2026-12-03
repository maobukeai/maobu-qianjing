import { expect, test } from "bun:test";
import {
  createBatchProfiles,
  expandBatchProfileName,
  timezoneForCountry,
  type BatchCreateProfilesInput,
} from "../src/batch-profile-factory.ts";
import { buildNewProfile } from "../src/create.ts";
import { collectWorkspaceSeeds } from "../src/fingerprint-fleet.ts";
import { listProfileEvents } from "../src/profile-timeline.ts";
import { ProxyVaultStore } from "../src/proxy-vault/proxy-vault-store.ts";
import { ProfileStore } from "../src/store.ts";
import { handleUiRequest } from "../src/ui.ts";
import type { Launcher } from "../src/launcher.ts";
import type { Profile } from "../src/types.ts";

function fakeLauncher(prefetched: Profile[][] = []): Launcher {
  return {
    reconcileOrphans: async () => {},
    prefetchFirefoxFontPacks: (profiles: Profile[]) => {
      prefetched.push(profiles);
    },
  } as unknown as Launcher;
}

test("expandBatchProfileName supports {index}, {n}, {platform}, {group}, {os} and dynamic zero padding", () => {
  expect(
    expandBatchProfileName("Env-{index}", {
      n: 3,
      padWidth: 2,
      platform: "x.com",
      group: "US",
      os: "windows",
    }),
  ).toBe("Env-03");

  expect(
    expandBatchProfileName("{platform}-{group}-{os}-{index} (#{n})", {
      n: 7,
      padWidth: 3,
      platform: "tiktok.com",
      group: "MatrixA",
      os: "macos",
    }),
  ).toBe("tiktok.com-MatrixA-macos-007 (#7)");

  expect(timezoneForCountry("JP")).toBe("Asia/Tokyo");
  expect(timezoneForCountry("uk")).toBe("Europe/London");
  expect(timezoneForCountry("")).toBeNull();
});

test("createBatchProfiles validates count, startNumber, engine, archetypeMode, and proxyBindMode", () => {
  const store = new ProfileStore(":memory:");
  try {
    expect(() => createBatchProfiles(store, { count: 0 })).toThrow(/count must be an integer/);
    expect(() => createBatchProfiles(store, { count: 101 })).toThrow(/count must be an integer/);
    expect(() => createBatchProfiles(store, { count: 2.5 })).toThrow(/count must be an integer/);
    expect(() => createBatchProfiles(store, { count: 2, startNumber: 0 })).toThrow(/startNumber/);
    expect(() => createBatchProfiles(store, { count: 2, startNumber: 100000 })).toThrow(/startNumber/);
    expect(() =>
      createBatchProfiles(store, { count: 2, engine: "safari" as unknown as "chromium" }),
    ).toThrow(/unsupported profile engine/);
    expect(() =>
      createBatchProfiles(store, {
        count: 2,
        archetypeMode: "mobile-fake" as unknown as BatchCreateProfilesInput["archetypeMode"],
      }),
    ).toThrow(/unsupported archetypeMode/);
    expect(() =>
      createBatchProfiles(store, {
        count: 2,
        proxyBindMode: "invalid" as unknown as BatchCreateProfilesInput["proxyBindMode"],
      }),
    ).toThrow(/proxyBindMode/);
    expect(() =>
      createBatchProfiles(store, { count: 2, proxyVaultIds: ["not_a_vault_id"] }),
    ).toThrow(/proxyVaultIds/);
  } finally {
    store.close();
  }
});

test("dryRun preview rotates archetypes across modes, produces 100 zero-collision seeds, and writes nothing to SQLite", () => {
  const store = new ProfileStore(":memory:");
  try {
    // Seed both an active and a trashed profile to verify zero collisions against the entire workspace.
    const active = buildNewProfile({ name: "ActiveSeed", fingerprintSeed: 12345 }, () => false);
    const trashed = buildNewProfile({ name: "TrashedSeed", fingerprintSeed: 67890 }, (id) => id === active.id);
    store.upsertProfile(active);
    store.upsertProfile(trashed);
    store.trashProfile(trashed.id);

    const preview100 = createBatchProfiles(store, {
      count: 100,
      namePattern: "Shop-{index}-{os}",
      archetypeMode: "diverse-desktop",
      dryRun: true,
    });

    expect(preview100.ok).toBe(true);
    expect(preview100.dryRun).toBe(true);
    expect("createdIds" in preview100).toBe(false);
    expect(preview100.summary).toEqual({
      total: 100,
      uniqueSeeds: 100,
      assignedProxies: 0,
      unassignedProxies: 100,
      sharedRiskCount: 0,
    });
    expect(preview100.rows).toHaveLength(100);
    // Count >= 100 uses 3-digit zero-padded {index}
    expect(preview100.rows[0]!.name).toMatch(/^Shop-001-/);
    expect(preview100.rows[99]!.name).toMatch(/^Shop-100-/);
    // All 6 archetypes rotated in diverse-desktop
    expect(new Set(preview100.rows.slice(0, 6).map((r) => r.archetype)).size).toBe(6);
    for (const row of preview100.rows) {
      expect(row.seedHex).toMatch(/^[0-9A-F]{8}$/);
      expect(row.dnaColors).toHaveLength(6);
      expect(row.cores).toBeGreaterThan(0);
      expect(row.risk).toBe("none");
      expect(row.proxySummary).toBeNull();
    }
    const existingHexes = new Set(["00003039", "00010932"]);
    for (const row of preview100.rows) {
      expect(existingHexes.has(row.seedHex)).toBe(false);
    }

    // Verify ZERO writes happened during dryRun
    expect(store.listProfiles()).toHaveLength(1);
    expect(collectWorkspaceSeeds(store).size).toBe(2);

    // Verify diverse-windows, diverse-mac, and single archetype modes
    const winPreview = createBatchProfiles(store, {
      count: 6,
      archetypeMode: "diverse-windows",
      dryRun: true,
    });
    expect(winPreview.rows.every((r) => r.platformOs === "windows")).toBe(true);
    expect(new Set(winPreview.rows.map((r) => r.archetype)).size).toBe(3);

    const macPreview = createBatchProfiles(store, {
      count: 4,
      archetypeMode: "diverse-mac",
      dryRun: true,
    });
    expect(macPreview.rows.every((r) => r.platformOs === "macos")).toBe(true);
    expect(new Set(macPreview.rows.map((r) => r.archetype)).size).toBe(2);

    const singlePreview = createBatchProfiles(store, {
      count: 3,
      engine: "firefox",
      archetypeMode: "mac-retina-studio",
      dryRun: true,
    });
    expect(singlePreview.rows.every((r) => r.engine === "firefox" && r.archetype === "mac-retina-studio")).toBe(true);
  } finally {
    store.close();
  }
});

test("vault-1to1 allocates exclusive unbound healthy proxies, aligns geo, leaves surplus unassigned, and never leaks credentials", () => {
  const store = new ProfileStore(":memory:");
  try {
    const vault = new ProxyVaultStore(store);

    // Create 4 proxies: 1 working (JP), 1 unchecked (DE), 1 failed (US), 1 already bound (GB)
    const pWorking = vault.create({
      name: "JP-Edge-01",
      group: "Tier1",
      type: "socks5",
      host: "203.0.113.10",
      port: 1080,
      user: "jp_secret_user",
      pass: "JP_SUPER_SECRET_PASS",
    });
    vault.recordCheckResult(pWorking.id, {
      status: "working",
      reason: "ok",
      latencyMs: 42,
      ip: "198.51.100.10",
      country: "JP",
    });

    const pUnchecked = vault.create({
      name: "DE-Edge-02",
      group: "Tier1",
      type: "http",
      host: "203.0.113.20",
      port: 8080,
      user: "de_secret_user",
      pass: "DE_SUPER_SECRET_PASS",
    });
    // Record exit country metadata directly while keeping status unchecked
    store
      .rawDatabase()
      .query(`UPDATE proxy_vault SET last_exit_country = 'DE' WHERE id = ?`)
      .run(pUnchecked.id);

    const pFailed = vault.create({
      name: "US-Dead-03",
      group: "Tier1",
      type: "http",
      host: "203.0.113.30",
      port: 8080,
    });
    vault.recordCheckResult(pFailed.id, {
      status: "failed",
      reason: "timeout",
      latencyMs: null,
    });

    const pAlreadyBound = vault.create({
      name: "GB-Bound-04",
      group: "Tier1",
      type: "socks5",
      host: "203.0.113.40",
      port: 1080,
    });
    vault.recordCheckResult(pAlreadyBound.id, {
      status: "working",
      latencyMs: 30,
      country: "GB",
    });
    const existing = buildNewProfile({ name: "Existing", platform: "x.com" }, () => false);
    store.upsertProfile(existing);
    vault.bindProfiles({ proxyIds: [pAlreadyBound.id], profileIds: [existing.id], mode: "single" });

    // Request 4 profiles in vault-1to1: only 2 unbound usable proxies exist (JP working, then DE unchecked)
    const preview = createBatchProfiles(store, {
      count: 4,
      namePattern: "Matrix-{index}",
      group: "Ops",
      platform: "x.com",
      tags: ["vip", "wave1"],
      proxyBindMode: "vault-1to1",
      proxyVaultGroup: "Tier1",
      dryRun: true,
    });

    expect(preview.summary).toEqual({
      total: 4,
      uniqueSeeds: 4,
      assignedProxies: 2,
      unassignedProxies: 2,
      sharedRiskCount: 0,
    });
    expect(preview.rows[0]!.proxySummary).toBe("JP-Edge-01 (socks5://203.0.113.10:1080)");
    expect(preview.rows[0]!.proxyExitCountry).toBe("JP");
    expect(preview.rows[0]!.timezone).toBe("Asia/Tokyo");
    expect(preview.rows[0]!.locale).toBe("ja-JP");
    expect(preview.rows[0]!.risk).toBe("none");

    expect(preview.rows[1]!.proxySummary).toBe("DE-Edge-02 (http://203.0.113.20:8080)");
    expect(preview.rows[1]!.proxyExitCountry).toBe("DE");
    expect(preview.rows[1]!.timezone).toBe("Europe/Berlin");
    expect(preview.rows[1]!.locale).toBe("de-DE");
    expect(preview.rows[1]!.risk).toBe("none");

    // Excess rows are unassigned (never silently shared!)
    expect(preview.rows[2]!.proxySummary).toBeNull();
    expect(preview.rows[2]!.risk).toBe("unassigned");
    expect(preview.rows[3]!.proxySummary).toBeNull();
    expect(preview.rows[3]!.risk).toBe("unassigned");

    // Never leak credentials in preview JSON
    const serializedPreview = JSON.stringify(preview);
    expect(serializedPreview).not.toContain("jp_secret_user");
    expect(serializedPreview).not.toContain("JP_SUPER_SECRET_PASS");
    expect(serializedPreview).not.toContain("de_secret_user");
    expect(serializedPreview).not.toContain("DE_SUPER_SECRET_PASS");

    // Now configure a group default extension and commit (dryRun: false)
    store.setGroupExtensionDefaults("Ops", ["ext_test_01"]);
    const onCreatedBatches: Profile[][] = [];
    const committed = createBatchProfiles(
      store,
      {
        count: 3,
        namePattern: "Commit-{index}",
        group: "Ops",
        platform: "x.com",
        tags: ["vip", "wave1"],
        proxyBindMode: "vault-1to1",
        proxyVaultGroup: "Tier1",
        dryRun: false,
      },
      { onCreated: (created) => onCreatedBatches.push(created) },
    );

    expect(committed.dryRun).toBe(false);
    if (committed.dryRun) throw new Error("expected commit response");
    expect(committed.createdIds).toHaveLength(3);
    expect(onCreatedBatches).toHaveLength(1);
    expect(onCreatedBatches[0]).toHaveLength(3);

    // Credentials never leaked in commit response
    const serializedCommit = JSON.stringify(committed);
    expect(serializedCommit).not.toContain("JP_SUPER_SECRET_PASS");
    expect(serializedCommit).not.toContain("DE_SUPER_SECRET_PASS");

    // Verify profiles persisted with group extensions, tags, aligned geo, proxy credentials, vault bindings, and timeline
    const first = store.getProfile(committed.createdIds[0]!)!;
    const second = store.getProfile(committed.createdIds[1]!)!;
    const third = store.getProfile(committed.createdIds[2]!)!;

    expect(first.extensions).toEqual(["ext_test_01"]);
    expect(first.tags).toEqual(["vip", "wave1"]);
    expect(first.timezone).toBe("Asia/Tokyo");
    expect(first.locale).toBe("ja-JP");
    expect(first.proxy?.host).toBe("203.0.113.10");
    expect(first.proxy?.pass).toBe("JP_SUPER_SECRET_PASS");

    expect(second.timezone).toBe("Europe/Berlin");
    expect(second.locale).toBe("de-DE");
    expect(second.proxy?.host).toBe("203.0.113.20");

    expect(third.proxy).toBeNull();

    // Verify Proxy Vault bindings materialized
    const jpView = vault.getView(pWorking.id)!;
    expect(jpView.boundCount).toBe(1);
    expect(jpView.boundProfiles[0]!.id).toBe(first.id);
    expect(jpView.boundProfiles[0]!.inSync).toBe(true);

    // Verify timeline events recorded for all 3 created profiles
    for (const id of committed.createdIds) {
      const events = listProfileEvents(store, id);
      expect(events.events.some((e) => e.eventType === "profile.created")).toBe(true);
    }
  } finally {
    store.close();
  }
});

test("vault-round-robin computes shared_proxy and same_platform_shared risks and respects manual timezone/locale", () => {
  const store = new ProfileStore(":memory:");
  try {
    const vault = new ProxyVaultStore(store);
    const p1 = vault.create({ name: "RR-1", type: "http", host: "198.51.100.1", port: 8001 });
    const p2 = vault.create({ name: "RR-2", type: "http", host: "198.51.100.2", port: 8002 });
    vault.recordCheckResult(p1.id, { status: "working", latencyMs: 25, country: "JP" });
    vault.recordCheckResult(p2.id, { status: "working", latencyMs: 35, country: "US" });

    // Round-robin 4 profiles across 2 proxies on the same platform => all 4 have same_platform_shared
    const samePlatform = createBatchProfiles(store, {
      count: 4,
      platform: "x.com",
      proxyBindMode: "vault-round-robin",
      timezone: "Europe/Paris",
      locale: "fr-FR",
      dryRun: true,
    });
    expect(samePlatform.summary.assignedProxies).toBe(4);
    expect(samePlatform.summary.sharedRiskCount).toBe(4);
    expect(samePlatform.rows.every((r) => r.risk === "same_platform_shared")).toBe(true);
    // Explicit timezone & locale override vault exit country
    expect(samePlatform.rows.every((r) => r.timezone === "Europe/Paris" && r.locale === "fr-FR")).toBe(true);

    // Round-robin 3 profiles without platform => 2 share p1 (shared_proxy), 1 gets p2 exclusively (none)
    const noPlatform = createBatchProfiles(store, {
      count: 3,
      proxyBindMode: "vault-round-robin",
      alignGeoFromVault: false,
      dryRun: true,
    });
    expect(noPlatform.rows[0]!.risk).toBe("shared_proxy");
    expect(noPlatform.rows[1]!.risk).toBe("none");
    expect(noPlatform.rows[2]!.risk).toBe("shared_proxy");
    expect(noPlatform.summary.sharedRiskCount).toBe(2);
  } finally {
    store.close();
  }
});

test("POST /ui/api/profiles/batch-create enforces JSON/origin guard, supports dryRun and commit, and triggers font prefetch", async () => {
  const store = new ProfileStore(":memory:");
  const prefetched: Profile[][] = [];
  const launcher = fakeLauncher(prefetched);
  try {
    // Missing Content-Type -> 415
    const badCt = await handleUiRequest(
      new Request("http://127.0.0.1/ui/api/profiles/batch-create", {
        method: "POST",
        body: JSON.stringify({ count: 2 }),
      }),
      launcher,
      store,
    );
    expect(badCt?.status).toBe(415);

    // Cross-origin -> 403
    const badOrigin = await handleUiRequest(
      new Request("http://127.0.0.1/ui/api/profiles/batch-create", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Origin: "https://evil.example",
        },
        body: JSON.stringify({ count: 2 }),
      }),
      launcher,
      store,
    );
    expect(badOrigin?.status).toBe(403);

    // Invalid count -> 400
    const invalidCount = await handleUiRequest(
      new Request("http://127.0.0.1/ui/api/profiles/batch-create", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ count: 150 }),
      }),
      launcher,
      store,
    );
    expect(invalidCount?.status).toBe(400);

    // dryRun preview -> 200, zero writes, no font prefetch
    const previewRes = await handleUiRequest(
      new Request("http://127.0.0.1/ui/api/profiles/batch-create", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          count: 3,
          namePattern: "Route-{index}",
          engine: "firefox",
          dryRun: true,
        }),
      }),
      launcher,
      store,
    );
    expect(previewRes?.status).toBe(200);
    const previewBody = await previewRes!.json();
    expect(previewBody.ok).toBe(true);
    expect(previewBody.dryRun).toBe(true);
    expect(previewBody.rows).toHaveLength(3);
    expect(store.listProfiles()).toHaveLength(0);
    expect(prefetched).toHaveLength(0);

    // Commit -> 200, profiles saved, font prefetch called
    const commitRes = await handleUiRequest(
      new Request("http://127.0.0.1/ui/api/profiles/batch-create", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          count: 3,
          namePattern: "Route-{index}",
          engine: "firefox",
          archetypeMode: "diverse-desktop",
          dryRun: false,
        }),
      }),
      launcher,
      store,
    );
    expect(commitRes?.status).toBe(200);
    const commitBody = await commitRes!.json();
    expect(commitBody.ok).toBe(true);
    expect(commitBody.dryRun).toBe(false);
    expect(commitBody.createdIds).toHaveLength(3);
    expect(store.listProfiles()).toHaveLength(3);
    expect(prefetched).toHaveLength(1);
    expect(prefetched[0]).toHaveLength(3);
  } finally {
    store.close();
  }
});
