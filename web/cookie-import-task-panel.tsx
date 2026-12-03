import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type RefObject } from "react";
import { createPortal } from "react-dom";
import { COOKIE_IMPORT_REASONS, createCookieImportTask, postCookieImport, type CookieImportFormat, type CookieImportInput, type CookieImportSnapshot, type CookieImportTarget, type CookieImportTask, type CookieImportTaskOptions } from "./cookie-import-task.ts";
import { useTranslation } from "./i18n.tsx";
import { AppIcon, useDialogKeyboard } from "./ui-primitives.tsx";
import { MotionPresence } from "./desktop-motion.tsx";
import "./cookie-import-task.css";

export interface CookieDraftPreflight {
  status: "valid" | "invalid";
  validCount: number;
  domainCount: number;
  expiredCount: number;
  canStripExpired: boolean;
}

const INVALID_PREFLIGHT: CookieDraftPreflight = {
  status: "invalid",
  validCount: 0,
  domainCount: 0,
  expiredCount: 0,
  canStripExpired: false,
};

function normalizeExpirySeconds(raw: unknown): number | null {
  if (raw === undefined || raw === null || raw === "") return null;
  const num = Number(raw);
  if (!Number.isFinite(num) || num <= 0) return null;
  return num > 253_402_300_799 ? Math.floor(num / 1000) : num;
}

function isJsonCookieObject(entry: unknown): entry is Record<string, unknown> {
  if (!entry || typeof entry !== "object" || Array.isArray(entry)) return false;
  const record = entry as Record<string, unknown>;
  return typeof record.name === "string" && record.name.trim().length > 0
    && typeof record.domain === "string" && record.domain.trim().length > 0;
}

function isJsonCookieExpired(entry: Record<string, unknown>, nowSec: number): boolean {
  if (entry.session === true) return false;
  const expSec = normalizeExpirySeconds(entry.expirationDate ?? entry.expires);
  return expSec !== null && expSec < nowSec;
}

function normalizeDomainKey(domain: string): string {
  return domain.trim().toLowerCase().replace(/^\.+/, "");
}

/** Pure 0ms local cookie draft preflight. Never returns or echoes raw cookie names, domains, or values. */
export function inspectCookieDraft(
  format: "json" | "netscape",
  text: string,
  nowSec = Math.floor(Date.now() / 1000),
): CookieDraftPreflight {
  const trimmed = text.trim();
  if (!trimmed) return INVALID_PREFLIGHT;

  if (format === "json") {
    if (!trimmed.startsWith("[") && !trimmed.startsWith("{")) return INVALID_PREFLIGHT;
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      return INVALID_PREFLIGHT;
    }
    let items: unknown[];
    let canLosslesslyRewrite = false;
    if (Array.isArray(parsed)) {
      items = parsed;
      canLosslesslyRewrite = true;
    } else if (parsed && typeof parsed === "object" && Array.isArray((parsed as { cookies?: unknown }).cookies)) {
      items = (parsed as { cookies: unknown[] }).cookies;
      canLosslesslyRewrite = true;
    } else if (isJsonCookieObject(parsed)) {
      items = [parsed];
      canLosslesslyRewrite = true;
    } else {
      return INVALID_PREFLIGHT;
    }
    const domains = new Set<string>();
    let totalCount = 0;
    let expiredCount = 0;
    for (const item of items) {
      if (!isJsonCookieObject(item)) continue;
      totalCount++;
      domains.add(normalizeDomainKey(String(item.domain)));
      if (isJsonCookieExpired(item, nowSec)) expiredCount++;
    }
    if (totalCount === 0) return INVALID_PREFLIGHT;
    return {
      status: "valid",
      validCount: totalCount - expiredCount,
      domainCount: domains.size,
      expiredCount,
      canStripExpired: canLosslesslyRewrite && expiredCount > 0,
    };
  }

  const domains = new Set<string>();
  let totalCount = 0;
  let expiredCount = 0;
  for (const line of trimmed.split(/\r?\n/)) {
    const httpOnly = line.startsWith("#HttpOnly_");
    const body = httpOnly ? line.slice("#HttpOnly_".length) : line;
    if (!body.trim() || body.startsWith("#")) continue;
    const fields = body.split("\t");
    if (fields.length < 6) return INVALID_PREFLIGHT;
    const host = fields[0]?.trim() ?? "";
    const expiresRaw = fields[4]?.trim() ?? "";
    const name = fields[5]?.trim() ?? "";
    if (!host || !name) return INVALID_PREFLIGHT;
    totalCount++;
    domains.add(normalizeDomainKey(host));
    const expSec = normalizeExpirySeconds(expiresRaw);
    if (expSec !== null && expSec < nowSec) expiredCount++;
  }
  if (totalCount === 0) return INVALID_PREFLIGHT;
  return {
    status: "valid",
    validCount: totalCount - expiredCount,
    domainCount: domains.size,
    expiredCount,
    canStripExpired: expiredCount > 0,
  };
}

