import { expect, test } from "bun:test";
import { act, createElement, useState } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { HTMLButtonElement, HTMLDetailsElement, HTMLElement } from "happy-dom";
import { createWebDomHarness } from "../test-fixtures/web-dom.ts";
import type { PersonaArchetypeId, PersonaBlueprint } from "./api.ts";
import { FingerprintSettings } from "./features/profile-form-helpers.tsx";
import {
  buildLocalPersonaBlueprint,
  deriveLocalDnaColors,
  displaySeedHex,
  evaluateGeoLocale,
  FingerprintStudio,
  formatSeedHex,
  PERSONA_ARCHETYPES,
  rollLocalSeed,
} from "./fingerprint-studio.tsx";
import { I18nProvider } from "./i18n.tsx";

function sampleServerBlueprint(overrides: Partial<PersonaBlueprint> = {}): PersonaBlueprint {
  return {
    seed: 0x34f2c819,
    seedHex: "34F2C819",
    dnaColors: ["#2563EB", "#7C3AED", "#DB2777", "#EA580C", "#059669", "#0891B2"],
    archetype: "mac-retina-studio",
    engine: "chromium",
    runtimeLabel: "Chromium 155 Native",
    platformOs: "macos",
    screen: "2560x1440",
    screenWidth: 2560,
    screenHeight: 1440,
    cores: 16,
    effectiveCores: 16,
    gpuVendor: "Apple Inc.",
    gpuRenderer: "Apple M3 Max",
    timezone: "Asia/Tokyo",
    locale: "ja-JP",
    suggestedLocale: "ja-JP",
    geoLocaleAligned: true,
    storageQuotaMb: 98304,
    vectors: {
      canvasNoise: true,
      webglMasking: true,
      audioIsolation: true,
      fontMetrics: true,
      clientHintsSync: true,
      webrtcProxyBinding: true,
      mediaVoicesIsolation: true,
      storageQuotaRealism: true,
      seedUniqueInWorkspace: true,
    },
    ...overrides,
  };
}

