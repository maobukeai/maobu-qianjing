import { useEffect, useMemo, useRef, useState } from "react";
import { localeForTimezone } from "../src/profile-locale.ts";
import {
  previewFingerprintBlueprint,
  type PersonaArchetypeId,
  type PersonaBlueprint,
  type PersonaBlueprintVectors,
} from "./api.ts";
import { useTranslation } from "./i18n.tsx";
import { AppIcon } from "./ui-primitives.tsx";
import "./fingerprint-studio.css";

const Icon = AppIcon;

export interface PersonaArchetypeSpec {
  readonly id: PersonaArchetypeId;
  readonly label: string;
  readonly osTag: string;
  readonly platformOs: "windows" | "macos" | "linux";
  readonly screen: string;
  readonly screenWidth: number;
  readonly screenHeight: number;
  readonly cores: number;
  readonly gpuVendor: string;
  readonly gpuRenderer: string;
  readonly gpuShort: string;
  readonly storageQuotaMb: number;
}

export const PERSONA_ARCHETYPES: readonly PersonaArchetypeSpec[] = [
  {
    id: "win-workstation-rtx",
    label: "RTX Workstation",
    osTag: "Win",
    platformOs: "windows",
    screen: "2560x1440",
    screenWidth: 2560,
    screenHeight: 1440,
    cores: 16,
    gpuVendor: "Google Inc. (NVIDIA)",
    gpuRenderer: "ANGLE (NVIDIA, NVIDIA GeForce RTX 4070 Direct3D11 vs_5_0 ps_5_0, D3D11)",
    gpuShort: "NVIDIA GeForce RTX 4070",
    storageQuotaMb: 65536,
  },
  {
    id: "win-mainstream-office",
    label: "Office Laptop",
    osTag: "Win",
    platformOs: "windows",
    screen: "1920x1080",
    screenWidth: 1920,
    screenHeight: 1080,
    cores: 8,
    gpuVendor: "Google Inc. (Intel)",
    gpuRenderer: "ANGLE (Intel, Intel(R) Iris(R) Xe Graphics Direct3D11 vs_5_0 ps_5_0, D3D11)",
    gpuShort: "Intel Iris Xe Graphics",
    storageQuotaMb: 32768,
  },
  {
    id: "win-gaming-amd",
    label: "AMD Desktop",
    osTag: "Win",
    platformOs: "windows",
    screen: "1920x1080",
    screenWidth: 1920,
    screenHeight: 1080,
    cores: 12,
    gpuVendor: "Google Inc. (AMD)",
    gpuRenderer: "ANGLE (AMD, AMD Radeon RX 7800 XT Direct3D11 vs_5_0 ps_5_0, D3D11)",
    gpuShort: "AMD Radeon RX 7800 XT",
    storageQuotaMb: 65536,
  },
  {
    id: "mac-apple-silicon",
    label: "Apple Silicon",
    osTag: "macOS",
    platformOs: "macos",
    screen: "1440x900",
    screenWidth: 1440,
    screenHeight: 900,
    cores: 10,
    gpuVendor: "Apple Inc.",
    gpuRenderer: "Apple M3",
    gpuShort: "Apple M3 GPU",
    storageQuotaMb: 49152,
  },
  {
    id: "mac-retina-studio",
    label: "Mac Studio",
    osTag: "macOS",
    platformOs: "macos",
    screen: "2560x1440",
    screenWidth: 2560,
    screenHeight: 1440,
    cores: 16,
    gpuVendor: "Apple Inc.",
    gpuRenderer: "Apple M3 Max",
    gpuShort: "Apple M3 Max GPU",
    storageQuotaMb: 98304,
  },
  {
    id: "linux-dev-workstation",
    label: "Linux Dev Box",
    osTag: "Linux",
    platformOs: "linux",
    screen: "1920x1080",
    screenWidth: 1920,
    screenHeight: 1080,
    cores: 8,
    gpuVendor: "Mesa",
    gpuRenderer: "AMD Radeon RX 6700 XT (RADV NAVI22)",
    gpuShort: "AMD RX 6700 XT (Mesa)",
    storageQuotaMb: 32768,
  },
];

