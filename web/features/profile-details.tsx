import { useEffect, useId, useRef, useState, type KeyboardEvent, type Ref } from "react";
import { fetchTotp, type TotpResult, type UiProfile } from "../api.ts";
import { MotionPresence } from "../desktop-motion.tsx";
import { useTranslation } from "../i18n.tsx";
import { QuickProfileNotesEditor } from "../inline-profile-editors.tsx";
import { ProfileTimeline } from "../profile-timeline.tsx";
import { regenerateProfileFingerprint, type RegenerateFingerprintResult } from "../settings-api.ts";
import { AppIcon } from "../ui-primitives.tsx";
import { isWindowControlDesktopAvailable, runWindowAction } from "../window-control-api.ts";
import { copyPlainText } from "./copy-field.tsx";
import "./profile-details.css";

export type ProfileDetailsTab = "overview" | "timeline";

export interface ProfileDetailsPanelProps {
  profile: (UiProfile & { notes?: string }) | null;
  onClose: () => void;
  onEdit: (id: string) => void;
  onInspect: (id: string) => void;
  /** Optional persistence override for quick notes edits inside Overview. */
  onSaveNotes?: (id: string, notes: string) => Promise<void>;
  /** Optional contextual timeline recovery callbacks. */
  onOpenLogs?: () => void;
  onRetryLaunch?: (id: string) => void | Promise<void>;
  onEditProxy?: (id: string) => void;
  /** Optional desktop window focus override (defaults to Tauri runWindowAction). */
  onFocusWindow?: (id: string) => void | Promise<void>;
  /** Optional regenerate fingerprint handler (defaults to calling the local regenerate endpoint). */
  onRegenerateFingerprint?: (id: string) => void | Promise<RegenerateFingerprintResult | void>;
  /** Optional on-demand 2FA TOTP fetcher (defaults to web/api.ts fetchTotp). Never called automatically on mount. */
  onFetchTotp?: (id: string) => Promise<TotpResult>;
  /** The parent owns opening focus and returning to the row that opened this panel. */
  headingRef?: Ref<HTMLHeadingElement>;
  id?: string;
}

type ProfileIdentityMeta = {
  seedHex?: string;
  platformOs?: string;
  locale?: string;
};

