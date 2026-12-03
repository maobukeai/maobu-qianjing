import { describe, expect, test } from "bun:test";
import { act } from "react";
import type { HTMLButtonElement } from "happy-dom";
import { createWebDomHarness } from "../test-fixtures/web-dom.ts";
import type { UiProfile } from "./api.ts";
import { EnvironmentInspectionPage, inspectionEvidenceSource } from "./environment-inspection.tsx";
import { ProfileDetailsPanel } from "./features/profile-details.tsx";
import { FingerprintFleetRadar } from "./fingerprint-fleet-radar.tsx";
import { I18nProvider } from "./i18n.tsx";
import type { FingerprintFleetSummary, FingerprintReport, FleetHealAction } from "./settings-api.ts";
import { FeatureSettingsPanel } from "./settings-center.tsx";

function sampleFleet(overrides: Partial<FingerprintFleetSummary> = {}): FingerprintFleetSummary {
  return {
    score: 74,
    grade: "B",
    totalProfiles: 6,
    uniqueSeeds: 4,
    seedCollisionCount: 2,
    geoLocaleMismatchCount: 1,
    legacyEngineCount: 1,
    sharedProxySamePlatformCount: 1,
    unverifiedCount: 2,
    findings: [
      {
        code: "seed_collision",
        severity: "critical",
        profileIds: ["p1", "p2"],
        detail: "2 environments share an identical fingerprint seed.",
        healAction: "reseed-collisions",
      },
      {
        code: "geo_locale_mismatch",
        severity: "warning",
        profileIds: ["p3"],
        detail: "Timezone Asia/Tokyo conflicts with locale ru-RU.",
        healAction: "align-locales",
      },
      {
        code: "unverified_profile",
        severity: "info",
        profileIds: ["p4", "p5"],
        detail: "2 environments have not been measured yet.",
      },
    ],
    healable: {
      reseedCollisions: 2,
      alignLocales: 1,
      upgradeChromium155: 0,
      runningBlocked: 1,
    },
    ...overrides,
  };
}

function sampleReport(id: string, running = false): FingerprintReport {
  return {
    profileId: id,
    name: `Profile ${id}`,
    running,
    status: "review",
    summary: { pass: 2, warn: 1, fail: 0, unknown: 0 },
    checks: [
      { id: "identity_seed", label: "Fixed identity seed", status: "pass", detail: "Seed is stable." },
      { id: "geo_locale_coherence", label: "Geo-locale coherence", status: "warn", detail: "Timezone and locale diverge." },
      { id: "webgl_os_coherence", label: "WebGL and OS coherence", status: "pass", detail: "Hardware GPU matches OS." },
    ],
  };
}

function sampleProfile(id: string, running = false): UiProfile {
  return {
    id,
    name: `Profile ${id}`,
    engine: "chromium",
    chromiumRuntime: "aliasmode",
    group: "Ops",
    platform: "shop.example",
    tags: [],
    proxy: "127.0.0.1:1080",
    timezone: "Asia/Tokyo",
    cookieCount: 0,
    seeded: true,
    screen: "1920x1080",
    has2fa: false,
    running,
  };
}

