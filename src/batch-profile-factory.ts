/**
 * Batch Matrix Profile Factory.
 *
 * Atomically mints 1..100 isolated browser profiles with:
 * - Workspace-wide zero-collision 32-bit CSPRNG seeds (active + trash + current batch)
 * - Physical device archetype diversity (mixed desktop, Windows matrix, macOS matrix, or single archetype)
 * - Automatic Proxy Vault allocation (`none`, `vault-1to1` exclusive, `vault-round-robin`)
 * - Anti-correlation risk analysis (`none`, `shared_proxy`, `same_platform_shared`, `unassigned`)
 * - Optional automatic timezone & locale geo-alignment from vault exit country
 * - Zero-write dry-run matrix preview with 6-color DNA spectrum and never-leaked proxy credentials
 */

import { buildNewProfile } from "./create.ts";
import { syncFirefoxTimezone } from "./firefox-config.ts";
import { collectWorkspaceSeeds } from "./fingerprint-fleet.ts";
import {
  deriveDnaColors,
  formatSeedHex,
  getPersonaArchetype,
  isPersonaArchetypeId,
  mintUniqueFingerprintSeed,
  PERSONA_ARCHETYPE_IDS,
  PERSONA_ARCHETYPES,
  pickArchetypeCores,
  suggestLocaleForTimezone,
  type PersonaArchetypeId,
  type PersonaArchetypeSpec,
  type PersonaPlatformOs,
} from "./fingerprint-persona.ts";
import { parseStrictTimezone } from "./parse.ts";
import { localeForCountry, normalizeProfileLocale } from "./profile-locale.ts";
import { normalizeProfileTags } from "./profile-tags.ts";
import { recordProfileEvent } from "./profile-timeline.ts";
import {
  isValidProxyVaultId,
  ProxyVaultStore,
  type ProxyVaultInternalRecord,
  type ProxyVaultItemView,
  type ProxyVaultStatus,
} from "./proxy-vault/proxy-vault-store.ts";
import type { ProfileStore } from "./store.ts";
import type { Profile, ProfileEngine } from "./types.ts";

export const MIN_BATCH_CREATE_COUNT = 1;
export const MAX_BATCH_CREATE_COUNT = 100;
export const MIN_BATCH_START_NUMBER = 1;
export const MAX_BATCH_START_NUMBER = 99999;
export const DEFAULT_BATCH_NAME_PATTERN = "Env-{index}";

export type BatchArchetypeMode =
  | "diverse-desktop"
  | "diverse-windows"
  | "diverse-mac"
  | PersonaArchetypeId;

export type BatchProxyBindMode = "none" | "vault-1to1" | "vault-round-robin";

export type BatchCreateRowRisk =
  | "none"
  | "shared_proxy"
  | "same_platform_shared"
  | "unassigned";

export interface BatchCreateProfilesInput {
  count: number;
  namePattern?: string;
  startNumber?: number;
  engine?: "chromium" | "firefox";
  chromiumRuntime?: "aliasmode" | "cloakbrowser";
  archetypeMode?: BatchArchetypeMode;
  group?: string;
  platform?: string;
  tags?: string[];
  timezone?: string;
  locale?: string;
  proxyBindMode?: BatchProxyBindMode;
  proxyVaultGroup?: string;
  proxyVaultIds?: string[];
  alignGeoFromVault?: boolean;
  dryRun?: boolean;
}

export interface BatchCreatePreviewRow {
  index: number;
  name: string;
  engine: "chromium" | "firefox";
  archetype: PersonaArchetypeId;
  platformOs: PersonaPlatformOs;
  screen: string;
  cores: number;
  seedHex: string;
  dnaColors: string[];
  timezone: string;
  locale: string;
  proxySummary: string | null;
  proxyExitCountry: string | null;
  risk: BatchCreateRowRisk;
}

export interface BatchCreateSummary {
  total: number;
  uniqueSeeds: number;
  assignedProxies: number;
  unassignedProxies: number;
  sharedRiskCount: number;
}

