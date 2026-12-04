import { mergeCookies } from "./parse.ts";
import type { CookieRecord } from "./types.ts";

export interface CookieVaultDomainStat {
  domain: string;
  count: number;
  secureCount: number;
  httpOnlyCount: number;
  expiredCount: number;
  nextExpiry: number | null;
}

export interface CookieVaultSummary {
  profileId: string;
  running: boolean;
  totalCount: number;
  pendingCount: number;
  sessionCount: number;
  persistentCount: number;
  expiredCount: number;
  domainStats: CookieVaultDomainStat[];
}

export type CookieExportFormat = "json" | "netscape";

export interface CookieExportPayload {
  format: CookieExportFormat;
  count: number;
  filename: string;
  content: string;
}

export type CookiePruneMode = "expired" | "domains";

export interface CookiePrunePlan {
  keptSaved: CookieRecord[];
  keptPending: CookieRecord[];
  removedPending: CookieRecord[];
  removedCount: number;
  remainingCount: number;
}

export const BATCH_OPEN_URL_MAX_PROFILES = 50;
export const BATCH_OPEN_URL_MAX_URLS = 10;
export const BATCH_OPEN_URL_MAX_STAGGER_MS = 5000;
export const LAUNCH_URL_ERROR = "URL must be a valid http:// or https:// address";

/** Normalize cookie domain for domain-level grouping and pruning (strip leading dots, lowercase). */
export function normalizeCookieDomain(domain: string): string {
  const cleaned = String(domain ?? "").trim().replace(/^\.+/, "").toLowerCase();
  return cleaned || "(unknown)";
}

/** Normalize cookie expiry to Unix seconds; returns null for session cookies. */
export function normalizeCookieExpirySeconds(expires?: number): number | null {
  if (typeof expires !== "number" || !Number.isFinite(expires) || expires <= 0) {
    return null;
  }
  // Values past year 9999 in seconds are milliseconds.
  return expires > 253_402_300_799 ? Math.floor(expires / 1000) : Math.floor(expires);
}

/** Return true when a persistent cookie's expiry timestamp is at or before `nowSec`. */
export function isCookieExpired(cookie: CookieRecord, nowSec: number): boolean {
  const exp = normalizeCookieExpirySeconds(cookie.expires);
  return exp !== null && exp <= nowSec;
}

/**
 * Summarize a profile's saved + pending cookies into strictly redacted domain metadata.
 * NEVER includes cookie `name` or `value` fields.
 */
export function summarizeCookieVault(input: {
  profileId: string;
  running: boolean;
  savedCookies: readonly CookieRecord[];
  pendingCookies: readonly CookieRecord[];
  nowMs?: number;
}): CookieVaultSummary {
  const nowSec = Math.floor((input.nowMs ?? Date.now()) / 1000);
  const merged = mergeCookies([...input.savedCookies], [...input.pendingCookies]);

  let sessionCount = 0;
  let persistentCount = 0;
  let expiredCount = 0;

  const byDomain = new Map<string, CookieVaultDomainStat>();

  for (const cookie of merged) {
    const exp = normalizeCookieExpirySeconds(cookie.expires);
    const expired = exp !== null && exp <= nowSec;
    if (exp === null) {
      sessionCount++;
    } else {
      persistentCount++;
    }
    if (expired) {
      expiredCount++;
    }

    const domain = normalizeCookieDomain(cookie.domain);
    let stat = byDomain.get(domain);
    if (!stat) {
      stat = {
        domain,
        count: 0,
        secureCount: 0,
        httpOnlyCount: 0,
        expiredCount: 0,
        nextExpiry: null,
      };
      byDomain.set(domain, stat);
    }

    stat.count++;
    if (cookie.secure) stat.secureCount++;
    if (cookie.httpOnly) stat.httpOnlyCount++;
    if (expired) stat.expiredCount++;
    if (exp !== null && exp > nowSec) {
      stat.nextExpiry = stat.nextExpiry === null ? exp : Math.min(stat.nextExpiry, exp);
    }
  }

  const domainStats = [...byDomain.values()].sort(
    (a, b) => b.count - a.count || a.domain.localeCompare(b.domain),
  );

  return {
    profileId: input.profileId,
    running: input.running,
    totalCount: merged.length,
    pendingCount: input.pendingCookies.length,
    sessionCount,
    persistentCount,
    expiredCount,
    domainStats,
  };
}

function safeFilenameSlug(profileName: string | undefined, profileId: string): string {
  const raw = (profileName ?? "").trim().toLowerCase();
  const slug = raw
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 40);
  if (!slug || slug === profileId.toLowerCase()) {
    return profileId;
  }
  return `${slug}-${profileId}`;
}

