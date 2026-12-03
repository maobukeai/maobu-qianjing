/**
 * Physical device persona synthesis, CSPRNG zero-collision seed minting,
 * fingerprint DNA spectrum derivation, and timezone/locale geo-coherence helpers.
 */
import { randomBytes } from "node:crypto";
import { availableParallelism } from "node:os";
import type { ProfileEngine } from "./types.ts";
import { hostPlatformOs, seedFraction } from "./fingerprint.ts";
import { parsePlatformOs, parseStrictCores, parseStrictResolution, parseStrictSeed } from "./parse.ts";
import { localeForTimezone, normalizeProfileLocale } from "./profile-locale.ts";

export type PersonaArchetypeId =
  | "win-workstation-rtx"
  | "win-mainstream-office"
  | "win-gaming-amd"
  | "mac-apple-silicon"
  | "mac-retina-studio"
  | "linux-dev-workstation";

export type PersonaPlatformOs = "windows" | "macos" | "linux";

export interface PersonaGpuSpec {
  vendor: string;
  renderer: string;
}

export interface PersonaArchetypeSpec {
  id: PersonaArchetypeId;
  platformOs: PersonaPlatformOs;
  screens: ReadonlyArray<readonly [number, number]>;
  cores: readonly number[];
  gpus: readonly PersonaGpuSpec[];
}