export interface BatchCreatePreviewResponse {
  ok: true;
  dryRun: true;
  summary: BatchCreateSummary;
  rows: BatchCreatePreviewRow[];
}

export interface BatchCreateCommitResponse {
  ok: true;
  dryRun: false;
  createdIds: string[];
  summary: BatchCreateSummary;
  rows: BatchCreatePreviewRow[];
}

export type BatchCreateProfilesResponse =
  | BatchCreatePreviewResponse
  | BatchCreateCommitResponse;

export interface BatchCreateProfilesOptions {
  /** Called after the commit transaction succeeds so routes can trigger side effects like font prefetch. */
  onCreated?: (profiles: Profile[]) => void;
}

const WINDOWS_ARCHETYPES: readonly PersonaArchetypeSpec[] = [
  PERSONA_ARCHETYPES["win-workstation-rtx"],
  PERSONA_ARCHETYPES["win-mainstream-office"],
  PERSONA_ARCHETYPES["win-gaming-amd"],
];

const MAC_ARCHETYPES: readonly PersonaArchetypeSpec[] = [
  PERSONA_ARCHETYPES["mac-apple-silicon"],
  PERSONA_ARCHETYPES["mac-retina-studio"],
];

const ALL_DESKTOP_ARCHETYPES: readonly PersonaArchetypeSpec[] = PERSONA_ARCHETYPE_IDS.map(
  (id) => PERSONA_ARCHETYPES[id],
);

/** Primary representative IANA timezone per ISO-3166 alpha-2 country code. */
const COUNTRY_PRIMARY_TIMEZONES: Readonly<Record<string, string>> = {
  AE: "Asia/Dubai",
  AR: "America/Argentina/Buenos_Aires",
  AT: "Europe/Vienna",
  AU: "Australia/Sydney",
  BE: "Europe/Brussels",
  BG: "Europe/Sofia",
  BR: "America/Sao_Paulo",
  CA: "America/Toronto",
  CH: "Europe/Zurich",
  CL: "America/Santiago",
  CN: "Asia/Shanghai",
  CO: "America/Bogota",
  CZ: "Europe/Prague",
  DE: "Europe/Berlin",
  DK: "Europe/Copenhagen",
  EE: "Europe/Tallinn",
  EG: "Africa/Cairo",
  ES: "Europe/Madrid",
  FI: "Europe/Helsinki",
  FR: "Europe/Paris",
  GB: "Europe/London",
  GR: "Europe/Athens",
  HK: "Asia/Hong_Kong",
  HR: "Europe/Zagreb",
  HU: "Europe/Budapest",
  ID: "Asia/Jakarta",
  IE: "Europe/Dublin",
  IL: "Asia/Jerusalem",
  IN: "Asia/Kolkata",
  IT: "Europe/Rome",
  JP: "Asia/Tokyo",
  KR: "Asia/Seoul",
  KZ: "Asia/Almaty",
  LT: "Europe/Vilnius",
  LU: "Europe/Luxembourg",
  LV: "Europe/Riga",
  MO: "Asia/Macau",
  MX: "America/Mexico_City",
  MY: "Asia/Kuala_Lumpur",
  NG: "Africa/Lagos",
  NL: "Europe/Amsterdam",
  NO: "Europe/Oslo",
  NZ: "Pacific/Auckland",
  PE: "America/Lima",
  PH: "Asia/Manila",
  PK: "Asia/Karachi",
  PL: "Europe/Warsaw",
  PT: "Europe/Lisbon",
  RO: "Europe/Bucharest",
  RS: "Europe/Belgrade",
  RU: "Europe/Moscow",
  SA: "Asia/Riyadh",
  SE: "Europe/Stockholm",
  SG: "Asia/Singapore",
  SI: "Europe/Ljubljana",
  SK: "Europe/Bratislava",
  TH: "Asia/Bangkok",
  TR: "Europe/Istanbul",
  TW: "Asia/Taipei",
  UA: "Europe/Kyiv",
  US: "America/New_York",
  VN: "Asia/Ho_Chi_Minh",
  ZA: "Africa/Johannesburg",
};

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

