import { useEffect, useId, useRef, useState } from "react";
import type { RuntimeCacheState, RuntimeInventoryId, RuntimeInventorySource } from "../src/runtime-inventory.ts";
import type { RuntimeDownload } from "../src/runtime-download.ts";
import { useTranslation } from "./i18n.tsx";
import { areRuntimeDownloadsPaused, runtimeDownloadPercent } from "./runtime-download-progress.tsx";
import {
  controlRuntimeDownload,
  fetchBrowserRuntimeInventory,
  inspectBrowserRuntimeCache,
  installBrowserRuntime,
  removeBrowserRuntimeCache,
  verifyBrowserRuntimeCache,
  type BrowserRuntimeInventory,
} from "./settings-api.ts";
import { AppIcon } from "./ui-primitives.tsx";
import "./browser-runtime-settings.css";

const runtimeLabels: Record<RuntimeInventoryId, string> = {
  "aliasmode-chromium": "AliasMode Chromium",
  cloakbrowser: "CloakBrowser",
  "aliasmode-firefox": "AliasMode Firefox",
};
const runtimeFamilies: Record<RuntimeInventoryId, RuntimeDownload["runtime"]> = {
  "aliasmode-chromium": "aliasmode",
  cloakbrowser: "cloakbrowser",
  "aliasmode-firefox": "firefox",
};
const runtimeSummaries: Record<RuntimeInventoryId, string> = {
  "aliasmode-chromium": "Primary Chrome engine for daily e-commerce, social, and ad workflows. Lightweight with consistent native fingerprints.",
  "aliasmode-firefox": "Gecko engine with real hardware profiles and a distinct TLS/HTTP2 stack. Ideal for strict anti-bot sites and account diversity.",
  cloakbrowser: "Legacy Chromium 146 fallback for older profiles only. Prefer Chromium 155 or Firefox for new separate identities.",
};
const runtimeIds: readonly RuntimeInventoryId[] = ["aliasmode-chromium", "aliasmode-firefox", "cloakbrowser"];
const sourceLabels: Record<RuntimeInventorySource, string> = {
  managed: "Managed cache",
  configured: "Configured executable",
  bundled: "Bundled executable",
  unconfigured: "Runtime not configured",
};
const cacheLabels: Record<Exclude<RuntimeCacheState, "not-applicable">, string> = {
  "not-checked": "Cache not checked",
  missing: "Not cached",
  "present-unverified": "Files found · unverified",
  verified: "SHA-256 verified",
  corrupted: "Integrity mismatch",
  incomplete: "Cache incomplete",
  unreadable: "Cache unavailable",
};
const cacheBadgeClasses: Partial<Record<Exclude<RuntimeCacheState, "not-applicable">, string>> = {
  verified: "runtime-cache-verified",
  corrupted: "runtime-cache-corrupted",
};
const platformLabels: Partial<Record<NodeJS.Platform, string>> = { win32: "Windows", darwin: "macOS", linux: "Linux" };
const sizeUnits = ["byte", "kilobyte", "megabyte", "gigabyte", "terabyte"] as const;

function formatSize(bytes: number, language: string): string {
  const unit = Math.min(sizeUnits.length - 1, Math.floor(Math.log10(Math.max(1, bytes)) / 3));
  return new Intl.NumberFormat(language, { style: "unit", unit: sizeUnits[unit], maximumFractionDigits: unit ? 1 : 0 })
    .format(bytes / 1000 ** unit);
}

function BrowserRuntimeTransfer({ download, index, multiple, familyTitle, statusTitle }: {
  download: RuntimeDownload;
  index: number;
  multiple: boolean;
  familyTitle: string;
  statusTitle: string;
}) {
  const { t, language } = useTranslation();
  const transferTitle = useId();
  const received = Number.isSafeInteger(download.receivedBytes) && download.receivedBytes >= 0
    ? formatSize(download.receivedBytes, language) : null;
  const percent = download.receivedBytes <= download.totalBytes ? runtimeDownloadPercent([download]) : null;
  const amount = received === null ? t("Downloaded size unavailable")
    : percent === null ? t("Downloaded {received} · Total size unknown", { received })
    : t("{received} of {total}", { received, total: formatSize(download.totalBytes, language) });
  const progressLabel = percent === null ? null : new Intl.NumberFormat(language, { style: "percent" }).format(percent / 100);

  return (
    <li className="browser-runtime-transfer">
      <div className="browser-runtime-transfer-label">
        {multiple && <span id={transferTitle}>{t("Transfer {number}", { number: index + 1 })}</span>}
        <span>{amount}</span>
        {progressLabel && <strong aria-hidden="true">{progressLabel}</strong>}
      </div>
      <progress
        max={100}
        value={percent ?? undefined}
        aria-labelledby={multiple ? `${familyTitle} ${statusTitle} ${transferTitle}` : `${familyTitle} ${statusTitle}`}
        aria-valuetext={progressLabel ? `${progressLabel} · ${amount}` : amount}
      />
    </li>
  );
}