const ARCHETYPE_BY_ID = new Map<PersonaArchetypeId, PersonaArchetypeSpec>(
  PERSONA_ARCHETYPES.map((spec) => [spec.id, spec]),
);

const VECTOR_ITEMS: ReadonlyArray<{ key: keyof PersonaBlueprintVectors; label: string }> = [
  { key: "canvasNoise", label: "Canvas noise" },
  { key: "webglMasking", label: "WebGL masking" },
  { key: "audioIsolation", label: "Audio isolation" },
  { key: "fontMetrics", label: "Font metrics" },
  { key: "clientHintsSync", label: "UA-CH sync" },
  { key: "webrtcProxyBinding", label: "WebRTC proxy bind" },
  { key: "mediaVoicesIsolation", label: "Media & voices" },
  { key: "storageQuotaRealism", label: "Storage quota" },
  { key: "seedUniqueInWorkspace", label: "Unique seed" },
];

export function isPersonaArchetypeId(value: unknown): value is PersonaArchetypeId {
  return typeof value === "string" && ARCHETYPE_BY_ID.has(value as PersonaArchetypeId);
}

export function parsePositiveSeed(raw: string | number | undefined): number | null {
  if (raw === undefined || raw === null) return null;
  const text = typeof raw === "number" ? String(raw) : raw.trim();
  if (!text || !/^\d+$/.test(text)) return null;
  const parsed = Number(text);
  if (!Number.isSafeInteger(parsed) || parsed < 1 || parsed > 0xffffffff) return null;
  return parsed;
}

export function rollLocalSeed(excludeSeed?: number): number {
  const buf = new Uint32Array(1);
  for (let attempt = 0; attempt < 32; attempt++) {
    let candidate: number;
    if (typeof globalThis.crypto?.getRandomValues === "function") {
      globalThis.crypto.getRandomValues(buf);
      candidate = (buf[0]! & 0x7fffffff) || 1;
    } else {
      candidate = Math.max(1, Math.floor(Math.random() * 0x7fffffff));
    }
    if (candidate !== excludeSeed) return candidate;
  }
  return ((excludeSeed ?? 0) % 0x7ffffffe) + 1;
}

export function formatSeedHex(seed: number): string {
  const normalized = (Math.trunc(seed) >>> 0) || 1;
  return normalized.toString(16).toUpperCase().padStart(8, "0");
}

