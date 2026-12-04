import { useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import {
  exportProfileCookies,
  fetchCookieVaultSummary,
  openUrlBatch,
  pruneProfileCookies,
  type BatchOpenUrlResult,
  type CookieExportResult,
  type CookieVaultDomainStat,
  type CookieVaultSummary,
  type UiProfile,
} from "./api.ts";
import { copyText } from "./clipboard.ts";
import { useTranslation } from "./i18n.tsx";
import { AppIcon, ModalDialog } from "./ui-primitives.tsx";
import "./session-launcher-modals.css";

export const MAX_BATCH_LAUNCH_URLS = 10;

export interface PlatformQuickFillPreset {
  readonly id: string;
  readonly label: string;
  readonly url: string;
}

export const PLATFORM_QUICK_FILL_PRESETS: readonly PlatformQuickFillPreset[] = [
  { id: "x", label: "X", url: "https://x.com" },
  { id: "youtube", label: "YouTube", url: "https://www.youtube.com" },
  { id: "tiktok", label: "TikTok", url: "https://www.tiktok.com" },
  { id: "reddit", label: "Reddit", url: "https://www.reddit.com" },
  { id: "amazon", label: "Amazon", url: "https://www.amazon.com" },
  { id: "shopee", label: "Shopee", url: "https://shopee.com" },
  { id: "github", label: "GitHub", url: "https://github.com" },
];

export interface StaggerDelayPreset {
  readonly ms: number;
  readonly labelKey: string;
}

export const STAGGER_DELAY_PRESETS: readonly StaggerDelayPreset[] = [
  { ms: 0, labelKey: "Instant 0ms" },
  { ms: 500, labelKey: "500ms" },
  { ms: 1500, labelKey: "1.5s" },
  { ms: 3000, labelKey: "3s" },
];

export interface ParsedBatchLaunchUrls {
  urls: string[];
  invalidLines: string[];
  exceedsLimit: boolean;
}

/** Parse and strictly validate multi-line http/https launch URLs (max 10). */
export function parseBatchLaunchUrls(raw: string): ParsedBatchLaunchUrls {
  const urls: string[] = [];
  const invalidLines: string[] = [];
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    if (line.length > 4096 || /[\u0000-\u001f\u007f]/.test(line)) {
      invalidLines.push(trimmed);
      continue;
    }
    try {
      const parsed = new URL(trimmed);
      if ((parsed.protocol !== "http:" && parsed.protocol !== "https:") || !parsed.hostname) {
        invalidLines.push(trimmed);
        continue;
      }
      urls.push(parsed.toString());
    } catch {
      invalidLines.push(trimmed);
    }
  }
  return {
    urls,
    invalidLines,
    exceedsLimit: urls.length > MAX_BATCH_LAUNCH_URLS,
  };
}

/** Estimate total inter-profile stagger delay in milliseconds. */
export function estimateBatchLaunchDurationMs(profileCount: number, staggerMs: number): number {
  if (!Number.isFinite(profileCount) || profileCount <= 1) return 0;
  if (!Number.isFinite(staggerMs) || staggerMs <= 0) return 0;
  return Math.trunc(profileCount - 1) * Math.round(staggerMs);
}

export function formatStaggerDuration(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return "0ms";
  if (ms < 1000) return `${Math.round(ms)}ms`;
  const totalSeconds = ms / 1000;
  if (totalSeconds < 60) {
    return `${Number.isInteger(totalSeconds) ? totalSeconds : totalSeconds.toFixed(1)}s`;
  }
  const mins = Math.floor(totalSeconds / 60);
  const secs = Math.round(totalSeconds % 60);
  return secs > 0 ? `${mins}m ${secs}s` : `${mins}m`;
}

function formatNextExpiry(nextExpiry: number | null, expiredCount: number, count: number, t: (source: string) => string): string {
  if (nextExpiry !== null) {
    try {
      const d = new Date(nextExpiry * 1000);
      if (!Number.isNaN(d.getTime())) {
        return d.toISOString().slice(0, 10);
      }
    } catch {
      // Fallback below
    }
  }
  if (expiredCount > 0 && expiredCount === count) {
    return t("Expired");
  }
  return t("Session only");
}