export const PERSONA_ARCHETYPES: Readonly<Record<PersonaArchetypeId, PersonaArchetypeSpec>> = {
  "win-workstation-rtx": {
    id: "win-workstation-rtx",
    platformOs: "windows",
    screens: [
      [2560, 1440],
      [1920, 1080],
      [3440, 1440],
      [3840, 2160],
    ],
    cores: [12, 16, 20, 24],
    gpus: [
      {
        vendor: "Google Inc. (NVIDIA)",
        renderer: "ANGLE (NVIDIA, NVIDIA GeForce RTX 4070 Direct3D11 vs_5_0 ps_5_0, D3D11)",
      },
      {
        vendor: "Google Inc. (NVIDIA)",
        renderer: "ANGLE (NVIDIA, NVIDIA GeForce RTX 4060 Ti Direct3D11 vs_5_0 ps_5_0, D3D11)",
      },
      {
        vendor: "Google Inc. (NVIDIA)",
        renderer: "ANGLE (NVIDIA, NVIDIA GeForce RTX 3080 Direct3D11 vs_5_0 ps_5_0, D3D11)",
      },
      {
        vendor: "Google Inc. (NVIDIA)",
        renderer: "ANGLE (NVIDIA, NVIDIA GeForce RTX 4080 Direct3D11 vs_5_0 ps_5_0, D3D11)",
      },
    ],
  },
  "win-mainstream-office": {
    id: "win-mainstream-office",
    platformOs: "windows",
    screens: [
      [1920, 1080],
      [1536, 864],
      [1366, 768],
      [1600, 900],
    ],
    cores: [4, 8, 12],
    gpus: [
      {
        vendor: "Google Inc. (Intel)",
        renderer: "ANGLE (Intel, Intel(R) Iris(R) Xe Graphics Direct3D11 vs_5_0 ps_5_0, D3D11)",
      },
      {
        vendor: "Google Inc. (Intel)",
        renderer: "ANGLE (Intel, Intel(R) UHD Graphics 770 Direct3D11 vs_5_0 ps_5_0, D3D11)",
      },
      {
        vendor: "Google Inc. (Intel)",
        renderer: "ANGLE (Intel, Intel(R) UHD Graphics 630 Direct3D11 vs_5_0 ps_5_0, D3D11)",
      },
    ],
  },
  "win-gaming-amd": {
    id: "win-gaming-amd",
    platformOs: "windows",
    screens: [
      [2560, 1440],
      [1920, 1080],
      [3440, 1440],
    ],
    cores: [8, 12, 16],
    gpus: [
      {
        vendor: "Google Inc. (AMD)",
        renderer: "ANGLE (AMD, AMD Radeon RX 7800 XT Direct3D11 vs_5_0 ps_5_0, D3D11)",
      },
      {
        vendor: "Google Inc. (AMD)",
        renderer: "ANGLE (AMD, AMD Radeon RX 6700 XT Direct3D11 vs_5_0 ps_5_0, D3D11)",
      },
      {
        vendor: "Google Inc. (AMD)",
        renderer: "ANGLE (AMD, AMD Radeon RX 7900 GRE Direct3D11 vs_5_0 ps_5_0, D3D11)",
      },
    ],
  },
  "mac-apple-silicon": {
    id: "mac-apple-silicon",
    platformOs: "macos",
    screens: [
      [1440, 900],
      [1512, 982],
      [1680, 1050],
      [1728, 1117],
    ],
    cores: [8, 10, 12],
    gpus: [
      {
        vendor: "Google Inc. (Apple)",
        renderer: "ANGLE (Apple, ANGLE Metal Renderer: Apple M2, Unspecified Version)",
      },
      {
        vendor: "Google Inc. (Apple)",
        renderer: "ANGLE (Apple, ANGLE Metal Renderer: Apple M3, Unspecified Version)",
      },
      {
        vendor: "Google Inc. (Apple)",
        renderer: "ANGLE (Apple, ANGLE Metal Renderer: Apple M1 Pro, Unspecified Version)",
      },
    ],
  },
  "mac-retina-studio": {
    id: "mac-retina-studio",
    platformOs: "macos",
    screens: [
      [2560, 1440],
      [1920, 1080],
      [2048, 1152],
      [2560, 1600],
    ],
    cores: [10, 12, 14, 16],
    gpus: [
      {
        vendor: "Google Inc. (Apple)",
        renderer: "ANGLE (Apple, ANGLE Metal Renderer: Apple M3 Pro, Unspecified Version)",
      },
      {
        vendor: "Google Inc. (Apple)",
        renderer: "ANGLE (Apple, ANGLE Metal Renderer: Apple M2 Max, Unspecified Version)",
      },
      {
        vendor: "Google Inc. (Apple)",
        renderer: "ANGLE (Apple, ANGLE Metal Renderer: Apple M3 Max, Unspecified Version)",
      },
    ],
  },
  "linux-dev-workstation": {
    id: "linux-dev-workstation",
    platformOs: "linux",
    screens: [
      [1920, 1080],
      [2560, 1440],
      [1600, 900],
      [3840, 2160],
    ],
    cores: [8, 12, 16, 24],
    gpus: [
      {
        vendor: "Google Inc. (Intel)",
        renderer: "ANGLE (Intel, Mesa Intel(R) Xe Graphics (TGL GT2), OpenGL 4.6)",
      },
      {
        vendor: "Google Inc. (AMD)",
        renderer: "ANGLE (AMD, AMD Radeon RX 6700 XT (radeonsi, navi22, LLVM 17.0.6, DRM 3.57), OpenGL 4.6)",
      },
      {
        vendor: "Google Inc. (NVIDIA Corporation)",
        renderer: "ANGLE (NVIDIA Corporation, NVIDIA GeForce RTX 4070/PCIe/SSE2, OpenGL 4.6.0)",
      },
    ],
  },
};

export const PERSONA_ARCHETYPE_IDS: readonly PersonaArchetypeId[] = Object.keys(
  PERSONA_ARCHETYPES,
) as PersonaArchetypeId[];

export function isPersonaArchetypeId(value: unknown): value is PersonaArchetypeId {
  return typeof value === "string" && Object.hasOwn(PERSONA_ARCHETYPES, value);
}

export function getPersonaArchetype(value: unknown): PersonaArchetypeSpec {
  if (!isPersonaArchetypeId(value)) {
    throw new Error("unsupported device archetype");
  }
  return PERSONA_ARCHETYPES[value];
}

