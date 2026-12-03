import { expect, test } from "bun:test";
import { analyzeFingerprintFleet, healFingerprintFleet } from "../src/fingerprint-fleet.ts";
import { buildNewProfile } from "../src/create.ts";
import { createFingerprintSource } from "../src/fingerprint-source.ts";
import { listProfileEvents } from "../src/profile-timeline.ts";
import { ProfileStore } from "../src/store.ts";
import { handleUiRequest } from "../src/ui.ts";
import type { Launcher } from "../src/launcher.ts";
import type { Profile } from "../src/types.ts";

function makeProfile(overrides: Partial<Profile> = {}): Profile {
  return {
    id: "flt00001",
    engine: "chromium",
    chromiumRuntime: "aliasmode",
    accId: "",
    name: "Fleet Profile",
    group: "",
    platform: "x.com",
    username: "",
    password: "",
    twofa: "",
    proxy: { type: "socks5", host: "10.0.0.1", port: "1080", user: "u1", pass: "SECRET_PROXY_PASS" },
    ua: "",
    timezone: "Asia/Shanghai",
    locale: "zh-CN",
    screenWidth: 1920,
    screenHeight: 1080,
    fingerprintSeed: 10001,
    platformOs: "windows",
    fpObserved: {
      ua: "Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/155.0.0.0",
      platform: "Win32",
      uaChPlatform: "Windows",
      screen: "1920*1080",
      timezone: "Asia/Shanghai",
      language: "zh-CN",
      languages: "zh-CN,zh",
      canvas: "c1",
      audio: "a1",
      hardwareConcurrency: 8,
      webglVendor: "Google Inc. (NVIDIA)",
      webglRenderer: "ANGLE (NVIDIA, RTX 4070 Direct3D11)",
      capturedAt: new Date().toISOString(),
    },
    cookies: [],
    seeded: false,
    ...overrides,
  };
}

test("analyzeFingerprintFleet gives S+ (100) for clean verified fleet and detects all 6 risk classes", () => {
  const store = new ProfileStore(":memory:");
  try {
    expect(analyzeFingerprintFleet(store)).toMatchObject({ score: 100, grade: "S+", totalProfiles: 0, findings: [] });

    store.upsertProfile(makeProfile({ id: "clean001", fingerprintSeed: 11111 }));
    store.upsertProfile(makeProfile({
      id: "clean002",
      fingerprintSeed: 22222,
      proxy: { type: "socks5", host: "10.0.0.2", port: "1080", user: "", pass: "" },
    }));
    const clean = analyzeFingerprintFleet(store);
    expect(clean.score).toBe(100);
    expect(clean.grade).toBe("S+");
    expect(clean.findings).toEqual([]);

    // Inject risks: collision + shared proxy on same platform + geo mismatch + legacy engine + software renderer + unverified
    store.upsertProfile(makeProfile({
      id: "risk0001",
      fingerprintSeed: 11111, // collides with clean001
      chromiumRuntime: undefined, // legacy cloakbrowser
      timezone: "Asia/Tokyo",
      locale: "ru-RU", // geo mismatch
      proxy: { type: "socks5", host: "10.0.0.1", port: "1080", user: "u1", pass: "SECRET_PROXY_PASS" }, // shared with clean001 on x.com
      fpObserved: {
        ...makeProfile().fpObserved!,
        webglRenderer: "ANGLE (Google, SwiftShader Device (Subzero))",
      },
    }));
    store.upsertProfile(makeProfile({
      id: "risk0002",
      fingerprintSeed: 33333,
      proxy: { type: "socks5", host: "10.0.0.3", port: "1080", user: "", pass: "" },
      fpObserved: undefined, // unverified
    }));

    const summary = analyzeFingerprintFleet(store);
    expect(summary.totalProfiles).toBe(4);
    expect(summary.uniqueSeeds).toBe(3);
    expect(summary.seedCollisionCount).toBe(1);
    expect(summary.sharedProxySamePlatformCount).toBe(2);
    expect(summary.geoLocaleMismatchCount).toBe(1);
    expect(summary.legacyEngineCount).toBe(1);
    expect(summary.unverifiedCount).toBe(1);
    expect(summary.score).toBeLessThan(70);
    expect(summary.grade).toBe("C");
    expect(summary.findings.map((f) => f.code)).toEqual([
      "seed_collision",
      "shared_proxy_same_platform",
      "software_renderer",
      "geo_locale_mismatch",
      "legacy_engine",
      "unverified_profile",
    ]);
    expect(summary.healable).toEqual({
      reseedCollisions: 1,
      alignLocales: 1,
      upgradeChromium155: 1,
      runningBlocked: 0,
    });
    // Never leak proxy secrets or raw WebGL strings
    const raw = JSON.stringify(summary);
    expect(raw).not.toContain("SECRET_PROXY_PASS");
    expect(raw).not.toContain("SwiftShader");
  } finally {
    store.close();
  }
});

