/**
 * Proxy Vault fleet intelligence, 1:1 zero-correlation auto-matching,
 * safe deduplication, and redacted/full export services.
 *
 * Security invariants:
 * - Analysis, auto-match previews, and dedupe responses NEVER emit proxy
 *   credentials (`user`, `pass`), `refreshUrl`, or `endpointHash`.
 * - `"redacted"` export emits strictly `type://host:port` with zero secrets.
 * - Full `"uri"` / `"csv"` exports are only produced on explicit user request.
 */

import { canonicalIp } from "../ip.ts";
import { syncFirefoxTimezone } from "../firefox-config.ts";
import { localeForCountry } from "../profile-locale.ts";
import { recordProfileEvent } from "../profile-timeline.ts";
import { proxyUrl } from "../proxy.ts";
import type { ProfileStore } from "../store.ts";
import type { Profile } from "../types.ts";
import type { ProxyRiskLevel } from "./proxy-vault-risk.ts";
import {
  canonicalProxyHost,
  formatVaultEndpoint,
  isValidProxyVaultId,
  ProxyVaultError,
  ProxyVaultStore,
  type ProxyVaultInternalRecord,
  type ProxyVaultItemView,
  type ProxyVaultStatus,
} from "./proxy-vault-store.ts";

export const FAST_PROXY_LATENCY_MS = 120;

export interface ProxyVaultIntelBoundRef {
  id?: string;
  profileId?: string;
  platform?: string;
  running?: boolean;
}

export interface ProxyVaultIntelEntryInput {
  id: string;
  lastStatus: ProxyVaultStatus;
  lastLatencyMs: number | null;
  boundProfiles: readonly ProxyVaultIntelBoundRef[];
  riskLevel: ProxyRiskLevel;
}

export interface ProxyVaultIntelProfileInput {
  id: string;
  proxy?: unknown;
  proxyError?: string;
  running?: boolean;
}

export interface ProxyVaultIntelSummary {
  isolationScore: number;
  totalProxies: number;
  reachableCount: number;
  fastCount: number;
  unboundFreeCount: number;
  dedicated1to1Count: number;
  sharedRiskCount: number;
  failedCount: number;
  unboundStoppedProfilesCount: number;
}

export interface AutoMatchProxyVaultInput {
  dryRun?: boolean;
  group?: string;
  profileGroup?: string;
  includeUnchecked?: boolean;
  alignGeo?: boolean;
}

export interface AutoMatchPair {
  proxyId: string;
  proxyLabel: string;
  exitCountry: string;
  latencyMs: number | null;
  profileId: string;
  profileName: string;
  platform: string;
  suggestedTimezone: string | null;
}

export interface AutoMatchProxyVaultDryRunResult {
  dryRun: true;
  pairs: AutoMatchPair[];
  unmatchedProfilesCount: number;
  remainingFreeProxiesCount: number;
}

export interface AutoMatchProxyVaultApplyResult {
  dryRun: false;
  matchedCount: number;
  pairs: AutoMatchPair[];
  unmatchedProfilesCount: number;
  remainingFreeProxiesCount: number;
}

export type AutoMatchProxyVaultResult =
  | AutoMatchProxyVaultDryRunResult
  | AutoMatchProxyVaultApplyResult;

export interface DedupeProxyVaultInput {
  dryRun?: boolean;
}

export interface DedupeProxyVaultResult {
  dryRun: boolean;
  duplicateGroups: number;
  removableIds: string[];
  removedCount: number;
}

export type ProxyVaultExportFormat = "redacted" | "uri" | "csv";

export interface ExportProxyVaultInput {
  ids?: readonly string[];
  group?: string;
  format: ProxyVaultExportFormat;
}

export interface ExportProxyVaultResult {
  format: ProxyVaultExportFormat;
  count: number;
  filename: string;
  content: string;
}