export function pickArchetypeForPlatform(platformOs: PersonaPlatformOs, seed: number): PersonaArchetypeSpec {
  const candidates = PERSONA_ARCHETYPE_IDS
    .map((id) => PERSONA_ARCHETYPES[id])
    .filter((spec) => spec.platformOs === platformOs);
  const pool = candidates.length > 0 ? candidates : [PERSONA_ARCHETYPES["win-mainstream-office"]];
  const index = Math.floor(seedFraction(seed ^ 0x3c6ef372) * pool.length);
  return pool[index]!;
}

export function pickArchetypeScreen(archetype: PersonaArchetypeSpec, seed: number): { width: number; height: number } {
  const index = Math.floor(seedFraction(seed ^ 0x243f6a88) * archetype.screens.length);
  const [width, height] = archetype.screens[index]!;
  return { width, height };
}

export function pickArchetypeCores(archetype: PersonaArchetypeSpec, seed: number): number {
  const index = Math.floor(seedFraction(seed ^ 0x9e3779b9) * archetype.cores.length);
  return archetype.cores[index]!;
}

export function pickArchetypeGpu(archetype: PersonaArchetypeSpec, seed: number): PersonaGpuSpec {
  const index = Math.floor(seedFraction(seed ^ 0x85ebca6b) * archetype.gpus.length);
  return archetype.gpus[index]!;
}

export const MAX_CSPRNG_SEED = 0x7fffffff;
const MAX_RANDOM_MINT_ATTEMPTS = 64;

/** Format a 32-bit seed as 8-character uppercase hexadecimal. */
export function formatSeedHex(seed: number): string {
  return (seed >>> 0).toString(16).toUpperCase().padStart(8, "0");
}

/**
 * Mint a cryptographically random 32-bit positive integer seed (1..0x7fffffff)
 * guaranteed not to collide with `exists` or `excludeSeeds`.
 * Retries CSPRNG up to 64 times, then linearly probes to guarantee zero collisions.
 */
export function mintUniqueFingerprintSeed(
  exists: (seed: number) => boolean,
  excludeSeeds?: Iterable<number>,
): number {
  const excluded = excludeSeeds ? new Set<number>(excludeSeeds) : null;
  const isTaken = (candidate: number): boolean => (excluded?.has(candidate) ?? false) || exists(candidate);

  let lastCandidate = 1;
  for (let attempt = 0; attempt < MAX_RANDOM_MINT_ATTEMPTS; attempt++) {
    const raw = randomBytes(4).readUInt32BE(0) & MAX_CSPRNG_SEED;
    const candidate = raw === 0 ? 1 : raw;
    lastCandidate = candidate;
    if (!isTaken(candidate)) return candidate;
  }

  let probe = lastCandidate;
  for (let step = 0; step < MAX_CSPRNG_SEED; step++) {
    probe = probe >= MAX_CSPRNG_SEED ? 1 : probe + 1;
    if (!isTaken(probe)) return probe;
  }
  throw new Error("could not allocate a unique fingerprint seed");
}

function hslToHex(hueDeg: number, saturationPct: number, lightnessPct: number): string {
  const h = ((hueDeg % 360) + 360) % 360;
  const s = Math.max(0, Math.min(100, saturationPct)) / 100;
  const l = Math.max(0, Math.min(100, lightnessPct)) / 100;
  const c = (1 - Math.abs(2 * l - 1)) * s;
  const x = c * (1 - Math.abs(((h / 60) % 2) - 1));
  const m = l - c / 2;
  let r = 0;
  let g = 0;
  let b = 0;
  if (h < 60) [r, g, b] = [c, x, 0];
  else if (h < 120) [r, g, b] = [x, c, 0];
  else if (h < 180) [r, g, b] = [0, c, x];
  else if (h < 240) [r, g, b] = [0, x, c];
  else if (h < 300) [r, g, b] = [x, 0, c];
  else [r, g, b] = [c, 0, x];
  const channel = (v: number) => Math.round((v + m) * 255).toString(16).toUpperCase().padStart(2, "0");
  return `#${channel(r)}${channel(g)}${channel(b)}`;
}