/** Losslessly remove expired cookies from a valid JSON or Netscape draft. */
export function stripExpiredCookiesFromDraft(
  format: "json" | "netscape",
  text: string,
  nowSec = Math.floor(Date.now() / 1000),
): string {
  const trimmed = text.trim();
  if (!trimmed) return text;

  if (format === "json") {
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      return text;
    }
    if (Array.isArray(parsed)) {
      const kept = parsed.filter((item) => !(isJsonCookieObject(item) && isJsonCookieExpired(item, nowSec)));
      return kept.length > 0 ? JSON.stringify(kept, null, 2) : "";
    }
    if (parsed && typeof parsed === "object" && Array.isArray((parsed as { cookies?: unknown }).cookies)) {
      const wrapper = parsed as Record<string, unknown> & { cookies: unknown[] };
      const kept = wrapper.cookies.filter((item) => !(isJsonCookieObject(item) && isJsonCookieExpired(item, nowSec)));
      return kept.length > 0 ? JSON.stringify({ ...wrapper, cookies: kept }, null, 2) : "";
    }
    if (isJsonCookieObject(parsed) && isJsonCookieExpired(parsed, nowSec)) {
      return "";
    }
    return text;
  }

  const eol = text.includes("\r\n") ? "\r\n" : "\n";
  const lines = text.split(/\r?\n/);
  const keptLines: string[] = [];
  let activeCookieLines = 0;
  for (const line of lines) {
    const httpOnly = line.startsWith("#HttpOnly_");
    const body = httpOnly ? line.slice("#HttpOnly_".length) : line;
    if (!body.trim() || body.startsWith("#")) {
      keptLines.push(line);
      continue;
    }
    const fields = body.split("\t");
    if (fields.length < 6) return text;
    const expSec = normalizeExpirySeconds(fields[4]?.trim() ?? "");
    if (expSec !== null && expSec < nowSec) continue;
    activeCookieLines++;
    keptLines.push(line);
  }
  return activeCookieLines > 0 ? keptLines.join(eol) : "";
}

export function useCookieImportTask(options: CookieImportTaskOptions = {}) {
  const latest = useRef(options); latest.current = options;
  const [task] = useState(() => createCookieImportTask({
    post: (ids, input) => (latest.current.post ?? postCookieImport)(ids, input),
    workspaceId: () => latest.current.workspaceId?.() ?? null,
    acquire: id => latest.current.acquire ? latest.current.acquire(id) : { release() {} },
    onSettled: snapshot => latest.current.onSettled?.(snapshot),
  }));
  const snapshot = useSyncExternalStore(task.subscribe, task.getSnapshot, task.getSnapshot);
  return { task, snapshot };
}

const FORMATS = { json: "JSON export", netscape: "cookies.txt", single: "Single cookie" } satisfies Record<CookieImportFormat, string>;
const STATUS = { sending: "Sending", succeeded: "Added", failed: "Not added", unconfirmed: "Needs confirmation" };

function rejectedAttempt(snapshot: CookieImportSnapshot) {
  const reason = snapshot.rows[0]?.reason;
  return (reason === "input-rejected" || reason === "request-rejected") && snapshot.rows.every(row => row.reason === reason) ? reason : null;
}