describe("FingerprintFleetRadar component", () => {
  test("renders SVG health gauge, 4 KPI cards, findings, zero checkboxes, and gates heal actions by healable counts", async () => {
    const dom = await createWebDomHarness();
    const healed: FleetHealAction[] = [];
    const selected: string[] = [];
    const names = new Map([
      ["p1", "Store Alpha"],
      ["p2", "Store Beta"],
      ["p3", "Tokyo Desk"],
    ]);

    try {
      await dom.render(
        <I18nProvider>
          <FingerprintFleetRadar
            fleet={sampleFleet()}
            profileNames={names}
            onHeal={(action) => healed.push(action)}
            onSelectProfile={(id) => selected.push(id)}
          />
        </I18nProvider>,
      );

      // Strict regression invariant: zero checkboxes inside FingerprintFleetRadar
      expect(dom.container.querySelectorAll('input[type="checkbox"]').length).toBe(0);

      const root = dom.container.querySelector(".fleet-radar");
      expect(root?.getAttribute("data-fleet-grade")).toBe("B");
      expect(root?.getAttribute("data-fleet-score")).toBe("74");
      expect(dom.container.querySelector(".fleet-radar-ring-progress")).toBeTruthy();
      expect(dom.container.querySelector(".fleet-radar-score")?.textContent).toBe("74");
      expect(dom.container.querySelector(".fleet-radar-grade")?.textContent).toBe("B");

      // 4 KPI cards
      expect(dom.container.querySelectorAll(".fleet-kpi").length).toBe(4);
      expect(dom.container.querySelector('[data-kpi="unique-seeds"]')?.textContent).toContain("4 / 6");
      expect(dom.container.querySelector('[data-kpi="seed-collisions"]')?.textContent).toContain("2");
      expect(dom.container.querySelector('[data-kpi="geo-locale"]')?.textContent).toContain("1");
      expect(dom.container.querySelector('[data-kpi="proxy-legacy"]')?.textContent).toContain("2");

      // Running blocked hint
      expect(dom.container.textContent).toContain("1 running environment(s) must be stopped before auto-healing.");

      // Action buttons reflect healable counts
      const healAllBtn = dom.container.querySelector<HTMLButtonElement>('[data-fleet-action="heal-all"]')!;
      const reseedBtn = dom.container.querySelector<HTMLButtonElement>('[data-fleet-action="reseed-collisions"]')!;
      const alignBtn = dom.container.querySelector<HTMLButtonElement>('[data-fleet-action="align-locales"]')!;
      const upgradeBtn = dom.container.querySelector<HTMLButtonElement>('[data-fleet-action="upgrade-chromium155"]')!;

      expect(healAllBtn.disabled).toBe(false);
      expect(reseedBtn.disabled).toBe(false);
      expect(alignBtn.disabled).toBe(false);
      expect(upgradeBtn.disabled).toBe(true);

      await act(async () => {
        healAllBtn.click();
        reseedBtn.click();
        alignBtn.click();
        upgradeBtn.click();
      });
      expect(healed).toEqual(["heal-all", "reseed-collisions", "align-locales"]);

      // Clicking a profile chip jumps to that profile
      const chip = [...dom.container.querySelectorAll<HTMLButtonElement>(".fleet-profile-chip")]
        .find(node => node.textContent === "Store Alpha")!;
      expect(chip).toBeTruthy();
      await act(async () => { chip.click(); });
      expect(selected).toEqual(["p1"]);

      // Finding severity badges and per-finding heal button
      expect(dom.container.querySelectorAll(".fleet-finding").length).toBe(3);
      const findingHealBtn = dom.container.querySelector<HTMLButtonElement>('[data-finding-heal="reseed-collisions"]')!;
      await act(async () => { findingHealBtn.click(); });
      expect(healed.at(-1)).toBe("reseed-collisions");
    } finally {
      await dom.cleanup();
    }
  });

  test("renders clean S+ empty state with disabled heal buttons when fleet has zero risks", async () => {
    const dom = await createWebDomHarness();
    try {
      await dom.render(
        <I18nProvider>
          <FingerprintFleetRadar
            fleet={sampleFleet({
              score: 100,
              grade: "S+",
              uniqueSeeds: 6,
              seedCollisionCount: 0,
              geoLocaleMismatchCount: 0,
              legacyEngineCount: 0,
              sharedProxySamePlatformCount: 0,
              findings: [],
              healable: { reseedCollisions: 0, alignLocales: 0, upgradeChromium155: 0, runningBlocked: 0 },
            })}
            onHeal={() => {}}
          />
        </I18nProvider>,
      );

      expect(dom.container.querySelector(".fleet-radar")?.getAttribute("data-fleet-grade")).toBe("S+");
      expect(dom.container.textContent).toContain("Zero fleet-wide anti-association risks detected.");
      expect(dom.container.querySelector<HTMLButtonElement>('[data-fleet-action="heal-all"]')?.disabled).toBe(true);
    } finally {
      await dom.cleanup();
    }
  });
});