const PLATFORM_ALIASES: Readonly<Record<string, string>> = {
  x: "x.com",
  "x.com": "x.com",
  twitter: "x.com",
  "twitter.com": "x.com",
  instagram: "instagram.com",
  "instagram.com": "instagram.com",
  facebook: "facebook.com",
  "facebook.com": "facebook.com",
  tiktok: "tiktok.com",
  "tiktok.com": "tiktok.com",
  reddit: "reddit.com",
  "reddit.com": "reddit.com",
  telegram: "telegram.org",
  "telegram.org": "telegram.org",
  "web.telegram.org": "telegram.org",
  "t.me": "telegram.org",
  linkedin: "linkedin.com",
  "linkedin.com": "linkedin.com",
  youtube: "youtube.com",
  "youtube.com": "youtube.com",
  threads: "threads.com",
  "threads.com": "threads.com",
  "threads.net": "threads.com",
  pinterest: "pinterest.com",
  "pinterest.com": "pinterest.com",
  snapchat: "snapchat.com",
  "snapchat.com": "snapchat.com",
  discord: "discord.com",
  "discord.com": "discord.com",
  twitch: "twitch.tv",
  "twitch.tv": "twitch.tv",
  gmail: "google.com",
  "mail.google.com": "google.com",
  "accounts.google.com": "google.com",
  "google.com": "google.com",
  amazon: "amazon.com",
  "amazon.com": "amazon.com",
  ebay: "ebay.com",
  "ebay.com": "ebay.com",
  etsy: "etsy.com",
  "etsy.com": "etsy.com",
};

const COUNTRY_DEFAULT_TIMEZONES: Readonly<Record<string, string>> = {
  US: "America/New_York",
  CA: "America/Toronto",
  GB: "Europe/London",
  UK: "Europe/London",
  DE: "Europe/Berlin",
  FR: "Europe/Paris",
  NL: "Europe/Amsterdam",
  ES: "Europe/Madrid",
  IT: "Europe/Rome",
  PT: "Europe/Lisbon",
  IE: "Europe/Dublin",
  BE: "Europe/Brussels",
  CH: "Europe/Zurich",
  AT: "Europe/Vienna",
  SE: "Europe/Stockholm",
  NO: "Europe/Oslo",
  FI: "Europe/Helsinki",
  DK: "Europe/Copenhagen",
  PL: "Europe/Warsaw",
  CZ: "Europe/Prague",
  HU: "Europe/Budapest",
  RO: "Europe/Bucharest",
  GR: "Europe/Athens",
  TR: "Europe/Istanbul",
  UA: "Europe/Kyiv",
  RU: "Europe/Moscow",
  JP: "Asia/Tokyo",
  KR: "Asia/Seoul",
  SG: "Asia/Singapore",
  HK: "Asia/Hong_Kong",
  TW: "Asia/Taipei",
  CN: "Asia/Shanghai",
  IN: "Asia/Kolkata",
  TH: "Asia/Bangkok",
  VN: "Asia/Ho_Chi_Minh",
  MY: "Asia/Kuala_Lumpur",
  ID: "Asia/Jakarta",
  PH: "Asia/Manila",
  AE: "Asia/Dubai",
  IL: "Asia/Jerusalem",
  SA: "Asia/Riyadh",
  AU: "Australia/Sydney",
  NZ: "Pacific/Auckland",
  BR: "America/Sao_Paulo",
  MX: "America/Mexico_City",
  AR: "America/Argentina/Buenos_Aires",
  CL: "America/Santiago",
  CO: "America/Bogota",
  ZA: "Africa/Johannesburg",
  NG: "Africa/Lagos",
  EG: "Africa/Cairo",
};

const US_REGION_TIMEZONES: Readonly<Record<string, string>> = {
  CA: "America/Los_Angeles",
  CALIFORNIA: "America/Los_Angeles",
  WA: "America/Los_Angeles",
  WASHINGTON: "America/Los_Angeles",
  OR: "America/Los_Angeles",
  OREGON: "America/Los_Angeles",
  NV: "America/Los_Angeles",
  NEVADA: "America/Los_Angeles",
  AZ: "America/Phoenix",
  ARIZONA: "America/Phoenix",
  CO: "America/Denver",
  COLORADO: "America/Denver",
  UT: "America/Denver",
  UTAH: "America/Denver",
  TX: "America/Chicago",
  TEXAS: "America/Chicago",
  IL: "America/Chicago",
  ILLINOIS: "America/Chicago",
  MN: "America/Chicago",
  MO: "America/Chicago",
  WI: "America/Chicago",
  NY: "America/New_York",
  "NEW YORK": "America/New_York",
  NJ: "America/New_York",
  FL: "America/New_York",
  FLORIDA: "America/New_York",
  VA: "America/New_York",
  VIRGINIA: "America/New_York",
  MA: "America/New_York",
  GA: "America/New_York",
  NC: "America/New_York",
  PA: "America/New_York",
  OH: "America/New_York",
  HI: "Pacific/Honolulu",
  AK: "America/Anchorage",
};