export interface CookieImportTaskPanelProps {
  snapshot: CookieImportSnapshot;
  onRetryFailed: () => void;
  onDismiss?: () => void;
  defaultExpanded?: boolean;
  headingRef?: RefObject<HTMLHeadingElement | null>;
}
export function CookieImportTaskPanel({ snapshot, onRetryFailed, onDismiss, defaultExpanded = false, headingRef }: CookieImportTaskPanelProps) {
  const { t, language } = useTranslation();
  const id = useId(), [expanded, setExpanded] = useState(defaultExpanded), [onlyAttention, setOnlyAttention] = useState(false), [requestedPage, setPage] = useState(0);
  const retryRef = useRef<HTMLButtonElement>(null), expandRef = useRef<HTMLButtonElement>(null), focusAfterRetry = useRef(false);
  const listRef = useRef<HTMLDivElement>(null);
  const busy = snapshot.phase === "sending" || snapshot.phase === "refreshing", summary = snapshot.summary;
  const rejection = rejectedAttempt(snapshot);
  const hasAttention = summary.failed > 0 || summary.unconfirmed > 0 || snapshot.refreshFailed;
  useEffect(() => { setPage(0); setOnlyAttention(false); }, [snapshot.batchId]);
  useLayoutEffect(() => { if (listRef.current) listRef.current.scrollTop = 0; }, [requestedPage, onlyAttention, snapshot.batchId]);
  useEffect(() => {
    if (busy || !focusAfterRetry.current) return;
    focusAfterRetry.current = false;
    const button = retryRef.current, document = button?.ownerDocument ?? expandRef.current?.ownerDocument;
    if (document && !expandRef.current?.closest('[hidden], [inert], [aria-hidden="true"]') && (document.activeElement === document.body || document.activeElement === button)) {
      (button && !button.disabled ? button : expandRef.current)?.focus({ preventScroll: true });
    }
  }, [busy, snapshot]);
  if (snapshot.phase === "idle" && !snapshot.blockedReason) return null;
  const filtered = snapshot.rows.filter(row => !onlyAttention || row.status === "failed" || row.status === "unconfirmed");
  const pages = Math.max(1, Math.ceil(filtered.length / 50)), page = Math.min(requestedPage, pages - 1);
  const title = snapshot.phase === "sending" ? "Importing cookies…" : snapshot.phase === "refreshing" ? "Refreshing cookie import results…"
    : summary.unconfirmed ? "Cookie import needs confirmation" : summary.failed ? "Cookie import needs review" : "Cookie import completed";
  return <section className={`cookie-import-task${hasAttention ? " has-attention" : ""}`} aria-labelledby={`${id}-title`} aria-busy={busy}>
    <header>
      <div className="cookie-import-title">
        <h2 id={`${id}-title`} ref={headingRef} tabIndex={headingRef ? -1 : undefined}>{t(title)}</h2>
        <p>{t("{count} environments · {format}", { count: summary.total.toLocaleString(language), format: snapshot.format ? t(FORMATS[snapshot.format]) : t("Cookie import") })}</p>
      </div>
      <div className="cookie-import-controls">
        <button ref={expandRef} type="button" className="btn xs ghost" aria-label={t(expanded ? "Hide cookie import details" : "View cookie import details")} aria-expanded={expanded} aria-controls={`${id}-details`} onClick={() => setExpanded(value => !value)}><AppIcon name={expanded ? "chevronUp" : "chevronDown"} className="sm" />{t("Details")}</button>
        {onDismiss && <button type="button" className="iconbtn" disabled={busy} aria-label={t("Dismiss cookie import result")} onClick={onDismiss}><AppIcon name="close" className="sm" /></button>}
      </div>
    </header>
    <div className="cookie-import-summary" role="status" aria-live="polite">
      <span><strong>{summary.succeeded.toLocaleString(language)}</strong>{t("Added")}</span>
      {summary.failed > 0 && <span><strong>{summary.failed.toLocaleString(language)}</strong>{t("Not added")}</span>}
      {summary.unconfirmed > 0 && <span><strong>{summary.unconfirmed.toLocaleString(language)}</strong>{t("Needs confirmation")}</span>}
      {snapshot.phase === "sending" && <span className="cookie-import-working"><i aria-hidden="true" />{t("Waiting for the local service…")}</span>}
      {snapshot.phase === "refreshing" && <span>{t("Refreshing environments…")}</span>}
    </div>
    {snapshot.blockedReason && <p className="cookie-import-alert" role="alert">{t(snapshot.blockedReason)}</p>}
    {rejection && <p className="cookie-import-alert" role="alert">{t(COOKIE_IMPORT_REASONS[rejection])}</p>}
    {summary.unconfirmed > 0 && <p className="cookie-import-alert" role="alert">{t(COOKIE_IMPORT_REASONS.unconfirmed)}</p>}
    {snapshot.refreshFailed && <p className="cookie-import-alert" role="alert">{t("The cookie request settled, but the environment list could not refresh. Refresh the list before reviewing pending cookies.")}</p>}
    <div id={`${id}-details`} hidden={!expanded} className="cookie-import-details">{expanded && <>
      {summary.cookieCount !== null && <p className="cookie-import-note">{t("{count} cookie(s) per successful environment: {now} open browser(s) now, {later} at next start.", { count: summary.cookieCount.toLocaleString(language), now: summary.live.toLocaleString(language), later: summary.nextStart.toLocaleString(language) })}</p>}
      {(summary.failed > 0 || summary.unconfirmed > 0 || onlyAttention) && <div className="cookie-import-filters"><button type="button" className="btn xs ghost" aria-pressed={!onlyAttention} onClick={() => { setOnlyAttention(false); setPage(0); }}>{t("All environments")}</button><button type="button" className="btn xs ghost" aria-pressed={onlyAttention} onClick={() => { setOnlyAttention(true); setPage(0); }}>{t("Needs review")}</button></div>}
      {filtered.length > 0 ? <div ref={listRef} className="cookie-import-list" tabIndex={0} role="region" aria-label={t("Cookie import environments")}><ul>{filtered.slice(page * 50, (page + 1) * 50).map(row => <li key={row.id} className={`cookie-import-row is-${row.status}`}><div><strong>{row.name ?? t("Environment {number}", { number: row.number })}</strong><span>{t(STATUS[row.status])}</span></div>{row.reason && row.reason !== rejection && row.reason !== "unconfirmed" && <p>{t(COOKIE_IMPORT_REASONS[row.reason])}</p>}{row.attempts > 1 && <small>{t("Attempt {count}", { count: row.attempts })}</small>}</li>)}</ul></div> : <p className="cookie-import-note">{t("No environments need review.")}</p>}
      {pages > 1 && <div className="cookie-import-pager"><button type="button" className="btn xs" disabled={page === 0} onClick={() => setPage(page - 1)}>{t("Previous")}</button><span>{t("Page {page} / {pages}", { page: page + 1, pages })}</span><button type="button" className="btn xs" disabled={page + 1 >= pages} onClick={() => setPage(page + 1)}>{t("Next")}</button></div>}
    </>}</div>
    {summary.retryable > 0 && <footer><button ref={retryRef} type="button" className="btn xs" disabled={busy} onClick={() => { focusAfterRetry.current = true; onRetryFailed(); }}>{t("Retry {count} failed environments", { count: summary.retryable.toLocaleString(language) })}</button><p>{t("Retry uses the original cookie input and only the failed environments. Successful environments are excluded.")}</p></footer>}
  </section>;
}