test("healFingerprintFleet heals stopped profiles, respects trash seeds, skips running profiles, and clears stale captures", () => {
  const store = new ProfileStore(":memory:");
  try {
    const p1 = makeProfile({ id: "heal0001", fingerprintSeed: 55555 });
    const p2 = makeProfile({
      id: "heal0002",
      fingerprintSeed: 55555,
      chromiumRuntime: undefined,
      timezone: "Europe/Berlin",
      locale: "zh-CN",
      proxy: { type: "socks5", host: "10.0.0.2", port: "1080", user: "", pass: "" },
    });
    const p3Running = makeProfile({
      id: "heal0003",
      fingerprintSeed: 55555,
      chromiumRuntime: undefined,
      timezone: "Asia/Tokyo",
      locale: "ru-RU",
      proxy: { type: "socks5", host: "10.0.0.3", port: "1080", user: "", pass: "" },
    });
    const trashed = makeProfile({ id: "trash001", fingerprintSeed: 77777 });

    store.upsertProfile(p1);
    store.upsertProfile(p2);
    store.upsertProfile(p3Running);
    store.upsertProfile(trashed);
    store.trashProfile(trashed.id);

    // Record a saved observation + capture source on p2 to verify stale capture cleanup
    const fakeLaunch = { profileId: p2.id, pid: 100, debugPort: 9222, ws: "ws://x", startedAt: Date.now() };
    store.recordLaunch(fakeLaunch);
    store.saveObservedFingerprint(p2.id, p2.fpObserved!, { verdict: "match", differences: [] }, undefined, createFingerprintSource(p2, fakeLaunch));
    store.clearLaunch(p2.id);

    // Mark p3Running as running
    store.recordLaunch({ profileId: p3Running.id, pid: 200, debugPort: 9223, ws: "ws://y", startedAt: Date.now() });

    const before = analyzeFingerprintFleet(store);
    expect(before.healable.runningBlocked).toBeGreaterThan(0);

    const res = healFingerprintFleet(store, "heal-all");
    expect(res.action).toBe("heal-all");
    expect(res.reseededCount).toBe(2); // p1 and p2 reseeded because p3Running kept 55555
    expect(res.alignedLocaleCount).toBe(1); // p2 aligned to de-DE
    expect(res.upgradedEngineCount).toBe(1); // p2 upgraded to aliasmode
    expect(res.skippedRunningCount).toBe(1); // p3Running skipped

    const healedP1 = store.getProfile(p1.id)!;
    const healedP2 = store.getProfile(p2.id)!;
    const untouchedP3 = store.getProfile(p3Running.id)!;

    expect(untouchedP3.fingerprintSeed).toBe(55555);
    expect(untouchedP3.locale).toBe("ru-RU");
    expect(untouchedP3.chromiumRuntime).toBeUndefined();

    expect(healedP1.fingerprintSeed).not.toBe(55555);
    expect(healedP2.fingerprintSeed).not.toBe(55555);
    expect(healedP1.fingerprintSeed).not.toBe(healedP2.fingerprintSeed);
    expect(healedP1.fingerprintSeed).not.toBe(77777);
    expect(healedP2.fingerprintSeed).not.toBe(77777);

    expect(healedP2.locale).toBe("de-DE");
    expect(healedP2.chromiumRuntime).toBe("aliasmode");
    expect(healedP2.fpObserved).toBeUndefined();
    expect(healedP2.fpVerdict).toBeUndefined();
    expect(store.getFingerprintSource(p2.id)).toBeNull();

    // Timeline events recorded with registered config.updated type
    const events = listProfileEvents(store, p2.id).events;
    expect(events.length).toBeGreaterThanOrEqual(3);
    expect(events.every((e) => e.eventType === "config.updated")).toBe(true);

    // Score strictly improved
    expect(res.fleet.score).toBeGreaterThan(before.score);
  } finally {
    store.close();
  }
});

