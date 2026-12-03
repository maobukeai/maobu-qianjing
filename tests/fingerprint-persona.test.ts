import { expect, test } from "bun:test";
import {
  deriveDnaColors,
  formatSeedHex,
  isGeoLocaleCoherent,
  mintUniqueFingerprintSeed,
  PERSONA_ARCHETYPE_IDS,
  suggestLocaleForTimezone,
  synthesizePersonaBlueprint,
  type PersonaArchetypeId,
} from "../src/fingerprint-persona.ts";
import { assessFingerprintCoverage } from "../src/fingerprint.ts";
import { createFirefoxProfileConfig, regenerateFirefoxProfileConfig } from "../src/firefox-config.ts";
import { buildNewProfile } from "../src/create.ts";
import { applyEdits } from "../src/ui/shared.ts";
import type { Profile } from "../src/types.ts";

test("mintUniqueFingerprintSeed produces CSPRNG zero-collision 32-bit positive integers", () => {
  const seen = new Set<number>([1001, 2002, 3003]);
  const excluded = new Set<number>([4004, 5005]);
  for (let i = 0; i < 300; i++) {
    const seed = mintUniqueFingerprintSeed((candidate) => seen.has(candidate), excluded);
    expect(Number.isInteger(seed)).toBe(true);
    expect(seed).toBeGreaterThanOrEqual(1);
    expect(seed).toBeLessThanOrEqual(0x7fffffff);
    expect(seen.has(seed)).toBe(false);
    expect(excluded.has(seed)).toBe(false);
    seen.add(seed);
  }
});

test("mintUniqueFingerprintSeed falls back to linear probing after 64 random collisions", () => {
  let checks = 0;
  let firstLinearCandidate = -1;
  const seed = mintUniqueFingerprintSeed((candidate) => {
    checks++;
    if (checks <= 64) return true; // force all 64 CSPRNG attempts to collide
    if (checks === 65) {
      firstLinearCandidate = candidate;
      return true; // also collide the first linear probe
    }
    return false;
  });
  expect(checks).toBe(66);
  const expected = firstLinearCandidate >= 0x7fffffff ? 1 : firstLinearCandidate + 1;
  expect(seed).toBe(expected);
});