const REMOVABLE_ERRORS = new Set([
  "Invalid browser runtime identifier",
  "Only managed cached runtimes can be removed.",
  "Browser cache path is unavailable for removal.",
  "Wait for the browser download to finish before removing this cache.",
  "Close running browsers using this runtime before removing its cache.",
  "Could not remove the runtime cache while its files are in use. Close running browsers and try again.",
]);

const INSTALL_ERRORS = new Set([
  "Invalid browser runtime identifier",
  "No pinned build is available for this host.",
  "Only managed browser runtimes can be downloaded here.",
  "Browser cache path is unavailable for download.",
  "A download for this browser runtime is already in progress.",
]);

function BrowserRuntimeCard({
  id,
  inventory,
  downloads,
  confirming,
  removing,
  verifying,
  installing,
  controllingTransfer,
  controlsDisabled,
  onRequestRemove,
  onCancelRemove,
  onConfirmRemove,
  onVerify,
  onInstall,
  onControlDownload,
}: {
  id: RuntimeInventoryId;
  inventory: BrowserRuntimeInventory | null;
  downloads: readonly RuntimeDownload[];
  confirming: boolean;
  removing: boolean;
  verifying: boolean;
  installing: boolean;
  controllingTransfer: boolean;
  controlsDisabled: boolean;
  onRequestRemove: (id: RuntimeInventoryId) => void;
  onCancelRemove: () => void;
  onConfirmRemove: (id: RuntimeInventoryId) => void;
  onVerify: (id: RuntimeInventoryId) => void;
  onInstall: (id: RuntimeInventoryId) => void;
  onControlDownload: (action: "pause" | "resume" | "cancel", family: RuntimeDownload["runtime"]) => void;
}) {
  const { t, language } = useTranslation();
  const title = useId();
  const statusTitle = useId();
  const family = runtimeFamilies[id];
  const runtime = inventory?.runtimes.find(row => row.id === id);
  const transfers = downloads.filter(download => download?.runtime === family);
  if (!runtime && !transfers.length) return null;
  const removable = runtime?.source === "managed"
    && (runtime.cache === "present-unverified" || runtime.cache === "verified" || runtime.cache === "corrupted" || runtime.cache === "incomplete");
  const verifiable = runtime?.source === "managed" && runtime.hostSupported && runtime.cache === "present-unverified" && transfers.length === 0;
  const downloadable = runtime?.source === "managed" && runtime.hostSupported
    && (runtime.cache === "missing" || runtime.cache === "incomplete" || runtime.cache === "corrupted")
    && transfers.length === 0;
  const hasActions = removable || verifiable || downloadable;
  const allPaused = areRuntimeDownloadsPaused(transfers);

  return (
    <li className="browser-runtime-card" data-browser-runtime={id}>
      <div className="browser-runtime-card-meta">
        <div>
          <h4 id={title}>{t(runtimeLabels[id])}</h4>
          {runtime && <p>{t("Pinned version")} <code>{runtime.pinnedVersion}</code></p>}
          <p className="browser-runtime-summary">{t(runtimeSummaries[id])}</p>
        </div>
        {runtime && <div className="browser-runtime-badges">
          {id === inventory?.defaultRuntime && <span className="feature-badge">{t("Default when engine is unspecified")}</span>}
          {id === inventory?.chromiumDefault && id !== inventory.defaultRuntime && <span className="feature-badge">{t("Chromium default")}</span>}
          {id === "cloakbrowser" && id !== inventory?.chromiumDefault && <span className="feature-badge browser-runtime-legacy">{t("Legacy compatibility")}</span>}
          <span className="feature-badge">{t(sourceLabels[runtime.source])}</span>
          {runtime.cache !== "not-applicable" && (
            <span className={`feature-badge${cacheBadgeClasses[runtime.cache] ? ` ${cacheBadgeClasses[runtime.cache]}` : ""}`}>
              {t(cacheLabels[runtime.cache])}
            </span>
          )}
          {typeof runtime.sizeBytes === "number" && (
            <span className="feature-badge browser-runtime-size">{formatSize(runtime.sizeBytes, language)}</span>
          )}
          {(runtime.source === "configured" || runtime.source === "bundled") && <span className="feature-badge">{t("Executable version not measured")}</span>}
          {!runtime.hostSupported && <span className="feature-badge runtime-host-warning">{t("No pinned build for this host")}</span>}
        </div>}
      </div>
      {hasActions && (
        <div className="browser-runtime-card-actions">
          {confirming ? (
            <div className="browser-runtime-confirm" role="group" aria-label={t("Remove cache")}>
              <span>{t("Remove cached files? It will download again on next launch.")}</span>
              <div className="browser-runtime-confirm-buttons">
                <button type="button" className="btn xs" disabled={removing} onClick={onCancelRemove}>
                  {t("Cancel")}
                </button>
                <button
                  type="button"
                  className="btn xs danger"
                  disabled={removing}
                  aria-busy={removing}
                  onClick={() => onConfirmRemove(id)}
                >
                  {t(removing ? "Removing…" : "Confirm remove")}
                </button>
              </div>
            </div>
          ) : (
            <div className="browser-runtime-action-buttons">
              {downloadable && (
                <button
                  type="button"
                  className="btn xs primary browser-runtime-download-btn"
                  disabled={controlsDisabled}
                  aria-busy={installing}
                  onClick={() => onInstall(id)}
                >
                  {t(installing ? "Starting download…" : "Download runtime")}
                </button>
              )}
              {verifiable && (
                <button
                  type="button"
                  className="btn xs browser-runtime-verify-btn"
                  disabled={controlsDisabled}
                  aria-busy={verifying}
                  onClick={() => onVerify(id)}
                >
                  {t(verifying ? "Verifying…" : "Verify SHA-256")}
                </button>
              )}
              {removable && (
                <button
                  type="button"
                  className="btn xs ghost browser-runtime-remove-btn"
                  disabled={controlsDisabled || transfers.length > 0}
                  onClick={() => onRequestRemove(id)}
                >
                  {t("Remove cache")}
                </button>
              )}
            </div>
          )}
        </div>
      )}
      {transfers.length > 0 && <div className="browser-runtime-downloads">
        <div className="browser-runtime-downloads-head">
          <p id={statusTitle}>{t(allPaused ? "Download paused" : "Downloading browser…")}</p>
          <div className="browser-runtime-transfer-controls">
            {allPaused ? (
              <button
                type="button"
                className="btn xs"
                disabled={controllingTransfer}
                aria-busy={controllingTransfer}
                onClick={() => onControlDownload("resume", family)}
              >
                <AppIcon name="play" className="sm" />
                <span>{t("Resume")}</span>
              </button>
            ) : (
              <button
                type="button"
                className="btn xs"
                disabled={controllingTransfer}
                aria-busy={controllingTransfer}
                onClick={() => onControlDownload("pause", family)}
              >
                <AppIcon name="pause" className="sm" />
                <span>{t("Pause")}</span>
              </button>
            )}
            <button
              type="button"
              className="btn xs ghost browser-runtime-remove-btn"
              disabled={controllingTransfer}
              aria-busy={controllingTransfer}
              onClick={() => onControlDownload("cancel", family)}
            >
              <AppIcon name="close" className="sm" />
              <span>{t("Cancel")}</span>
            </button>
          </div>
        </div>
        <ul>
          {transfers.map((download, index) => (
            <BrowserRuntimeTransfer
              key={index}
              download={download}
              index={index}
              multiple={transfers.length > 1}
              familyTitle={title}
              statusTitle={statusTitle}
            />
          ))}
        </ul>
      </div>}
    </li>
  );
}

