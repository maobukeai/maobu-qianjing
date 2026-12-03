import * as React from "react";
import { useEffect, useId, useRef, useState } from "react";
import {
  exportDiagnosticsBundle,
  runDiagnosticsCheck,
  triggerBlobDownload,
  type DesktopDiagnosticProbe,
  type DiagnosticCheckResult,
  type DiagnosticStatus,
  type DiagnosticsSnapshot,
  type SystemDiagnosticReport,
} from "./diagnostics-api.ts";
import { copyPlainText } from "./features/copy-field.tsx";
import { useTranslation } from "./i18n.tsx";
import { AppIcon } from "./ui-primitives.tsx";
import "./diagnostics-box.css";

export interface DiagnosticsBoxProps {
  /** Optional callback notified after a diagnostic run completes (e.g. onboarding checklist). */
  onDiagnosticsRun?: (report: SystemDiagnosticReport) => void;
}

function sanitizeMarkdownCell(value: string): string {
  return value.replace(/\r?\n/g, " ").replace(/\|/g, "\\|").trim();
}

/**
 * Formats an already-redacted diagnostic report into a compact Markdown summary
 * safe to paste into GitHub issues or support chats (never containing paths,
 * usernames, IPs, cookies, or secrets).
 */
export function formatRedactedDiagnosticMarkdown(report: SystemDiagnosticReport): string {
  const osCheck = report.checks.find((check) => check.id === "webview2_os");
  const details = osCheck?.details ?? {};
  const probe = (details.desktopProbe && typeof details.desktopProbe === "object"
    ? details.desktopProbe
    : null) as DesktopDiagnosticProbe | null;

  const osName = typeof probe?.osName === "string" ? probe.osName : typeof details.osName === "string" ? details.osName : null;
  const osVersion = typeof probe?.osVersion === "string" ? probe.osVersion : null;
  const webview2Version = typeof probe?.webview2Version === "string" ? probe.webview2Version : null;
  const backdropKind = typeof probe?.backdropKind === "string"
    ? probe.backdropKind
    : typeof details.backdropKind === "string"
      ? details.backdropKind
      : null;
  const logicalCpus = typeof probe?.logicalCpus === "number"
    ? probe.logicalCpus
    : typeof details.logicalCpus === "number"
      ? details.logicalCpus
      : null;
  const monitorCount = typeof probe?.monitorCount === "number"
    ? probe.monitorCount
    : typeof details.monitorCount === "number"
      ? details.monitorCount
      : null;

  const envParts: string[] = [];
  if (osName) envParts.push(osVersion ? `${osName} ${osVersion}` : osName);
  if (webview2Version) envParts.push(`WebView2 ${webview2Version}`);
  if (backdropKind) envParts.push(`Backdrop ${backdropKind}`);
  if (logicalCpus !== null) envParts.push(`${logicalCpus} logical CPUs`);
  if (monitorCount !== null) envParts.push(`${monitorCount} ${monitorCount === 1 ? "monitor" : "monitors"}`);

  const lines: string[] = [
    "# Maobu Browser — Redacted System Diagnostics",
    "",
    `- **App version**: v${report.appVersion}`,
    `- **Generated at**: ${report.generatedAt}`,
    `- **Host**: ${report.platform} / ${report.arch} (${report.desktopAvailable ? "desktop" : "standalone"})`,
    ...(envParts.length ? [`- **Environment**: ${envParts.join(" · ")}`] : []),
    `- **Overall status**: ${report.overallStatus.toUpperCase()} (Pass: ${report.summary.pass}, Warn: ${report.summary.warn}, Fail: ${report.summary.fail}, Skipped: ${report.summary.skipped})`,
    "",
    "## Checks",
    "",
    "| Check | Status | Duration | Summary |",
    "| --- | --- | --- | --- |",
  ];

  for (const check of report.checks) {
    lines.push(
      `| ${sanitizeMarkdownCell(check.title)} | ${check.status.toUpperCase()} | ${check.durationMs} ms | ${sanitizeMarkdownCell(check.summary)} |`,
    );
  }

  const recommendations = report.checks.flatMap((check) =>
    (check.recommendations ?? []).map((rec) => `- **${check.title}**: ${rec.replace(/\r?\n/g, " ").trim()}`),
  );
  if (recommendations.length) {
    lines.push("", "## Recommendations", "", ...recommendations);
  }

  return lines.join("\n");
}

function statusBadgeLabel(status: DiagnosticStatus, t: (key: string) => string): string {
  switch (status) {
    case "pass":
      return t("Passed");
    case "warn":
      return t("Warning");
    case "fail":
      return t("Failed");
    case "skipped":
      return t("Skipped");
  }
}