function normalizePlatform(raw: string): string {
  let value = raw.trim().toLowerCase();
  if (!value) return "";
  if (/^https?:\/\//.test(value)) {
    try {
      value = new URL(value).hostname.toLowerCase();
    } catch {
      value = value.replace(/^https?:\/\//, "").split(/[/?#]/)[0] ?? "";
    }
  } else {
    value = value.split(/[/?#]/)[0] ?? "";
  }
  value = value.replace(/^www\./, "").replace(/\.$/, "");
  return PLATFORM_ALIASES[value] ?? value;
}

/** Resolve a sensible IANA timezone from a proxy exit country (and optional region). */
export function suggestTimezoneForCountry(country?: string, region?: string): string | null {
  const code = (country ?? "").trim().toUpperCase();
  if (!code) return null;
  if (code === "US" && region) {
    const regionKey = region.trim().toUpperCase();
    if (US_REGION_TIMEZONES[regionKey]) return US_REGION_TIMEZONES[regionKey]!;
  }
  return COUNTRY_DEFAULT_TIMEZONES[code] ?? null;
}

function normalizeCountryCodeForLocale(country?: string): string | null {
  const code = (country ?? "").trim().toUpperCase();
  if (!code) return null;
  return code === "UK" ? "GB" : code;
}

function isFailedStatus(status: ProxyVaultStatus): boolean {
  return status === "failed" || status === "unavailable" || status === "unsupported";
}

function profileHasAssignedProxy(profile: ProxyVaultIntelProfileInput): boolean {
  if (profile.proxy === null || profile.proxy === undefined) return false;
  if (typeof profile.proxy === "string") return profile.proxy.trim().length > 0;
  return true;
}

/**
 * Pure fleet intelligence analyzer for Proxy Vault entries and workspace profiles.
 * Produces an isolation score (0..100) and actionable KPI counts.
 */
export function analyzeProxyVaultIntel(
  vaultEntries: readonly ProxyVaultIntelEntryInput[],
  profiles: readonly ProxyVaultIntelProfileInput[],
  options: { runningProfileIds?: ReadonlySet<string> } = {},
): ProxyVaultIntelSummary {
  const totalProxies = vaultEntries.length;
  let reachableCount = 0;
  let fastCount = 0;
  let unboundFreeCount = 0;
  let dedicated1to1Count = 0;
  let sharedRiskCount = 0;
  let highRiskCount = 0;
  let mediumRiskCount = 0;
  let failedCount = 0;

  const boundProfileIds = new Set<string>();

  for (const entry of vaultEntries) {
    const boundCount = entry.boundProfiles.length;
    for (const bp of entry.boundProfiles) {
      const pid = bp.profileId ?? bp.id;
      if (pid) boundProfileIds.add(pid);
    }

    if (entry.lastStatus === "working") {
      reachableCount++;
      if (
        entry.lastLatencyMs !== null &&
        Number.isFinite(entry.lastLatencyMs) &&
        entry.lastLatencyMs <= FAST_PROXY_LATENCY_MS
      ) {
        fastCount++;
      }
    }

    if (isFailedStatus(entry.lastStatus)) {
      failedCount++;
    }

    if (boundCount === 0 && (entry.lastStatus === "working" || entry.lastStatus === "unchecked")) {
      unboundFreeCount++;
    }

    if (boundCount === 1 && entry.riskLevel === "none") {
      dedicated1to1Count++;
    }

    if (entry.riskLevel === "high") {
      highRiskCount++;
      sharedRiskCount++;
    } else if (entry.riskLevel === "medium") {
      mediumRiskCount++;
      sharedRiskCount++;
    } else if (boundCount >= 2) {
      sharedRiskCount++;
    }
  }

  let unboundStoppedProfilesCount = 0;
  for (const profile of profiles) {
    const isRunning = profile.running === true || options.runningProfileIds?.has(profile.id) === true;
    if (isRunning) continue;
    if (profile.proxyError) continue;
    if (profileHasAssignedProxy(profile)) continue;
    if (boundProfileIds.has(profile.id)) continue;
    unboundStoppedProfilesCount++;
  }

  let isolationScore = 100;
  if (totalProxies > 0) {
    const highPenalty = Math.min(60, highRiskCount * 18 + Math.round((highRiskCount / totalProxies) * 30));
    const medPenalty = Math.min(25, mediumRiskCount * 8 + Math.round((mediumRiskCount / totalProxies) * 15));
    const failedPenalty = Math.min(20, Math.round((failedCount / totalProxies) * 20));
    const unboundPenalty = Math.min(15, unboundStoppedProfilesCount * 3);
    isolationScore = Math.max(0, Math.min(100, Math.round(100 - highPenalty - medPenalty - failedPenalty - unboundPenalty)));
  } else if (unboundStoppedProfilesCount > 0) {
    isolationScore = Math.max(0, 100 - Math.min(40, unboundStoppedProfilesCount * 10));
  }

  return {
    isolationScore,
    totalProxies,
    reachableCount,
    fastCount,
    unboundFreeCount,
    dedicated1to1Count,
    sharedRiskCount,
    failedCount,
    unboundStoppedProfilesCount,
  };
}

function matchesGroupFilter(actualGroup: string, filterGroup?: string): boolean {
  if (!filterGroup) return true;
  if (filterGroup === "__ungrouped__") return actualGroup === "";
  return actualGroup === filterGroup;
}

function redactedProxyLabel(item: Pick<ProxyVaultItemView, "name" | "host" | "port">): string {
  const trimmedName = item.name.trim();
  if (trimmedName) return trimmedName;
  const host = item.host.includes(":") && !item.host.startsWith("[") ? `[${item.host}]` : item.host;
  return `${host}:${item.port}`;
}

function syncFirefoxLocaleFields(profile: Profile, locale: string): void {
  if (profile.engine !== "firefox" || !profile.firefox) return;
  try {
    const tag = new Intl.Locale(locale);
    const config = { ...profile.firefox.config };
    config["navigator.language"] = locale;
    config["locale:language"] = tag.language;
    if (tag.region) config["locale:region"] = tag.region;
    else delete config["locale:region"];
    if (config["navigator.languages"] !== undefined) {
      config["navigator.languages"] = [...new Set([locale, tag.language])];
    }
    profile.firefox = { ...profile.firefox, config };
  } catch {
    // Keep existing Firefox config untouched if locale tag cannot be parsed.
  }
}

/**
 * Intelligent 1:1 zero-correlation auto-matcher.
 * Matches unbound healthy proxies (preferring `working` + lowest latency)
 * with stopped proxyless environments while strictly avoiding same-platform
 * exit IP or endpoint collisions.
 */
export function autoMatchProxyVault(
  store: ProfileStore,
  vault: ProxyVaultStore,
  input: AutoMatchProxyVaultInput = {},
): AutoMatchProxyVaultResult {
  const dryRun = input.dryRun === true;
  const includeUnchecked = input.includeUnchecked !== false;
  const alignGeo = input.alignGeo === true;
  const proxyGroupFilter = input.group?.trim() || undefined;
  const profileGroupFilter = input.profileGroup?.trim() || undefined;

  const allVaultItems = vault.list({}).items;
  const internalById = new Map<string, ProxyVaultInternalRecord>();
  for (const item of allVaultItems) {
    const internal = vault.getInternalRecord(item.id);
    if (internal) internalById.set(item.id, internal);
  }

  // Track existing bound endpoint hashes and (platform, exitIp) pairs to guarantee zero correlation.
  const usedEndpointHashes = new Set<string>();
  const usedPlatformExitIps = new Set<string>();
  const boundProfileIds = new Set<string>();

  for (const item of allVaultItems) {
    if (item.boundProfiles.length === 0) continue;
    const internal = internalById.get(item.id);
    if (internal) usedEndpointHashes.add(internal.endpointHash);
    const exitIp = item.lastExitIp ? canonicalIp(item.lastExitIp) : null;
    for (const bp of item.boundProfiles) {
      boundProfileIds.add(bp.id);
      const normPlatform = normalizePlatform(bp.platform);
      if (normPlatform && exitIp) {
        usedPlatformExitIps.add(`${normPlatform}|${exitIp}`);
      }
    }
  }

  // Build candidate unbound healthy proxy pool.
  interface CandidateProxy {
    item: ProxyVaultItemView;
    internal: ProxyVaultInternalRecord;
    canonicalExitIp: string | null;
  }

  const candidateProxies: CandidateProxy[] = [];
  for (const item of allVaultItems) {
    if (item.boundProfiles.length > 0) continue;
    if (!matchesGroupFilter(item.group, proxyGroupFilter)) continue;
    if (item.lastExitComparison === "same") continue;
    const eligibleStatus =
      item.lastStatus === "working" || (includeUnchecked && item.lastStatus === "unchecked");
    if (!eligibleStatus) continue;
    const internal = internalById.get(item.id);
    if (!internal) continue;
    candidateProxies.push({
      item,
      internal,
      canonicalExitIp: item.lastExitIp ? canonicalIp(item.lastExitIp) : null,
    });
  }

  // Sort: `working` before `unchecked`, then lowest numeric `lastLatencyMs` first, then deterministic tie-breakers.
  candidateProxies.sort((a, b) => {
    const aWorking = a.item.lastStatus === "working" ? 0 : 1;
    const bWorking = b.item.lastStatus === "working" ? 0 : 1;
    if (aWorking !== bWorking) return aWorking - bWorking;
    const aLat = a.item.lastLatencyMs !== null && Number.isFinite(a.item.lastLatencyMs)
      ? a.item.lastLatencyMs
      : Number.POSITIVE_INFINITY;
    const bLat = b.item.lastLatencyMs !== null && Number.isFinite(b.item.lastLatencyMs)
      ? b.item.lastLatencyMs
      : Number.POSITIVE_INFINITY;
    if (aLat !== bLat) return aLat - bLat;
    if (a.item.createdAt !== b.item.createdAt) return a.item.createdAt - b.item.createdAt;
    return a.item.id.localeCompare(b.item.id);
  });

  // Collect stopped, currently proxyless environments.
  const allProfiles = store.listProfiles();
  const candidateProfiles = allProfiles
    .filter((profile) => {
      if (store.getLaunch(profile.id)) return false;
      if (profile.proxy || profile.proxyError) return false;
      if (boundProfileIds.has(profile.id)) return false;
      if (!matchesGroupFilter(profile.group, profileGroupFilter)) return false;
      return true;
    })
    .sort((a, b) => a.id.localeCompare(b.id));

  const usedProxyIds = new Set<string>();
  const plannedMatches: Array<{ pair: AutoMatchPair; candidate: CandidateProxy; profile: Profile }> = [];

  for (const profile of candidateProfiles) {
    const normPlatform = normalizePlatform(profile.platform ?? "");
    const chosen = candidateProxies.find((candidate) => {
      if (usedProxyIds.has(candidate.item.id)) return false;
      if (usedEndpointHashes.has(candidate.internal.endpointHash)) return false;
      if (normPlatform && candidate.canonicalExitIp) {
        if (usedPlatformExitIps.has(`${normPlatform}|${candidate.canonicalExitIp}`)) {
          return false;
        }
      }
      return true;
    });

    if (!chosen) continue;

    usedProxyIds.add(chosen.item.id);
    usedEndpointHashes.add(chosen.internal.endpointHash);
    if (normPlatform && chosen.canonicalExitIp) {
      usedPlatformExitIps.add(`${normPlatform}|${chosen.canonicalExitIp}`);
    }

    const exitCountry = chosen.item.lastExitCountry || "";
    const suggestedTimezone = suggestTimezoneForCountry(exitCountry, chosen.item.lastExitRegion);

    plannedMatches.push({
      candidate: chosen,
      profile,
      pair: {
        proxyId: chosen.item.id,
        proxyLabel: redactedProxyLabel(chosen.item),
        exitCountry,
        latencyMs: chosen.item.lastLatencyMs,
        profileId: profile.id,
        profileName: profile.name || profile.id,
        platform: profile.platform ?? "",
        suggestedTimezone,
      },
    });
  }

  const pairs = plannedMatches.map((entry) => entry.pair);
  const unmatchedProfilesCount = candidateProfiles.length - pairs.length;
  const remainingFreeProxiesCount = candidateProxies.length - pairs.length;

  if (dryRun) {
    return {
      dryRun: true,
      pairs,
      unmatchedProfilesCount,
      remainingFreeProxiesCount,
    };
  }

  const appliedPairs: AutoMatchPair[] = [];
  const now = Date.now();

  if (plannedMatches.length > 0) {
    store.withTransaction(() => {
      const db = store.rawDatabase();
      const upsertBindingStmt = db.query(
        `INSERT INTO profile_proxy_bindings (profile_id, proxy_id, bound_at, synced_endpoint_hash)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(profile_id) DO UPDATE SET
           proxy_id = excluded.proxy_id,
           bound_at = excluded.bound_at,
           synced_endpoint_hash = excluded.synced_endpoint_hash`,
      );

      for (const { pair, candidate } of plannedMatches) {
        const currentProfile = store.getProfile(pair.profileId);
        if (!currentProfile) continue;
        if (store.getLaunch(pair.profileId)) continue;
        if (currentProfile.proxy || currentProfile.proxyError) continue;

        const nextProfile: Profile = {
          ...currentProfile,
          proxy: { ...candidate.internal.proxy },
          timezone: currentProfile.timezoneManual ? currentProfile.timezone : "",
        };
        delete nextProfile.proxyError;

        let geoAligned = false;
        if (alignGeo && pair.exitCountry) {
          if (!currentProfile.timezoneManual && pair.suggestedTimezone) {
            nextProfile.timezone = pair.suggestedTimezone;
            geoAligned = true;
          }
          const countryCode = normalizeCountryCodeForLocale(pair.exitCountry);
          const suggestedLocale = countryCode ? localeForCountry(countryCode) : null;
          if (suggestedLocale) {
            nextProfile.locale = suggestedLocale;
            syncFirefoxLocaleFields(nextProfile, suggestedLocale);
            geoAligned = true;
          }
        }

        syncFirefoxTimezone(nextProfile);
        store.upsertProfile(nextProfile);
        upsertBindingStmt.run(pair.profileId, pair.proxyId, now, candidate.internal.endpointHash);

        recordProfileEvent(store, {
          profileId: pair.profileId,
          eventType: "proxy.vault_bound",
          status: "ok",
          actor: "user",
          summary: geoAligned
            ? `Auto-matched 1:1 proxy ${pair.proxyLabel} (${pair.exitCountry}) and aligned timezone/locale.`
            : `Auto-matched 1:1 proxy ${pair.proxyLabel}.`,
          detail: {
            mode: "auto_match_1to1",
            proxyId: pair.proxyId,
            proxyLabel: pair.proxyLabel,
            exitCountry: pair.exitCountry,
            latencyMs: pair.latencyMs,
            alignGeo: geoAligned,
            timezone: nextProfile.timezone || null,
            locale: nextProfile.locale ?? null,
          },
          createdAt: now,
        });

        appliedPairs.push(pair);
      }
    });
  }

  return {
    dryRun: false,
    matchedCount: appliedPairs.length,
    pairs: appliedPairs,
    unmatchedProfilesCount: candidateProfiles.length - appliedPairs.length,
    remainingFreeProxiesCount: candidateProxies.length - appliedPairs.length,
  };
}

function compareKeeperPriority(a: ProxyVaultItemView, b: ProxyVaultItemView): number {
  const aWorking = a.lastStatus === "working" ? 0 : 1;
  const bWorking = b.lastStatus === "working" ? 0 : 1;
  if (aWorking !== bWorking) return aWorking - bWorking;

  const aLat = a.lastLatencyMs !== null && Number.isFinite(a.lastLatencyMs)
    ? a.lastLatencyMs
    : Number.POSITIVE_INFINITY;
  const bLat = b.lastLatencyMs !== null && Number.isFinite(b.lastLatencyMs)
    ? b.lastLatencyMs
    : Number.POSITIVE_INFINITY;
  if (aLat !== bLat) return aLat - bLat;

  if (a.lastCheckedAt !== b.lastCheckedAt) return b.lastCheckedAt - a.lastCheckedAt;
  if (a.hasRefreshUrl !== b.hasRefreshUrl) return a.hasRefreshUrl ? -1 : 1;
  const aHasName = a.name.trim() ? 0 : 1;
  const bHasName = b.name.trim() ? 0 : 1;
  if (aHasName !== bHasName) return aHasName - bHasName;
  if (a.createdAt !== b.createdAt) return a.createdAt - b.createdAt;
  return a.id.localeCompare(b.id);
}

/**
 * Safe deduplicator across canonical `(type, host, port, user)` keys.
 * Always keeps every bound entry and the highest-quality primary record;
 * only redundant unbound duplicates are marked removable.
 */
export function dedupeProxyVault(
  vault: ProxyVaultStore,
  input: DedupeProxyVaultInput = {},
): DedupeProxyVaultResult {
  const dryRun = input.dryRun === true;
  const allItems = vault.list({}).items;

  const groups = new Map<string, ProxyVaultItemView[]>();
  for (const item of allItems) {
    const internal = vault.getInternalRecord(item.id);
    if (!internal) continue;
    const key = JSON.stringify([
      internal.proxy.type,
      canonicalProxyHost(internal.proxy.host),
      Number(internal.proxy.port),
      internal.proxy.user,
    ]);
    const bucket = groups.get(key) ?? [];
    bucket.push(item);
    groups.set(key, bucket);
  }

  let duplicateGroups = 0;
  const removableIds: string[] = [];

  for (const bucket of groups.values()) {
    if (bucket.length < 2) continue;
    duplicateGroups++;
    const bound = bucket.filter((item) => item.boundProfiles.length > 0);
    const unbound = bucket.filter((item) => item.boundProfiles.length === 0);

    if (bound.length > 0) {
      // Bound entries are sacred; all unbound duplicates in this group can be safely removed.
      for (const extra of unbound) {
        removableIds.push(extra.id);
      }
    } else if (unbound.length > 1) {
      const sorted = [...unbound].sort(compareKeeperPriority);
      for (const extra of sorted.slice(1)) {
        removableIds.push(extra.id);
      }
    }
  }

  removableIds.sort();

  if (dryRun || removableIds.length === 0) {
    return {
      dryRun,
      duplicateGroups,
      removableIds,
      removedCount: 0,
    };
  }

  const deleted = vault.deleteMany(removableIds);
  return {
    dryRun: false,
    duplicateGroups,
    removableIds,
    removedCount: deleted.deleted,
  };
}

function escapeCsvCell(value: string): string {
  if (/[",\r\n]/.test(value)) {
    return `"${value.replace(/"/g, '""')}"`;
  }
  return value;
}

/**
 * Export selected/grouped/all vault entries in `"redacted"` (zero credentials),
 * `"uri"`, or `"csv"` format.
 */
export function exportProxyVault(
  vault: ProxyVaultStore,
  input: ExportProxyVaultInput,
): ExportProxyVaultResult {
  const format = input.format;
  if (format !== "redacted" && format !== "uri" && format !== "csv") {
    throw new ProxyVaultError("format must be redacted, uri, or csv.");
  }

  let idSet: Set<string> | null = null;
  if (input.ids !== undefined) {
    if (input.ids.some((id) => !isValidProxyVaultId(id))) {
      throw new ProxyVaultError("One or more proxy vault IDs are invalid.", 400, "invalid_id");
    }
    if (input.ids.length > 0) {
      idSet = new Set(input.ids);
    }
  }

  const groupFilter = input.group?.trim() || undefined;
  const allItems = vault.list({}).items;
  const selected = allItems.filter((item) => {
    if (idSet && !idSet.has(item.id)) return false;
    if (groupFilter && !matchesGroupFilter(item.group, groupFilter)) return false;
    return true;
  });

  if (format === "redacted") {
    const lines = selected.map((item) => formatVaultEndpoint(item.type, item.host, item.port));
    return {
      format,
      count: selected.length,
      filename: "proxy-vault-redacted.txt",
      content: lines.join("\n"),
    };
  }

  if (format === "uri") {
    const lines: string[] = [];
    for (const item of selected) {
      const record = vault.getInternalRecord(item.id);
      if (!record) continue;
      lines.push(proxyUrl(record.proxy));
    }
    return {
      format,
      count: lines.length,
      filename: "proxy-vault-uri.txt",
      content: lines.join("\n"),
    };
  }

  // format === "csv": matches structured importer headers for lossless round-trip
  const rows: string[] = ["name,group,type,host,port,user,pass,refreshUrl,notes"];
  let count = 0;
  for (const item of selected) {
    const edit = vault.getEditView(item.id);
    if (!edit) continue;
    count++;
    rows.push(
      [
        edit.name,
        edit.group,
        edit.type,
        edit.host,
        String(edit.port),
        edit.user,
        edit.pass,
        edit.refreshUrl,
        edit.notes,
      ]
        .map(escapeCsvCell)
        .join(","),
    );
  }

  return {
    format,
    count,
    filename: "proxy-vault-export.csv",
    content: rows.join("\n"),
  };
}