export function BrowserRuntimeSettings({ downloads = [], downloadStatusUnavailable = false }: {
  downloads?: readonly RuntimeDownload[];
  downloadStatusUnavailable?: boolean;
} = {}) {
  const { t } = useTranslation();
  const heading = useId();
  const active = useRef<AbortController | null>(null);
  const [inventory, setInventory] = useState<BrowserRuntimeInventory | null>(null);
  const [busy, setBusy] = useState<"catalog" | "cache" | "verify" | null>("catalog");
  const [confirmRemoveId, setConfirmRemoveId] = useState<RuntimeInventoryId | null>(null);
  const [removingId, setRemovingId] = useState<RuntimeInventoryId | null>(null);
  const [verifyingId, setVerifyingId] = useState<RuntimeInventoryId | null>(null);
  const [installingId, setInstallingId] = useState<RuntimeInventoryId | null>(null);
  const [controllingFamily, setControllingFamily] = useState<RuntimeDownload["runtime"] | null>(null);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const activeDownloads = downloadStatusUnavailable ? [] : downloads;

  async function load(kind: "catalog" | "cache") {
    if (active.current) return;
    const controller = new AbortController();
    active.current = controller;
    setBusy(kind);
    setConfirmRemoveId(null);
    setError("");
    setNotice("");
    try {
      const request = kind === "catalog" ? fetchBrowserRuntimeInventory : inspectBrowserRuntimeCache;
      const result = await request(controller.signal);
      if (active.current === controller) setInventory(result);
    } catch {
      if (active.current === controller) setError(kind === "catalog" ? "Could not load browser runtimes. Try again." : "Could not refresh the browser cache. Try again.");
    } finally {
      if (active.current === controller) {
        active.current = null;
        setBusy(null);
      }
    }
  }

  async function handleVerify(targetId?: RuntimeInventoryId) {
    if (active.current) return;
    const controller = new AbortController();
    active.current = controller;
    if (targetId) setVerifyingId(targetId);
    else setBusy("verify");
    setConfirmRemoveId(null);
    setError("");
    setNotice("");
    try {
      const result = await verifyBrowserRuntimeCache(targetId, controller.signal);
      if (active.current === controller) {
        setInventory(prev => {
          if (!targetId || !prev) return result;
          return {
            ...result,
            runtimes: result.runtimes.map(nextRow => {
              if (nextRow.id === targetId) return nextRow;
              const prevRow = prev.runtimes.find(row => row.id === nextRow.id);
              if (prevRow && (prevRow.cache === "verified" || prevRow.cache === "corrupted")
                  && nextRow.cache === "present-unverified" && prevRow.sizeBytes === nextRow.sizeBytes) {
                return { ...nextRow, cache: prevRow.cache };
              }
              return nextRow;
            }),
          };
        });
        const inspectedRows = targetId
          ? result.runtimes.filter(row => row.id === targetId)
          : result.runtimes;
        if (inspectedRows.some(row => row.cache === "corrupted")) {
          setError("Integrity mismatch detected. Remove cache or re-download.");
        } else if (inspectedRows.some(row => row.cache === "verified")) {
          setNotice("SHA-256 integrity verified.");
        }
      }
    } catch {
      if (active.current === controller) setError("Could not verify browser integrity. Try again.");
    } finally {
      if (active.current === controller) {
        active.current = null;
        if (targetId) setVerifyingId(null);
        else setBusy(null);
      }
    }
  }

  async function handleInstall(id: RuntimeInventoryId) {
    if (active.current) return;
    const controller = new AbortController();
    active.current = controller;
    setInstallingId(id);
    setConfirmRemoveId(null);
    setError("");
    setNotice("");
    try {
      await installBrowserRuntime(id, controller.signal);
      if (active.current === controller) {
        setNotice("Browser runtime download started.");
      }
    } catch (failure) {
      if (active.current === controller) {
        const message = failure instanceof Error && INSTALL_ERRORS.has(failure.message)
          ? failure.message
          : "Could not start browser download. Try again.";
        setError(message);
      }
    } finally {
      if (active.current === controller) {
        active.current = null;
        setInstallingId(null);
      }
    }
  }

  async function handleControlDownload(action: "pause" | "resume" | "cancel", family: RuntimeDownload["runtime"]) {
    if (controllingFamily === family) return;
    setControllingFamily(family);
    setError("");
    try {
      await controlRuntimeDownload(action, family);
    } catch {
      setError("Could not update browser download. Try again.");
    } finally {
      setControllingFamily(current => (current === family ? null : current));
    }
  }

  async function handleRemove(id: RuntimeInventoryId) {
    if (active.current || removingId) return;
    const controller = new AbortController();
    active.current = controller;
    setRemovingId(id);
    setError("");
    setNotice("");
    try {
      const nextInventory = await removeBrowserRuntimeCache(id, controller.signal);
      if (active.current === controller) {
        setInventory(nextInventory);
        setConfirmRemoveId(null);
        setNotice("Removed cached browser files. It will download again when needed.");
      }
    } catch (failure) {
      if (active.current === controller) {
        const message = failure instanceof Error && REMOVABLE_ERRORS.has(failure.message)
          ? failure.message
          : "Could not remove the browser cache. Try again.";
        setError(message);
        setConfirmRemoveId(null);
      }
    } finally {
      if (active.current === controller) {
        active.current = null;
        setRemovingId(null);
      }
    }
  }

  useEffect(() => {
    void load("catalog");
    return () => {
      active.current?.abort();
      active.current = null;
    };
  }, []);

  const anyBusy = !!busy || !!removingId || !!verifyingId || !!installingId;

  return <section className="feature-card browser-runtime-settings" aria-labelledby={heading}>
    <div className="feature-card-title">
      <div className="feature-card-head-main">
        <div className="feature-card-heading">
          <AppIcon name="window" className="sm" />
          <h3 id={heading} tabIndex={-1} data-browser-runtime-settings-heading>{t("Browser runtimes")}</h3>
        </div>
        {inventory && <p className="browser-runtime-host">{platformLabels[inventory.host.platform] ?? inventory.host.platform} {inventory.host.arch}</p>}
      </div>
      <div className="browser-runtime-header-actions">
        {inventory && (
          <button
            type="button"
            className="btn"
            disabled={anyBusy || activeDownloads.length > 0}
            aria-busy={busy === "verify"}
            onClick={() => void handleVerify()}
          >
            {t(busy === "verify" ? "Verifying…" : "Verify integrity")}
          </button>
        )}
        <button type="button" className="btn" disabled={anyBusy} aria-busy={busy === "catalog" || busy === "cache"} onClick={() => void load(inventory ? "cache" : "catalog")}>
          {t(busy === "catalog" ? "Loading…" : busy === "cache" ? "Checking cache…" : inventory ? "Refresh local cache" : "Try again")}
        </button>
      </div>
    </div>
    <div className="feature-card-body">
      {error && <p className="feature-alert" role="alert">{t(error)}</p>}
      {notice && <p className="feature-inline-note browser-runtime-notice" role="status">{t(notice)}</p>}
      {downloadStatusUnavailable && <p className="feature-inline-note" role="status">{t("Download status temporarily unavailable")}</p>}
      {(inventory || activeDownloads.some(download => Object.values(runtimeFamilies).includes(download?.runtime))) && (
        <ul className="browser-runtime-cards">
          {runtimeIds.map(id => (
            <BrowserRuntimeCard
              key={id}
              id={id}
              inventory={inventory}
              downloads={activeDownloads}
              confirming={confirmRemoveId === id}
              removing={removingId === id}
              verifying={verifyingId === id}
              installing={installingId === id}
              controllingTransfer={controllingFamily === runtimeFamilies[id]}
              controlsDisabled={anyBusy}
              onRequestRemove={(targetId) => { setError(""); setNotice(""); setConfirmRemoveId(targetId); }}
              onCancelRemove={() => setConfirmRemoveId(null)}
              onConfirmRemove={(targetId) => void handleRemove(targetId)}
              onVerify={(targetId) => void handleVerify(targetId)}
              onInstall={(targetId) => void handleInstall(targetId)}
              onControlDownload={(action, family) => void handleControlDownload(action, family)}
            />
          ))}
        </ul>
      )}
      {inventory?.checked && <p className="browser-runtime-check-note" role="status">{t("Showing the last local cache check.")}</p>}
      <details className="feature-details browser-runtime-help">
        <summary>{t("Cache and integrity checks")}</summary>
        <p>{t("Refresh checks fixed local cache locations. Browser startup verifies executable integrity separately.")}</p>
      </details>
    </div>
  </section>;
}
