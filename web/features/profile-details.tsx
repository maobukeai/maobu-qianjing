import { useEffect, useId, useRef, useState, type KeyboardEvent, type Ref } from "react";
import type { UiProfile } from "../api.ts";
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
  /** The parent owns opening focus and returning to the row that opened this panel. */
  headingRef?: Ref<HTMLHeadingElement>;
  id?: string;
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
  const [proxyCopied, setProxyCopied] = useState(false);
  const [focusBusy, setFocusBusy] = useState(false);
  const [confirmRegenerate, setConfirmRegenerate] = useState(false);
  const [regenBusy, setRegenBusy] = useState(false);
  const [regenFeedback, setRegenFeedback] = useState<{ tone: "success" | "error"; message: string } | null>(null);
  const copyTimer = useRef<number | null>(null);
  const activeProfileRef = useRef("");
  const profileId = profile?.id ?? "";
  activeProfileRef.current = profileId;
  const activeTab = selection?.profileId === profileId ? selection.tab : "overview";
  const tabbableTab = tabFocus?.profileId === profileId ? tabFocus.tab : activeTab;
  const content = useRef<HTMLDivElement>(null);

  useEffect(() => {
    setSelection(null);
    setTabFocus(null);
    setSavedNotesOverride(null);
    setProxyCopied(false);
    setFocusBusy(false);
    setConfirmRegenerate(false);
    setRegenBusy(false);
    setRegenFeedback(null);
  }, [profileId]);
  useEffect(() => {
    if (profile?.running) setConfirmRegenerate(false);
  }, [profile?.running]);
  useEffect(() => () => {
    if (copyTimer.current !== null && typeof window !== "undefined") window.clearTimeout(copyTimer.current);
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
