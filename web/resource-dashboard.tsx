import { useId, useMemo, useRef, useState } from "react";
import { openProfile, type UiProfile } from "./api.ts";
import { MotionPresence } from "./desktop-motion.tsx";
import { useTranslation } from "./i18n.tsx";
import {
  formatCpuPercent,
  formatMemoryBytes,
  hibernateProfile,
  hibernateOutcomeLabel,
  hibernateProfilesBatch,
  trimAllProfilesMemory,
  trimProfileMemory,
  type MetricsSnapshot,
  type ProfileResourceMetric,
  type ResourceMonitorState,
  type WatermarkLevel,
} from "./resource-monitor-api.ts";
import { AppIcon as Icon, useDialogKeyboard } from "./ui-primitives.tsx";
import { isWindowControlDesktopAvailable, runWindowAction } from "./window-control-api.ts";
import "./resource-dashboard.css";

const WATERMARK_LABELS: Record<WatermarkLevel, string> = {
  normal: "Normal",
  elevated: "Elevated",
  high: "High load",
  critical: "Critical",
};

export interface MemoryAllocationBreakdown {
  browserBytes: number;
  systemOtherBytes: number;
  availableBytes: number;
  browserPct: number;
  systemOtherPct: number;
  availablePct: number;
}

/** Computes bounded three-segment host & browser RAM breakdown summing to 100%. */
export function computeMemoryAllocation(
  host: Pick<MetricsSnapshot["host"], "totalBytes" | "availableBytes">,
  totalRssBytes: number,
): MemoryAllocationBreakdown {
  const total = Math.max(0, host.totalBytes);
  if (total <= 0) {
    return {
      browserBytes: 0,
      systemOtherBytes: 0,
      availableBytes: 0,
      browserPct: 0,
      systemOtherPct: 0,
      availablePct: 100,
    };
  }
  const availableBytes = Math.max(0, Math.min(total, host.availableBytes));
  const usedBudget = Math.max(0, total - availableBytes);
  const browserBytes = Math.max(0, Math.min(usedBudget, totalRssBytes));
  const systemOtherBytes = Math.max(0, usedBudget - browserBytes);
  const browserPct = (browserBytes / total) * 100;
  const systemOtherPct = (systemOtherBytes / total) * 100;
  const availablePct = Math.max(0, 100 - browserPct - systemOtherPct);
  return {
    browserBytes,
    systemOtherBytes,
    availableBytes,
    browserPct,
    systemOtherPct,
    availablePct,
  };
}

export interface ResourceTopCapsuleProps {
  runningCount: number;
  snapshot: MetricsSnapshot | null;
  open: boolean;
  onToggle: () => void;
}

/** Compact topbar capsule displaying live running count and browser memory usage. */
export function ResourceTopCapsule({
  runningCount,
  snapshot,
  open,
  onToggle,
}: ResourceTopCapsuleProps) {
  const { t } = useTranslation();
  const level = snapshot?.watermark.level ?? "normal";
  const totalRss = snapshot?.totals.totalRssBytes ?? 0;
  const hostPct = snapshot?.host.memoryLoadPercent;
  const label =
    snapshot && runningCount > 0
      ? t("Resource monitor: {running} running, {memory} browser RAM", {
          running: runningCount,
          memory: formatMemoryBytes(totalRss),
        })
      : t("Resource monitor");

  return (
    <button
      type="button"
      className={`resource-top-capsule wm-${level}`}
      data-no-drag
      aria-label={label}
      title={label}
      aria-haspopup="dialog"
      aria-expanded={open}
      onClick={onToggle}
    >
      <span className={`resource-capsule-dot${runningCount > 0 ? " is-active" : ""}`} aria-hidden="true" />
      <span>{t("{count} live", { count: runningCount })}</span>
      {snapshot && (
        <>
          <span className="resource-capsule-sep" aria-hidden="true">·</span>
          <span className="resource-capsule-mem">
            {totalRss > 0 ? formatMemoryBytes(totalRss) : `${Math.round(hostPct ?? 0)}% RAM`}
          </span>
        </>
      )}
      <span className={`resource-capsule-sparks${runningCount > 0 ? " is-active" : ""}`} aria-hidden="true">
        <span />
        <span />
        <span />
        <span />
      </span>
    </button>
  );
}