describe("FingerprintsPanel fleet radar & single-profile regeneration", () => {
  test("mounts with single /settings/fingerprints request, renders fleet radar, auto-heals, and regenerates stopped profile", async () => {
    const requests: Array<{ path: string; method: string; body?: string }> = [];
    let fleetState = sampleFleet({ healable: { reseedCollisions: 2, alignLocales: 1, upgradeChromium155: 1, runningBlocked: 1 } });

    const fixtureFetch = Object.assign(async (input: RequestInfo | URL, init?: RequestInit) => {
      const path = String(input);
      const method = init?.method ?? "GET";
      if (path === "/ui/api/shell-language") return Response.json({ ok: true, language: "en-US" });
      requests.push({ path, method, body: typeof init?.body === "string" ? init.body : undefined });
      if (path === "/ui/api/settings/fingerprints" && method === "GET") {
        return Response.json({
          ok: true,
          reports: [sampleReport("p1", false), sampleReport("p2", true)],
          fleet: fleetState,
        });
      }
      if (path === "/ui/api/settings/fingerprints/heal" && method === "POST") {
        fleetState = sampleFleet({
          score: 98,
          grade: "S+",
          uniqueSeeds: 6,
          seedCollisionCount: 0,
          geoLocaleMismatchCount: 0,
          legacyEngineCount: 0,
          sharedProxySamePlatformCount: 0,
          findings: [],
          healable: { reseedCollisions: 0, alignLocales: 0, upgradeChromium155: 0, runningBlocked: 1 },
        });
        return Response.json({
          ok: true,
          action: "heal-all",
          reseededCount: 2,
          alignedLocaleCount: 1,
          upgradedEngineCount: 1,
          skippedRunningCount: 1,
          fleet: fleetState,
        });
      }
      if (path === "/ui/api/profiles/p1/regenerate-fingerprint" && method === "POST") {
        return Response.json({
          ok: true,
          id: "p1",
          previousSeed: 1001,
          fingerprintSeed: 99887766,
          seedHex: "05F42B76",
          platformOs: "windows",
          screen: "1920x1080",
          locale: "en-US",
        });
      }
      throw new Error(`Unexpected request: ${method} ${path}`);
    }, { preconnect: globalThis.fetch.preconnect });

    const dom = await createWebDomHarness({ fetch: fixtureFetch });
    try {
      await dom.render(<I18nProvider><FeatureSettingsPanel tab="fingerprints" /></I18nProvider>);

      // Exactly 1 fingerprint request on mount (never /fleet)
      expect(requests).toEqual([{ path: "/ui/api/settings/fingerprints", method: "GET", body: undefined }]);
      expect(dom.container.querySelector(".fleet-radar")).toBeTruthy();

      // Only the quality-filter checkbox exists in the entire panel
      const checkboxes = dom.container.querySelectorAll('input[type="checkbox"]');
      expect(checkboxes.length).toBe(1);
      expect(checkboxes[0]?.closest(".quality-filter")).toBeTruthy();

      // Click Auto-heal fleet
      const healAll = dom.container.querySelector<HTMLButtonElement>('[data-fleet-action="heal-all"]')!;
      await act(async () => { healAll.click(); });

      expect(requests[1]).toEqual({
        path: "/ui/api/settings/fingerprints/heal",
        method: "POST",
        body: JSON.stringify({ action: "heal-all" }),
      });
      // Followed by a refresh of /settings/fingerprints
      expect(requests[2]?.path).toBe("/ui/api/settings/fingerprints");
      expect(dom.container.textContent).toContain("1 running skipped");
      expect(dom.container.querySelector(".fleet-radar")?.getAttribute("data-fleet-grade")).toBe("S+");

      // Single-profile regenerate on stopped p1 requires 2-step confirmation
      const regenBtn = [...dom.container.querySelectorAll<HTMLButtonElement>("button")]
        .find(btn => btn.textContent?.includes("Regenerate fingerprint"))!;
      expect(regenBtn.disabled).toBe(false);
      await act(async () => { regenBtn.click(); });

      const confirmBtn = [...dom.container.querySelectorAll<HTMLButtonElement>("button")]
        .find(btn => btn.textContent?.trim() === "Confirm fresh fingerprint")!;
      expect(confirmBtn).toBeTruthy();
      await act(async () => { confirmBtn.click(); });

      expect(requests.some(req => req.path === "/ui/api/profiles/p1/regenerate-fingerprint" && req.method === "POST")).toBe(true);
      expect(dom.container.textContent).toContain("#05F42B76");
    } finally {
      await dom.cleanup();
    }
  });
});

