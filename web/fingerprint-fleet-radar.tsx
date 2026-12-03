import { useTranslation } from "./i18n.tsx";
import type {
  FingerprintFleetFinding,
  FingerprintFleetFindingCode,
  FingerprintFleetSummary,
  FleetHealAction,
} from "./settings-api.ts";
import { AppIcon } from "./ui-primitives.tsx";
import "./fingerprint-fleet-radar.css";

export interface FleetHealFeedback {
  tone: "success" | "info" | "error";
  message: string;
}

export interface FingerprintFleetRadarProps {
  fleet: FingerprintFleetSummary;
  busy?: boolean;
  healingAction?: FleetHealAction | null;
  healFeedback?: FleetHealFeedback | null;
  onHeal: (action: FleetHealAction) => void;
  onSelectProfile?: (profileId: string) => void;
  profileNames?: ReadonlyMap<string, string>;
}

const FINDING_TITLES: Record<FingerprintFleetFindingCode, string> = {
  seed_collision: "Duplicate fingerprint seeds",
  shared_proxy_same_platform: "Shared proxy on same platform",
  geo_locale_mismatch: "Timezone and locale drift",
  legacy_engine: "Legacy Chromium engine detected",
  unverified_profile: "Unverified browser profiles",
  software_renderer: "Software WebGL renderer detected",
};

const SEVERITY_LABELS: Record<FingerprintFleetFinding["severity"], string> = {
  critical: "Critical",
  warning: "Warning",
  info: "Info",
};

const ACTION_LABELS: Record<Exclude<FleetHealAction, "heal-all">, string> = {
  "reseed-collisions": "Reseed collisions",
  "align-locales": "Align geo-locales",
  "upgrade-chromium155": "Upgrade to Chromium 155",
};

function gradeTone(grade: FingerprintFleetSummary["grade"]): "elite" | "good" | "warn" | "critical" {
  if (grade === "S+") return "elite";
  if (grade === "A") return "good";
  if (grade === "B") return "warn";
  return "critical";
}

function healableCountFor(
  fleet: FingerprintFleetSummary,
  action: Exclude<FleetHealAction, "heal-all">,
): number {
  if (action === "reseed-collisions") return fleet.healable.reseedCollisions;
  if (action === "align-locales") return fleet.healable.alignLocales;
  return fleet.healable.upgradeChromium155;
}

/**
 * Workspace-wide anti-association fleet radar with SVG health gauge, KPI grid,
 * targeted auto-heal actions, and actionable risk findings.
 * Strictly uses <button> controls (never <input type="checkbox">) to avoid interfering
 * with FingerprintsPanel's attention filter checkbox.
 */