/** Deterministically derive 6 high-contrast hex colors from a seed for the DNA spectrum bar. */
export function deriveDnaColors(seed: number): string[] {
  const normalizedSeed = seed >>> 0;
  const baseHue = seedFraction(normalizedSeed ^ 0x517cc1b7) * 360;
  const hueOffsets = [0, 58, 124, 188, 246, 304];
  const salts = [0x9e3779b9, 0x7f4a7c15, 0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a];
  return hueOffsets.map((offset, index) => {
    const jitter = (seedFraction(normalizedSeed ^ salts[index]!) - 0.5) * 26;
    const sat = 70 + seedFraction((normalizedSeed + index * 977) ^ 0x5be0cd19) * 20;
    const light = 46 + (index % 2 === 0 ? 0 : 10) + seedFraction((normalizedSeed + index * 1301) ^ 0x1f83d9ab) * 8;
    return hslToHex(baseHue + offset + jitter, sat, light);
  });
}

const NEUTRAL_TIMEZONES = new Set([
  "utc",
  "etc/utc",
  "gmt",
  "etc/gmt",
  "etc/gmt+0",
  "etc/gmt-0",
  "etc/gmt0",
  "etc/universal",
  "etc/zulu",
  "universal",
  "zulu",
]);

const EXPLICIT_TIMEZONE_LOCALES: Readonly<Record<string, string>> = {
  "Asia/Shanghai": "zh-CN",
  "Asia/Chongqing": "zh-CN",
  "Asia/Harbin": "zh-CN",
  "Asia/Urumqi": "zh-CN",
  "Asia/Hong_Kong": "zh-HK",
  "Asia/Macau": "zh-MO",
  "Asia/Taipei": "zh-TW",
  "Asia/Tokyo": "ja-JP",
  "Asia/Seoul": "ko-KR",
  "Asia/Singapore": "en-SG",
  "Europe/Moscow": "ru-RU",
  "Europe/London": "en-GB",
  "Europe/Paris": "fr-FR",
  "Europe/Berlin": "de-DE",
  "Europe/Madrid": "es-ES",
  "Europe/Rome": "it-IT",
  "Europe/Amsterdam": "nl-NL",
  "Europe/Warsaw": "pl-PL",
  "Europe/Istanbul": "tr-TR",
  "Australia/Sydney": "en-AU",
  "America/New_York": "en-US",
  "America/Los_Angeles": "en-US",
  "America/Chicago": "en-US",
  "America/Denver": "en-US",
  "America/Phoenix": "en-US",
};

const MULTI_LANGUAGE_REGIONS: Readonly<Record<string, readonly string[]>> = {
  CA: ["en", "fr"],
  CH: ["de", "fr", "it"],
  BE: ["nl", "fr", "de"],
  SG: ["en", "zh", "ms", "ta"],
  HK: ["zh", "en"],
  MO: ["zh", "pt", "en"],
  MY: ["ms", "en", "zh"],
  IN: ["hi", "en"],
  PH: ["fil", "tl", "en"],
  US: ["en", "es"],
  IE: ["en", "ga"],
  LU: ["fr", "de", "lb"],
  ZA: ["en", "af", "zu"],
};

/** Suggest a realistic BCP-47 locale for a given IANA timezone. */
export function suggestLocaleForTimezone(timezone?: string): string {
  const tz = (timezone ?? "").trim();
  if (!tz || NEUTRAL_TIMEZONES.has(tz.toLowerCase())) return "en-US";
  const explicit = EXPLICIT_TIMEZONE_LOCALES[tz];
  if (explicit) return explicit;
  const fromCatalog = localeForTimezone(tz);
  if (fromCatalog) return fromCatalog;
  if (tz.startsWith("America/")) return "en-US";
  return "en-US";
}