test("local persona helpers derive deterministic 6-color DNA, 8-char hex hash, and geo-locale checks", () => {
  const dnaA = deriveLocalDnaColors(0x12345678);
  const dnaB = deriveLocalDnaColors(0x12345678);
  const dnaC = deriveLocalDnaColors(0x76543210);
  expect(dnaA).toHaveLength(6);
  expect(dnaA).toEqual(dnaB);
  expect(dnaA).not.toEqual(dnaC);
  for (const hex of dnaA) {
    expect(hex).toMatch(/^#[0-9A-F]{6}$/);
  }

  expect(formatSeedHex(777)).toBe("00000309");
  expect(displaySeedHex("a4f2c819")).toBe("#A4F2C819");
  expect(displaySeedHex("#A4F2C819")).toBe("#A4F2C819");

  const rolled = rollLocalSeed(777);
  expect(rolled).toBeGreaterThanOrEqual(1);
  expect(rolled).not.toBe(777);

  expect(evaluateGeoLocale("UTC", "en-US").aligned).toBe(true);
  expect(evaluateGeoLocale("Etc/UTC", "en-US").aligned).toBe(true);
  expect(evaluateGeoLocale("Asia/Shanghai", "zh-CN").aligned).toBe(true);
  expect(evaluateGeoLocale("Asia/Shanghai", "en-US").aligned).toBe(true);
  expect(evaluateGeoLocale("", "").aligned).toBe(true);
  expect(evaluateGeoLocale("Asia/Tokyo", "ru-RU")).toMatchObject({ aligned: false, suggestedLocale: "ja-JP" });
  expect(evaluateGeoLocale("America/New_York", "zh-CN")).toMatchObject({ aligned: false, suggestedLocale: "en-US" });

  const localBp = buildLocalPersonaBlueprint({
    seed: 0x1a2b3c4d,
    archetype: "win-workstation-rtx",
    engine: "chromium",
    chromiumRuntime: "aliasmode",
    timezone: "Asia/Tokyo",
    locale: "ru-RU",
  });
  expect(localBp.seedHex).toBe("1A2B3C4D");
  expect(localBp.dnaColors).toHaveLength(6);
  expect(localBp.platformOs).toBe("windows");
  expect(localBp.screen).toBe("2560x1440");
  expect(localBp.cores).toBe(16);
  expect(localBp.runtimeLabel).toBe("Chromium 155 Native");
  expect(localBp.geoLocaleAligned).toBe(false);
  expect(localBp.suggestedLocale).toBe("ja-JP");
  expect(Object.keys(localBp.vectors)).toHaveLength(9);
});

test("FingerprintSettings stays collapsed by default and renders 6 archetypes, DNA spectrum, and 9 shield badges", () => {
  const html = renderToStaticMarkup(
    createElement(I18nProvider, {
      children: createElement(FingerprintSettings, {
        mode: "create",
        engine: "chromium",
        chromiumRuntime: "aliasmode",
        screen: "",
        onScreenChange() {},
        platformOs: "",
        onPlatformOsChange() {},
        timezone: "Asia/Tokyo",
        onTimezoneChange() {},
        locale: "ru-RU",
        onLocaleChange() {},
        cores: "",
        onCoresChange() {},
        seed: "",
        onSeedChange() {},
      }),
    }),
  );

  expect(html).toContain('<details class="fingerprint-settings">');
  expect(html).not.toContain('<details class="fingerprint-settings" open');
  expect(html).toContain("fp-summary-dna");
  expect(html).toContain("Fresh Device Persona Studio");
  for (const spec of PERSONA_ARCHETYPES) {
    expect(html).toContain(spec.label);
  }
  expect(html).toContain("9-vector anti-correlation shield");
  expect(html).toContain("Canvas noise");
  expect(html).toContain("WebGL masking");
  expect(html).toContain("Audio isolation");
  expect(html).toContain("Font metrics");
  expect(html).toContain("UA-CH sync");
  expect(html).toContain("WebRTC proxy bind");
  expect(html).toContain("Media &amp; voices");
  expect(html).toContain("Storage quota");
  expect(html).toContain("Unique seed");
  expect(html).toContain("Geo-Locale Guard");
  expect(html).toContain("Align to ja-JP");
});

test("FingerprintStudio mounts with zero preview fetches, applies archetypes locally, rolls via API with offline fallback, and aligns geo-locale", async () => {
  const previewCalls: Array<Record<string, unknown>> = [];
  let failPreview = false;
  const serverBp = sampleServerBlueprint();
  const realFetch = globalThis.fetch;

  const dom = await createWebDomHarness({
    fetch: Object.assign(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url === "/ui/api/shell-language") return Response.json({ ok: true, language: "en-US" });
      if (url === "/ui/api/fingerprints/preview") {
        previewCalls.push(JSON.parse(String(init?.body ?? "{}")));
        if (failPreview) {
          return Response.json({ ok: false, error: "offline" }, { status: 503 });
        }
        return Response.json({ ok: true, blueprint: serverBp });
      }
      throw new Error(`Unexpected request: ${url}`);
    }, { preconnect: realFetch.preconnect }),
  });

  try {
    function Harness() {
      const [platformOs, setPlatformOs] = useState("");
      const [screen, setScreen] = useState("");
      const [cores, setCores] = useState("");
      const [seed, setSeed] = useState("");
      const [timezone, setTimezone] = useState("Asia/Tokyo");
      const [locale, setLocale] = useState("ru-RU");
      const [archetype, setArchetype] = useState<PersonaArchetypeId | "">("");

      return createElement(I18nProvider, {
        children: createElement(FingerprintSettings, {
          mode: "create",
          engine: "chromium",
          chromiumRuntime: "aliasmode",
          platformOs,
          onPlatformOsChange: setPlatformOs,
          screen,
          onScreenChange: setScreen,
          cores,
          onCoresChange: setCores,
          seed,
          onSeedChange: setSeed,
          timezone,
          onTimezoneChange: setTimezone,
          locale,
          onLocaleChange: setLocale,
          archetype,
          onApplyPersona(patch) {
            if (patch.archetype !== undefined) setArchetype(patch.archetype);
            if (patch.platformOs !== undefined) setPlatformOs(patch.platformOs);
            if (patch.screen !== undefined) setScreen(patch.screen);
            if (patch.cores !== undefined) setCores(patch.cores);
            if (patch.seed !== undefined) setSeed(patch.seed);
            if (patch.locale !== undefined) setLocale(patch.locale);
          },
        }),
      });
    }

    await dom.render(createElement(Harness));
    await dom.flush();

    // Redline: zero preview API calls on mount!
    expect(previewCalls).toHaveLength(0);
    const details = dom.container.querySelector<HTMLDetailsElement>("details.fingerprint-settings");
    expect(details).not.toBeNull();
    expect(details!.open).toBe(false);

    // Open disclosure and verify 6 archetypes + 9 vectors + Geo-Locale Guard.
    await act(async () => { details!.querySelector("summary")!.click(); });
    expect(dom.container.querySelectorAll(".fp-archetype-card")).toHaveLength(6);
    expect(dom.container.querySelectorAll(".fp-shield-badge")).toHaveLength(9);
    expect(dom.container.querySelector('[data-testid="fp-geo-guard"]')).not.toBeNull();

    // Click Geo-Locale Guard align button -> updates locale to ja-JP and dismisses warning.
    const alignBtn = dom.container.querySelector<HTMLButtonElement>(".fp-geo-guard-action")!;
    expect(alignBtn.textContent).toContain("Align to ja-JP");
    await act(async () => { alignBtn.click(); });
    expect(dom.container.querySelector('[data-testid="fp-geo-guard"]')).toBeNull();

    // Click RTX Workstation archetype -> fills Windows + 2560x1440 + 16 cores + fresh seed with 0 network calls.
    const rtxBtn = dom.container.querySelector<HTMLButtonElement>('[data-archetype="win-workstation-rtx"]')!;
    await act(async () => { rtxBtn.click(); });
    expect(previewCalls).toHaveLength(0);
    expect(rtxBtn.getAttribute("aria-pressed")).toBe("true");
    const seedInput = [...dom.container.querySelectorAll("label")]
      .find((label) => label.querySelector("span")?.textContent === "Fingerprint seed")
      ?.querySelector("input");
    const firstArchetypeSeed = seedInput?.value ?? "";
    expect(Number(firstArchetypeSeed)).toBeGreaterThan(0);

    // Explicit click on "Roll fresh identity" -> calls POST /ui/api/fingerprints/preview and updates seed hash.
    const rollBtn = dom.container.querySelector<HTMLButtonElement>(".fp-roll-btn")!;
    await act(async () => { rollBtn.click(); });
    await dom.flush();
    expect(previewCalls).toHaveLength(1);
    expect(dom.container.querySelector<HTMLElement>('[data-testid="fp-studio-seed-hex"]')?.textContent).toBe("#34F2C819");
    expect(seedInput?.value).toBe(String(serverBp.seed));

    // Offline / 503 failure on "Roll fresh identity" -> gracefully falls back to local deterministic seed!
    failPreview = true;
    await act(async () => { rollBtn.click(); });
    await dom.flush();
    expect(previewCalls).toHaveLength(2);
    expect(seedInput?.value).not.toBe(String(serverBp.seed));
    expect(Number(seedInput?.value)).toBeGreaterThan(0);
  } finally {
    await dom.cleanup();
  }
});

test("Firefox edit mode keeps locked OS untouched when selecting an archetype", async () => {
  const dom = await createWebDomHarness();
  try {
    const patches: Array<Record<string, unknown>> = [];
    await dom.render(
      createElement(I18nProvider, {
        children: createElement(FingerprintStudio, {
          mode: "edit",
          engine: "firefox",
          platformOs: "windows",
          screen: "1920x1080",
          seed: "777",
          allowPlatformOsChange: false,
          onApplyPersona(patch) {
            patches.push(patch as Record<string, unknown>);
          },
        }),
      }),
    );
    const macBtn = dom.container.querySelector<HTMLButtonElement>('[data-archetype="mac-apple-silicon"]')!;
    await act(async () => { macBtn.click(); });
    expect(patches).toHaveLength(1);
    expect(patches[0]?.platformOs).toBeUndefined();
    expect(patches[0]?.screen).toBe("1440x900");
    expect(patches[0]?.cores).toBe("10");
    expect(Number(patches[0]?.seed)).toBeGreaterThan(0);
  } finally {
    await dom.cleanup();
  }
});