test("settings and profile API routes expose fleet radar, self-heal, preview, and single/batch regenerate", async () => {
  const store = new ProfileStore(":memory:");
  const launcher = {} as Launcher;
  try {
    // 1. POST /ui/api/fingerprints/preview
    const previewRes = await handleUiRequest(
      new Request("http://127.0.0.1:50400/ui/api/fingerprints/preview", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ archetype: "mac-apple-silicon", timezone: "Asia/Tokyo" }),
      }),
      launcher,
      store,
    );
    expect(previewRes?.status).toBe(200);
    const previewJson = await previewRes!.json();
    expect(previewJson.ok).toBe(true);
    expect(previewJson.blueprint.archetype).toBe("mac-apple-silicon");
    expect(previewJson.blueprint.platformOs).toBe("macos");
    expect(previewJson.blueprint.locale).toBe("ja-JP");
    expect(previewJson.blueprint.vectors.seedUniqueInWorkspace).toBe(true);

    // 2. POST /ui/api/profiles with archetype, locale, timezone, cores
    const createRes = await handleUiRequest(
      new Request("http://127.0.0.1:50400/ui/api/profiles", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          name: "Studio Mac",
          engine: "chromium",
          chromiumRuntime: "aliasmode",
          archetype: "mac-retina-studio",
          timezone: "Europe/Paris",
          locale: "zh-CN", // deliberate mismatch to test align later
          cores: 12,
        }),
      }),
      launcher,
      store,
    );
    expect(createRes?.status).toBe(200);
    const created = await createRes!.json();
    const pA = store.getProfile(created.id)!;
    expect(pA.platformOs).toBe("macos");
    expect(pA.timezone).toBe("Europe/Paris");
    expect(pA.locale).toBe("zh-CN");
    expect(pA.hardware).toEqual({ cores: 12 });

    // Create second profile (Firefox) colliding seed to test fleet & regenerate
    const pFx = buildNewProfile({ engine: "firefox", platformOs: "windows", fingerprintSeed: pA.fingerprintSeed }, () => false);
    store.upsertProfile(pFx);

    // 3. GET /ui/api/settings/fingerprints returns reports AND fleet in single request
    const settingsRes = await handleUiRequest(
      new Request("http://127.0.0.1:50400/ui/api/settings/fingerprints", {
        headers: { "X-Maobu-Settings": "1" },
      }),
      launcher,
      store,
    );
    expect(settingsRes?.status).toBe(200);
    const settingsJson = await settingsRes!.json();
    expect(settingsJson.ok).toBe(true);
    expect(settingsJson.reports).toHaveLength(2);
    expect(settingsJson.fleet.seedCollisionCount).toBe(1);
    expect(settingsJson.fleet.geoLocaleMismatchCount).toBe(1);

    // 4. GET /ui/api/settings/fingerprints/fleet
    const fleetRes = await handleUiRequest(
      new Request("http://127.0.0.1:50400/ui/api/settings/fingerprints/fleet", {
        headers: { "X-Maobu-Settings": "1" },
      }),
      launcher,
      store,
    );
    expect(fleetRes?.status).toBe(200);
    expect((await fleetRes!.json()).fleet.totalProfiles).toBe(2);

    // 5. POST /ui/api/settings/fingerprints/heal (invalid action -> 400, valid -> 200)
    const badHeal = await handleUiRequest(
      new Request("http://127.0.0.1:50400/ui/api/settings/fingerprints/heal", {
        method: "POST",
        headers: { "X-Maobu-Settings": "1", "Content-Type": "application/json" },
        body: JSON.stringify({ action: "nuke-everything" }),
      }),
      launcher,
      store,
    );
    expect(badHeal?.status).toBe(400);

    const healRes = await handleUiRequest(
      new Request("http://127.0.0.1:50400/ui/api/settings/fingerprints/heal", {
        method: "POST",
        headers: { "X-Maobu-Settings": "1", "Content-Type": "application/json" },
        body: JSON.stringify({ action: "heal-all" }),
      }),
      launcher,
      store,
    );
    expect(healRes?.status).toBe(200);
    const healJson = await healRes!.json();
    expect(healJson.ok).toBe(true);
    expect(healJson.reseededCount).toBe(1);
    expect(healJson.alignedLocaleCount).toBe(1);
    expect(healJson.fleet.seedCollisionCount).toBe(0);
    expect(healJson.fleet.geoLocaleMismatchCount).toBe(0);

    // 6. POST /ui/api/profiles/:id/regenerate-fingerprint (409 when running, 200 when stopped)
    store.recordLaunch({ profileId: pA.id, pid: 999, debugPort: 9333, ws: "ws://z", startedAt: Date.now() });
    const busyRes = await handleUiRequest(
      new Request(`http://127.0.0.1:50400/ui/api/profiles/${pA.id}/regenerate-fingerprint`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({}),
      }),
      launcher,
      store,
    );
    expect(busyRes?.status).toBe(409);
    store.clearLaunch(pA.id);

    const prevSeed = store.getProfile(pA.id)!.fingerprintSeed;
    const regenRes = await handleUiRequest(
      new Request(`http://127.0.0.1:50400/ui/api/profiles/${pA.id}/regenerate-fingerprint`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ archetype: "win-workstation-rtx", alignLocale: true }),
      }),
      launcher,
      store,
    );
    expect(regenRes?.status).toBe(200);
    const regenJson = await regenRes!.json();
    expect(regenJson).toMatchObject({
      ok: true,
      id: pA.id,
      previousSeed: prevSeed,
      platformOs: "windows",
      locale: "fr-FR",
    });
    expect(regenJson.fingerprintSeed).not.toBe(prevSeed);
    expect(regenJson.seedHex).toMatch(/^[0-9A-F]{8}$/);
    const timeline = listProfileEvents(store, pA.id).events;
    expect(timeline.some((e) => e.eventType === "config.updated" && e.summary === "Regenerated fresh device fingerprint.")).toBe(true);

    // 7. POST /ui/api/profiles/regenerate-fingerprint (batch with running + missing)
    store.recordLaunch({ profileId: pA.id, pid: 999, debugPort: 9333, ws: "ws://z", startedAt: Date.now() });
    const batchRes = await handleUiRequest(
      new Request("http://127.0.0.1:50400/ui/api/profiles/regenerate-fingerprint", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ids: [pA.id, pFx.id, "missing01"] }),
      }),
      launcher,
      store,
    );
    expect(batchRes?.status).toBe(200);
    const batchJson = await batchRes!.json();
    expect(batchJson.ok).toBe(true);
    expect(batchJson.regenerated).toHaveLength(1);
    expect(batchJson.regenerated[0].id).toBe(pFx.id);
    expect(batchJson.skippedRunning).toEqual([pA.id]);
    expect(batchJson.missing).toEqual(["missing01"]);
  } finally {
    store.close();
  }
});