export interface CookieImportTaskDialogProps { open?: boolean; task: CookieImportTask; targets: readonly CookieImportTarget[]; onClose: () => void }
/** Keep the task in App, above this dialog: closing the dialog only hides it. */
export function CookieImportTaskDialog({ open = true, task, targets, onClose }: CookieImportTaskDialogProps) {
  const dialogRef = useRef<HTMLDivElement>(null), formatRef = useRef<HTMLInputElement>(null), resultRef = useRef<HTMLHeadingElement>(null);
  const live = useRef(open), previousOpen = useRef(false), session = useRef(0);
  live.current = open;
  if (open && !previousOpen.current) session.current++;
  previousOpen.current = open;
  const sessionId = session.current;
  useDialogKeyboard(dialogRef, open, onClose, () => formatRef.current ?? resultRef.current);
  if (typeof document === "undefined") return null;
  return createPortal(<MotionPresence present={open}>{() => <CookieImportTaskDialogSession key={sessionId} task={task} targets={targets} onClose={onClose} dialogRef={dialogRef} formatRef={formatRef} resultRef={resultRef} live={live} />}</MotionPresence>, document.body);
}

interface CookieImportSessionProps extends CookieImportTaskDialogProps {
  dialogRef: RefObject<HTMLDivElement | null>;
  formatRef: RefObject<HTMLInputElement | null>;
  resultRef: RefObject<HTMLHeadingElement | null>;
  live: RefObject<boolean>;
}