function triggerTextDownload(filename: string, content: string, mime: string): void {
  const blob = new Blob([content], { type: mime });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  URL.revokeObjectURL(url);
}

// ============================================================================
// 1. Cookie Vault Modal
// ============================================================================

export interface CookieVaultModalProps {
  open: boolean;
  profile: UiProfile | null;
  onClose: () => void;
  onChanged: () => void | Promise<void>;
}

export function CookieVaultModal({
  open,
  profile,
  onClose,
  onChanged,
}: CookieVaultModalProps) {
  const { t } = useTranslation();
  const searchInputId = useId();
  const exportConfirmId = useId();
  const excludeExpiredId = useId();

  const [summary, setSummary] = useState<CookieVaultSummary | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const [search, setSearch] = useState("");
  const [selectedDomains, setSelectedDomains] = useState<Set<string>>(() => new Set());
  const [pruning, setPruning] = useState(false);

  const [exportFormat, setExportFormat] = useState<"json" | "netscape">("json");
  const [excludeExpired, setExcludeExpired] = useState(false);
  const [exportConfirmed, setExportConfirmed] = useState(false);
  const [exporting, setExporting] = useState(false);
  const [exportResult, setExportResult] = useState<CookieExportResult | null>(null);
  const [copied, setCopied] = useState(false);

  const fetchSeqRef = useRef(0);

  const loadSummary = useCallback(async (profileId: string, signal?: AbortSignal) => {
    const seq = ++fetchSeqRef.current;
    setLoading(true);
    setError(null);
    try {
      const next = await fetchCookieVaultSummary(profileId, signal);
      if (signal?.aborted || seq !== fetchSeqRef.current) return;
      setSummary(next);
      setSelectedDomains((prev) => {
        const available = new Set(next.domainStats.map((d) => d.domain));
        const kept = new Set<string>();
        for (const dom of prev) {
          if (available.has(dom)) kept.add(dom);
        }
        return kept;
      });
    } catch (err) {
      if (signal?.aborted || seq !== fetchSeqRef.current) return;
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      if (!signal?.aborted && seq === fetchSeqRef.current) {
        setLoading(false);
      }
    }
  }, []);

  useEffect(() => {
    if (!open || !profile) {
      setSummary(null);
      setError(null);
      setNotice(null);
      setSearch("");
      setSelectedDomains(new Set());
      setExportConfirmed(false);
      setExportResult(null);
      setCopied(false);
      setLoading(false);
      setPruning(false);
      setExporting(false);
      return;
    }

    setSearch("");
    setSelectedDomains(new Set());
    setExportConfirmed(false);
    setExportResult(null);
    setNotice(null);
    setCopied(false);

    const controller = new AbortController();
    void loadSummary(profile.id, controller.signal);
    return () => controller.abort();
  }, [open, profile?.id, loadSummary]);

  const isRunning = summary ? summary.running : Boolean(profile?.running);

  const filteredDomains = useMemo<CookieVaultDomainStat[]>(() => {
    const stats = summary?.domainStats ?? [];
    const needle = search.trim().toLowerCase();
    if (!needle) return stats;
    return stats.filter((item) => item.domain.toLowerCase().includes(needle));
  }, [summary, search]);

  const allVisibleSelected = useMemo(() => {
    if (filteredDomains.length === 0) return false;
    return filteredDomains.every((item) => selectedDomains.has(item.domain));
  }, [filteredDomains, selectedDomains]);

  const toggleDomain = (domain: string) => {
    setSelectedDomains((prev) => {
      const next = new Set(prev);
      if (next.has(domain)) next.delete(domain);
      else next.add(domain);
      return next;
    });
  };

  const toggleAllVisible = () => {
    setSelectedDomains((prev) => {
      const next = new Set(prev);
      if (allVisibleSelected) {
        for (const item of filteredDomains) next.delete(item.domain);
      } else {
        for (const item of filteredDomains) next.add(item.domain);
      }
      return next;
    });
  };

  const handlePruneExpired = async () => {
    if (!profile || isRunning || pruning) return;
    setPruning(true);
    setError(null);
    setNotice(null);
    try {
      const res = await pruneProfileCookies(profile.id, { mode: "expired" });
      setSummary(res.summary);
      setExportResult(null);
      setCopied(false);
      setSelectedDomains((prev) => {
        const available = new Set(res.summary.domainStats.map((d) => d.domain));
        return new Set([...prev].filter((dom) => available.has(dom)));
      });
      setNotice(t("Pruned {count} expired cookies.", { count: res.removedCount }));
      await onChanged();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setPruning(false);
    }
  };

  const handleRemoveDomains = async (domains: string[]) => {
    if (!profile || isRunning || pruning || domains.length === 0) return;
    setPruning(true);
    setError(null);
    setNotice(null);
    try {
      const res = await pruneProfileCookies(profile.id, { mode: "domains", domains });
      setSummary(res.summary);
      setExportResult(null);
      setCopied(false);
      const removedSet = new Set(domains);
      setSelectedDomains((prev) => new Set([...prev].filter((dom) => !removedSet.has(dom))));
      setNotice(
        t("Removed {count} cookies across {domains} domain(s).", {
          count: res.removedCount,
          domains: domains.length,
        }),
      );
      await onChanged();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setPruning(false);
    }
  };

  const handleGenerateExport = async () => {
    if (!profile || !exportConfirmed || exporting) return;
    setExporting(true);
    setError(null);
    setCopied(false);
    try {
      const res = await exportProfileCookies(profile.id, {
        format: exportFormat,
        excludeExpired,
      });
      setExportResult(res);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setExporting(false);
    }
  };

  const handleCopyExport = async () => {
    if (!exportResult) return;
    setError(null);
    try {
      await copyText(exportResult.content);
      setCopied(true);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  const handleDownloadExport = () => {
    if (!exportResult) return;
    const mime = exportResult.format === "json" ? "application/json;charset=utf-8" : "text/plain;charset=utf-8";
    triggerTextDownload(exportResult.filename, exportResult.content, mime);
  };

  const busy = loading || pruning || exporting;
  const displayName = profile?.name?.trim() || profile?.id || "";

  return (
    <ModalDialog
      open={open && profile !== null}
      onClose={onClose}
      busy={pruning || exporting}
      className="slm-dialog slm-dialog--vault"
      title={
        <span className="slm-title-row">
          <AppIcon name="cookie" />
          <span>{t("Cookie Vault")}</span>
          {displayName && <span className="slm-title-badge">{displayName}</span>}
          {profile && (
            <span className={`slm-status-pill${isRunning ? " is-running" : ""}`}>
              {isRunning ? t("Running") : t("Stopped")}
            </span>
          )}
        </span>
      }
      footer={
        <>
          <span className="slm-foot-summary">
            {t("Summary view hides cookie names and values by default.")}
          </span>
          <div className="slm-foot-actions">
            {profile && (
              <button
                type="button"
                className="btn ghost"
                disabled={busy}
                onClick={() => void loadSummary(profile.id)}
              >
                <AppIcon name="refresh" />
                <span>{t("Refresh")}</span>
              </button>
            )}
            <button type="button" className="btn primary" disabled={pruning || exporting} onClick={onClose}>
              {t("Done")}
            </button>
          </div>
        </>
      }
    >
      <div className="slm-stack">
        {/* 4-card KPI metric strip */}
        <div className="slm-kpi-grid" data-slm-kpi-grid>
          <div className="slm-kpi-card">
            <span className="slm-kpi-label">{t("Total cookies")}</span>
            <span className="slm-kpi-value" data-slm-kpi="total">
              {summary ? summary.totalCount : "—"}
            </span>
            {summary && summary.pendingCount > 0 && (
              <span className="slm-kpi-sub">
                {t("{count} queued for next start", { count: summary.pendingCount })}
              </span>
            )}
          </div>
          <div className="slm-kpi-card">
            <span className="slm-kpi-label">{t("Domains")}</span>
            <span className="slm-kpi-value" data-slm-kpi="domains">
              {summary ? summary.domainStats.length : "—"}
            </span>
          </div>
          <div className="slm-kpi-card">
            <span className="slm-kpi-label">{t("Persistent / Session")}</span>
            <span className="slm-kpi-value" data-slm-kpi="persistence">
              {summary ? `${summary.persistentCount} / ${summary.sessionCount}` : "—"}
            </span>
          </div>
          <div className={`slm-kpi-card${summary && summary.expiredCount > 0 ? " is-warn" : ""}`}>
            <span className="slm-kpi-label">{t("Expired")}</span>
            <span className="slm-kpi-value" data-slm-kpi="expired">
              {summary ? summary.expiredCount : "—"}
            </span>
          </div>
        </div>

        {isRunning && (
          <div className="slm-banner is-warn" role="status" data-slm-running-warning>
            <AppIcon name="warning" />
            <span>{t("Close this environment before pruning saved cookies.")}</span>
          </div>
        )}

        {error && (
          <div className="slm-banner is-danger" role="alert">
            <AppIcon name="alert" />
            <span>{error}</span>
          </div>
        )}

        {notice && (
          <div className="slm-banner is-success" role="status">
            <AppIcon name="check" />
            <span>{notice}</span>
          </div>
        )}

        {/* Domain filter & pruning controls */}
        <section className="slm-section">
          <div className="slm-section-head">
            <span className="slm-section-title">{t("Saved cookie domains")}</span>
            <div className="slm-action-row">
              <button
                type="button"
                className="btn ghost"
                data-slm-prune-expired
                disabled={isRunning || busy || !summary || summary.expiredCount === 0}
                onClick={() => void handlePruneExpired()}
              >
                {t("Prune expired")}
              </button>
              <button
                type="button"
                className="btn danger"
                data-slm-remove-selected
                disabled={isRunning || busy || selectedDomains.size === 0}
                onClick={() => void handleRemoveDomains([...selectedDomains])}
              >
                {selectedDomains.size > 0
                  ? t("Remove selected domains ({count})", { count: selectedDomains.size })
                  : t("Remove selected domains")}
              </button>
            </div>
          </div>

          <div className="slm-toolbar">
            <div className="slm-search-wrap">
              <span className="slm-search-icon" aria-hidden="true">
                <AppIcon name="search" />
              </span>
              <input
                id={searchInputId}
                type="text"
                className="slm-input slm-input--search"
                data-slm-domain-search
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                placeholder={t("Filter domains…")}
                aria-label={t("Filter domains")}
              />
              {search && (
                <button
                  type="button"
                  className="slm-search-clear"
                  aria-label={t("Clear domain filter")}
                  onClick={() => setSearch("")}
                >
                  <AppIcon name="close" />
                </button>
              )}
            </div>
          </div>

          <div className="slm-table-wrap">
            {loading && !summary ? (
              <div className="slm-empty">{t("Loading Cookie Vault…")}</div>
            ) : filteredDomains.length === 0 ? (
              <div className="slm-empty">
                {summary && summary.domainStats.length > 0
                  ? t("No domains match your filter.")
                  : t("No saved cookies stored for this environment.")}
              </div>
            ) : (
              <table className="slm-table">
                <thead>
                  <tr>
                    <th className="slm-col-check">
                      <input
                        type="checkbox"
                        checked={allVisibleSelected}
                        disabled={isRunning || busy}
                        aria-label={t("Select all visible domains")}
                        onChange={toggleAllVisible}
                      />
                    </th>
                    <th>{t("Domain")}</th>
                    <th>{t("Cookies")}</th>
                    <th>{t("Attributes")}</th>
                    <th>{t("Next expiry")}</th>
                    <th>{t("Actions")}</th>
                  </tr>
                </thead>
                <tbody>
                  {filteredDomains.map((row) => {
                    const checked = selectedDomains.has(row.domain);
                    return (
                      <tr
                        key={row.domain}
                        className={checked ? "is-selected" : undefined}
                        data-slm-domain-row={row.domain}
                      >
                        <td className="slm-col-check">
                          <input
                            type="checkbox"
                            checked={checked}
                            disabled={isRunning || busy}
                            aria-label={t("Select domain {domain}", { domain: row.domain })}
                            onChange={() => toggleDomain(row.domain)}
                          />
                        </td>
                        <td>
                          <div className="slm-domain-cell" title={row.domain}>
                            {row.domain}
                          </div>
                        </td>
                        <td className="slm-col-num">{row.count}</td>
                        <td>
                          <div className="slm-badge-row">
                            {row.secureCount > 0 && (
                              <span className="slm-badge is-secure">
                                {t("Secure")} {row.secureCount}
                              </span>
                            )}
                            {row.httpOnlyCount > 0 && (
                              <span className="slm-badge is-httponly">
                                {t("HttpOnly")} {row.httpOnlyCount}
                              </span>
                            )}
                            {row.expiredCount > 0 && (
                              <span className="slm-badge is-expired">
                                {t("Expired")} {row.expiredCount}
                              </span>
                            )}
                          </div>
                        </td>
                        <td className="slm-col-num">
                          {formatNextExpiry(row.nextExpiry, row.expiredCount, row.count, t)}
                        </td>
                        <td>
                          <button
                            type="button"
                            className="slm-icon-btn"
                            data-slm-delete-domain={row.domain}
                            disabled={isRunning || busy}
                            title={t("Remove cookies for {domain}", { domain: row.domain })}
                            aria-label={t("Remove cookies for {domain}", { domain: row.domain })}
                            onClick={() => void handleRemoveDomains([row.domain])}
                          >
                            <AppIcon name="trash" />
                          </button>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            )}
          </div>
        </section>

        {/* Export Panel */}
        <section className="slm-section" data-slm-export-panel>
          <div className="slm-section-head">
            <span className="slm-section-title">{t("Export saved cookies")}</span>
            <div className="slm-pill-group" role="group" aria-label={t("Export format")}>
              <button
                type="button"
                className={`slm-pill${exportFormat === "json" ? " is-active" : ""}`}
                data-slm-export-format="json"
                aria-pressed={exportFormat === "json"}
                onClick={() => {
                  setExportFormat("json");
                  setExportResult(null);
                  setCopied(false);
                }}
              >
                {t("JSON")}
              </button>
              <button
                type="button"
                className={`slm-pill${exportFormat === "netscape" ? " is-active" : ""}`}
                data-slm-export-format="netscape"
                aria-pressed={exportFormat === "netscape"}
                onClick={() => {
                  setExportFormat("netscape");
                  setExportResult(null);
                  setCopied(false);
                }}
              >
                {t("Netscape cookies.txt")}
              </button>
            </div>
          </div>

          <label className="slm-checkbox-row" htmlFor={excludeExpiredId}>
            <input
              id={excludeExpiredId}
              type="checkbox"
              checked={excludeExpired}
              onChange={(e) => {
                setExcludeExpired(e.target.checked);
                setExportResult(null);
                setCopied(false);
              }}
            />
            <span>{t("Exclude expired cookies")}</span>
          </label>

          <label className="slm-checkbox-row" htmlFor={exportConfirmId}>
            <input
              id={exportConfirmId}
              type="checkbox"
              data-slm-export-confirm
              checked={exportConfirmed}
              onChange={(e) => setExportConfirmed(e.target.checked)}
            />
            <span>{t("I understand exported cookies contain live session credentials.")}</span>
          </label>

          <div className="slm-action-row">
            <button
              type="button"
              className="btn primary"
              data-slm-generate-export
              disabled={!exportConfirmed || exporting || !summary || summary.totalCount === 0}
              onClick={() => void handleGenerateExport()}
            >
              <AppIcon name="export" />
              <span>{exporting ? t("Generating…") : t("Generate export")}</span>
            </button>
          </div>

          {exportResult && (
            <div className="slm-export-preview" data-slm-export-result>
              <div className="slm-export-head">
                <span className="slm-export-filename">
                  {t("{count} cookies ready", { count: exportResult.count })} · {exportResult.filename}
                </span>
                <div className="slm-action-row">
                  <button
                    type="button"
                    className="btn ghost"
                    data-slm-copy-export
                    onClick={() => void handleCopyExport()}
                  >
                    <AppIcon name={copied ? "check" : "copy"} />
                    <span>{copied ? t("Copied") : t("Copy")}</span>
                  </button>
                  <button
                    type="button"
                    className="btn primary"
                    data-slm-download-export
                    onClick={handleDownloadExport}
                  >
                    <AppIcon name="export" />
                    <span>{t("Download")}</span>
                  </button>
                </div>
              </div>
              <textarea
                readOnly
                className="slm-code-box"
                value={exportResult.content}
                aria-label={t("Exported cookie payload")}
              />
            </div>
          )}
        </section>
      </div>
    </ModalDialog>
  );
}

// ============================================================================
// 2. Batch Launch URL Modal
// ============================================================================

export interface BatchLaunchUrlModalProps {
  open: boolean;
  profiles: readonly UiProfile[];
  onClose: () => void;
  onCompleted: () => void | Promise<void>;
}

export function BatchLaunchUrlModal({
  open,
  profiles,
  onClose,
  onCompleted,
}: BatchLaunchUrlModalProps) {
  const { t } = useTranslation();
  const textareaId = useId();

  const [urlsText, setUrlsText] = useState("");
  const [staggerMs, setStaggerMs] = useState<number>(500);
  const [launching, setLaunching] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [result, setResult] = useState<BatchOpenUrlResult | null>(null);
  const abortRef = useRef<AbortController | null>(null);

  useEffect(() => {
    if (!open) {
      abortRef.current?.abort();
      abortRef.current = null;
      setLaunching(false);
      setError(null);
      setResult(null);
    }
  }, [open]);

  const parsed = useMemo(() => parseBatchLaunchUrls(urlsText), [urlsText]);

  const activePresetUrls = useMemo(() => {
    const normalized = new Set<string>();
    for (const u of parsed.urls) {
      normalized.add(u.replace(/\/+$/, ""));
    }
    return normalized;
  }, [parsed.urls]);

  const estimatedDelayMs = useMemo(
    () => estimateBatchLaunchDurationMs(profiles.length, staggerMs),
    [profiles.length, staggerMs],
  );

  const profileMap = useMemo(() => {
    const map = new Map<string, UiProfile>();
    for (const p of profiles) map.set(p.id, p);
    return map;
  }, [profiles]);

  const receiptById = useMemo(() => {
    const map = new Map<string, BatchOpenUrlResult["results"][number]>();
    if (result) {
      for (const item of result.results) map.set(item.id, item);
    }
    return map;
  }, [result]);

  const togglePreset = (preset: PlatformQuickFillPreset) => {
    const targetCanonical = preset.url.replace(/\/+$/, "");
    const existingLines = urlsText
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean);
    const hasPreset = existingLines.some((line) => line.replace(/\/+$/, "") === targetCanonical);
    if (hasPreset) {
      const next = existingLines.filter((line) => line.replace(/\/+$/, "") !== targetCanonical);
      setUrlsText(next.join("\n"));
    } else {
      if (existingLines.length >= MAX_BATCH_LAUNCH_URLS) return;
      setUrlsText([...existingLines, preset.url].join("\n"));
    }
    setError(null);
  };

  const canLaunch =
    !launching &&
    profiles.length > 0 &&
    parsed.urls.length > 0 &&
    parsed.invalidLines.length === 0 &&
    !parsed.exceedsLimit;

  const handleLaunch = async () => {
    if (!canLaunch) return;
    const controller = new AbortController();
    abortRef.current = controller;
    setLaunching(true);
    setError(null);
    setResult(null);
    try {
      const res = await openUrlBatch(
        {
          ids: profiles.map((p) => p.id),
          urls: parsed.urls,
          staggerMs,
        },
        controller.signal,
      );
      if (controller.signal.aborted) return;
      setResult(res);
      if (res.succeededCount > 0) {
        await onCompleted();
      }
    } catch (err) {
      if (controller.signal.aborted) return;
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      if (abortRef.current === controller) {
        abortRef.current = null;
      }
      setLaunching(false);
    }
  };

  const handleCancelLaunch = () => {
    abortRef.current?.abort();
    abortRef.current = null;
    setLaunching(false);
  };

  return (
    <ModalDialog
      open={open}
      onClose={onClose}
      busy={launching}
      className="slm-dialog slm-dialog--launcher"
      title={
        <span className="slm-title-row">
          <AppIcon name="globe" />
          <span>{t("Batch URL Launcher")}</span>
          <span className="slm-title-badge">
            {t("{count} environments", { count: profiles.length })}
          </span>
        </span>
      }
      footer={
        <>
          <span className="slm-foot-summary" data-slm-batch-eta-foot>
            {estimatedDelayMs > 0
              ? t("Staggered launch prevents burst correlation ({duration}).", {
                  duration: formatStaggerDuration(estimatedDelayMs),
                })
              : t("All selected environments launch immediately.")}
          </span>
          <div className="slm-foot-actions">
            {launching ? (
              <button type="button" className="btn danger" onClick={handleCancelLaunch}>
                {t("Cancel launch")}
              </button>
            ) : (
              <button type="button" className="btn ghost" onClick={onClose}>
                {t("Close")}
              </button>
            )}
            <button
              type="button"
              className="btn primary"
              data-slm-launch-submit
              disabled={!canLaunch}
              onClick={() => void handleLaunch()}
            >
              <AppIcon name="play" />
              <span>
                {launching
                  ? t("Launching…")
                  : t("Launch {urls} URL(s) in {profiles} env(s)", {
                      urls: parsed.urls.length,
                      profiles: profiles.length,
                    })}
              </span>
            </button>
          </div>
        </>
      }
    >
      <div className="slm-stack">
        {/* Platform quick-fill capsules */}
        <section className="slm-section">
          <div className="slm-section-head">
            <span className="slm-section-title">{t("Platform quick-fill")}</span>
            <span className="slm-muted">
              {t("{count} / 10 URLs", { count: parsed.urls.length })}
            </span>
          </div>

          <div className="slm-pill-group" role="group" aria-label={t("Platform quick-fill")}>
            {PLATFORM_QUICK_FILL_PRESETS.map((preset) => {
              const active = activePresetUrls.has(preset.url.replace(/\/+$/, ""));
              return (
                <button
                  key={preset.id}
                  type="button"
                  className={`slm-pill${active ? " is-active" : ""}`}
                  data-slm-platform-pill={preset.id}
                  aria-pressed={active}
                  disabled={launching || (!active && parsed.urls.length >= MAX_BATCH_LAUNCH_URLS)}
                  onClick={() => togglePreset(preset)}
                >
                  {preset.label}
                </button>
              );
            })}
          </div>

          <label className="slm-muted" htmlFor={textareaId}>
            {t("Target URLs (one https:// address per line, up to 10)")}
          </label>
          <textarea
            id={textareaId}
            className="slm-textarea"
            data-slm-urls-input
            value={urlsText}
            disabled={launching}
            onChange={(e) => {
              setUrlsText(e.target.value);
              setError(null);
            }}
            placeholder={"https://x.com\nhttps://www.youtube.com"}
          />

          {parsed.invalidLines.length > 0 && (
            <div className="slm-banner is-danger" role="alert" data-slm-url-validation-error>
              <AppIcon name="alert" />
              <span>
                {t("Only valid http:// or https:// URLs are allowed ({count} invalid line(s)).", {
                  count: parsed.invalidLines.length,
                })}
              </span>
            </div>
          )}

          {parsed.exceedsLimit && (
            <div className="slm-banner is-danger" role="alert" data-slm-url-limit-error>
              <AppIcon name="alert" />
              <span>{t("Maximum 10 URLs per batch launch.")}</span>
            </div>
          )}
        </section>

        {/* Stagger interval capsules + ETA badge */}
        <section className="slm-section">
          <div className="slm-section-head">
            <span className="slm-section-title">{t("Anti-risk stagger interval")}</span>
            <span className="slm-eta-badge" data-slm-eta-badge>
              <AppIcon name="activity" />
              <span>
                {estimatedDelayMs > 0
                  ? t("Est. total delay: {duration}", { duration: formatStaggerDuration(estimatedDelayMs) })
                  : t("Est. total delay: Instant")}
              </span>
            </span>
          </div>

          <div className="slm-pill-group" role="group" aria-label={t("Anti-risk stagger interval")}>
            {STAGGER_DELAY_PRESETS.map((preset) => {
              const active = staggerMs === preset.ms;
              return (
                <button
                  key={preset.ms}
                  type="button"
                  className={`slm-pill${active ? " is-active" : ""}`}
                  data-slm-stagger-pill={preset.ms}
                  aria-pressed={active}
                  disabled={launching}
                  onClick={() => setStaggerMs(preset.ms)}
                >
                  {t(preset.labelKey)}
                </button>
              );
            })}
          </div>
        </section>

        {error && (
          <div className="slm-banner is-danger" role="alert">
            <AppIcon name="alert" />
            <span>{error}</span>
          </div>
        )}

        {result && (
          <div
            className={`slm-banner ${result.failedCount > 0 ? "is-warn" : "is-success"}`}
            role="status"
            data-slm-batch-summary
          >
            <AppIcon name={result.failedCount > 0 ? "warning" : "check"} />
            <span>
              {t("Completed: {succeeded} succeeded, {failed} failed.", {
                succeeded: result.succeededCount,
                failed: result.failedCount,
              })}
            </span>
          </div>
        )}

        {/* Per-environment receipt list */}
        <section className="slm-section">
          <div className="slm-section-head">
            <span className="slm-section-title">{t("Environment launch receipts")}</span>
            <span className="slm-muted">
              {t("{count} selected", { count: profiles.length })}
            </span>
          </div>

          {profiles.length === 0 ? (
            <div className="slm-empty">{t("Select at least one environment to launch URLs.")}</div>
          ) : (
            <div className="slm-receipt-list" data-slm-receipt-list>
              {profiles.map((profile) => {
                const item = receiptById.get(profile.id);
                const resolved = profileMap.get(profile.id) ?? profile;
                const label = resolved.name.trim() || resolved.id;
                const stateClass = item ? (item.ok ? " is-ok" : " is-failed") : "";
                return (
                  <div
                    key={profile.id}
                    className={`slm-receipt-item${stateClass}`}
                    data-slm-receipt-row={profile.id}
                  >
                    <div className="slm-receipt-main">
                      <span className="slm-receipt-name">{label}</span>
                      <span className="slm-receipt-meta">
                        {resolved.engine === "firefox" ? "Firefox" : "Chromium"} ·{" "}
                        {resolved.running ? t("Running") : t("Stopped")}
                      </span>
                      {item && !item.ok && item.error && (
                        <span className="slm-receipt-error">{item.error}</span>
                      )}
                    </div>
                    <div className="slm-badge-row">
                      {!item ? (
                        <span className="slm-badge">
                          {launching ? t("Pending") : t("Ready")}
                        </span>
                      ) : item.ok ? (
                        <span className="slm-badge is-secure">
                          {item.started ? t("Started & opened") : t("Opened in new tab")}
                        </span>
                      ) : (
                        <span className="slm-badge is-danger">{t("Failed")}</span>
                      )}
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </section>
      </div>
    </ModalDialog>
  );
}
