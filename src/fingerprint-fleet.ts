/**
 * Full-workspace anti-association radar and one-click self-heal engine.
 *
 * Inspects all active profiles for cross-profile correlation risks (seed
 * collisions, shared proxies on the same account platform, timezone/locale
 * mismatches, legacy CloakBrowser runtimes, software WebGL renderers, and
 * unverified profiles) and heals stopped profiles safely inside SQLite
 * transactions while recording audit timeline events.
 */
import type { ProfileStore } from "./store.ts";
import type { Profile } from "./types.ts";
import { firefoxPersonaOs, regenerateFirefoxProfileConfig } from "./firefox-config.ts";
import { isGeoLocaleCoherent, mintUniqueFingerprintSeed, suggestLocaleForTimezone } from "./fingerprint-persona.ts";
import { classifyWebglRenderer } from "./fingerprint-quality.ts";
import { recordProfileEvent } from "./profile-timeline.ts";
import { proxyIdentityKey } from "./proxy.ts";

export type FingerprintFleetFindingCode =
  | "seed_collision"
  | "shared_proxy_same_platform"
  | "geo_locale_mismatch"
  | "legacy_engine"
  | "unverified_profile"
  | "software_renderer";

export type FingerprintFleetHealAction =
  | "reseed-collisions"
  | "align-locales"
  | "upgrade-chromium155"
  | "heal-all";

export type FingerprintFleetSingleHealAction = Exclude<FingerprintFleetHealAction, "heal-all">;

export interface FingerprintFleetFinding {
  code: FingerprintFleetFindingCode;
  severity: "critical" | "warning" | "info";
  profileIds: string[];
  detail: string;
  healAction?: FingerprintFleetSingleHealAction;
}

export interface FingerprintFleetSummary {
  score: number;
  grade: "S+" | "A" | "B" | "C";
  totalProfiles: number;
  uniqueSeeds: number;
  seedCollisionCount: number;
  geoLocaleMismatchCount: number;
  legacyEngineCount: number;
  sharedProxySamePlatformCount: number;
  unverifiedCount: number;
  findings: FingerprintFleetFinding[];
  healable: {
    reseedCollisions: number;
    alignLocales: number;
    upgradeChromium155: number;
    runningBlocked: number;
  };
}

export interface FingerprintFleetHealResult {
  action: FingerprintFleetHealAction;
  reseededCount: number;
  alignedLocaleCount: number;
  upgradedEngineCount: number;
  skippedRunningCount: number;
  fleet: FingerprintFleetSummary;
}

const VALID_HEAL_ACTIONS = new Set<string>([
  "reseed-collisions",
  "align-locales",
  "upgrade-chromium155",
  "heal-all",
]);

export function isFingerprintFleetHealAction(value: unknown): value is FingerprintFleetHealAction {
  return typeof value === "string" && VALID_HEAL_ACTIONS.has(value);
}

/** Collect all fingerprint seeds across both active and trashed profiles in the workspace. */
export function collectWorkspaceSeeds(store: ProfileStore): Set<number> {
  const rows = store
    .rawDatabase()
    .query<{ fingerprint_seed: number }, []>("SELECT fingerprint_seed FROM profiles")
    .all();
  const seeds = new Set<number>();
  for (const row of rows) {
    if (Number.isInteger(row.fingerprint_seed) && row.fingerprint_seed > 0) {
      seeds.add(row.fingerprint_seed);
    }
  }
  return seeds;
}

/** Clear stale observed fingerprint measurements, verdict, and capture source after identity mutation. */
export function clearStaleFingerprintMeasurement(store: ProfileStore, profileId: string): void {
  store
    .rawDatabase()
    .query(
      "UPDATE profiles SET fp_observed_json = '', fp_verdict_json = '', fp_source_json = '' WHERE id = ? AND trashed_at = 0",
    )
    .run(profileId);
}

function hasUsableObservation(observed: Profile["fpObserved"]): boolean {
  if (!observed || typeof observed !== "object" || Array.isArray(observed)) return false;
  return [
    observed.ua,
    observed.platform,
    observed.screen,
    observed.canvas,
    observed.audio,
    observed.webglRenderer,
    observed.hardwareConcurrency,
    observed.timezone,
  ].some((value) => value !== undefined && value !== null && value !== "");
}