const USABLE_PROXY_STATUS_RANK: Readonly<Partial<Record<ProxyVaultStatus, number>>> = {
  working: 0,
  unchecked: 1,
  unstable: 2,
};

const CONTROL_CHARS_RE = /[\u0000-\u001f\u007f]/;

function normalizeCountryCode(raw: string | null | undefined): string | null {
  const code = (raw ?? "").trim().toUpperCase();
  if (!code) return null;
  if (code === "UK") return "GB";
  return /^[A-Z]{2}$/.test(code) ? code : null;
}

/** Resolve a representative IANA timezone for an ISO-3166 alpha-2 country code. */
export function timezoneForCountry(country?: string | null): string | null {
  const code = normalizeCountryCode(country);
  if (!code) return null;
  return COUNTRY_PRIMARY_TIMEZONES[code] ?? null;
}

function normalizePlatformIdentity(raw: string): string {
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

interface NormalizedBatchInput {
  count: number;
  namePattern: string;
  startNumber: number;
  engine: ProfileEngine;
  chromiumRuntime: "aliasmode" | "cloakbrowser" | undefined;
  archetypePool: readonly PersonaArchetypeSpec[];
  group: string;
  platform: string;
  normalizedPlatform: string;
  tags: string[];
  explicitTimezone?: string;
  explicitLocale?: string;
  proxyBindMode: BatchProxyBindMode;
  proxyVaultGroup: string;
  proxyVaultIds?: string[];
  alignGeoFromVault: boolean;
  dryRun: boolean;
}

function validateOptionalText(value: unknown, field: string, maxLength = 200): string {
  if (value === undefined || value === null) return "";
  if (typeof value !== "string") throw new Error(`${field} must be a string`);
  if (CONTROL_CHARS_RE.test(value)) throw new Error(`${field} contains control characters`);
  const trimmed = value.trim();
  if (trimmed.length > maxLength) throw new Error(`${field} exceeds ${maxLength} characters`);
  return trimmed;
}

function resolveArchetypePool(raw: unknown): readonly PersonaArchetypeSpec[] {
  if (raw === undefined || raw === null || raw === "" || raw === "diverse-desktop") {
    return ALL_DESKTOP_ARCHETYPES;
  }
  if (raw === "diverse-windows") return WINDOWS_ARCHETYPES;
  if (raw === "diverse-mac") return MAC_ARCHETYPES;
  if (isPersonaArchetypeId(raw)) return [getPersonaArchetype(raw)];
  throw new Error("unsupported archetypeMode");
}

function normalizeBatchInput(input: BatchCreateProfilesInput): NormalizedBatchInput {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    throw new Error("expected a JSON object");
  }

  const rawCount = input.count;
  if (
    typeof rawCount !== "number" ||
    !Number.isSafeInteger(rawCount) ||
    rawCount < MIN_BATCH_CREATE_COUNT ||
    rawCount > MAX_BATCH_CREATE_COUNT
  ) {
    throw new Error(`count must be an integer between ${MIN_BATCH_CREATE_COUNT} and ${MAX_BATCH_CREATE_COUNT}`);
  }

  let startNumber = 1;
  if (input.startNumber !== undefined && input.startNumber !== null) {
    if (
      typeof input.startNumber !== "number" ||
      !Number.isSafeInteger(input.startNumber) ||
      input.startNumber < MIN_BATCH_START_NUMBER ||
      input.startNumber > MAX_BATCH_START_NUMBER
    ) {
      throw new Error(
        `startNumber must be an integer between ${MIN_BATCH_START_NUMBER} and ${MAX_BATCH_START_NUMBER}`,
      );
    }
    startNumber = input.startNumber;
  }

  const rawPattern = validateOptionalText(input.namePattern, "namePattern", 200);
  const namePattern = rawPattern || DEFAULT_BATCH_NAME_PATTERN;

  const engine: ProfileEngine = input.engine === undefined ? "chromium" : input.engine;
  if (engine !== "chromium" && engine !== "firefox") {
    throw new Error("unsupported profile engine");
  }

  let chromiumRuntime: "aliasmode" | "cloakbrowser" | undefined;
  if (engine === "chromium") {
    const rawRuntime = input.chromiumRuntime ?? "aliasmode";
    if (rawRuntime !== "aliasmode" && rawRuntime !== "cloakbrowser") {
      throw new Error("unsupported Chromium runtime");
    }
    chromiumRuntime = rawRuntime;
  } else if (
    input.chromiumRuntime !== undefined &&
    input.chromiumRuntime !== "aliasmode" &&
    input.chromiumRuntime !== "cloakbrowser"
  ) {
    throw new Error("unsupported Chromium runtime");
  }

  const archetypePool = resolveArchetypePool(input.archetypeMode);
  const group = validateOptionalText(input.group, "group", 200);
  const platform = validateOptionalText(input.platform, "platform", 200);
  const tags = input.tags !== undefined ? normalizeProfileTags(input.tags) : [];

  const rawTimezone = validateOptionalText(input.timezone, "timezone", 120);
  const explicitTimezone = rawTimezone ? parseStrictTimezone(rawTimezone) : undefined;

  const rawLocale = validateOptionalText(input.locale, "locale", 64);
  const explicitLocale = rawLocale ? normalizeProfileLocale(rawLocale) : undefined;

  const proxyBindMode: BatchProxyBindMode = input.proxyBindMode ?? "none";
  if (
    proxyBindMode !== "none" &&
    proxyBindMode !== "vault-1to1" &&
    proxyBindMode !== "vault-round-robin"
  ) {
    throw new Error("proxyBindMode must be none, vault-1to1, or vault-round-robin");
  }

  const proxyVaultGroup = validateOptionalText(input.proxyVaultGroup, "proxyVaultGroup", 200);

  let proxyVaultIds: string[] | undefined;
  if (input.proxyVaultIds !== undefined) {
    if (!Array.isArray(input.proxyVaultIds)) {
      throw new Error("proxyVaultIds must be an array of proxy vault IDs");
    }
    const uniqueIds: string[] = [];
    const seen = new Set<string>();
    for (const rawId of input.proxyVaultIds) {
      if (!isValidProxyVaultId(rawId)) {
        throw new Error("One or more proxyVaultIds are invalid");
      }
      if (!seen.has(rawId)) {
        seen.add(rawId);
        uniqueIds.push(rawId);
      }
    }
    if (uniqueIds.length > 0) proxyVaultIds = uniqueIds;
  }

  const alignGeoFromVault = input.alignGeoFromVault !== false;
  const dryRun = input.dryRun === true;

  return {
    count: rawCount,
    namePattern,
    startNumber,
    engine,
    chromiumRuntime,
    archetypePool,
    group,
    platform,
    normalizedPlatform: normalizePlatformIdentity(platform),
    tags,
    explicitTimezone,
    explicitLocale,
    proxyBindMode,
    proxyVaultGroup,
    proxyVaultIds,
    alignGeoFromVault,
    dryRun,
  };
}