/** Lightweight inline memory/CPU chip for ProfileRosterRow's reserved `resourceChips` slot. */
export function ProfileResourceChip({
  metrics,
  hibernated = false,
}: {
  metrics?: ProfileResourceMetric;
  hibernated?: boolean;
}) {
  const { t } = useTranslation();
  if (hibernated && !metrics) {
    return (
      <span className="profile-resource-chip is-hibernated">
        {t("Hibernated")}
      </span>
    );
  }
  if (!metrics) return null;
  const heavy = metrics.rssBytes >= 1024 * 1024 * 1024;
  return (
    <span
      className={`profile-resource-chip${heavy ? " is-heavy" : ""}`}
      title={t("{rss} RAM · {cpu} CPU · {procs} processes", {
        rss: formatMemoryBytes(metrics.rssBytes),
        cpu: formatCpuPercent(metrics.cpuPercent),
        procs: metrics.processCount,
      })}
    >
      {formatMemoryBytes(metrics.rssBytes)}
      {metrics.cpuPercent >= 0.5 ? ` · ${formatCpuPercent(metrics.cpuPercent)}` : ""}
    </span>
  );
}

export interface ResourceDashboardActions {
  trimProfile: (id: string) => ReturnType<typeof trimProfileMemory>;
  trimAll: () => ReturnType<typeof trimAllProfilesMemory>;
  hibernate: (id: string) => ReturnType<typeof hibernateProfile>;
  hibernateAll: () => ReturnType<typeof hibernateProfilesBatch>;
  wake: (id: string) => Promise<unknown>;
  focus?: (id: string) => Promise<unknown>;
}

const DEFAULT_ACTIONS: ResourceDashboardActions = {
  trimProfile: (id) => trimProfileMemory(id),
  trimAll: () => trimAllProfilesMemory(),
  hibernate: (id) => hibernateProfile(id),
  hibernateAll: () => hibernateProfilesBatch({ all: true }),
  wake: (id) => openProfile(id),
};

export interface ResourceDashboardDrawerProps {
  open: boolean;
  onClose: () => void;
  profiles: readonly Pick<UiProfile, "id" | "name" | "engine" | "running">[];
  monitor: ResourceMonitorState;
  onRefreshRoster: () => Promise<void>;
  onFlash?: (message: string, tone?: "success" | "info" | "warn") => void;
  actions?: ResourceDashboardActions;
}