function fnv1a32(input: string): number {
  let hash = 0x811c9dc5;
  for (let i = 0; i < input.length; i++) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash || 1;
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

/** Deterministically derive 6 DNA spectrum colors and 8-char hex badge from seedHex (or fallback profileId). */
export function deriveProfileDna(seedHex: string | undefined, profileId: string): { seedHex: string; colors: string[] } {
  const cleaned = typeof seedHex === "string" ? seedHex.trim().replace(/^#+/, "").toUpperCase() : "";
  const validHex = /^[0-9A-F]{1,8}$/.test(cleaned);
  const seed = validHex ? ((parseInt(cleaned, 16) >>> 0) || 1) : fnv1a32(profileId || "profile");
  const normalizedHex = validHex ? cleaned.padStart(8, "0") : seed.toString(16).toUpperCase().padStart(8, "0");
  let state = seed || 0x9e3779b9;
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
  return { seedHex: normalizedHex, colors };
}

function formatPlatformOsLabel(platformOs?: string): string | null {
  const normalized = typeof platformOs === "string" ? platformOs.trim().toLowerCase() : "";
  if (!normalized) return null;
  if (normalized === "windows" || normalized === "win" || normalized === "win32") return "Windows";
  if (normalized === "macos" || normalized === "mac" || normalized === "darwin") return "macOS";
  if (normalized === "linux") return "Linux";
  return platformOs!.trim();
}

function formatTotpDisplayCode(code: string): string {
  const clean = code.replace(/\s+/g, "");
  if (/^\d{6}$/.test(clean)) return `${clean.slice(0, 3)} ${clean.slice(3)}`;
  if (/^\d{8}$/.test(clean)) return `${clean.slice(0, 4)} ${clean.slice(4)}`;
  return clean;
}

/** The roster supplies a credential-free host:port. Reject unexpected credential-bearing forms. */
function safeProxySummary(value: string | null): string | null {
  if (!value || value.length > 300 || /[\s/@?#\\]/.test(value)) return null;
  const authority = /^(?:\[[\da-fA-F:.]+\]|[\p{L}\p{N}._-]+):(\d{1,5})$/u.exec(value);
  return authority && Number(authority[1]) > 0 && Number(authority[1]) <= 65535 ? value : null;
}

function hasActiveMotionHost(): boolean {
  try {
    return typeof document !== "undefined" && document.documentElement.dataset.desktopMotion === "full";
  } catch {
    return false;
  }
}

/** Read-only roster details + explicit activity timeline tab. Overview issues zero network requests. */
export function ProfileDetailsPanel({
  profile,
  onClose,
  onEdit,
  onInspect,
  onSaveNotes,
  onOpenLogs,
  onRetryLaunch,
  onEditProxy,
  onFocusWindow,
  onRegenerateFingerprint,
  onFetchTotp,
  headingRef,
  id,
}: ProfileDetailsPanelProps) {
  const { t } = useTranslation();
  const generatedId = useId(), headingId = `${generatedId}-heading`;
  const overviewTabId = `${generatedId}-tab-overview`;
  const timelineTabId = `${generatedId}-tab-timeline`;
  const overviewPanelId = `${generatedId}-panel-overview`;
  const timelinePanelId = `${generatedId}-panel-timeline`;
  const immediateExit = !hasActiveMotionHost();
  const [selection, setSelection] = useState<{ profileId: string; tab: ProfileDetailsTab } | null>(null);
  const [tabFocus, setTabFocus] = useState<{ profileId: string; tab: ProfileDetailsTab } | null>(null);
  const [savedNotesOverride, setSavedNotesOverride] = useState<{ id: string; value: string } | null>(null);
  const [seedHexOverride, setSeedHexOverride] = useState<{ id: string; value: string } | null>(null);
  const [proxyCopied, setProxyCopied] = useState(false);
  const [seedCopied, setSeedCopied] = useState(false);
  const [focusBusy, setFocusBusy] = useState(false);
  const [confirmRegenerate, setConfirmRegenerate] = useState(false);
  const [regenBusy, setRegenBusy] = useState(false);
  const [regenFeedback, setRegenFeedback] = useState<{ tone: "success" | "error"; message: string } | null>(null);
  const [totpOpen, setTotpOpen] = useState(false);
  const [totpLoading, setTotpLoading] = useState(false);
  const [totpCode, setTotpCode] = useState<string | null>(null);
  const [totpRemaining, setTotpRemaining] = useState(0);
  const [totpPeriod, setTotpPeriod] = useState(30);
  const [totpError, setTotpError] = useState<string | null>(null);
  const [totpCopied, setTotpCopied] = useState(false);
  const copyTimer = useRef<number | null>(null);
  const seedCopyTimer = useRef<number | null>(null);
  const totpCopyTimer = useRef<number | null>(null);
  const totpSeqRef = useRef(0);
  const onFetchTotpRef = useRef(onFetchTotp);
  onFetchTotpRef.current = onFetchTotp;
  const activeProfileRef = useRef("");
  const profileId = profile?.id ?? "";
  activeProfileRef.current = profileId;
  const activeTab = selection?.profileId === profileId ? selection.tab : "overview";
  const tabbableTab = tabFocus?.profileId === profileId ? tabFocus.tab : activeTab;
  const content = useRef<HTMLDivElement>(null);

  function resetTotp() {
    totpSeqRef.current += 1;
    if (totpCopyTimer.current !== null && typeof window !== "undefined") {
      window.clearTimeout(totpCopyTimer.current);
      totpCopyTimer.current = null;
    }
    setTotpOpen(false);
    setTotpLoading(false);
    setTotpCode(null);
    setTotpRemaining(0);
    setTotpPeriod(30);
    setTotpError(null);
    setTotpCopied(false);
  }

  function requestTotp(targetId: string) {
    if (!targetId) return;
    const seq = ++totpSeqRef.current;
    setTotpOpen(true);
    setTotpLoading(true);
    setTotpError(null);
    setTotpCopied(false);
    const fetcher = onFetchTotpRef.current ?? fetchTotp;
    void Promise.resolve()
      .then(() => fetcher(targetId))
      .then((result) => {
        if (totpSeqRef.current !== seq || activeProfileRef.current !== targetId) return;
        if (!result || typeof result.code !== "string" || !result.code.trim()) {
          setTotpCode(null);
          setTotpRemaining(0);
          setTotpError(t("No 2FA secret on this profile"));
          return;
        }
        const period =
          typeof result.period === "number" && Number.isFinite(result.period) && result.period > 0
            ? Math.round(result.period)
            : 30;
        const rawRemaining =
          typeof result.secondsRemaining === "number" && Number.isFinite(result.secondsRemaining)
            ? Math.ceil(result.secondsRemaining)
            : period;
        const remaining = rawRemaining > 0 ? Math.min(rawRemaining, period) : 1;
        setTotpCode(result.code.trim());
        setTotpPeriod(period);
        setTotpRemaining(remaining);
        setTotpError(null);
      })
      .catch((error) => {
        if (totpSeqRef.current !== seq || activeProfileRef.current !== targetId) return;
        setTotpCode(null);
        setTotpRemaining(0);
        setTotpError(error instanceof Error && error.message ? error.message : t("Could not load 2FA code"));
      })
      .finally(() => {
        if (totpSeqRef.current === seq && activeProfileRef.current === targetId) {
          setTotpLoading(false);
        }
      });
  }

  useEffect(() => {
    setSelection(null);
    setTabFocus(null);
    setSavedNotesOverride(null);
    setSeedHexOverride(null);
    setProxyCopied(false);
    setSeedCopied(false);
    setFocusBusy(false);
    setConfirmRegenerate(false);
    setRegenBusy(false);
    setRegenFeedback(null);
    resetTotp();
  }, [profileId]);
  useEffect(() => {
    if (!profile?.has2fa) resetTotp();
  }, [profile?.has2fa]);
  useEffect(() => {
    if (profile?.running) setConfirmRegenerate(false);
  }, [profile?.running]);
  useEffect(() => {
    if (!totpOpen || !profileId || !profile?.has2fa || !totpCode || totpLoading) return;
    if (typeof window === "undefined") return;
    if (totpRemaining <= 0) {
      requestTotp(profileId);
      return;
    }
    const timer = window.setTimeout(() => {
      setTotpRemaining((prev) => (prev > 1 ? prev - 1 : 0));
    }, 1000);
    return () => window.clearTimeout(timer);
  }, [totpOpen, profileId, profile?.has2fa, totpCode, totpLoading, totpRemaining]);
  useEffect(() => () => {
    totpSeqRef.current += 1;
    if (copyTimer.current !== null && typeof window !== "undefined") window.clearTimeout(copyTimer.current);
    if (seedCopyTimer.current !== null && typeof window !== "undefined") window.clearTimeout(seedCopyTimer.current);
    if (totpCopyTimer.current !== null && typeof window !== "undefined") window.clearTimeout(totpCopyTimer.current);
  }, []);
  useEffect(() => { if (content.current) content.current.scrollTop = 0; }, [profileId, activeTab]);

  function changeTab(tab: ProfileDetailsTab) {
    setSelection({ profileId, tab });
    setTabFocus({ profileId, tab });
  }

  function moveTabFocus(event: KeyboardEvent<HTMLDivElement>) {
    if (event.defaultPrevented || event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229 || event.altKey || event.ctrlKey || event.metaKey) return;
    let next: ProfileDetailsTab;
    if (event.key === "Home") next = "overview";
    else if (event.key === "End") next = "timeline";
    else if (event.key === "ArrowLeft" || event.key === "ArrowRight") next = event.target === event.currentTarget.firstElementChild ? "timeline" : "overview";
    else return;
    event.preventDefault();
    setTabFocus({ profileId, tab: next });
    event.currentTarget.ownerDocument.getElementById(next === "overview" ? overviewTabId : timelineTabId)?.focus();
  }

  return (
    <MotionPresence present={!!profile} kind="panel" immediateExit={immediateExit}>
      {() => {
        if (!profile) return null;
        const browser = profile.engine === "firefox" ? "Firefox" : profile.chromiumRuntime === "aliasmode" ? "Chromium" : "CloakBrowser";
        const number = profile.customNo?.trim() || (Number.isSafeInteger(profile.serial) && Number(profile.serial) > 0 ? String(profile.serial) : t("Unknown"));
        const proxy = safeProxySummary(profile.proxy);
        const cookies = Number.isSafeInteger(profile.cookieCount) && profile.cookieCount >= 0 ? profile.cookieCount : t("Unknown");
        const pendingCookies = Number.isSafeInteger(profile.pendingCookieCount) && Number(profile.pendingCookieCount) > 0 ? profile.pendingCookieCount! : 0;
        const currentNotes =
          savedNotesOverride && savedNotesOverride.id === profile.id
            ? savedNotesOverride.value
            : typeof profile.notes === "string"
              ? profile.notes
              : "";
        const identityMeta = profile as ProfileIdentityMeta;
        const effectiveSeedHex =
          seedHexOverride && seedHexOverride.id === profile.id
            ? seedHexOverride.value
            : identityMeta.seedHex;
        const dna = deriveProfileDna(effectiveSeedHex, profile.id);
        const dnaTag = `#${dna.seedHex}`;
        const osLabel = formatPlatformOsLabel(identityMeta.platformOs) ?? t("Auto OS");
        const localeLabel = typeof identityMeta.locale === "string" && identityMeta.locale.trim()
          ? identityMeta.locale.trim()
          : t("Auto locale");
        const totpRatio = totpPeriod > 0 ? Math.max(0, Math.min(100, (totpRemaining / totpPeriod) * 100)) : 0;
        return (
          <aside id={id} className="profile-details-panel" role="complementary" aria-labelledby={headingId} onKeyDown={event => {
            if (event.key !== "Escape" || event.defaultPrevented || event.nativeEvent.isComposing) return;
            event.preventDefault(); event.stopPropagation(); onClose();
          }}>
            <header className="profile-details-header">
              <h2 id={headingId} ref={headingRef} tabIndex={-1} title={profile.name || profile.id}>{profile.name || profile.id}</h2>
              <button type="button" className="iconbtn profile-details-close" aria-label={t("Close environment details")} onClick={onClose}><AppIcon name="close" /></button>
            </header>
            <div className="profile-details-tabs" role="tablist" aria-label={t("Environment detail views")} onKeyDown={moveTabFocus}
              onBlur={event => { if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setTabFocus(null); }}>
              <button
                id={overviewTabId}
                type="button"
                role="tab"
                className={`profile-details-tab${activeTab === "overview" ? " is-active" : ""}`}
                aria-selected={activeTab === "overview"}
                aria-controls={overviewPanelId}
                tabIndex={tabbableTab === "overview" ? 0 : -1}
                onClick={() => changeTab("overview")}
              >
                {t("Overview")}
              </button>
              <button
                id={timelineTabId}
                type="button"
                role="tab"
                className={`profile-details-tab${activeTab === "timeline" ? " is-active" : ""}`}
                aria-selected={activeTab === "timeline"}
                aria-controls={timelinePanelId}
                tabIndex={tabbableTab === "timeline" ? 0 : -1}
                onClick={() => changeTab("timeline")}
              >
                {t("Activity timeline")}
              </button>
            </div>
            <div className="profile-details-content" ref={content}>
                <div id={overviewPanelId} role="tabpanel" aria-labelledby={overviewTabId} tabIndex={0} hidden={activeTab !== "overview"}>
                  <div className="profile-details-status-row">
                    <div className={`profile-details-status profile-status${profile.running ? " is-running running" : ""}`}>{t(profile.running ? "Running" : "Stopped")}</div>
                    {profile.running && (isWindowControlDesktopAvailable() || !!onFocusWindow) && (
                      <button
                        type="button"
                        className="btn xs profile-details-focus-btn"
                        disabled={focusBusy}
                        onClick={() => {
                          if (focusBusy) return;
                          setFocusBusy(true);
                          const task = onFocusWindow
                            ? Promise.resolve(onFocusWindow(profile.id))
                            : runWindowAction({ action: "focus", profileIds: [profile.id] });
                          void task.catch(() => {}).finally(() => setFocusBusy(false));
                        }}
                      >
                        <AppIcon name="window" className="sm" />
                        <span>{t("Focus window")}</span>
                      </button>
                    )}
                  </div>
                  <div className="profile-details-readiness" aria-label={t("Environment readiness")}>
                    <span className="profile-details-pill is-accent" data-readiness-engine>
                      <AppIcon name="globe" className="sm" />
                      <span>{browser}</span>
                    </span>
                    <span
                      className={`profile-details-pill${profile.proxyError ? " is-warn" : ""}${proxy && !profile.proxyError ? " is-proxy" : ""}`}
                      data-readiness-proxy
                    >
                      <span className={proxy && !profile.proxyError ? "profile-details-mono" : undefined}>
                        {profile.proxyError
                          ? t("Invalid proxy")
                          : proxy || t(profile.proxy ? "Proxy hidden" : "Direct")}
                      </span>
                      {proxy && !profile.proxyError && (
                        <button
                          type="button"
                          className={`profile-details-copy-btn${proxyCopied ? " is-copied" : ""}`}
                          aria-label={t(proxyCopied ? "Copied proxy" : "Copy proxy")}
                          title={t(proxyCopied ? "Copied proxy" : "Copy proxy")}
                          onClick={() => {
                            void copyPlainText(proxy)
                              .then(() => {
                                setProxyCopied(true);
                                if (copyTimer.current !== null && typeof window !== "undefined") {
                                  window.clearTimeout(copyTimer.current);
                                }
                                if (typeof window !== "undefined") {
                                  copyTimer.current = window.setTimeout(() => setProxyCopied(false), 1400);
                                }
                              })
                              .catch(() => setProxyCopied(false));
                          }}
                        >
                          <AppIcon name={proxyCopied ? "check" : "copy"} className="sm" />
                        </button>
                      )}
                    </span>
                    {profile.has2fa && (
                      <span className="profile-details-pill is-accent" data-readiness-2fa>
                        <AppIcon name="key" className="sm" />
                        <span>{t("2FA configured")}</span>
                      </span>
                    )}
                    {typeof cookies === "number" && (
                      <span className="profile-details-pill" data-readiness-cookies>
                        <AppIcon name="cookie" className="sm" />
                        <span>{t("{count} cookies", { count: cookies })}</span>
                      </span>
                    )}
                  </div>
                  <div className="profile-details-dna-card" data-dna-card aria-label={t("Device DNA")}>
                    <div className="profile-details-dna-head">
                      <span className="profile-details-dna-title">
                        <AppIcon name="fingerprint" className="sm" />
                        <span>{t("Device DNA")}</span>
                      </span>
                      <div className="profile-details-dna-id">
                        <span className="profile-details-dna-hash profile-details-mono" data-dna-seed>{dnaTag}</span>
                        <button
                          type="button"
                          className={`profile-details-copy-btn${seedCopied ? " is-copied" : ""}`}
                          aria-label={t(seedCopied ? "Copied fingerprint ID" : "Copy fingerprint ID")}
                          title={t(seedCopied ? "Copied fingerprint ID" : "Copy fingerprint ID")}
                          onClick={() => {
                            void copyPlainText(dnaTag)
                              .then(() => {
                                setSeedCopied(true);
                                if (seedCopyTimer.current !== null && typeof window !== "undefined") {
                                  window.clearTimeout(seedCopyTimer.current);
                                }
                                if (typeof window !== "undefined") {
                                  seedCopyTimer.current = window.setTimeout(() => setSeedCopied(false), 1400);
                                }
                              })
                              .catch(() => setSeedCopied(false));
                          }}
                        >
                          <AppIcon name={seedCopied ? "check" : "copy"} className="sm" />
                        </button>
                      </div>
                    </div>
                    <div className="profile-details-dna-bar" data-dna-spectrum aria-hidden="true">
                      {dna.colors.map((color, idx) => (
                        <span key={idx} style={{ backgroundColor: color }} />
                      ))}
                    </div>
                    <div className="profile-details-dna-meta">
                      <span className="profile-details-dna-chip" data-dna-os>
                        <AppIcon name="laptop" className="sm" />
                        <span>{osLabel}</span>
                      </span>
                      <span className="profile-details-dna-chip" data-dna-locale>
                        <AppIcon name="globe" className="sm" />
                        <span>{localeLabel}</span>
                      </span>
                    </div>
                  </div>
                  {profile.has2fa && (
                    <section className="profile-details-totp" data-totp-widget aria-label={t("2FA Authenticator")}>
                      <div className="profile-details-totp-head">
                        <span className="profile-details-totp-title">
                          <AppIcon name="key" className="sm" />
                          <span>{t("2FA Authenticator")}</span>
                        </span>
                        {!totpOpen ? (
                          <button
                            type="button"
                            className="btn xs profile-details-totp-reveal"
                            data-totp-reveal
                            onClick={() => requestTotp(profile.id)}
                          >
                            {t("Reveal 2FA")}
                          </button>
                        ) : (
                          <button
                            type="button"
                            className="btn xs ghost"
                            data-totp-hide
                            onClick={resetTotp}
                          >
                            {t("Hide")}
                          </button>
                        )}
                      </div>
                      {totpOpen && (
                        <div className="profile-details-totp-body">
                          {totpLoading && !totpCode ? (
                            <p className="profile-details-totp-status" role="status">{t("Loading 2FA code…")}</p>
                          ) : totpError ? (
                            <div className="profile-details-totp-error" role="alert">
                              <span>{totpError}</span>
                              <button type="button" className="btn xs" onClick={() => requestTotp(profile.id)}>
                                {t("Retry")}
                              </button>
                            </div>
                          ) : totpCode ? (
                            <>
                              <div className="profile-details-totp-code-row">
                                <span className="profile-details-totp-code profile-details-mono" data-totp-code>
                                  {formatTotpDisplayCode(totpCode)}
                                </span>
                                <button
                                  type="button"
                                  className={`btn xs profile-details-totp-copy${totpCopied ? " is-copied" : ""}`}
                                  data-totp-copy
                                  onClick={() => {
                                    void copyPlainText(totpCode)
                                      .then(() => {
                                        setTotpCopied(true);
                                        if (totpCopyTimer.current !== null && typeof window !== "undefined") {
                                          window.clearTimeout(totpCopyTimer.current);
                                        }
                                        if (typeof window !== "undefined") {
                                          totpCopyTimer.current = window.setTimeout(() => setTotpCopied(false), 1400);
                                        }
                                      })
                                      .catch(() => setTotpCopied(false));
                                  }}
                                >
                                  <AppIcon name={totpCopied ? "check" : "copy"} className="sm" />
                                  <span>{t(totpCopied ? "Copied" : "Copy code")}</span>
                                </button>
                              </div>
                              <div className={`profile-details-totp-meter${totpRemaining <= 5 ? " is-expiring" : ""}`}>
                                <div className="profile-details-totp-track" aria-hidden="true">
                                  <span
                                    className="profile-details-totp-fill"
                                    style={{ width: `${totpRatio}%` }}
                                  />
                                </div>
                                <span className="profile-details-totp-remaining profile-details-mono" data-totp-remaining>
                                  {totpLoading
                                    ? t("Refreshing…")
                                    : t("{seconds}s remaining", { seconds: totpRemaining })}
                                </span>
                              </div>
                            </>
                          ) : null}
                        </div>
                      )}
                    </section>
                  )}
                  {profile.restartPending && <p className="profile-details-warning"><AppIcon name="refresh" className="sm" /><span>{t("Saved changes apply at the next start.")}</span></p>}
                  <section className="profile-details-section" aria-label={t("Environment identity")}>
                    <h3>{t("Environment identity")}</h3>
                    <dl>
                      <div><dt>{t("No.")}</dt><dd className="profile-details-mono">{number}</dd></div>
                      <div><dt>ID</dt><dd className="profile-details-mono">{profile.id}</dd></div>
                      <div><dt>{t("Browser")}</dt><dd>{browser}</dd></div>
                      <div><dt>{t("Group")}</dt><dd>{profile.group || t("Ungrouped")}</dd></div>
                      <div><dt>{t("Platform")}</dt><dd>{profile.platform || t("Not set")}</dd></div>
                      <div className="profile-details-tags-row"><dt>{t("Tags")}</dt><dd>{profile.tags.length ? <span className="profile-details-tags">{profile.tags.map((tag, index) => <span key={`${tag}-${index}`}>{tag}</span>)}</span> : t("No tags")}</dd></div>
                    </dl>
                  </section>
                  <section className="profile-details-section" aria-label={t("Notes")}>
                    <h3>{t("Notes")}</h3>
                    <QuickProfileNotesEditor
                      key={profile.id}
                      profileId={profile.id}
                      profileName={profile.name || profile.id}
                      notes={currentNotes}
                      variant="panel"
                      onSaveNotes={onSaveNotes}
                      onSaved={(savedId, nextNotes) => setSavedNotesOverride({ id: savedId, value: nextNotes })}
                    />
                  </section>
                  <section className="profile-details-section" aria-label={t("Saved configuration")}>
                    <h3>{t("Saved configuration")}</h3>
                    <dl>
                      <div><dt>{t("Proxy")}</dt><dd className="profile-details-mono">{profile.proxyError ? t("Invalid proxy — edit to fix") : proxy || t(profile.proxy ? "Proxy details unavailable" : "No profile proxy")}</dd></div>
                      <div><dt>{t("Timezone")}</dt><dd>{profile.timezone || t("Unknown")}</dd></div>
                      <div><dt>{t("Screen")}</dt><dd className="profile-details-mono">{profile.screen || t("Unknown")}</dd></div>
                      <div><dt>{t("Saved cookies")}</dt><dd>{cookies}</dd></div>
                    </dl>
                    {pendingCookies > 0 && <p className="profile-details-note">{t("{count} cookie(s) at next start", { count: pendingCookies })}</p>}
                    <div style={{ display: "flex", flexWrap: "wrap", alignItems: "center", gap: 6, marginTop: 12 }}>
                      {confirmRegenerate && !profile.running ? (
                        <>
                          <button
                            type="button"
                            className="btn xs primary"
                            disabled={regenBusy}
                            aria-busy={regenBusy}
                            onClick={() => {
                              if (regenBusy || profile.running) return;
                              const targetId = profile.id;
                              setRegenBusy(true);
                              setConfirmRegenerate(false);
                              setRegenFeedback(null);
                              const task = onRegenerateFingerprint
                                ? Promise.resolve(onRegenerateFingerprint(targetId))
                                : regenerateProfileFingerprint(targetId);
                              void task
                                .then((result) => {
                                  if (activeProfileRef.current !== targetId) return;
                                  const seedHex = result && typeof result === "object" && typeof result.seedHex === "string" ? result.seedHex : "";
                                  if (seedHex) setSeedHexOverride({ id: targetId, value: seedHex });
                                  setRegenFeedback({
                                    tone: "success",
                                    message: seedHex
                                      ? t("Fresh device fingerprint generated (#{seedHex}).", { seedHex })
                                      : t("Fresh device fingerprint generated."),
                                  });
                                })
                                .catch((error) => {
                                  if (activeProfileRef.current !== targetId) return;
                                  setRegenFeedback({
                                    tone: "error",
                                    message: error instanceof Error && error.message ? error.message : t("Could not regenerate profile fingerprint"),
                                  });
                                })
                                .finally(() => {
                                  if (activeProfileRef.current === targetId) setRegenBusy(false);
                                });
                            }}
                          >
                            {t(regenBusy ? "Regenerating…" : "Confirm fresh fingerprint")}
                          </button>
                          <button
                            type="button"
                            className="btn xs ghost"
                            disabled={regenBusy}
                            onClick={() => setConfirmRegenerate(false)}
                          >
                            {t("Cancel")}
                          </button>
                        </>
                      ) : (
                        <button
                          type="button"
                          className="btn xs"
                          disabled={regenBusy || profile.running}
                          aria-busy={regenBusy}
                          title={profile.running ? t("Stop this environment before regenerating its fingerprint.") : undefined}
                          onClick={() => setConfirmRegenerate(true)}
                        >
                          <AppIcon name="fingerprint" className="sm" />
                          <span>{t(regenBusy ? "Regenerating…" : "Regenerate fingerprint")}</span>
                        </button>
                      )}
                    </div>
                    {profile.running && (
                      <p className="profile-details-note">{t("Stop this environment before regenerating its fingerprint.")}</p>
                    )}
                    {regenFeedback && (
                      <p
                        className={regenFeedback.tone === "error" ? "profile-details-warning" : "profile-details-note"}
                        role={regenFeedback.tone === "error" ? "alert" : "status"}
                      >
                        {regenFeedback.message}
                      </p>
                    )}
                  </section>
                  <p className="profile-details-note">{t("Saved settings do not verify the current network or browser fingerprint.")}</p>
                </div>
                <div id={timelinePanelId} role="tabpanel" aria-labelledby={timelineTabId} tabIndex={0} hidden={activeTab !== "timeline"}>
                  {activeTab === "timeline" && <ProfileTimeline
                    key={profile.id}
                    profileId={profile.id}
                    hasProxy={!!profile.proxy && !profile.proxyError}
                    running={profile.running}
                    compact
                    onOpenLogs={onOpenLogs}
                    onRetryLaunch={onRetryLaunch}
                    onEditProxy={onEditProxy ?? onEdit}
                  />}
                </div>
            </div>
            <footer className="profile-details-actions">
              <button type="button" className="btn primary" onClick={() => onEdit(profile.id)}><AppIcon name="edit" className="sm" />{t("Edit profile")}</button>
              <button type="button" className="btn" onClick={() => onInspect(profile.id)}><AppIcon name="activity" className="sm" />{t("Inspect network & fingerprint")}</button>
            </footer>
          </aside>
        );
      }}
    </MotionPresence>
  );
}