function CookieImportTaskDialogSession({ task, targets, onClose, dialogRef, formatRef, resultRef, live }: CookieImportSessionProps) {
  const { t, language } = useTranslation(), id = useId();
  const snapshot = useSyncExternalStore(task.subscribe, task.getSnapshot, task.getSnapshot);
  const [showingResult, setShowingResult] = useState(task.isBusy);
  const [submitted, setSubmitted] = useState(false), [format, setFormat] = useState<CookieImportFormat>("json");
  const [drafts, setDrafts] = useState({ json: "", netscape: "" });
  const emptyForm = { name: "", value: "", domain: targets.length === 1 ? targets[0]?.platform ?? "" : "", path: "/" };
  const [form, setForm] = useState(emptyForm);
  const submittedBatch = useRef<number | null>(null);
  const busy = snapshot.phase === "sending" || snapshot.phase === "refreshing";
  const text = format === "single" ? "" : drafts[format];
  const canSubmit = format === "single" ? !!form.name.trim() && !!form.domain.trim() && form.path.startsWith("/") : !!text.trim();
  const preflight = useMemo(
    () => (format === "json" || format === "netscape") && text.trim().length > 0 ? inspectCookieDraft(format, text) : null,
    [format, text],
  );
  const canStartAgain = showingResult && !busy && submittedBatch.current === snapshot.batchId && rejectedAttempt(snapshot) === "input-rejected";
  useEffect(() => {
    if (submittedBatch.current !== null && live.current) (showingResult ? resultRef.current : formatRef.current)?.focus({ preventScroll: true });
  }, [showingResult, formatRef, live, resultRef]);
  const send = () => {
    if (task.isBusy() || !canSubmit) return;
    const input: CookieImportInput = format === "single" ? { format, input: form } : { format, input: { text } };
    const before = task.getSnapshot().batchId;
    const operation = task.submit(targets, input);
    setSubmitted(true);
    const after = task.getSnapshot().batchId;
    if (after !== before) {
      submittedBatch.current = after;
      setDrafts({ json: "", netscape: "" });
      setForm(emptyForm);
      setShowingResult(true);
    }
    void operation;
  };
  return <div className="modal-backdrop cookie-import-backdrop"><div className="modal cookie-import-dialog" role="dialog" aria-modal="true" aria-labelledby={`${id}-title`} tabIndex={-1} ref={dialogRef}>
    <div className="modal-head">
      <span className="modal-title-icon"><AppIcon name="cookie" /></span>
      <h2 id={`${id}-title`}>{t("Import cookies")}</h2>
      <button type="button" className="modal-close" aria-label={t(busy ? "Hide cookie import window" : "Close")} onClick={onClose}><AppIcon name="close" className="sm" /></button>
    </div>
    <div className="modal-body">
      {showingResult ? <CookieImportTaskPanel snapshot={snapshot} headingRef={resultRef} onRetryFailed={() => { void task.retryFailed(); }} /> : <form id={`${id}-form`} onSubmit={event => { event.preventDefault(); send(); }}>
        <p className="cookie-import-target"><strong>{t("Target environments ({count} selected)", { count: targets.length.toLocaleString(language) })}</strong></p>
        {submitted && snapshot.blockedReason && <p className="cookie-import-alert" role="alert">{t(snapshot.blockedReason)}</p>}
        <fieldset className="cookie-import-fields" disabled={busy}>
          <legend>{t("Cookie format")}</legend>
          <div className="cookie-import-format">
            {(["json", "netscape", "single"] as const).map(option => <label key={option}>
              <input ref={format === option ? formatRef : undefined} type="radio" name={`${id}-format`} value={option} checked={format === option} onChange={() => setFormat(option)} />
              <span>{t(FORMATS[option])}</span>
            </label>)}
          </div>
          {format === "single" ? <div className="cookie-import-single">
            <label className="fld"><span>{t("Name")}</span><input autoComplete="off" spellCheck={false} value={form.name} onChange={event => setForm(value => ({ ...value, name: event.target.value }))} /></label>
            <label className="fld"><span>{t("Value")}</span><input type="password" autoComplete="off" value={form.value} onChange={event => setForm(value => ({ ...value, value: event.target.value }))} /></label>
            <label className="fld"><span>{t("Domain")}</span><input autoComplete="off" spellCheck={false} value={form.domain} placeholder="example.com" onChange={event => setForm(value => ({ ...value, domain: event.target.value }))} /></label>
            <label className="fld"><span>{t("Path")}</span><input autoComplete="off" spellCheck={false} value={form.path} onChange={event => setForm(value => ({ ...value, path: event.target.value }))} /></label>
          </div> : <>
            <label className="fld">
              <span>{t(format === "json" ? "Paste cookie JSON" : "Paste cookies.txt content")}</span>
              <textarea key={format} value={text} rows={6} spellCheck={false} autoComplete="off" onChange={event => setDrafts(value => ({ ...value, [format]: event.target.value }))} placeholder={format === "json" ? '[{"name":"session","value":"…","domain":"example.com","path":"/"}]' : t("Paste the tab-separated Netscape export here")} />
            </label>
            {preflight && (
              <div
                className={`cookie-import-preflight${preflight.status === "invalid" ? " is-warn" : preflight.expiredCount > 0 ? " has-expired" : " is-ok"}`}
                role="status"
                aria-label={t("Cookie preflight")}
                data-cookie-preflight={preflight.status}
              >
                {preflight.status === "invalid" ? (
                  <span className="cookie-import-preflight-hint">
                    <AppIcon name="info" className="sm" />
                    <span>{t("Check cookie format syntax before importing")}</span>
                  </span>
                ) : (
                  <>
                    <div className="cookie-import-preflight-stats">
                      <span className="cookie-import-preflight-stat is-valid" data-preflight-valid={preflight.validCount}>
                        {t("{count} valid", { count: preflight.validCount.toLocaleString(language) })}
                      </span>
                      <span className="cookie-import-preflight-stat" data-preflight-domains={preflight.domainCount}>
                        {t("{count} domains", { count: preflight.domainCount.toLocaleString(language) })}
                      </span>
                      {preflight.expiredCount > 0 && (
                        <span className="cookie-import-preflight-stat is-expired" data-preflight-expired={preflight.expiredCount}>
                          {t("{count} expired", { count: preflight.expiredCount.toLocaleString(language) })}
                        </span>
                      )}
                    </div>
                    {preflight.expiredCount > 0 && preflight.canStripExpired && (
                      <button
                        type="button"
                        className="btn xs ghost cookie-import-preflight-clean"
                        data-preflight-remove-expired
                        onClick={() => {
                          if (format !== "json" && format !== "netscape") return;
                          setDrafts(value => ({
                            ...value,
                            [format]: stripExpiredCookiesFromDraft(format, value[format]),
                          }));
                        }}
                      >
                        {t("Remove {count} expired", { count: preflight.expiredCount.toLocaleString(language) })}
                      </button>
                    )}
                  </>
                )}
              </div>
            )}
          </>}
        </fieldset>
        <div className="cookie-import-form-notes">
          <p className="cookie-import-timing"><AppIcon name="alert" className="sm" />{t("Open browsers get cookies now. Closed environments keep them for their next start.")}</p>
          <p>{t("Cookie values stay private. They are never included in result messages.")}</p>
        </div>
      </form>}
    </div>
    <div className="modal-foot">
      <button className="btn ghost" type="button" onClick={onClose}>{t(busy ? "Hide window · import continues" : "Close")}</button>
      {!showingResult && <button form={`${id}-form`} type="submit" className="btn primary" disabled={busy || !canSubmit}>{t("Import cookies")}</button>}
      {canStartAgain && <button type="button" className="btn primary" onClick={() => { setSubmitted(false); setShowingResult(false); }}>{t("New import")}</button>}
    </div>
  </div></div>;
}