export function FingerprintFleetRadar({
  fleet,
  busy = false,
  healingAction = null,
  healFeedback = null,
  onHeal,
  onSelectProfile,
  profileNames,
}: FingerprintFleetRadarProps) {
  const { t } = useTranslation();
  const clampedScore = Math.max(0, Math.min(100, Math.round(fleet.score)));
  const tone = gradeTone(fleet.grade);
  const radius = 44;
  const circumference = 2 * Math.PI * radius;
  const dashOffset = circumference * (1 - clampedScore / 100);

  const totalHealable =
    fleet.healable.reseedCollisions +
    fleet.healable.alignLocales +
    fleet.healable.upgradeChromium155;
  const uniqueRatio = fleet.totalProfiles > 0
    ? Math.min(100, Math.round((fleet.uniqueSeeds / fleet.totalProfiles) * 100))
    : 100;
  const sharedOrLegacyTotal = fleet.sharedProxySamePlatformCount + fleet.legacyEngineCount;
  const criticalCount = fleet.findings.filter(item => item.severity === "critical").length;
  const warningCount = fleet.findings.filter(item => item.severity === "warning").length;

  return (
    <section
      className={`fleet-radar is-${tone}`}
      aria-labelledby="fleet-radar-title"
      data-fleet-grade={fleet.grade}
      data-fleet-score={clampedScore}
    >
      <div className="fleet-radar-hero">
        <div className="fleet-radar-gauge" aria-label={t("Fleet health score {score} out of 100, grade {grade}", { score: clampedScore, grade: fleet.grade })}>
          <svg className="fleet-radar-ring" viewBox="0 0 108 108" aria-hidden="true">
            <circle className="fleet-radar-ring-track" cx="54" cy="54" r={radius} />
            <circle
              className="fleet-radar-ring-progress"
              cx="54"
              cy="54"
              r={radius}
              strokeDasharray={circumference.toFixed(2)}
              strokeDashoffset={dashOffset.toFixed(2)}
              transform="rotate(-90 54 54)"
            />
          </svg>
          <div className="fleet-radar-gauge-center">
            <strong className="fleet-radar-score">{clampedScore}</strong>
            <span className={`fleet-radar-grade is-${tone}`}>{fleet.grade}</span>
          </div>
        </div>

        <div className="fleet-radar-summary">
          <div className="fleet-radar-title-row">
            <span className="fleet-radar-eyebrow">
              <AppIcon name="shieldCheck" className="sm" />
              <span>{t("Anti-association fleet radar")}</span>
            </span>
            <span className="fleet-radar-scanned">
              {t("{count} environments scanned", { count: fleet.totalProfiles })}
            </span>
          </div>
          <h3 id="fleet-radar-title">
            {fleet.findings.length === 0
              ? t("All scanned environments pass fleet anti-association checks")
              : criticalCount > 0
                ? t("{count} critical anti-association risks need immediate attention", { count: criticalCount })
                : warningCount > 0
                  ? t("{count} fleet hygiene warnings ready to auto-heal", { count: warningCount })
                  : t("{count} fleet advisories available for review", { count: fleet.findings.length })}
          </h3>
          <p className="fleet-radar-subtitle">
            {t("Detects seed collisions, geo-locale drift, same-platform shared proxies, and legacy runtimes across the entire workspace.")}
          </p>
          {fleet.healable.runningBlocked > 0 && (
            <p className="fleet-radar-running-note" role="status">
              <AppIcon name="info" className="sm" />
              <span>
                {t("{count} running environment(s) must be stopped before auto-healing.", {
                  count: fleet.healable.runningBlocked,
                })}
              </span>
            </p>
          )}
        </div>

        <div className="fleet-radar-hero-cta">
          <button
            type="button"
            className="btn primary fleet-radar-heal-all-btn"
            disabled={busy || totalHealable === 0}
            aria-busy={healingAction === "heal-all"}
            data-fleet-action="heal-all"
            onClick={() => onHeal("heal-all")}
          >
            <AppIcon name="sync" className="sm" />
            <span>
              {healingAction === "heal-all"
                ? t("Auto-healing fleet…")
                : t("Auto-heal fleet")}
            </span>
            {totalHealable > 0 && <span className="fleet-radar-btn-pill">{totalHealable}</span>}
          </button>
          <span className="fleet-radar-cta-hint">
            {totalHealable > 0
              ? t("{count} stopped environment fix(es) ready", { count: totalHealable })
              : t("No stopped auto-heal fixes pending")}
          </span>
        </div>
      </div>

      <div className="fleet-radar-kpis" role="list" aria-label={t("Fleet health metrics")}>
        <article className={`fleet-kpi ${fleet.seedCollisionCount === 0 ? "is-ok" : "is-danger"}`} role="listitem" data-kpi="unique-seeds">
          <div className="fleet-kpi-head">
            <span>{t("Unique zero-collision seeds")}</span>
            <AppIcon name="fingerprint" className="sm" />
          </div>
          <strong className="fleet-kpi-value">
            {fleet.uniqueSeeds}
            <span className="fleet-kpi-denom"> / {fleet.totalProfiles}</span>
          </strong>
          <div className="fleet-kpi-bar" aria-hidden="true">
            <span style={{ width: `${uniqueRatio}%` }} />
          </div>
        </article>

        <article className={`fleet-kpi ${fleet.seedCollisionCount > 0 ? "is-danger" : "is-ok"}`} role="listitem" data-kpi="seed-collisions">
          <div className="fleet-kpi-head">
            <span>{t("Seed collisions")}</span>
            <AppIcon name="alert" className="sm" />
          </div>
          <strong className="fleet-kpi-value">{fleet.seedCollisionCount}</strong>
          <span className="fleet-kpi-sub">
            {fleet.seedCollisionCount > 0
              ? t("Duplicate seeds increase cross-profile correlation")
              : t("Zero duplicate seeds across workspace")}
          </span>
        </article>

        <article className={`fleet-kpi ${fleet.geoLocaleMismatchCount > 0 ? "is-warn" : "is-ok"}`} role="listitem" data-kpi="geo-locale">
          <div className="fleet-kpi-head">
            <span>{t("Geo-locale drift")}</span>
            <AppIcon name="globe" className="sm" />
          </div>
          <strong className="fleet-kpi-value">{fleet.geoLocaleMismatchCount}</strong>
          <span className="fleet-kpi-sub">
            {fleet.geoLocaleMismatchCount > 0
              ? t("Timezone and browser language diverge")
              : t("All timezones aligned with locales")}
          </span>
        </article>

        <article className={`fleet-kpi ${fleet.sharedProxySamePlatformCount > 0 ? "is-danger" : fleet.legacyEngineCount > 0 ? "is-warn" : "is-ok"}`} role="listitem" data-kpi="proxy-legacy">
          <div className="fleet-kpi-head">
            <span>{t("Shared proxy & legacy engine")}</span>
            <AppIcon name="cpu" className="sm" />
          </div>
          <strong className="fleet-kpi-value">{sharedOrLegacyTotal}</strong>
          <span className="fleet-kpi-sub">
            {t("Shared proxy: {proxy} · Legacy engine: {legacy}", {
              proxy: fleet.sharedProxySamePlatformCount,
              legacy: fleet.legacyEngineCount,
            })}
          </span>
        </article>
      </div>

      <div className="fleet-radar-actions" role="group" aria-label={t("Targeted fleet healing actions")}>
        <button
          type="button"
          className="btn xs fleet-radar-action-btn"
          disabled={busy || fleet.healable.reseedCollisions === 0}
          aria-busy={healingAction === "reseed-collisions"}
          data-fleet-action="reseed-collisions"
          onClick={() => onHeal("reseed-collisions")}
        >
          <AppIcon name="fingerprint" className="sm" />
          <span>{healingAction === "reseed-collisions" ? t("Reseeding…") : t("Reseed collisions")}</span>
          <span className="fleet-radar-count">{fleet.healable.reseedCollisions}</span>
        </button>

        <button
          type="button"
          className="btn xs fleet-radar-action-btn"
          disabled={busy || fleet.healable.alignLocales === 0}
          aria-busy={healingAction === "align-locales"}
          data-fleet-action="align-locales"
          onClick={() => onHeal("align-locales")}
        >
          <AppIcon name="globe" className="sm" />
          <span>{healingAction === "align-locales" ? t("Aligning…") : t("Align geo-locales")}</span>
          <span className="fleet-radar-count">{fleet.healable.alignLocales}</span>
        </button>

        <button
          type="button"
          className="btn xs fleet-radar-action-btn"
          disabled={busy || fleet.healable.upgradeChromium155 === 0}
          aria-busy={healingAction === "upgrade-chromium155"}
          data-fleet-action="upgrade-chromium155"
          onClick={() => onHeal("upgrade-chromium155")}
        >
          <AppIcon name="cpu" className="sm" />
          <span>{healingAction === "upgrade-chromium155" ? t("Upgrading…") : t("Upgrade to Chromium 155")}</span>
          <span className="fleet-radar-count">{fleet.healable.upgradeChromium155}</span>
        </button>
      </div>

      {healFeedback && (
        <div
          className={`fleet-radar-feedback is-${healFeedback.tone}`}
          role={healFeedback.tone === "error" ? "alert" : "status"}
        >
          <AppIcon name={healFeedback.tone === "error" ? "alert" : healFeedback.tone === "success" ? "check" : "info"} className="sm" />
          <span>{healFeedback.message}</span>
        </div>
      )}

      <div className="fleet-radar-findings-wrap">
        <div className="fleet-radar-findings-head">
          <h4>{t("Risk findings")}</h4>
          <span className="fleet-radar-findings-count">
            {t("{count} finding(s)", { count: fleet.findings.length })}
          </span>
        </div>

        {fleet.findings.length === 0 ? (
          <div className="fleet-radar-clean">
            <AppIcon name="shieldCheck" className="sm" />
            <span>{t("Zero fleet-wide anti-association risks detected.")}</span>
          </div>
        ) : (
          <div className="fleet-radar-findings" role="list">
            {fleet.findings.map((finding, index) => {
              const action = finding.healAction;
              const healableForAction = action ? healableCountFor(fleet, action) : 0;
              const visibleProfiles = finding.profileIds.slice(0, 4);
              const overflowCount = Math.max(0, finding.profileIds.length - visibleProfiles.length);

              return (
                <article
                  className={`fleet-finding is-${finding.severity}`}
                  key={`${finding.code}-${index}`}
                  role="listitem"
                  data-finding-code={finding.code}
                  data-finding-severity={finding.severity}
                >
                  <div className="fleet-finding-main">
                    <div className="fleet-finding-title-row">
                      <span className={`fleet-severity-badge is-${finding.severity}`}>
                        {t(SEVERITY_LABELS[finding.severity])}
                      </span>
                      <strong>{t(FINDING_TITLES[finding.code])}</strong>
                      <span className="fleet-finding-affected">
                        {t("{count} environments", { count: finding.profileIds.length })}
                      </span>
                    </div>
                    <p className="fleet-finding-detail">{finding.detail}</p>
                    {visibleProfiles.length > 0 && (
                      <div className="fleet-finding-profiles">
                        {visibleProfiles.map(profileId => {
                          const label = profileNames?.get(profileId) || profileId;
                          return onSelectProfile ? (
                            <button
                              key={profileId}
                              type="button"
                              className="fleet-profile-chip"
                              disabled={busy}
                              onClick={() => onSelectProfile(profileId)}
                            >
                              {label}
                            </button>
                          ) : (
                            <span key={profileId} className="fleet-profile-chip is-static">
                              {label}
                            </span>
                          );
                        })}
                        {overflowCount > 0 && (
                          <span className="fleet-profile-overflow">
                            {t("+{count} more", { count: overflowCount })}
                          </span>
                        )}
                      </div>
                    )}
                  </div>
                  {action && (
                    <div className="fleet-finding-cta">
                      <button
                        type="button"
                        className="btn xs"
                        disabled={busy || healableForAction === 0}
                        aria-busy={healingAction === action}
                        data-finding-heal={action}
                        onClick={() => onHeal(action)}
                      >
                        {t(ACTION_LABELS[action])}
                      </button>
                    </div>
                  )}
                </article>
              );
            })}
          </div>
        )}
      </div>
    </section>
  );
}