export function DiagnosticsBox({ onDiagnosticsRun }: DiagnosticsBoxProps) {
  const { t, language } = useTranslation();
  const id = useId();
  const [snapshot, setSnapshot] = useState<DiagnosticsSnapshot | null>(null);
  const report = snapshot?.report;
  const [includeMcpProbe, setIncludeMcpProbe] = useState(false);
  const [includeLogs, setIncludeLogs] = useState(true);
  const [running, setRunning] = useState(false);
  const [exporting, setExporting] = useState<"zip" | "json" | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [exportNotice, setExportNotice] = useState<string | null>(null);
  const [copiedSummary, setCopiedSummary] = useState(false);
  const [previewOpen, setPreviewOpen] = useState(false);
  const [expandedChecks, setExpandedChecks] = useState<Record<string, boolean>>({});
  const operation = useRef(false);
  const copyTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const busy = running || exporting !== null;

  useEffect(() => {
    return () => {
      if (copyTimer.current !== null) clearTimeout(copyTimer.current);
    };
  }, []);

  const handleCopySummary = async () => {
    if (!report) return;
    setError(null);
    try {
      await copyPlainText(formatRedactedDiagnosticMarkdown(report));
      setCopiedSummary(true);
      setExportNotice(t("Copied redacted summary"));
      if (copyTimer.current !== null) clearTimeout(copyTimer.current);
      copyTimer.current = setTimeout(() => {
        setCopiedSummary(false);
        copyTimer.current = null;
      }, 2000);
    } catch {
      setCopiedSummary(false);
      setError("Could not copy redacted summary.");
    }
  };

  const handleRun = async () => {
    if (operation.current) return;
    operation.current = true;
    setRunning(true);
    setError(null);
    setExportNotice(null);
    try {
      const next = await runDiagnosticsCheck({ includeMcpProbe });
      setSnapshot(next);
      onDiagnosticsRun?.(next.report);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Diagnostics run failed.");
    } finally {
      operation.current = false;
      setRunning(false);
    }
  };

  const handleExport = async (format: "zip" | "json") => {
    if (operation.current) return;
    operation.current = true;
    setExporting(format);
    setError(null);
    setExportNotice(null);
    try {
      const result = await exportDiagnosticsBundle({
        format,
        includeMcpProbe,
        includeLogs,
        reportId: snapshot?.reportId,
      });
      triggerBlobDownload(result.blob, result.fileName);
      setExportNotice(
        t("Exported {fileName} ({kb} KB).", {
          fileName: result.fileName,
          kb: Math.max(1, Math.round(result.bytes / 1024)),
        }),
      );
    } catch (err) {
      setError(err instanceof Error ? err.message : "Diagnostics export failed.");
    } finally {
      operation.current = false;
      setExporting(null);
    }
  };

  const toggleCheck = (id: string) => {
    setExpandedChecks((prev) => ({ ...prev, [id]: !prev[id] }));
  };

  return (
    <section className="settings-card diagnostics-box" aria-labelledby={`${id}-heading`} data-diagnostics-box="true">
      <header>
        <AppIcon name="terminal" className="sm" />
        <h2 id={`${id}-heading`}>{t("One-click system diagnostics")}</h2>
        {report && (
          <span className={`chip diag-status-${report.overallStatus}`}>
            {statusBadgeLabel(report.overallStatus, t)}
          </span>
        )}
      </header>
      <div className="card-body">
        <div className="diag-controls diag-run-controls">
          <button
            type="button"
            className="btn primary"
            aria-disabled={busy || undefined}
            onClick={() => void handleRun()}
          >
            <AppIcon name="refresh" className="sm" />
            {running ? t("Running 6 checks…") : t("Run diagnostics")}
          </button>
          <label className="diag-option">
            <input
              type="checkbox"
              checked={includeMcpProbe}
              disabled={busy}
              onChange={(event) => setIncludeMcpProbe(event.target.checked)}
            />
            <span>{t("Include read-only MCP handshake (up to 8s)")}</span>
          </label>
        </div>

        <div className="sr-only" role="status">
          {running ? t("Running 6 checks…")
            : exporting ? t(exporting === "zip" ? "Exporting ZIP…" : "Exporting JSON…")
            : report && !error && !exportNotice ? t("Diagnostics complete.") : ""}
        </div>

        {error && (
          <div className="diag-alert fail" role="alert">
            <AppIcon name="alert" className="sm" />
            <span>{t(error)}</span>
          </div>
        )}
        {exportNotice && (
          <div className="diag-alert pass" role="status">
            <AppIcon name="check" className="sm" />
            <span>{exportNotice}</span>
          </div>
        )}

        {report && <div className="diag-summary-bar" data-diag-summary="true">
          <div className="diag-summary-counts">
            <span>{t("Passed: {count}", { count: report.summary.pass })}</span>
            <span className={report.summary.warn ? "diag-count-warn" : undefined}>{t("Warnings: {count}", { count: report.summary.warn })}</span>
            <span className={report.summary.fail ? "diag-count-fail" : undefined}>{t("Failed: {count}", { count: report.summary.fail })}</span>
            <span>{t("Skipped: {count}", { count: report.summary.skipped })}</span>
          </div>
          <div className="diag-summary-meta">
            <time dateTime={report.generatedAt}>
              {t("Last checked {time}", {
                time: new Date(report.generatedAt).toLocaleString(language, { dateStyle: "medium", timeStyle: "medium" }),
              })}
            </time>
            <span className="diag-version-meta">v{report.appVersion}</span>
          </div>
        </div>}

        <div className="diag-export-area">
          <fieldset className="diag-export">
            <legend><AppIcon name="lock" className="sm" />{t("Redacted export")}</legend>
            <div className="diag-controls">
              <button type="button" className="btn" aria-label={t("Export redacted ZIP")} aria-disabled={busy || undefined} onClick={() => void handleExport("zip")}>
                <AppIcon name="import" className="sm" />
                {exporting === "zip" ? t("Exporting ZIP…") : "ZIP"}
              </button>
              <button type="button" className="btn" aria-label={t("Export redacted JSON")} aria-disabled={busy || undefined} onClick={() => void handleExport("json")}>
                <AppIcon name="import" className="sm" />
                {exporting === "json" ? t("Exporting JSON…") : "JSON"}
              </button>
              {report && (
                <button
                  type="button"
                  className={`btn diag-copy-summary-btn${copiedSummary ? " is-copied" : ""}`}
                  aria-disabled={busy || undefined}
                  onClick={() => void handleCopySummary()}
                >
                  <AppIcon name={copiedSummary ? "check" : "copy"} className="sm" />
                  {copiedSummary ? t("Copied redacted summary") : t("Copy redacted summary")}
                </button>
              )}
            </div>
            <label className="diag-option">
              <input type="checkbox" checked={includeLogs} disabled={busy} onChange={(event) => setIncludeLogs(event.target.checked)} />
              <span>{t("Include redacted sidecar & panic log tails in ZIP (<= 2 MiB)")}</span>
            </label>
          </fieldset>
          <details className="diag-scope">
            <summary>{t("Checks and export privacy")}</summary>
            <p>{t("Verify WebView2 & OS, loopback ports, SQLite integrity, browser kernel SHA-256 hashes, disk space, and MCP readiness.")}</p>
            <p>{t("Strict redaction: exports never include profile records, passwords, cookies, proxy credentials, public IPs, CDP URLs, or local usernames.")}</p>
          </details>
        </div>

        {report && (
          <>
            <ul className="diag-check-list" role="list">
              {report.checks.map((check: DiagnosticCheckResult) => {
                const expanded = !!expandedChecks[check.id];
                const detailId = `${id}-${check.id}-details`;
                return (
                  <li
                    key={check.id}
                    className={`diag-check-item diag-item-${check.status}`}
                    data-diag-check={check.id}
                  >
                    <div className="diag-check-head">
                      <div className="diag-check-copy">
                        <strong>{t(check.title)}</strong>
                        <p>{check.summary}</p>
                      </div>
                      <div className="diag-check-meta">
                        <span className={`diag-pill diag-status-${check.status}`}>{statusBadgeLabel(check.status, t)}</span>
                        <span className="diag-duration">{check.durationMs} ms</span>
                        <button
                          type="button"
                          className="btn xs ghost"
                          aria-expanded={expanded}
                          aria-controls={expanded ? detailId : undefined}
                          onClick={() => toggleCheck(check.id)}
                        >
                          {expanded ? t("Hide details") : t("Details")}
                        </button>
                      </div>
                    </div>
                    {check.recommendations && check.recommendations.length > 0 && (
                      <ul className="diag-recs">
                        {check.recommendations.map((rec, idx) => (
                          <li key={idx}>{rec}</li>
                        ))}
                      </ul>
                    )}
                    {expanded && (
                      <pre id={detailId} className="diag-detail-pre" tabIndex={0} role="region" aria-label={t(check.title)}>
                        {JSON.stringify(check.details, null, 2)}
                      </pre>
                    )}
                  </li>
                );
              })}
            </ul>

            <div className="diag-preview-box">
              <button
                type="button"
                className="diag-preview-toggle"
                aria-expanded={previewOpen}
                aria-controls={previewOpen ? `${id}-preview` : undefined}
                onClick={() => setPreviewOpen((open) => !open)}
              >
                <span>{t("Preview redacted JSON before export")}</span>
                <AppIcon name={previewOpen ? "chevronUp" : "chevronDown"} className="sm" />
              </button>
              {previewOpen && (
                <pre id={`${id}-preview`} className="diag-preview-pre" tabIndex={0} role="region" aria-label={t("Preview redacted JSON before export")} data-diag-json-preview="true">
                  {JSON.stringify(report, null, 2)}
                </pre>
              )}
            </div>
          </>
        )}
      </div>
    </section>
  );
}