/** Expand a batch naming template for a single row. */
export function expandBatchProfileName(
  pattern: string,
  vars: {
    n: number;
    padWidth: number;
    platform: string;
    group: string;
    os: PersonaPlatformOs;
  },
): string {
  const indexStr = String(vars.n).padStart(vars.padWidth, "0");
  const expanded = pattern
    .replaceAll("{index}", indexStr)
    .replaceAll("{n}", String(vars.n))
    .replaceAll("{platform}", vars.platform)
    .replaceAll("{group}", vars.group)
    .replaceAll("{os}", vars.os)
    .trim();
  return expanded || `Env-${indexStr}`;
}

/** Redacted display summary for a vault proxy — never includes username or password. */
function formatRedactedProxySummary(item: ProxyVaultItemView): string {
  const endpoint = item.endpoint;
  const label = item.name.trim();
  if (!label || label === endpoint || label === `${item.host}:${item.port}`) {
    return endpoint;
  }
  return `${label} (${endpoint})`;
}

function selectVaultCandidates(
  vault: ProxyVaultStore,
  options: {
    proxyBindMode: BatchProxyBindMode;
    proxyVaultGroup: string;
    proxyVaultIds?: string[];
  },
): ProxyVaultItemView[] {
  if (options.proxyBindMode === "none") return [];

  const listed = vault.list(options.proxyVaultGroup ? { group: options.proxyVaultGroup } : {});
  let candidates = listed.items;

  if (options.proxyVaultIds && options.proxyVaultIds.length > 0) {
    const allowed = new Set(options.proxyVaultIds);
    candidates = candidates.filter((item) => allowed.has(item.id));
  }

  // Keep usable proxies only (working / unchecked / unstable).
  candidates = candidates.filter((item) => USABLE_PROXY_STATUS_RANK[item.lastStatus] !== undefined);

  // In exclusive 1:1 mode, never silently share an already-bound proxy.
  if (options.proxyBindMode === "vault-1to1") {
    candidates = candidates.filter((item) => item.boundCount === 0);
  }

  // Prioritize unbound proxies, fewer active bindings, healthy statuses (working > unchecked > unstable), then ID.
  return [...candidates].sort((a, b) => {
    const unboundDiff = (a.boundCount === 0 ? 0 : 1) - (b.boundCount === 0 ? 0 : 1);
    if (unboundDiff !== 0) return unboundDiff;
    if (a.boundCount !== b.boundCount) return a.boundCount - b.boundCount;
    const statusDiff =
      (USABLE_PROXY_STATUS_RANK[a.lastStatus] ?? 99) - (USABLE_PROXY_STATUS_RANK[b.lastStatus] ?? 99);
    if (statusDiff !== 0) return statusDiff;
    return a.id.localeCompare(b.id);
  });
}