export function displaySeedHex(seedHex: string): string {
  const cleaned = seedHex.trim().replace(/^#+/, "").toUpperCase();
  return `#${cleaned || "00000001"}`;
}

function hslToHex(h: number, s: number, l: number): string {
  const hue = ((h % 360) + 360) % 360;
  const sat = Math.max(0, Math.min(100, s)) / 100;
  const lig = Math.max(0, Math.min(100, l)) / 100;
  const c = (1 - Math.abs(2 * lig - 1)) * sat;
  const x = c * (1 - Math.abs(((hue / 60) % 2) - 1));
  const m = lig - c / 2;
  let r = 0;
  let g = 0;
  let b = 0;
  if (hue < 60) [r, g, b] = [c, x, 0];
  else if (hue < 120) [r, g, b] = [x, c, 0];
  else if (hue < 180) [r, g, b] = [0, c, x];
  else if (hue < 240) [r, g, b] = [0, x, c];
  else if (hue < 300) [r, g, b] = [x, 0, c];
  else [r, g, b] = [c, 0, x];
  const channel = (v: number) => Math.round((v + m) * 255).toString(16).padStart(2, "0");
  return `#${channel(r)}${channel(g)}${channel(b)}`.toUpperCase();
}

/** Deterministic 6-color high-contrast DNA spectrum derived locally from a 32-bit seed. */
export function deriveLocalDnaColors(seed: number): string[] {
  let state = (Math.trunc(seed) >>> 0) || 0x9e3779b9;
  const next = () => {
    state ^= state << 13;
    state ^= state >>> 17;
    state ^= state << 5;
    return state >>> 0;
  };
  const baseHue = next() % 360;
  const colors: string[] = [];
  for (let i = 0; i < 6; i++) {
    const jitter = (next() % 29) - 14;
    const hue = (baseHue + i * 57 + jitter) % 360;
    const sat = 64 + (next() % 20);
    const light = 48 + (next() % 14);
    colors.push(hslToHex(hue, sat, light));
  }
  return colors;
}

export function parseScreenDimensions(screen?: string): { width: number; height: number; normalized: string } | null {
  if (!screen) return null;
  const match = /^\s*(\d+)\s*[*x×]\s*(\d+)\s*$/i.exec(screen);
  if (!match) return null;
  const width = Number(match[1]);
  const height = Number(match[2]);
  if (!Number.isSafeInteger(width) || !Number.isSafeInteger(height) || width < 320 || height < 200 || width > 16384 || height > 16384) {
    return null;
  }
  return { width, height, normalized: `${width}x${height}` };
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

function suggestStudioLocaleForTimezone(timezone: string): string {
  const tz = timezone.trim();
  if (!tz || NEUTRAL_TIMEZONES.has(tz.toLowerCase())) return "en-US";
  return EXPLICIT_TIMEZONE_LOCALES[tz] ?? localeForTimezone(tz) ?? "en-US";
}

export function evaluateGeoLocale(timezone?: string, locale?: string): {
  timezone: string;
  locale: string;
  suggestedLocale: string;
  aligned: boolean;
} {
  const tz = (timezone ?? "").trim();
  const loc = (locale ?? "").trim();
  if (!tz) {
    return { timezone: "", locale: loc, suggestedLocale: loc || "en-US", aligned: true };
  }
  if (NEUTRAL_TIMEZONES.has(tz.toLowerCase())) {
    return { timezone: tz, locale: loc, suggestedLocale: "en-US", aligned: true };
  }
  const suggestedLocale = suggestStudioLocaleForTimezone(tz);
  if (!loc) {
    return { timezone: tz, locale: "", suggestedLocale, aligned: true };
  }
  let actual: Intl.Locale;
  try {
    const canonical = Intl.getCanonicalLocales(loc)[0];
    if (!canonical) return { timezone: tz, locale: loc, suggestedLocale, aligned: true };
    actual = new Intl.Locale(canonical);
  } catch {
    return { timezone: tz, locale: loc, suggestedLocale, aligned: true };
  }
  let expected: Intl.Locale;
  try {
    expected = new Intl.Locale(suggestedLocale);
  } catch {
    return { timezone: tz, locale: loc, suggestedLocale, aligned: true };
  }
  const expectedRegion = expected.region?.toUpperCase();
  const actualRegion = actual.region?.toUpperCase();
  const expectedLang = expected.language.toLowerCase();
  const actualLang = actual.language.toLowerCase();

  if (actualLang === "en" && (!actualRegion || actualRegion === "US")) {
    return { timezone: tz, locale: loc, suggestedLocale, aligned: true };
  }
  const allowedLangs = new Set<string>([expectedLang]);
  if (expectedRegion && MULTI_LANGUAGE_REGIONS[expectedRegion]) {
    for (const lang of MULTI_LANGUAGE_REGIONS[expectedRegion]!) allowedLangs.add(lang);
  }
  if (actualRegion && expectedRegion && actualRegion === expectedRegion) {
    return { timezone: tz, locale: loc, suggestedLocale, aligned: allowedLangs.has(actualLang) };
  }
  if (allowedLangs.has(actualLang)) {
    return { timezone: tz, locale: loc, suggestedLocale, aligned: true };
  }
  return { timezone: tz, locale: loc, suggestedLocale, aligned: false };
}

export function inferArchetypeId(input: {
  archetype?: string;
  platformOs?: string;
  screen?: string;
  cores?: string | number;
}): PersonaArchetypeId {
  if (isPersonaArchetypeId(input.archetype)) return input.archetype;
  const os = (input.platformOs ?? "").trim().toLowerCase();
  const dims = parseScreenDimensions(input.screen);
  const parsedCores = Number(input.cores);
  const cores = Number.isFinite(parsedCores) && parsedCores > 0 ? parsedCores : 0;

  if (os === "macos") {
    if ((dims && dims.width >= 2000) || cores >= 14) return "mac-retina-studio";
    return "mac-apple-silicon";
  }
  if (os === "linux") {
    return "linux-dev-workstation";
  }
  if ((dims && dims.width >= 2000) || cores >= 14) return "win-workstation-rtx";
  if (cores >= 11) return "win-gaming-amd";
  return "win-mainstream-office";
}

export function formatStorageQuota(mb: number): string {
  if (!Number.isFinite(mb) || mb <= 0) return "32 GB";
  if (mb >= 1024) {
    const gb = mb / 1024;
    return `${Number.isInteger(gb) ? gb : gb.toFixed(1)} GB`;
  }
  return `${Math.round(mb)} MB`;
}

export function buildLocalPersonaBlueprint(input: {
  seed: number;
  archetype?: string;
  engine: "chromium" | "firefox";
  chromiumRuntime?: string;
  platformOs?: string;
  screen?: string;
  timezone?: string;
  locale?: string;
  cores?: string | number;
  hardware?: { gpu?: string; cores?: number };
}): PersonaBlueprint {
  const archetypeId = inferArchetypeId(input);
  const spec = ARCHETYPE_BY_ID.get(archetypeId) ?? PERSONA_ARCHETYPES[1]!;
  const explicitOs = (input.platformOs ?? "").trim().toLowerCase();
  const platformOs: "windows" | "macos" | "linux" =
    explicitOs === "windows" || explicitOs === "macos" || explicitOs === "linux" ? explicitOs : spec.platformOs;
  const parsedScreen = parseScreenDimensions(input.screen);
  const screenWidth = parsedScreen?.width ?? spec.screenWidth;
  const screenHeight = parsedScreen?.height ?? spec.screenHeight;
  const screen = parsedScreen?.normalized ?? spec.screen;
  const rawCores = Number(input.cores);
  const cores = Number.isFinite(rawCores) && rawCores >= 1 && rawCores <= 256
    ? Math.trunc(rawCores)
    : input.hardware?.cores ?? spec.cores;
  const hostCores = typeof navigator !== "undefined" && Number.isFinite(navigator.hardwareConcurrency) && navigator.hardwareConcurrency > 0
    ? navigator.hardwareConcurrency
    : cores;
  const effectiveCores = input.engine === "chromium" ? Math.min(cores, hostCores) : cores;
  const runtimeLabel =
    input.engine === "firefox"
      ? "Firefox Native"
      : input.chromiumRuntime === "aliasmode"
        ? "Chromium 155 Native"
        : "CloakBrowser 146";
  const geo = evaluateGeoLocale(input.timezone, input.locale);
  const gpuRenderer = input.hardware?.gpu && !isPersonaArchetypeId(input.archetype)
    ? input.hardware.gpu
    : spec.gpuRenderer;
  const seed = Math.max(1, Math.trunc(input.seed) >>> 0);

  return {
    seed,
    seedHex: formatSeedHex(seed),
    dnaColors: deriveLocalDnaColors(seed),
    archetype: archetypeId,
    engine: input.engine,
    runtimeLabel,
    platformOs,
    screen,
    screenWidth,
    screenHeight,
    cores,
    effectiveCores,
    gpuVendor: spec.gpuVendor,
    gpuRenderer,
    timezone: geo.timezone || "UTC",
    locale: geo.locale || geo.suggestedLocale,
    suggestedLocale: geo.suggestedLocale,
    geoLocaleAligned: geo.aligned,
    storageQuotaMb: spec.storageQuotaMb,
    vectors: {
      canvasNoise: true,
      webglMasking: true,
      audioIsolation: true,
      fontMetrics: true,
      clientHintsSync: input.engine === "chromium",
      webrtcProxyBinding: true,
      mediaVoicesIsolation: true,
      storageQuotaRealism: true,
      seedUniqueInWorkspace: true,
    },
  };
}

/** Compact DNA preview pill rendered inside the collapsed <details><summary>. */
export function FingerprintSummaryDna({
  seed,
  timezone,
  locale,
}: {
  seed?: string;
  timezone?: string;
  locale?: string;
}) {
  const { t } = useTranslation();
  const parsedSeed = parsePositiveSeed(seed);
  const effectiveSeed = parsedSeed ?? 0x51a7c29d;
  const colors = useMemo(() => deriveLocalDnaColors(effectiveSeed), [effectiveSeed]);
  const geo = useMemo(() => evaluateGeoLocale(timezone, locale), [timezone, locale]);

  return (
    <span className="fp-summary-dna">
      {!geo.aligned && (
        <span
          className="fp-summary-dna-warn"
          title={t("Geo-locale mismatch: {timezone} conflicts with {locale}.", {
            timezone: geo.timezone,
            locale: geo.locale,
          })}
          aria-label={t("Geo-locale mismatch")}
        >
          <Icon name="warning" className="sm" />
        </span>
      )}
      <span className="fp-summary-dna-bar" aria-hidden="true">
        {colors.map((color, idx) => (
          <span key={idx} style={{ backgroundColor: color }} />
        ))}
      </span>
      <span className="fp-summary-dna-hash">
        {parsedSeed ? displaySeedHex(formatSeedHex(parsedSeed)) : t("Automatic")}
      </span>
    </span>
  );
}

export interface FingerprintStudioApplyPayload {
  archetype?: PersonaArchetypeId;
  platformOs?: "windows" | "macos" | "linux";
  screen?: string;
  cores?: string;
  seed?: string;
  locale?: string;
}

export interface FingerprintStudioProps {
  mode?: "create" | "edit";
  engine: "chromium" | "firefox";
  chromiumRuntime?: string;
  platformOs: string;
  screen: string;
  timezone?: string;
  locale?: string;
  cores?: string;
  seed?: string;
  archetype?: PersonaArchetypeId | "";
  hardware?: { gpu?: string; cores?: number };
  disabled?: boolean;
  allowPlatformOsChange?: boolean;
  onApplyPersona: (patch: FingerprintStudioApplyPayload) => void;
  onAlignLocale?: (suggestedLocale: string) => void;
}

export function FingerprintStudio({
  mode = "create",
  engine,
  chromiumRuntime,
  platformOs,
  screen,
  timezone,
  locale,
  cores,
  seed,
  archetype,
  hardware,
  disabled = false,
  allowPlatformOsChange = true,
  onApplyPersona,
  onAlignLocale,
}: FingerprintStudioProps) {
  const { t } = useTranslation();
  const [fallbackSeed, setFallbackSeed] = useState<number>(() => rollLocalSeed());
  const [serverBlueprint, setServerBlueprint] = useState<PersonaBlueprint | null>(null);
  const [rolling, setRolling] = useState(false);
  const [rollSource, setRollSource] = useState<"server" | "local" | null>(null);
  const rollAbortRef = useRef<AbortController | null>(null);
  const rollGenRef = useRef(0);

  useEffect(() => () => {
    rollGenRef.current++;
    rollAbortRef.current?.abort();
    rollAbortRef.current = null;
  }, []);

  const parsedSeed = parsePositiveSeed(seed);
  const activeSeed = parsedSeed ?? fallbackSeed;

  const localBlueprint = useMemo(
    () =>
      buildLocalPersonaBlueprint({
        seed: activeSeed,
        archetype,
        engine,
        chromiumRuntime,
        platformOs,
        screen,
        timezone,
        locale,
        cores,
        hardware,
      }),
    [activeSeed, archetype, engine, chromiumRuntime, platformOs, screen, timezone, locale, cores, hardware],
  );

  // Only keep the server blueprint when its seed, engine, OS, and screen still match current form inputs.
  const blueprint = useMemo<PersonaBlueprint>(() => {
    if (
      serverBlueprint &&
      serverBlueprint.seed === activeSeed &&
      serverBlueprint.engine === engine &&
      (!platformOs || serverBlueprint.platformOs === platformOs) &&
      (!parseScreenDimensions(screen) || serverBlueprint.screen === parseScreenDimensions(screen)?.normalized)
    ) {
      const geo = evaluateGeoLocale(timezone, locale);
      return {
        ...serverBlueprint,
        timezone: geo.timezone || serverBlueprint.timezone,
        locale: geo.locale || serverBlueprint.locale,
        suggestedLocale: geo.timezone ? geo.suggestedLocale : serverBlueprint.suggestedLocale,
        geoLocaleAligned: geo.timezone && geo.locale ? geo.aligned : serverBlueprint.geoLocaleAligned,
      };
    }
    return localBlueprint;
  }, [serverBlueprint, activeSeed, engine, platformOs, screen, timezone, locale, localBlueprint]);

  const geo = useMemo(() => evaluateGeoLocale(timezone, locale), [timezone, locale]);
  const showGeoGuard = Boolean((timezone ?? "").trim() && (locale ?? "").trim() && (!geo.aligned || !blueprint.geoLocaleAligned));
  const suggestedLocale = geo.timezone ? geo.suggestedLocale : blueprint.suggestedLocale;
  const activeArchetypeSpec = ARCHETYPE_BY_ID.get(blueprint.archetype) ?? PERSONA_ARCHETYPES[1]!;

  const activeVectorCount = VECTOR_ITEMS.reduce(
    (count, item) => count + (blueprint.vectors[item.key] ? 1 : 0),
    0,
  );

  const handleSelectArchetype = (spec: PersonaArchetypeSpec) => {
    if (disabled || rolling) return;
    const nextSeed = rollLocalSeed(activeSeed);
    setFallbackSeed(nextSeed);
    setServerBlueprint(null);
    setRollSource("local");
    onApplyPersona({
      archetype: spec.id,
      ...(allowPlatformOsChange ? { platformOs: spec.platformOs } : {}),
      screen: spec.screen,
      cores: String(spec.cores),
      seed: String(nextSeed),
    });
  };

  const handleRollFreshIdentity = async () => {
    if (disabled || rolling) return;
    rollAbortRef.current?.abort();
    const controller = new AbortController();
    rollAbortRef.current = controller;
    const generation = ++rollGenRef.current;
    setRolling(true);
    try {
      const nextBlueprint = await previewFingerprintBlueprint(
        {
          ...(isPersonaArchetypeId(archetype) ? { archetype } : {}),
          engine,
          chromiumRuntime: chromiumRuntime === "aliasmode" ? "aliasmode" : chromiumRuntime === "cloakbrowser" ? "cloakbrowser" : "",
          platformOs:
            platformOs === "windows" || platformOs === "macos" || platformOs === "linux"
              ? platformOs
              : undefined,
          screen: screen.trim() || undefined,
          timezone: timezone?.trim() || undefined,
          locale: locale?.trim() || undefined,
          cores: cores?.trim() || undefined,
          excludeSeeds: [activeSeed],
        },
        controller.signal,
      );
      if (rollGenRef.current !== generation) return;
      setFallbackSeed(nextBlueprint.seed);
      setServerBlueprint(nextBlueprint);
      setRollSource("server");
      onApplyPersona({
        archetype: nextBlueprint.archetype,
        ...(allowPlatformOsChange && !platformOs ? { platformOs: nextBlueprint.platformOs } : {}),
        ...(screen.trim() ? {} : { screen: nextBlueprint.screen }),
        ...(cores?.trim() ? {} : { cores: String(nextBlueprint.cores) }),
        seed: String(nextBlueprint.seed),
      });
    } catch {
      if (rollGenRef.current !== generation) return;
      const nextSeed = rollLocalSeed(activeSeed);
      setFallbackSeed(nextSeed);
      setServerBlueprint(null);
      setRollSource("local");
      onApplyPersona({
        ...(isPersonaArchetypeId(archetype) ? { archetype } : {}),
        seed: String(nextSeed),
      });
    } finally {
      if (rollGenRef.current === generation) {
        setRolling(false);
        if (rollAbortRef.current === controller) rollAbortRef.current = null;
      }
    }
  };

  const hashLabel = displaySeedHex(blueprint.seedHex);
  const gpuDisplay = blueprint.gpuRenderer === activeArchetypeSpec.gpuRenderer
    ? activeArchetypeSpec.gpuShort
    : blueprint.gpuRenderer;

  return (
    <section className="fp-studio" aria-label={t("Fresh Device Persona Studio")}>
      <div className="fp-studio-hero">
        <div className="fp-studio-hero-top">
          <div className="fp-studio-title-wrap">
            <span className="fp-studio-eyebrow">
              <Icon name="fingerprint" className="sm" />
              <span>{t("Fresh Device Persona Studio")}</span>
            </span>
            <div className="fp-studio-id-row">
              <span className="fp-studio-hash" data-testid="fp-studio-seed-hex" title={t("32-bit device fingerprint hash")}>
                {hashLabel}
              </span>
              <span className={`fp-studio-mode-pill${parsedSeed ? " is-locked" : ""}`}>
                {parsedSeed
                  ? mode === "edit"
                    ? t("Saved seed")
                    : t("Locked seed")
                  : t("Auto seed on create")}
              </span>
              {!showGeoGuard && (timezone ?? "").trim() && (locale ?? "").trim() && (
                <span className="fp-studio-mode-pill is-aligned">
                  {t("Geo-locale aligned")}
                </span>
              )}
            </div>
          </div>
          <button
            type="button"
            className="btn accent fp-roll-btn"
            disabled={disabled || rolling}
            aria-busy={rolling}
            onClick={() => { void handleRollFreshIdentity(); }}
          >
            <Icon name="refresh" className={`sm${rolling ? " is-spinning" : ""}`} />
            <span>{rolling ? t("Rolling…") : t("Roll fresh identity")}</span>
          </button>
        </div>

        <div className="fp-dna-track">
          <div className="fp-dna-spectrum" role="img" aria-label={t("6-color device DNA spectrum")}>
            {blueprint.dnaColors.slice(0, 6).map((color, index) => (
              <span
                key={`${index}-${color}`}
                className="fp-dna-swatch"
                style={{ backgroundColor: color }}
                title={color}
              />
            ))}
          </div>
          <div className="fp-dna-meta">
            <span>{t("Deterministic hardware DNA · {engine}", { engine: blueprint.runtimeLabel })}</span>
            {rollSource && (
              <span className="fp-dna-status" role="status">
                {rollSource === "server"
                  ? t("Verified unique against workspace")
                  : t("Fresh local DNA ready")}
              </span>
            )}
          </div>
        </div>
      </div>

      <div className="fp-studio-section-head">
        <span className="fp-studio-section-label">
          <Icon name="laptop" className="sm" />
          <span>{t("Physical device archetypes")}</span>
        </span>
        <span className="fp-studio-section-meta">{t("One-click coordinated hardware")}</span>
      </div>

      <div className="fp-archetype-grid" role="group" aria-label={t("Physical device archetypes")}>
        {PERSONA_ARCHETYPES.map((spec) => {
          const isSelected = blueprint.archetype === spec.id;
          return (
            <button
              key={spec.id}
              type="button"
              className={`fp-archetype-card${isSelected ? " is-active" : ""}`}
              data-archetype={spec.id}
              aria-pressed={isSelected}
              disabled={disabled || rolling}
              onClick={() => handleSelectArchetype(spec)}
            >
              <span className="fp-archetype-top">
                <span className="fp-archetype-name">{t(spec.label)}</span>
                <span className="fp-archetype-os">{spec.osTag}</span>
              </span>
              <span className="fp-archetype-specs">
                {spec.screenWidth}×{spec.screenHeight} · {t("{n} cores", { n: spec.cores })}
              </span>
            </button>
          );
        })}
      </div>

      <div className="fp-hardware-card" aria-label={t("Hardware persona summary")}>
        <div className="fp-hw-item is-wide">
          <span className="fp-hw-label">{t("Graphics processor (GPU)")}</span>
          <span className="fp-hw-value" title={`${blueprint.gpuVendor} · ${blueprint.gpuRenderer}`}>
            {gpuDisplay}
          </span>
        </div>
        <div className="fp-hw-item">
          <span className="fp-hw-label">{t("Display resolution")}</span>
          <span className="fp-hw-value is-mono">{blueprint.screenWidth}×{blueprint.screenHeight}</span>
        </div>
        <div className="fp-hw-item">
          <span className="fp-hw-label">{t("CPU concurrency")}</span>
          <span className="fp-hw-value is-mono">{t("{n} cores", { n: blueprint.cores })}</span>
        </div>
        <div className="fp-hw-item">
          <span className="fp-hw-label">{t("Storage quota")}</span>
          <span className="fp-hw-value is-mono">{formatStorageQuota(blueprint.storageQuotaMb)}</span>
        </div>
        <div className="fp-hw-item">
          <span className="fp-hw-label">{t("Isolation engine")}</span>
          <span className="fp-hw-value">{blueprint.runtimeLabel}</span>
        </div>
      </div>

      {showGeoGuard && (
        <div className="fp-geo-guard" role="status" data-testid="fp-geo-guard">
          <div className="fp-geo-guard-copy">
            <Icon name="warning" className="sm" />
            <span>
              <strong>{t("Geo-Locale Guard")}:</strong>{" "}
              {t("Timezone {timezone} conflicts with language {locale}.", {
                timezone: (timezone ?? "").trim(),
                locale: (locale ?? "").trim(),
              })}
            </span>
          </div>
          {onAlignLocale && suggestedLocale && (
            <button
              type="button"
              className="btn warn sm fp-geo-guard-action"
              disabled={disabled}
              onClick={() => onAlignLocale(suggestedLocale)}
            >
              <Icon name="globe" className="sm" />
              <span>{t("Align to {locale}", { locale: suggestedLocale })}</span>
            </button>
          )}
        </div>
      )}

      <div className="fp-shield-box" aria-label={t("9-vector anti-correlation shield")}>
        <div className="fp-studio-section-head">
          <span className="fp-studio-section-label">
            <Icon name="shieldCheck" className="sm" />
            <span>{t("9-vector anti-correlation shield")}</span>
          </span>
          <span className="fp-shield-count">{activeVectorCount}/9</span>
        </div>
        <div className="fp-shield-grid">
          {VECTOR_ITEMS.map((item) => {
            const active = blueprint.vectors[item.key];
            return (
              <span
                key={item.key}
                className={`fp-shield-badge${active ? " is-active" : ""}`}
                data-vector={item.key}
                data-active={active ? "true" : "false"}
              >
                <span className="fp-shield-dot" aria-hidden="true" />
                <span>{t(item.label)}</span>
              </span>
            );
          })}
        </div>
      </div>
    </section>
  );
}