/** Export merged saved + pending cookies as standardized JSON array or Netscape cookies.txt. */
export function buildCookieExport(input: {
  profileId: string;
  profileName?: string;
  savedCookies: readonly CookieRecord[];
  pendingCookies: readonly CookieRecord[];
  format: CookieExportFormat;
  excludeExpired?: boolean;
  nowMs?: number;
}): CookieExportPayload {
  const nowSec = Math.floor((input.nowMs ?? Date.now()) / 1000);
  let cookies = mergeCookies([...input.savedCookies], [...input.pendingCookies]);
  if (input.excludeExpired) {
    cookies = cookies.filter((cookie) => !isCookieExpired(cookie, nowSec));
  }

  const ext = input.format === "json" ? "json" : "txt";
  const filename = `cookies-${safeFilenameSlug(input.profileName, input.profileId)}.${ext}`;

  if (input.format === "json") {
    const normalized = cookies.map((cookie) => {
      const exp = normalizeCookieExpirySeconds(cookie.expires);
      return {
        name: cookie.name,
        value: cookie.value,
        domain: cookie.domain,
        path: cookie.path || "/",
        ...(exp !== null ? { expires: exp } : {}),
        httpOnly: Boolean(cookie.httpOnly),
        secure: Boolean(cookie.secure),
        ...(cookie.sameSite ? { sameSite: cookie.sameSite } : {}),
        ...(cookie.partitionKey ? { partitionKey: cookie.partitionKey } : {}),
        ...(cookie._crHasCrossSiteAncestor !== undefined
          ? { _crHasCrossSiteAncestor: cookie._crHasCrossSiteAncestor }
          : {}),
      };
    });
    return {
      format: "json",
      count: cookies.length,
      filename,
      content: JSON.stringify(normalized, null, 2),
    };
  }

  const lines = [
    "# Netscape HTTP Cookie File",
    "# Generated by Maobu Qianjing Cookie Vault",
    "# https://curl.se/docs/http-cookies.html",
  ];
  for (const cookie of cookies) {
    const exp = normalizeCookieExpirySeconds(cookie.expires);
    const domainRaw = String(cookie.domain ?? "").replace(/[\r\n\t]/g, "");
    const includeSubdomains = domainRaw.startsWith(".") ? "TRUE" : "FALSE";
    const hostField = `${cookie.httpOnly ? "#HttpOnly_" : ""}${domainRaw}`;
    const pathField = (cookie.path || "/").replace(/[\r\n\t]/g, "");
    const secureField = cookie.secure ? "TRUE" : "FALSE";
    const expiresField = exp !== null ? String(exp) : "0";
    const nameField = String(cookie.name ?? "").replace(/[\r\n\t]/g, "");
    const valueField = String(cookie.value ?? "").replace(/[\r\n]/g, "");
    lines.push(
      [hostField, includeSubdomains, pathField, secureField, expiresField, nameField, valueField].join("\t"),
    );
  }

  return {
    format: "netscape",
    count: cookies.length,
    filename,
    content: `${lines.join("\n")}\n`,
  };
}

/** Plan pruning of saved and pending cookies by expiry or normalized domain list. */
export function planCookiePrune(input: {
  savedCookies: readonly CookieRecord[];
  pendingCookies: readonly CookieRecord[];
  mode: CookiePruneMode;
  domains?: readonly string[];
  nowMs?: number;
}): CookiePrunePlan {
  const nowSec = Math.floor((input.nowMs ?? Date.now()) / 1000);
  const beforeCount = mergeCookies([...input.savedCookies], [...input.pendingCookies]).length;

  let shouldRemove: (cookie: CookieRecord) => boolean;
  if (input.mode === "expired") {
    shouldRemove = (cookie) => isCookieExpired(cookie, nowSec);
  } else {
    const domainSet = new Set(
      (input.domains ?? [])
        .map((d) => String(d ?? "").trim())
        .filter(Boolean)
        .map((d) => normalizeCookieDomain(d)),
    );
    shouldRemove = (cookie) => domainSet.has(normalizeCookieDomain(cookie.domain));
  }

  const keptSaved: CookieRecord[] = [];
  for (const cookie of input.savedCookies) {
    if (!shouldRemove(cookie)) keptSaved.push(cookie);
  }

  const keptPending: CookieRecord[] = [];
  const removedPending: CookieRecord[] = [];
  for (const cookie of input.pendingCookies) {
    if (shouldRemove(cookie)) removedPending.push(cookie);
    else keptPending.push(cookie);
  }

  const remainingCount = mergeCookies(keptSaved, keptPending).length;
  const removedCount = Math.max(0, beforeCount - remainingCount);

  return {
    keptSaved,
    keptPending,
    removedPending,
    removedCount,
    remainingCount,
  };
}

/** Strict URL validation shared by single `/open-url` and `/open-url-batch`. */
export function validateLaunchUrl(
  rawInput: unknown,
): { ok: true; url: URL; canonical: string } | { ok: false; error: string } {
  const str = typeof rawInput === "string" ? rawInput : "";
  const trimmed = str.trim();
  try {
    if (!trimmed || str.length > 4096 || /[\u0000-\u001f\u007f]/.test(str)) {
      return { ok: false, error: LAUNCH_URL_ERROR };
    }
    const parsed = new URL(trimmed);
    if ((parsed.protocol !== "http:" && parsed.protocol !== "https:") || !parsed.hostname) {
      return { ok: false, error: LAUNCH_URL_ERROR };
    }
    return { ok: true, url: parsed, canonical: parsed.toString() };
  } catch {
    return { ok: false, error: LAUNCH_URL_ERROR };
  }
}

/** Clamp batch launch stagger delay to 0..5000ms. */
export function clampStaggerMs(raw: unknown): number {
  if (raw === undefined || raw === null) return 0;
  if (typeof raw !== "number" || !Number.isFinite(raw)) {
    throw new Error("staggerMs must be a finite number between 0 and 5000");
  }
  return Math.max(0, Math.min(BATCH_OPEN_URL_MAX_STAGGER_MS, Math.round(raw)));
}