/**
 * Determine whether a saved timezone and locale are geographically coherent.
 * Unset values and neutral UTC/GMT timezones always return true.
 */
export function isGeoLocaleCoherent(timezone?: string, locale?: string): boolean {
  const tz = (timezone ?? "").trim();
  const rawLocale = (locale ?? "").trim();
  if (!tz || !rawLocale) return true;
  if (NEUTRAL_TIMEZONES.has(tz.toLowerCase())) return true;

  let actual: Intl.Locale;
  try {
    const canonical = Intl.getCanonicalLocales(rawLocale)[0];
    if (!canonical) return true;
    actual = new Intl.Locale(canonical);
  } catch {
    // Malformed locales are handled by locale_config rather than geo coherence.
    return true;
  }

  const suggested = suggestLocaleForTimezone(tz);
  let expected: Intl.Locale;
  try {
    expected = new Intl.Locale(suggested);
  } catch {
    return true;
  }

  const expectedRegion = expected.region?.toUpperCase();
  const actualRegion = actual.region?.toUpperCase();
  const expectedLang = expected.language.toLowerCase();
  const actualLang = actual.language.toLowerCase();

  // Universal English browser UI (en / en-US) is widely used across global timezones
  // and must not trigger false-positive mismatches against local regional timezones.
  if (actualLang === "en" && (!actualRegion || actualRegion === "US")) {
    return true;
  }

  const allowedLangs = new Set<string>([expectedLang]);
  if (expectedRegion && MULTI_LANGUAGE_REGIONS[expectedRegion]) {
    for (const lang of MULTI_LANGUAGE_REGIONS[expectedRegion]!) allowedLangs.add(lang);
  }

  if (actualRegion && expectedRegion && actualRegion === expectedRegion) {
    return allowedLangs.has(actualLang);
  }

  if (allowedLangs.has(actualLang)) {
    return true;
  }

  return false;
}

export interface PersonaBlueprintInput {
  archetype?: PersonaArchetypeId | string;
  engine?: ProfileEngine;
  chromiumRuntime?: string;
  platformOs?: string;
  screen?: string;
  timezone?: string;
  locale?: string;
  cores?: number;
  seed?: number;
  fingerprintSeed?: number;
  excludeSeeds?: Iterable<number>;
  hostCores?: number;
}

export interface PersonaBlueprint {
  seed: number;
  seedHex: string;
  dnaColors: string[];
  archetype: PersonaArchetypeId;
  engine: "chromium" | "firefox";
  runtimeLabel: string;
  platformOs: PersonaPlatformOs;
  screen: string;
  screenWidth: number;
  screenHeight: number;
  cores: number;
  effectiveCores: number;
  gpuVendor: string;
  gpuRenderer: string;
  timezone: string;
  locale: string;
  suggestedLocale: string;
  geoLocaleAligned: boolean;
  storageQuotaMb: number;
  vectors: {
    canvasNoise: true;
    webglMasking: true;
    audioIsolation: true;
    fontMetrics: true;
    clientHintsSync: true;
    webrtcProxyBinding: true;
    mediaVoicesIsolation: true;
    storageQuotaRealism: true;
    seedUniqueInWorkspace: boolean;
  };
}

function defaultEngineForHost(platform: NodeJS.Platform = process.platform): ProfileEngine {
  return platform === "darwin" || platform === "linux" ? "firefox" : "chromium";
}

function runtimeLabelFor(engine: ProfileEngine, chromiumRuntime?: string): string {
  if (engine === "firefox") return "Firefox 156 (Camoufox)";
  if (chromiumRuntime === "cloakbrowser") return "CloakBrowser (Legacy)";
  return "Chromium 155 Native";
}