test("deriveDnaColors returns 6 deterministic hex colors that vary across seeds", () => {
  const a1 = deriveDnaColors(123456);
  const a2 = deriveDnaColors(123456);
  const b = deriveDnaColors(987654);
  expect(a1).toHaveLength(6);
  expect(a1).toEqual(a2);
  expect(a1).not.toEqual(b);
  for (const hex of [...a1, ...b]) {
    expect(hex).toMatch(/^#[0-9A-F]{6}$/);
  }
});

test("suggestLocaleForTimezone and isGeoLocaleCoherent cover major regions and regression red lines", () => {
  expect(suggestLocaleForTimezone("Asia/Shanghai")).toBe("zh-CN");
  expect(suggestLocaleForTimezone("Asia/Chongqing")).toBe("zh-CN");
  expect(suggestLocaleForTimezone("Asia/Hong_Kong")).toBe("zh-HK");
  expect(suggestLocaleForTimezone("Asia/Tokyo")).toBe("ja-JP");
  expect(suggestLocaleForTimezone("Asia/Seoul")).toBe("ko-KR");
  expect(suggestLocaleForTimezone("Europe/Moscow")).toBe("ru-RU");
  expect(suggestLocaleForTimezone("Europe/London")).toBe("en-GB");
  expect(suggestLocaleForTimezone("Europe/Paris")).toBe("fr-FR");
  expect(suggestLocaleForTimezone("Europe/Berlin")).toBe("de-DE");
  expect(suggestLocaleForTimezone("America/New_York")).toBe("en-US");
  expect(suggestLocaleForTimezone("UTC")).toBe("en-US");
  expect(suggestLocaleForTimezone("Etc/UTC")).toBe("en-US");

  // Strict regression red lines
  expect(isGeoLocaleCoherent("UTC", "en-US")).toBe(true);
  expect(isGeoLocaleCoherent("Etc/UTC", "en-US")).toBe(true);
  expect(isGeoLocaleCoherent("Asia/Shanghai", "zh-CN")).toBe(true);
  expect(isGeoLocaleCoherent("", "zh-CN")).toBe(true);
  expect(isGeoLocaleCoherent("Asia/Tokyo", "")).toBe(true);
  expect(isGeoLocaleCoherent(undefined, undefined)).toBe(true);
  expect(isGeoLocaleCoherent("Asia/Tokyo", "ja-JP")).toBe(true);
  expect(isGeoLocaleCoherent("Europe/London", "en-GB")).toBe(true);

  // Clear cross-region conflicts
  expect(isGeoLocaleCoherent("Asia/Tokyo", "ru-RU")).toBe(false);
  expect(isGeoLocaleCoherent("America/New_York", "zh-CN")).toBe(false);
  expect(isGeoLocaleCoherent("Europe/Moscow", "ja-JP")).toBe(false);
  expect(isGeoLocaleCoherent("Europe/Berlin", "zh-CN")).toBe(false);
});

test("synthesizePersonaBlueprint produces coherent blueprints for all 6 physical archetypes", () => {
  const expectedOs: Record<PersonaArchetypeId, "windows" | "macos" | "linux"> = {
    "win-workstation-rtx": "windows",
    "win-mainstream-office": "windows",
    "win-gaming-amd": "windows",
    "mac-apple-silicon": "macos",
    "mac-retina-studio": "macos",
    "linux-dev-workstation": "linux",
  };
  expect(PERSONA_ARCHETYPE_IDS).toHaveLength(6);

  const taken = new Set<number>([777]);
  for (const archetype of PERSONA_ARCHETYPE_IDS) {
    const bp = synthesizePersonaBlueprint(
      { archetype, engine: "chromium", chromiumRuntime: "aliasmode", timezone: "Asia/Tokyo", hostCores: 12 },
      (seed) => taken.has(seed),
    );
    expect(bp.archetype).toBe(archetype);
    expect(bp.platformOs).toBe(expectedOs[archetype]);
    expect(bp.engine).toBe("chromium");
    expect(bp.runtimeLabel).toBe("Chromium 155 Native");
    expect(bp.seedHex).toBe(formatSeedHex(bp.seed));
    expect(bp.seedHex).toMatch(/^[0-9A-F]{8}$/);
    expect(bp.dnaColors).toHaveLength(6);
    expect(bp.screen).toBe(`${bp.screenWidth}x${bp.screenHeight}`);
    expect(bp.effectiveCores).toBe(Math.min(bp.cores, 12));
    expect(bp.gpuVendor.length).toBeGreaterThan(0);
    expect(bp.gpuRenderer.length).toBeGreaterThan(0);
    expect(bp.timezone).toBe("Asia/Tokyo");
    expect(bp.suggestedLocale).toBe("ja-JP");
    expect(bp.locale).toBe("ja-JP");
    expect(bp.geoLocaleAligned).toBe(true);
    expect(bp.storageQuotaMb).toBeGreaterThanOrEqual(100_000);
    expect(bp.vectors).toEqual({
      canvasNoise: true,
      webglMasking: true,
      audioIsolation: true,
      fontMetrics: true,
      clientHintsSync: true,
      webrtcProxyBinding: true,
      mediaVoicesIsolation: true,
      storageQuotaRealism: true,
      seedUniqueInWorkspace: true,
    });
    taken.add(bp.seed);
  }

  // Explicitly colliding seed reports seedUniqueInWorkspace: false
  const colliding = synthesizePersonaBlueprint({ seed: 777, timezone: "Asia/Tokyo", locale: "ru-RU" }, (s) => s === 777);
  expect(colliding.vectors.seedUniqueInWorkspace).toBe(false);
  expect(colliding.geoLocaleAligned).toBe(false);
});

test("assessFingerprintCoverage marks Chromium 155 native hardwareConcurrency without false gap", () => {
  const base: Profile = {
    id: "cov00001",
    engine: "chromium",
    chromiumRuntime: "aliasmode",
    accId: "",
    name: "Native155",
    group: "",
    username: "",
    password: "",
    twofa: "",
    proxy: { type: "socks5", host: "127.0.0.1", port: "1080", user: "", pass: "" },
    ua: "",
    timezone: "Asia/Shanghai",
    locale: "zh-CN",
    screenWidth: 1920,
    screenHeight: 1080,
    fingerprintSeed: 424242,
    platformOs: "windows",
    cookies: [],
    seeded: false,
  };
  const coverage = assessFingerprintCoverage(base);
  expect(coverage.engine).toBe("chromium155");
  expect(coverage.surfaces.hardwareConcurrency).toBe(true);
  expect(coverage.surfaces.storageQuota).toBe(true);
  expect(coverage.surfaces.canvasWebglNoise).toBe(true);
  expect(coverage.gaps).toEqual([]);
});

test("regenerateFirefoxProfileConfig and applyEdits rebuild Firefox hardware on seed change", () => {
  const initial = createFirefoxProfileConfig(1920, 1080, "windows", 101);
  initial.config.timezone = "Asia/Tokyo";
  initial.config["navigator.language"] = "ja-JP";

  // Find a seed that yields a distinct GPU or threads config
  const rebuilt = regenerateFirefoxProfileConfig(9999991, initial);
  expect(rebuilt.config.timezone).toBe("Asia/Tokyo");
  expect(rebuilt.config["navigator.language"]).toBe("ja-JP");
  expect(rebuilt.config["screen.width"]).toBe(1920);
  expect(rebuilt.config["screen.height"]).toBe(1080);

  const fxProfile = buildNewProfile({ engine: "firefox", platformOs: "windows", screen: "1920x1080" }, () => false);
  const oldConfig = fxProfile.firefox!;
  applyEdits(fxProfile, { fingerprintSeed: String(fxProfile.fingerprintSeed + 1337) });
  expect(fxProfile.firefox).not.toBe(oldConfig);
  expect(fxProfile.firefox!.config["screen.width"]).toBe(1920);
  expect(fxProfile.ua).toBe(String(fxProfile.firefox!.config["navigator.userAgent"]));
});