function isLegacyChromium(profile: Profile): boolean {
  return (profile.engine ?? "chromium") === "chromium" && !profile.chromiumRuntime;
}

function resolveRunningSet(store: ProfileStore, runningIds?: Iterable<string>): Set<string> {
  if (runningIds !== undefined) return new Set(runningIds);
  return new Set(store.listLaunches().map((launch) => launch.profileId));
}

function pickCollisionDuplicates(group: Profile[], running: Set<string>): Profile[] {
  // Prefer keeping a running profile's seed untouched; otherwise preserve the first profile by id.
  const ordered = [...group].sort((a, b) => {
    const aRunning = running.has(a.id) ? 0 : 1;
    const bRunning = running.has(b.id) ? 0 : 1;
    if (aRunning !== bRunning) return aRunning - bRunning;
    return a.id.localeCompare(b.id);
  });
  return ordered.slice(1);
}

/** Analyze the full active workspace fleet for anti-association risks and healable opportunities. */
export function analyzeFingerprintFleet(
  store: ProfileStore,
  runningIds?: Iterable<string>,
): FingerprintFleetSummary {
  const profiles = store.listProfiles();
  const running = resolveRunningSet(store, runningIds);
  const totalProfiles = profiles.length;

  const bySeed = new Map<number, Profile[]>();
  const byProxyPlatform = new Map<string, Profile[]>();
  const geoMismatchIds: string[] = [];
  const legacyEngineIds: string[] = [];
  const softwareRendererIds: string[] = [];
  const unverifiedIds: string[] = [];

  for (const profile of profiles) {
    const seedBucket = bySeed.get(profile.fingerprintSeed) ?? [];
    seedBucket.push(profile);
    bySeed.set(profile.fingerprintSeed, seedBucket);

    const platform = (profile.platform ?? "").trim().toLowerCase();
    if (profile.proxy && platform) {
      const key = `${proxyIdentityKey(profile.proxy)}|${platform}`;
      const bucket = byProxyPlatform.get(key) ?? [];
      bucket.push(profile);
      byProxyPlatform.set(key, bucket);
    }

    if (profile.timezone && profile.locale && !isGeoLocaleCoherent(profile.timezone, profile.locale)) {
      geoMismatchIds.push(profile.id);
    }

    if (isLegacyChromium(profile)) {
      legacyEngineIds.push(profile.id);
    }

    if (!hasUsableObservation(profile.fpObserved)) {
      unverifiedIds.push(profile.id);
    } else if (profile.fpObserved?.webglRenderer || profile.fpObserved?.webglVendor) {
      if (classifyWebglRenderer(profile.fpObserved.webglVendor, profile.fpObserved.webglRenderer) === "software") {
        softwareRendererIds.push(profile.id);
      }
    }
  }

  const collidingProfileIds: string[] = [];
  let seedCollisionCount = 0;
  let healableReseed = 0;
  const blockedRunningIds = new Set<string>();

  for (const group of bySeed.values()) {
    if (group.length < 2) continue;
    for (const p of group) collidingProfileIds.push(p.id);
    const duplicates = pickCollisionDuplicates(group, running);
    seedCollisionCount += duplicates.length;
    for (const dup of duplicates) {
      if (running.has(dup.id)) blockedRunningIds.add(dup.id);
      else healableReseed++;
    }
  }
  collidingProfileIds.sort();

  const sharedProxyIdSet = new Set<string>();
  for (const group of byProxyPlatform.values()) {
    if (group.length < 2) continue;
    for (const p of group) sharedProxyIdSet.add(p.id);
  }
  const sharedProxyIds = [...sharedProxyIdSet].sort();

  let healableLocales = 0;
  for (const id of geoMismatchIds) {
    if (running.has(id)) blockedRunningIds.add(id);
    else healableLocales++;
  }

  let healableUpgrades = 0;
  for (const id of legacyEngineIds) {
    if (running.has(id)) blockedRunningIds.add(id);
    else healableUpgrades++;
  }

  const findings: FingerprintFleetFinding[] = [];
  if (collidingProfileIds.length > 0) {
    findings.push({
      code: "seed_collision",
      severity: "critical",
      profileIds: collidingProfileIds,
      detail: `${seedCollisionCount} colliding fingerprint seed(s) detected across ${collidingProfileIds.length} profiles.`,
      healAction: "reseed-collisions",
    });
  }
  if (sharedProxyIds.length > 0) {
    findings.push({
      code: "shared_proxy_same_platform",
      severity: "critical",
      profileIds: sharedProxyIds,
      detail: `${sharedProxyIds.length} profiles share the same proxy on the same account platform.`,
    });
  }
  if (softwareRendererIds.length > 0) {
    findings.push({
      code: "software_renderer",
      severity: "warning",
      profileIds: [...softwareRendererIds].sort(),
      detail: `${softwareRendererIds.length} profile(s) reported a software WebGL renderer.`,
    });
  }
  if (geoMismatchIds.length > 0) {
    findings.push({
      code: "geo_locale_mismatch",
      severity: "warning",
      profileIds: [...geoMismatchIds].sort(),
      detail: `${geoMismatchIds.length} profile(s) have a language tag inconsistent with their timezone region.`,
      healAction: "align-locales",
    });
  }
  if (legacyEngineIds.length > 0) {
    findings.push({
      code: "legacy_engine",
      severity: "warning",
      profileIds: [...legacyEngineIds].sort(),
      detail: `${legacyEngineIds.length} profile(s) still use the legacy CloakBrowser runtime instead of Chromium 155 Native.`,
      healAction: "upgrade-chromium155",
    });
  }
  if (unverifiedIds.length > 0) {
    findings.push({
      code: "unverified_profile",
      severity: "info",
      profileIds: [...unverifiedIds].sort(),
      detail: `${unverifiedIds.length} profile(s) have no saved browser fingerprint measurement yet.`,
    });
  }

  let score = 100;
  score -= Math.min(40, seedCollisionCount * 20);
  score -= Math.min(30, sharedProxyIds.length * 10);
  score -= Math.min(20, softwareRendererIds.length * 10);
  score -= Math.min(20, geoMismatchIds.length * 6);
  score -= Math.min(15, legacyEngineIds.length * 4);
  if (totalProfiles > 0 && unverifiedIds.length > 0) {
    score -= Math.min(10, Math.round((unverifiedIds.length / totalProfiles) * 10));
  }
  score = Math.max(0, Math.min(100, Math.round(score)));
  const grade: FingerprintFleetSummary["grade"] =
    score >= 95 ? "S+" : score >= 85 ? "A" : score >= 70 ? "B" : "C";

  return {
    score,
    grade,
    totalProfiles,
    uniqueSeeds: bySeed.size,
    seedCollisionCount,
    geoLocaleMismatchCount: geoMismatchIds.length,
    legacyEngineCount: legacyEngineIds.length,
    sharedProxySamePlatformCount: sharedProxyIds.length,
    unverifiedCount: unverifiedIds.length,
    findings,
    healable: {
      reseedCollisions: healableReseed,
      alignLocales: healableLocales,
      upgradeChromium155: healableUpgrades,
      runningBlocked: blockedRunningIds.size,
    },
  };
}