/** Synthesize a realistic, coherent physical device persona blueprint. */
export function synthesizePersonaBlueprint(
  input: PersonaBlueprintInput = {},
  seedExists?: (seed: number) => boolean,
): PersonaBlueprint {
  const excluded = input.excludeSeeds ? new Set<number>(input.excludeSeeds) : null;
  const rawSeed = input.fingerprintSeed ?? input.seed;
  let seed: number;
  if (rawSeed !== undefined && rawSeed !== null && String(rawSeed).trim() !== "") {
    seed = parseStrictSeed(rawSeed);
  } else {
    seed = mintUniqueFingerprintSeed(seedExists ?? (() => false), excluded ?? undefined);
  }
  const seedUniqueInWorkspace = !(excluded?.has(seed) ?? false) && !(seedExists ? seedExists(seed) : false);

  const engine: ProfileEngine = input.engine === "firefox"
    ? "firefox"
    : input.engine === "chromium"
      ? "chromium"
      : input.chromiumRuntime
        ? "chromium"
        : defaultEngineForHost();

  const normalizedRuntime = engine === "chromium"
    ? (input.chromiumRuntime === "cloakbrowser" ? "cloakbrowser" : "aliasmode")
    : undefined;

  const explicitArchetype = input.archetype !== undefined && String(input.archetype).trim() !== ""
    ? getPersonaArchetype(String(input.archetype).trim())
    : null;
  const explicitOs = parsePlatformOs(input.platformOs);

  const platformOs: PersonaPlatformOs = explicitOs ?? explicitArchetype?.platformOs ?? hostPlatformOs();
  const archetypeSpec = explicitArchetype ?? pickArchetypeForPlatform(platformOs, seed);

  const screenStr = (input.screen ?? "").trim();
  const screenSize = screenStr ? parseStrictResolution(screenStr) : pickArchetypeScreen(archetypeSpec, seed);
  const parsedCores = input.cores !== undefined && String(input.cores).trim() !== ""
    ? parseStrictCores(input.cores)
    : undefined;
  const cores = parsedCores ?? pickArchetypeCores(archetypeSpec, seed);
  const hostCores = typeof input.hostCores === "number" && Number.isSafeInteger(input.hostCores) && input.hostCores > 0
    ? input.hostCores
    : availableParallelism();
  const effectiveCores = engine === "chromium" && normalizedRuntime === "cloakbrowser"
    ? cores
    : Math.min(cores, hostCores);

  const gpu = pickArchetypeGpu(archetypeSpec, seed);
  const timezone = (input.timezone ?? "").trim() || Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
  const suggestedLocale = suggestLocaleForTimezone(timezone);
  const normalizedLocale = input.locale !== undefined && input.locale.trim() !== ""
    ? normalizeProfileLocale(input.locale)
    : undefined;
  const locale = normalizedLocale ?? suggestedLocale;
  const geoLocaleAligned = isGeoLocaleCoherent(timezone, locale);
  const storageQuotaMb = 100_000 + (seed % 400_000);

  return {
    seed,
    seedHex: formatSeedHex(seed),
    dnaColors: deriveDnaColors(seed),
    archetype: archetypeSpec.id,
    engine,
    runtimeLabel: runtimeLabelFor(engine, normalizedRuntime),
    platformOs,
    screen: `${screenSize.width}x${screenSize.height}`,
    screenWidth: screenSize.width,
    screenHeight: screenSize.height,
    cores,
    effectiveCores,
    gpuVendor: gpu.vendor,
    gpuRenderer: gpu.renderer,
    timezone,
    locale,
    suggestedLocale,
    geoLocaleAligned,
    storageQuotaMb,
    vectors: {
      canvasNoise: true,
      webglMasking: true,
      audioIsolation: true,
      fontMetrics: true,
      clientHintsSync: true,
      webrtcProxyBinding: true,
      mediaVoicesIsolation: true,
      storageQuotaRealism: true,
      seedUniqueInWorkspace,
    },
  };
}