interface PlannedProxySlot {
  vaultItem: ProxyVaultItemView | null;
  risk: BatchCreateRowRisk;
}

function planProxyAssignments(
  count: number,
  proxyBindMode: BatchProxyBindMode,
  normalizedPlatform: string,
  candidates: readonly ProxyVaultItemView[],
): PlannedProxySlot[] {
  if (proxyBindMode === "none") {
    return Array.from({ length: count }, () => ({ vaultItem: null, risk: "none" as const }));
  }

  const assignedItems: Array<ProxyVaultItemView | null> = [];
  if (proxyBindMode === "vault-1to1") {
    for (let i = 0; i < count; i++) {
      assignedItems.push(i < candidates.length ? candidates[i]! : null);
    }
  } else {
    // vault-round-robin
    for (let i = 0; i < count; i++) {
      assignedItems.push(candidates.length > 0 ? candidates[i % candidates.length]! : null);
    }
  }

  // Count total batch assignments per proxy ID to compute exact post-creation risk.
  const batchCountByProxyId = new Map<string, number>();
  for (const item of assignedItems) {
    if (!item) continue;
    batchCountByProxyId.set(item.id, (batchCountByProxyId.get(item.id) ?? 0) + 1);
  }

  return assignedItems.map((item): PlannedProxySlot => {
    if (!item) {
      return { vaultItem: null, risk: "unassigned" };
    }
    const batchCount = batchCountByProxyId.get(item.id) ?? 0;
    const totalBoundAfter = item.boundCount + batchCount;
    if (totalBoundAfter <= 1) {
      return { vaultItem: item, risk: "none" };
    }
    if (normalizedPlatform) {
      const existingSamePlatform = item.boundProfiles.some(
        (bound) => normalizePlatformIdentity(bound.platform) === normalizedPlatform,
      );
      if (existingSamePlatform || batchCount >= 2) {
        return { vaultItem: item, risk: "same_platform_shared" };
      }
    }
    return { vaultItem: item, risk: "shared_proxy" };
  });
}