/** Execute one-click self-healing across stopped profiles in the workspace. */
export function healFingerprintFleet(
  store: ProfileStore,
  action: FingerprintFleetHealAction,
  runningIds?: Iterable<string>,
): FingerprintFleetHealResult {
  if (!isFingerprintFleetHealAction(action)) {
    throw new Error("Unsupported fingerprint fleet heal action");
  }

  const running = resolveRunningSet(store, runningIds);
  let reseededCount = 0;
  let alignedLocaleCount = 0;
  let upgradedEngineCount = 0;
  const skippedRunningIds = new Set<string>();

  const runReseed = action === "reseed-collisions" || action === "heal-all";
  const runAlignLocales = action === "align-locales" || action === "heal-all";
  const runUpgrade = action === "upgrade-chromium155" || action === "heal-all";

  store.withTransaction(() => {
    if (runReseed) {
      const profiles = store.listProfiles();
      const takenSeeds = collectWorkspaceSeeds(store);
      const bySeed = new Map<number, Profile[]>();
      for (const p of profiles) {
        const list = bySeed.get(p.fingerprintSeed) ?? [];
        list.push(p);
        bySeed.set(p.fingerprintSeed, list);
      }

      for (const group of bySeed.values()) {
        if (group.length < 2) continue;
        const duplicates = pickCollisionDuplicates(group, running);
        for (const dup of duplicates) {
          if (running.has(dup.id)) {
            skippedRunningIds.add(dup.id);
            continue;
          }
          const current = store.getProfile(dup.id);
          if (!current) continue;
          const previousSeed = current.fingerprintSeed;
          const nextSeed = mintUniqueFingerprintSeed((candidate) => takenSeeds.has(candidate));
          takenSeeds.add(nextSeed);
          current.fingerprintSeed = nextSeed;
          if (current.engine === "firefox") {
            current.firefox = regenerateFirefoxProfileConfig(nextSeed, current.firefox, {
              screenWidth: current.screenWidth,
              screenHeight: current.screenHeight,
              platformOs: firefoxPersonaOs(current),
              timezone: current.timezone || undefined,
            });
            const ua = current.firefox.config["navigator.userAgent"];
            if (typeof ua === "string" && ua) current.ua = ua;
          }
          store.upsertProfile(current);
          clearStaleFingerprintMeasurement(store, current.id);
          recordProfileEvent(store, {
            profileId: current.id,
            eventType: "config.updated",
            status: "ok",
            actor: "user",
            summary: "Resolved colliding fingerprint seed.",
            detail: { action: "reseed-collisions", previousSeed, fingerprintSeed: nextSeed },
          });
          reseededCount++;
        }
      }
    }

    if (runAlignLocales) {
      const profiles = store.listProfiles();
      for (const profile of profiles) {
        if (!profile.timezone || !profile.locale) continue;
        if (isGeoLocaleCoherent(profile.timezone, profile.locale)) continue;
        if (running.has(profile.id)) {
          skippedRunningIds.add(profile.id);
          continue;
        }
        const current = store.getProfile(profile.id);
        if (!current || !current.timezone) continue;
        const previousLocale = current.locale ?? "";
        const nextLocale = suggestLocaleForTimezone(current.timezone);
        current.locale = nextLocale;
        store.upsertProfile(current);
        clearStaleFingerprintMeasurement(store, current.id);
        recordProfileEvent(store, {
          profileId: current.id,
          eventType: "config.updated",
          status: "ok",
          actor: "user",
          summary: "Aligned language tag with timezone region.",
          detail: { action: "align-locales", previousLocale, locale: nextLocale, timezone: current.timezone },
        });
        alignedLocaleCount++;
      }
    }

    if (runUpgrade) {
      const profiles = store.listProfiles();
      const upgradedIds: string[] = [];
      for (const profile of profiles) {
        if (!isLegacyChromium(profile)) continue;
        if (running.has(profile.id)) {
          skippedRunningIds.add(profile.id);
          continue;
        }
        const result = store
          .rawDatabase()
          .query(
            `UPDATE profiles
             SET chromium_runtime = 'aliasmode',
                 fp_observed_json = '',
                 fp_verdict_json = '',
                 fp_source_json = ''
             WHERE id = ? AND trashed_at = 0 AND (engine = 'chromium' OR engine = '' OR engine IS NULL)`,
          )
          .run(profile.id);
        if (Number(result.changes) > 0) {
          upgradedIds.push(profile.id);
          recordProfileEvent(store, {
            profileId: profile.id,
            eventType: "config.updated",
            status: "ok",
            actor: "user",
            summary: "Upgraded Chromium runtime to Chromium 155 Native.",
            detail: { action: "upgrade-chromium155", chromiumRuntime: "aliasmode" },
          });
          upgradedEngineCount++;
        }
      }
      if (upgradedIds.length > 0) {
        store.emitRosterMutation("fleet.upgradeChromium155", upgradedIds);
      }
    }
  }, "immediate");

  const fleet = analyzeFingerprintFleet(store, running);
  return {
    action,
    reseededCount,
    alignedLocaleCount,
    upgradedEngineCount,
    skippedRunningCount: skippedRunningIds.size,
    fleet,
  };
}