describe("EnvironmentInspectionPage & ProfileDetailsPanel new checks and regenerate flow", () => {
  test("classifies geo_locale_coherence as configuration, webgl_os_coherence as measurement, and unknown as other", () => {
    expect(inspectionEvidenceSource("geo_locale_coherence")).toBe("configuration");
    expect(inspectionEvidenceSource("webgl_os_coherence")).toBe("measurement");
    expect(inspectionEvidenceSource("new_custom_probe")).toBe("other");
  });

  test("EnvironmentInspectionPage regenerates stopped profile fingerprint after confirmation and maps geo_locale_coherence to Language edit", async () => {
    const editedFields: Array<{ id: string; field?: string }> = [];
    const regenerated: string[] = [];
    const requests: string[] = [];

    const fixtureFetch = Object.assign(async (input: RequestInfo | URL, init?: RequestInit) => {
      const path = String(input);
      if (path === "/ui/api/shell-language") return Response.json({ ok: true, language: "en-US" });
      requests.push(`${init?.method ?? "GET"} ${path}`);
      if (path === "/ui/api/settings/fingerprints") {
        return Response.json({ ok: true, reports: [sampleReport("p1", false)] });
      }
      if (path === "/ui/api/profiles/p1/regenerate-fingerprint") {
        return Response.json({
          ok: true,
          id: "p1",
          previousSeed: 55,
          fingerprintSeed: 12345678,
          seedHex: "00BC614E",
          platformOs: "windows",
          screen: "1920x1080",
          locale: "ja-JP",
        });
      }
      throw new Error(`Unexpected request: ${path}`);
    }, { preconnect: globalThis.fetch.preconnect });

    const dom = await createWebDomHarness({ fetch: fixtureFetch });
    try {
      await dom.render(
        <I18nProvider>
          <EnvironmentInspectionPage
            active
            profile={sampleProfile("p1", false)}
            onBack={() => {}}
            onEditProfile={(id, field) => editedFields.push({ id, field })}
            onExplainFingerprint={() => {}}
            onFingerprintRegenerated={(res) => regenerated.push(res.seedHex)}
          />
        </I18nProvider>,
      );

      // Zero extra requests on mount
      expect(requests).toEqual(["GET /ui/api/settings/fingerprints"]);

      // geo_locale_coherence offers direct Language settings edit
      const reviewLangBtn = [...dom.container.querySelectorAll<HTMLButtonElement>("button")]
        .find(btn => btn.textContent?.trim() === "Review Language settings")!;
      expect(reviewLangBtn).toBeTruthy();
      await act(async () => { reviewLangBtn.click(); });
      expect(editedFields).toEqual([{ id: "p1", field: "locale" }]);

      // Regenerate device fingerprint 2-step flow
      const regenBtn = dom.container.querySelector<HTMLButtonElement>(".inspection-regenerate-btn")!;
      expect(regenBtn.disabled).toBe(false);
      await act(async () => { regenBtn.click(); });

      const confirmBtn = [...dom.container.querySelectorAll<HTMLButtonElement>("button")]
        .find(btn => btn.textContent?.trim() === "Confirm fresh fingerprint")!;
      expect(confirmBtn).toBeTruthy();
      await act(async () => { confirmBtn.click(); });

      expect(regenerated).toEqual(["00BC614E"]);
      expect(dom.container.textContent).toContain("#00BC614E");
    } finally {
      await dom.cleanup();
    }
  });

  test("ProfileDetailsPanel enables inline-confirmed regenerate for stopped profiles and disables it for running profiles", async () => {
    const dom = await createWebDomHarness();
    const called: string[] = [];

    try {
      await dom.render(
        <I18nProvider>
          <ProfileDetailsPanel
            profile={sampleProfile("p-stopped", false)}
            onClose={() => {}}
            onEdit={() => {}}
            onInspect={() => {}}
            onRegenerateFingerprint={async (id) => {
              called.push(id);
              return {
                id,
                previousSeed: 1,
                fingerprintSeed: 2,
                seedHex: "DEADBEEF",
                platformOs: "windows",
                screen: "1920x1080",
                locale: "en-US",
              };
            }}
          />
        </I18nProvider>,
      );

      const regenBtn = [...dom.container.querySelectorAll<HTMLButtonElement>("button")]
        .find(btn => btn.textContent?.includes("Regenerate fingerprint"))!;
      expect(regenBtn.disabled).toBe(false);
      await act(async () => { regenBtn.click(); });

      const confirmBtn = [...dom.container.querySelectorAll<HTMLButtonElement>("button")]
        .find(btn => btn.textContent?.trim() === "Confirm fresh fingerprint")!;
      await act(async () => { confirmBtn.click(); });

      expect(called).toEqual(["p-stopped"]);
      expect(dom.container.textContent).toContain("#DEADBEEF");

      // Running profile disables regenerate button and displays stop hint
      await dom.render(
        <I18nProvider>
          <ProfileDetailsPanel
            profile={sampleProfile("p-running", true)}
            onClose={() => {}}
            onEdit={() => {}}
            onInspect={() => {}}
          />
        </I18nProvider>,
      );
      const disabledBtn = [...dom.container.querySelectorAll<HTMLButtonElement>("button")]
        .find(btn => btn.textContent?.includes("Regenerate fingerprint"))!;
      expect(disabledBtn.disabled).toBe(true);
      expect(dom.container.textContent).toContain("Stop this environment before regenerating its fingerprint.");
    } finally {
      await dom.cleanup();
    }
  });
});