function resolveRowCores(profile: Profile, archetype: PersonaArchetypeSpec): number {
  if (profile.hardware?.cores && Number.isInteger(profile.hardware.cores)) {
    return profile.hardware.cores;
  }
  const firefoxCores = profile.firefox?.config["navigator.hardwareConcurrency"];
  if (typeof firefoxCores === "number" && Number.isInteger(firefoxCores) && firefoxCores > 0) {
    return firefoxCores;
  }
  return pickArchetypeCores(archetype, profile.fingerprintSeed);
}

/**
 * Preview (`dryRun: true`) or atomically create (`dryRun: false`) a batch of
 * 1..100 anti-association browser profiles.
 */
export function createBatchProfiles(
  store: ProfileStore,
  input: BatchCreateProfilesInput,
  options: BatchCreateProfilesOptions = {},
): BatchCreateProfilesResponse {
  const normalized = normalizeBatchInput(input);
  const padWidth = Math.max(
    2,
    normalized.count >= 100 ? 3 : 2,
    String(normalized.startNumber + normalized.count - 1).length,
  );

  const buildAndOptionallyCommit = (): {
    response: BatchCreateProfilesResponse;
    createdProfiles: Profile[];
  } => {
    const vault = new ProxyVaultStore(store);
    const candidates = selectVaultCandidates(vault, {
      proxyBindMode: normalized.proxyBindMode,
      proxyVaultGroup: normalized.proxyVaultGroup,
      proxyVaultIds: normalized.proxyVaultIds,
    });
    const proxySlots = planProxyAssignments(
      normalized.count,
      normalized.proxyBindMode,
      normalized.normalizedPlatform,
      candidates,
    );

    // Only decrypt vault credentials during an actual commit, never during dry-run preview.
    const internalByProxyId = new Map<string, ProxyVaultInternalRecord>();
    if (!normalized.dryRun) {
      for (const slot of proxySlots) {
        if (!slot.vaultItem || internalByProxyId.has(slot.vaultItem.id)) continue;
        const internal = vault.getInternalRecord(slot.vaultItem.id);
        if (!internal) {
          throw new Error(`Proxy vault entry disappeared during batch creation: ${slot.vaultItem.id}`);
        }
        internalByProxyId.set(slot.vaultItem.id, internal);
      }
    }

    const takenSeeds = collectWorkspaceSeeds(store);
    const usedIds = new Set<string>();
    const rows: BatchCreatePreviewRow[] = [];
    const createdProfiles: Profile[] = [];
    const createdIds: string[] = [];
    const now = Date.now();

    const upsertBindingStmt = !normalized.dryRun
      ? store.rawDatabase().query(
          `INSERT INTO profile_proxy_bindings (profile_id, proxy_id, bound_at, synced_endpoint_hash)
           VALUES (?, ?, ?, ?)
           ON CONFLICT(profile_id) DO UPDATE SET
             proxy_id = excluded.proxy_id,
             bound_at = excluded.bound_at,
             synced_endpoint_hash = excluded.synced_endpoint_hash`,
        )
      : null;

    for (let i = 0; i < normalized.count; i++) {
      const rowIndex = normalized.startNumber + i;
      const archetype = normalized.archetypePool[i % normalized.archetypePool.length]!;
      const slot = proxySlots[i]!;
      const seed = mintUniqueFingerprintSeed((candidate) => takenSeeds.has(candidate));
      takenSeeds.add(seed);

      const name = expandBatchProfileName(normalized.namePattern, {
        n: rowIndex,
        padWidth,
        platform: normalized.platform,
        group: normalized.group,
        os: archetype.platformOs,
      });

      const internalProxy = slot.vaultItem ? internalByProxyId.get(slot.vaultItem.id) ?? null : null;
      const exitCountry = slot.vaultItem ? normalizeCountryCode(slot.vaultItem.lastExitCountry) : null;
      const countryTz = normalized.alignGeoFromVault && exitCountry ? timezoneForCountry(exitCountry) : null;
      const countryLocale = normalized.alignGeoFromVault && exitCountry ? localeForCountry(exitCountry) : null;

      const profile = buildNewProfile(
        {
          name,
          engine: normalized.engine,
          ...(normalized.chromiumRuntime ? { chromiumRuntime: normalized.chromiumRuntime } : {}),
          archetype: archetype.id,
          fingerprintSeed: seed,
          group: normalized.group,
          platform: normalized.platform,
          proxy: internalProxy ? { ...internalProxy.proxy } : null,
          ...(normalized.explicitTimezone ? { timezone: normalized.explicitTimezone } : {}),
          ...(normalized.explicitLocale ? { locale: normalized.explicitLocale } : {}),
        },
        (id) => usedIds.has(id) || !!store.getProfile(id) || store.isTrashed(id),
      );
      usedIds.add(profile.id);

      if (normalized.tags.length > 0) {
        profile.tags = [...normalized.tags];
      }

      if (!normalized.explicitTimezone && countryTz) {
        profile.timezone = countryTz;
        syncFirefoxTimezone(profile);
      }

      const resolvedLocale =
        normalized.explicitLocale ??
        (normalized.explicitTimezone
          ? suggestLocaleForTimezone(normalized.explicitTimezone)
          : countryLocale ?? suggestLocaleForTimezone(profile.timezone));
      profile.locale = resolvedLocale;

      store.applyGroupExtensionDefaults(profile, null, false);

      if (!normalized.dryRun) {
        store.upsertProfile(profile);
        if (slot.vaultItem && internalProxy && upsertBindingStmt) {
          upsertBindingStmt.run(profile.id, slot.vaultItem.id, now, internalProxy.endpointHash);
        }
        recordProfileEvent(store, {
          profileId: profile.id,
          eventType: "profile.created",
          status: "ok",
          actor: "user",
          summary: "Created environment via batch factory.",
          detail: {
            engine: profile.engine ?? "chromium",
            archetype: archetype.id,
            hasProxy: !!profile.proxy,
            ...(slot.vaultItem ? { proxyVaultId: slot.vaultItem.id } : {}),
            batchSize: normalized.count,
            batchIndex: rowIndex,
          },
        });
        createdProfiles.push(profile);
        createdIds.push(profile.id);
      }

      rows.push({
        index: rowIndex,
        name: profile.name,
        engine: profile.engine === "firefox" ? "firefox" : "chromium",
        archetype: archetype.id,
        platformOs: archetype.platformOs,
        screen: `${profile.screenWidth}x${profile.screenHeight}`,
        cores: resolveRowCores(profile, archetype),
        seedHex: formatSeedHex(profile.fingerprintSeed),
        dnaColors: deriveDnaColors(profile.fingerprintSeed),
        timezone: profile.timezone,
        locale: profile.locale ?? resolvedLocale,
        proxySummary: slot.vaultItem ? formatRedactedProxySummary(slot.vaultItem) : null,
        proxyExitCountry: exitCountry,
        risk: slot.risk,
      });
    }

    const assignedProxies = rows.filter((row) => row.proxySummary !== null).length;
    const unassignedProxies = rows.length - assignedProxies;
    const sharedRiskCount = rows.filter(
      (row) => row.risk === "shared_proxy" || row.risk === "same_platform_shared",
    ).length;
    const uniqueSeeds = new Set(rows.map((row) => row.seedHex)).size;

    const summary: BatchCreateSummary = {
      total: rows.length,
      uniqueSeeds,
      assignedProxies,
      unassignedProxies,
      sharedRiskCount,
    };

    const response: BatchCreateProfilesResponse = normalized.dryRun
      ? { ok: true, dryRun: true, summary, rows }
      : { ok: true, dryRun: false, createdIds, summary, rows };

    return { response, createdProfiles };
  };

  if (normalized.dryRun) {
    return buildAndOptionallyCommit().response;
  }

  const { response, createdProfiles } = store.withTransaction(buildAndOptionallyCommit, "immediate");
  options.onCreated?.(createdProfiles);
  return response;
}