export function ResourceDashboardDrawer({
  open,
  onClose,
  profiles,
  monitor,
  onRefreshRoster,
  onFlash,
  actions = DEFAULT_ACTIONS,
}: ResourceDashboardDrawerProps) {
  const { t } = useTranslation();
  const titleId = useId();
  const drawerRef = useRef<HTMLDivElement>(null);
  const closeRef = useRef<HTMLButtonElement>(null);
  const [sortBy, setSortBy] = useState<"rss" | "cpu">("rss");
  const [searchQuery, setSearchQuery] = useState("");
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  useDialogKeyboard(drawerRef, open, onClose, () => closeRef.current);

  const snapshot = monitor.snapshot;
  const canFocusWindow = isWindowControlDesktopAvailable() || !!actions.focus;
  const profileNames = useMemo(
    () => new Map(profiles.map((p) => [p.id, p])),
    [profiles],
  );

  const ranked = useMemo(() => {
    const list = [...(snapshot?.profiles ?? [])];
    list.sort((a, b) =>
      sortBy === "cpu"
        ? b.cpuPercent - a.cpuPercent || b.rssBytes - a.rssBytes
        : b.rssBytes - a.rssBytes || b.cpuPercent - a.cpuPercent,
    );
    return list;
  }, [snapshot?.profiles, sortBy]);

  const hibernatedList = useMemo(
    () =>
      (snapshot?.hibernatedProfileIds ?? []).map((id) => ({
        id,
        name: profileNames.get(id)?.name ?? id,
      })),
    [snapshot?.hibernatedProfileIds, profileNames],
  );

  const totalEnvironmentCount = ranked.length + hibernatedList.length;
  const showSearch = totalEnvironmentCount >= 3;
  const normalizedQuery = showSearch ? searchQuery.trim().toLowerCase() : "";

  const filteredRanked = useMemo(() => {
    if (!normalizedQuery) return ranked;
    return ranked.filter((item) => {
      const label = profileNames.get(item.profileId)?.name || item.name || item.profileId;
      return (
        label.toLowerCase().includes(normalizedQuery)
        || item.profileId.toLowerCase().includes(normalizedQuery)
        || item.engine.toLowerCase().includes(normalizedQuery)
      );
    });
  }, [ranked, normalizedQuery, profileNames]);

  const filteredHibernated = useMemo(() => {
    if (!normalizedQuery) return hibernatedList;
    return hibernatedList.filter((item) =>
      item.name.toLowerCase().includes(normalizedQuery)
      || item.id.toLowerCase().includes(normalizedQuery),
    );
  }, [hibernatedList, normalizedQuery]);

  const handleTrimOne = async (id: string, name: string) => {
    if (busyKey) return;
    setBusyKey(`trim:${id}`);
    setError(null);
    setNotice(null);
    try {
      const result = await actions.trimProfile(id);
      const msg = result.skipped ? t("This environment is already stopped.") : t("Trimmed memory for {profile} (freed {freed}).", {
        profile: name,
        freed: formatMemoryBytes(result.totalFreedBytes),
      });
      setNotice(msg);
      onFlash?.(msg, result.skipped ? "info" : "success");
      await monitor.refreshNow();
    } catch (failure) {
      setError(t(failure instanceof Error ? failure.message : "Could not trim browser memory."));
    } finally {
      setBusyKey(null);
    }
  };

  const handleTrimAll = async () => {
    if (busyKey) return;
    setBusyKey("trim:all");
    setError(null);
    setNotice(null);
    try {
      const result = await actions.trimAll();
      const failed = result.results.filter(item => item.running !== false && !item.ok).length;
      const skipped = result.results.filter(item => item.running === false).length;
      const freed = formatMemoryBytes(result.totalFreedBytes);
      const msg = failed || skipped
        ? t("Memory trim freed {freed}. Skipped {skipped}, failed {failed}.", { freed, skipped, failed })
        : t("Trimmed memory across running browsers (freed {freed}).", { freed });
      setNotice(msg);
      onFlash?.(msg, failed ? "warn" : "success");
      await monitor.refreshNow();
    } catch (failure) {
      setError(failure instanceof Error ? t(failure.message) : t("Could not trim browser memory."));
    } finally {
      setBusyKey(null);
    }
  };

  const handleHibernateOne = async (id: string, name: string) => {
    if (busyKey) return;
    setBusyKey(`hib:${id}`);
    setError(null);
    setNotice(null);
    try {
      const { outcome } = await actions.hibernate(id);
      const msg = t(hibernateOutcomeLabel[outcome], { profile: name });
      setNotice(msg);
      onFlash?.(msg, outcome === "unsaved" ? "warn" : outcome === "skipped" ? "info" : "success");
      await Promise.all([onRefreshRoster(), monitor.refreshNow()]);
    } catch (failure) {
      setError(t(failure instanceof Error ? failure.message : "Could not hibernate environment."));
    } finally {
      setBusyKey(null);
    }
  };

  const handleHibernateAll = async () => {
    if (busyKey) return;
    setBusyKey("hib:all");
    setError(null);
    setNotice(null);
    try {
      const res = await actions.hibernateAll();
      const summary = t("Hibernated {count}, skipped {skipped}, failed {failed}.", {
        count: res.hibernated.length, skipped: res.skippedCount, failed: res.failed.length,
      });
      const msg = res.unsavedCount ? `${summary} ${t("Unsaved sessions ({count}).", { count: res.unsavedCount })}` : summary;
      setNotice(msg);
      onFlash?.(msg, res.failed.length || res.unsavedCount ? "warn" : "success");
      await Promise.all([onRefreshRoster(), monitor.refreshNow()]);
    } catch (failure) {
      setError(failure instanceof Error ? t(failure.message) : t("Could not hibernate environments."));
    } finally {
      setBusyKey(null);
    }
  };

  const handleFocusOne = async (id: string, name: string) => {
    if (busyKey) return;
    setBusyKey(`focus:${id}`);
    setError(null);
    setNotice(null);
    try {
      if (actions.focus) {
        await actions.focus(id);
      } else {
        await runWindowAction({ action: "focus", profileIds: [id] });
      }
      const msg = t("Focused window for {profile}.", { profile: name });
      setNotice(msg);
      onFlash?.(msg, "info");
    } catch (failure) {
      setError(t(failure instanceof Error ? failure.message : "Could not focus browser window."));
    } finally {
      setBusyKey(null);
    }
  };

  const handleWake = async (id: string, name: string) => {
    if (busyKey) return;
    setBusyKey(`wake:${id}`);
    setError(null);
    setNotice(null);
    try {
      await actions.wake(id);
      const msg = t("Waking hibernated environment {profile}.", { profile: name });
      setNotice(msg);
      onFlash?.(msg);
      await Promise.all([onRefreshRoster(), monitor.refreshNow()]);
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : t("Could not wake environment."));
    } finally {
      setBusyKey(null);
    }
  };

  const wmLevel = snapshot?.watermark.level ?? "normal";
  const allocation = useMemo(
    () =>
      snapshot
        ? computeMemoryAllocation(snapshot.host, snapshot.totals.totalRssBytes)
        : null,
    [snapshot],
  );

  return (
    <MotionPresence present={open} kind="panel" exitMs={155}>
      <div
        className="resdash-backdrop"
        onClick={(event) => {
          if (event.target === event.currentTarget && !busyKey) onClose();
        }}
      >
        <div
          ref={drawerRef}
          className="resdash-drawer"
          role="dialog"
          aria-modal="true"
          aria-labelledby={titleId}
          tabIndex={-1}
          data-resource-dashboard
          onClick={(event) => event.stopPropagation()}
        >
          <header className="resdash-head">
            <div>
              <h2 id={titleId}>{t("Real-time resource monitor")}</h2>
              <p role="status" className="resdash-connection" data-live={monitor.streaming || undefined}>
                {monitor.streaming
                  ? t("Live telemetry active (pauses when window is hidden)")
                  : monitor.reconnecting
                    ? t("Resource monitoring interrupted. Reconnecting…")
                    : monitor.unsupported
                      ? t("Live metrics endpoint unavailable on this server")
                      : t("Snapshot telemetry")}
              </p>
            </div>
            <div className="resdash-actions">
              <button
                type="button"
                className="btn xs ghost"
                disabled={!!busyKey}
                aria-label={t("Refresh resource metrics")}
                onClick={() => void monitor.refreshNow()}
              >
                <Icon name="refresh" className="sm" />
              </button>
              <button ref={closeRef} type="button" className="iconbtn" aria-label={t("Close")} onClick={onClose}>
                <Icon name="close" className="sm" />
              </button>
            </div>
          </header>

          <div className="resdash-body">
            {error && <div className="tools-alert" role="alert">{error}</div>}
            {notice && <div className="tools-notice" role="status">{notice}</div>}

            {monitor.unsupported && !snapshot ? (
              <div className="tools-empty compact">
                <p>{t("Process resource telemetry is not enabled on this local service version.")}</p>
              </div>
            ) : !snapshot ? !monitor.reconnecting && (
              <div className="tools-empty compact">
                <p role="status">{t("Collecting host and browser process metrics…")}</p>
              </div>
            ) : (
              <>
                <section className="resdash-host-card" aria-label={t("Host memory status")}>
                  <div className="resdash-host-row">
                    <div>
                      <strong>{Math.round(snapshot.host.memoryLoadPercent)}%</strong>{" "}
                      <span className="muted">
                        {t("{used} / {total} RAM ({free} free)", {
                          used: formatMemoryBytes(snapshot.host.usedBytes),
                          total: formatMemoryBytes(snapshot.host.totalBytes),
                          free: formatMemoryBytes(snapshot.host.availableBytes),
                        })}
                      </span>
                    </div>
                    <span className={`resdash-wm-badge wm-${wmLevel}`}>
                      {t(WATERMARK_LABELS[wmLevel])} ·{" "}
                      {t("Max {count} concurrent starts", {
                        count: snapshot.watermark.effectiveStartLimit,
                      })}
                    </span>
                  </div>
                  {allocation && (
                    <>
                      <div
                        className={`resdash-alloc-bar wm-${wmLevel}`}
                        role="img"
                        data-resdash-ram-bar
                        data-watermark={wmLevel}
                        aria-label={t("Host & browser RAM allocation: Maobu browsers {browser}, System other {system}, Available {free}", {
                          browser: formatMemoryBytes(allocation.browserBytes),
                          system: formatMemoryBytes(allocation.systemOtherBytes),
                          free: formatMemoryBytes(allocation.availableBytes),
                        })}
                      >
                        <div
                          className={`resdash-alloc-seg is-browser wm-${wmLevel}`}
                          data-ram-segment="browser"
                          style={{ width: `${allocation.browserPct}%` }}
                        />
                        <div
                          className="resdash-alloc-seg is-system"
                          data-ram-segment="system"
                          style={{ width: `${allocation.systemOtherPct}%` }}
                        />
                        <div
                          className="resdash-alloc-seg is-free"
                          data-ram-segment="available"
                          style={{ width: `${allocation.availablePct}%` }}
                        />
                      </div>
                      <div className="resdash-alloc-legend">
                        <span className="resdash-alloc-item">
                          <i className={`resdash-alloc-dot is-browser wm-${wmLevel}`} aria-hidden="true" />
                          <span>{t("Maobu browsers")}</span>
                          <strong>{formatMemoryBytes(allocation.browserBytes)}</strong>
                        </span>
                        <span className="resdash-alloc-item">
                          <i className="resdash-alloc-dot is-system" aria-hidden="true" />
                          <span>{t("System other")}</span>
                          <strong>{formatMemoryBytes(allocation.systemOtherBytes)}</strong>
                        </span>
                        <span className="resdash-alloc-item">
                          <i className="resdash-alloc-dot is-free" aria-hidden="true" />
                          <span>{t("Available")}</span>
                          <strong>{formatMemoryBytes(allocation.availableBytes)}</strong>
                        </span>
                      </div>
                    </>
                  )}
                  <div className="resdash-stats-row">
                    <div>
                      <span>{t("Browser RSS total")}</span>
                      <strong>{formatMemoryBytes(snapshot.totals.totalRssBytes)}</strong>
                    </div>
                    <div>
                      <span>{t("Browser CPU total")}</span>
                      <strong>{formatCpuPercent(snapshot.totals.totalCpuPercent)}</strong>
                    </div>
                    <div>
                      <span>{t("Running / processes")}</span>
                      <strong>
                        {snapshot.totals.runningProfiles} / {snapshot.totals.totalProcesses}
                      </strong>
                    </div>
                  </div>
                </section>

                <div className="resdash-toolbar">
                  <div className="resdash-sort-group" role="group" aria-label={t("Sort resource list")}>
                    <button
                      type="button"
                      aria-pressed={sortBy === "rss"}
                      onClick={() => setSortBy("rss")}
                    >
                      {t("Sort by RAM")}
                    </button>
                    <button
                      type="button"
                      aria-pressed={sortBy === "cpu"}
                      onClick={() => setSortBy("cpu")}
                    >
                      {t("Sort by CPU")}
                    </button>
                  </div>
                  <div className="resdash-actions">
                    <button
                      type="button"
                      className="btn xs"
                      disabled={!!busyKey || ranked.length === 0}
                      onClick={() => void handleTrimAll()}
                    >
                      {busyKey === "trim:all" ? t("Trimming…") : t("Trim all memory")}
                    </button>
                    <button
                      type="button"
                      className="btn xs"
                      disabled={!!busyKey || ranked.length === 0}
                      onClick={() => void handleHibernateAll()}
                    >
                      {busyKey === "hib:all" ? t("Hibernating…") : t("Hibernate all")}
                    </button>
                  </div>
                </div>

                {showSearch && (
                  <div className="resdash-search">
                    <Icon name="search" className="sm" />
                    <input
                      type="search"
                      className="input"
                      value={searchQuery}
                      aria-label={t("Filter environments by name")}
                      placeholder={t("Filter environments by name…")}
                      onChange={(event) => setSearchQuery(event.target.value)}
                    />
                    {searchQuery && (
                      <button
                        type="button"
                        className="btn xs ghost"
                        onClick={() => setSearchQuery("")}
                      >
                        {t("Clear")}
                      </button>
                    )}
                  </div>
                )}

                {ranked.length === 0 ? (
                  <div className="tools-empty compact">
                    <p>{t("No browser environments are currently running.")}</p>
                  </div>
                ) : filteredRanked.length === 0 ? (
                  <div className="tools-empty compact">
                    <p>{t("No matching environments.")}</p>
                  </div>
                ) : (
                  <div className="resdash-list" role="list" aria-label={t("Running browser resource usage")}>
                    {filteredRanked.map((item) => {
                      const label = profileNames.get(item.profileId)?.name || item.name || item.profileId;
                      return (
                        <div key={item.profileId} className="resdash-row" role="listitem">
                          <div className="resdash-row-name">
                            <strong title={label}>{label}</strong>
                            <small>
                              {item.engine} · {t("{count} processes", { count: item.processCount })}
                            </small>
                          </div>
                          <div className="resdash-row-metrics">
                            <span>{formatMemoryBytes(item.rssBytes)}</span>
                            <span className="muted">{formatCpuPercent(item.cpuPercent)}</span>
                          </div>
                          <div className="resdash-row-actions">
                            {canFocusWindow && (
                              <button
                                type="button"
                                className="btn xs ghost"
                                disabled={!!busyKey}
                                aria-label={t("Focus window for {profile}", { profile: label })}
                                title={t("Focus window")}
                                onClick={() => void handleFocusOne(item.profileId, label)}
                              >
                                {busyKey === `focus:${item.profileId}` ? t("Focusing…") : t("Focus window")}
                              </button>
                            )}
                            <button
                              type="button"
                              className="btn xs"
                              disabled={!!busyKey}
                              onClick={() => void handleTrimOne(item.profileId, label)}
                            >
                              {busyKey === `trim:${item.profileId}` ? t("Trimming…") : t("Trim")}
                            </button>
                            <button
                              type="button"
                              className="btn xs ghost"
                              disabled={!!busyKey}
                              onClick={() => void handleHibernateOne(item.profileId, label)}
                            >
                              {busyKey === `hib:${item.profileId}` ? t("Saving…") : t("Hibernate")}
                            </button>
                          </div>
                        </div>
                      );
                    })}
                  </div>
                )}

                {filteredHibernated.length > 0 && (
                  <section className="resdash-sleeping" aria-label={t("Hibernated environments")}>
                    <div className="resdash-section-head">
                      <h3>{t("Hibernated environments")}</h3>
                      <span>{t("{count} ready to wake", { count: filteredHibernated.length })}</span>
                    </div>
                    <div className="resdash-list">
                      {filteredHibernated.map((item) => (
                        <div key={item.id} className="resdash-row">
                          <div className="resdash-row-name">
                            <strong>{item.name}</strong>
                          </div>
                          <span className="profile-resource-chip is-hibernated">{t("Hibernated")}</span>
                          <div className="resdash-row-actions">
                            <button
                              type="button"
                              className="btn xs primary"
                              disabled={!!busyKey}
                              onClick={() => void handleWake(item.id, item.name)}
                            >
                              {busyKey === `wake:${item.id}` ? t("Waking…") : t("Wake")}
                            </button>
                          </div>
                        </div>
                      ))}
                    </div>
                  </section>
                )}
              </>
            )}
          </div>
        </div>
      </div>
    </MotionPresence>
  );
}
