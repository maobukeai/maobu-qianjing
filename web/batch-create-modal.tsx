import { useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import {
  batchCreateProfiles,
  previewBatchCreateProfiles,
  type BatchArchetypeMode,
  type BatchCreatePreviewRow,
  type BatchCreateProfilesInput,
  type BatchCreateProfilesResponse,
  type BatchCreateRowRisk,
  type BatchProxyBindMode,
  type PersonaArchetypeId,
} from "./api.ts";
import { useTranslation } from "./i18n.tsx";
import { fetchProxyVault } from "./proxy-vault-api.ts";
import { AppIcon, ModalDialog } from "./ui-primitives.tsx";
import "./batch-create-modal.css";

export const BATCH_COUNT_PRESETS = [5, 10, 20, 50] as const;
export const BATCH_NAME_TOKENS = ["{index}", "{platform}", "{os}"] as const;

export interface BatchArchetypeOption {
  readonly value: BatchArchetypeMode;
  readonly label: string;
  readonly group: "matrix" | "single";
}

export const BATCH_ARCHETYPE_OPTIONS: readonly BatchArchetypeOption[] = [
  { value: "diverse-desktop", label: "Diverse desktop mix (all 6)", group: "matrix" },
  { value: "diverse-windows", label: "Windows matrix (3 devices)", group: "matrix" },
  { value: "diverse-mac", label: "macOS matrix (2 devices)", group: "matrix" },
  { value: "win-workstation-rtx", label: "Win · RTX Workstation", group: "single" },
  { value: "win-mainstream-office", label: "Win · Office Laptop", group: "single" },
  { value: "win-gaming-amd", label: "Win · AMD Desktop", group: "single" },
  { value: "mac-apple-silicon", label: "macOS · Apple Silicon", group: "single" },
  { value: "mac-retina-studio", label: "macOS · Mac Studio", group: "single" },
  { value: "linux-dev-workstation", label: "Linux · Dev Box", group: "single" },
];

const ARCHETYPE_SHORT_LABELS: Readonly<Record<PersonaArchetypeId, string>> = {
  "win-workstation-rtx": "RTX Workstation",
  "win-mainstream-office": "Office Laptop",
  "win-gaming-amd": "AMD Desktop",
  "mac-apple-silicon": "Apple Silicon",
  "mac-retina-studio": "Mac Studio",
  "linux-dev-workstation": "Linux Dev Box",
};

const OS_DISPLAY_LABELS: Readonly<Record<"windows" | "macos" | "linux", string>> = {
  windows: "Win",
  macos: "macOS",
  linux: "Linux",
};

export function clampBatchCount(value: number): number {
  if (!Number.isFinite(value)) return 1;
  return Math.max(1, Math.min(100, Math.trunc(value)));
}

export function clampBatchStartNumber(value: number): number {
  if (!Number.isFinite(value)) return 1;
  return Math.max(1, Math.min(99999, Math.trunc(value)));
}

export function parseBatchTags(raw: string): string[] {
  const seen = new Set<string>();
  const result: string[] = [];
  for (const part of raw.split(/[,，\r\n]+/)) {
    const tag = part.trim();
    if (!tag) continue;
    const key = tag.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    result.push(tag);
  }
  return result;
}

export interface BatchCreateModalProps {
  open: boolean;
  onClose: () => void;
  groups: string[];
  onCreated: (result: BatchCreateProfilesResponse) => void | Promise<void>;
}

function riskBadgeTone(risk: BatchCreateRowRisk, hasProxy: boolean): "ok" | "neutral" | "warn" | "danger" {
  if (risk === "same_platform_shared") return "danger";
  if (risk === "shared_proxy" || risk === "unassigned") return "warn";
  return hasProxy ? "ok" : "neutral";
}

function riskBadgeLabel(
  risk: BatchCreateRowRisk,
  hasProxy: boolean,
  t: (source: string) => string,
): string {
  switch (risk) {
    case "same_platform_shared":
      return t("Same-platform risk");
    case "shared_proxy":
      return t("Shared proxy");
    case "unassigned":
      return t("Unassigned");
    default:
      return hasProxy ? t("Isolated") : t("Direct");
  }
}

export function BatchCreateModal({
  open,
  onClose,
  groups,
  onCreated,
}: BatchCreateModalProps) {
  const { t } = useTranslation();
  const groupListId = useId();
  const vaultGroupListId = useId();
  const nameInputRef = useRef<HTMLInputElement | null>(null);
  const previewSeqRef = useRef(0);
  const lastRerollSeqRef = useRef(0);
  const submitGuardRef = useRef(false);

  const [count, setCount] = useState(10);
  const [countText, setCountText] = useState("10");
  const [startNumber, setStartNumber] = useState(1);
  const [startNumberText, setStartNumberText] = useState("1");
  const [namePattern, setNamePattern] = useState("Env-{index}");
  const [engine, setEngine] = useState<"chromium" | "firefox">("chromium");
  const [chromiumRuntime, setChromiumRuntime] = useState<"aliasmode" | "cloakbrowser">("aliasmode");
  const [archetypeMode, setArchetypeMode] = useState<BatchArchetypeMode>("diverse-desktop");
  const [group, setGroup] = useState("");
  const [platform, setPlatform] = useState("");
  const [tagsInput, setTagsInput] = useState("");
  const [proxyBindMode, setProxyBindMode] = useState<BatchProxyBindMode>("none");
  const [proxyVaultGroup, setProxyVaultGroup] = useState("");
  const [alignGeoFromVault, setAlignGeoFromVault] = useState(true);
  const [vaultGroups, setVaultGroups] = useState<string[]>([]);

  const [rerollSeq, setRerollSeq] = useState(0);
  const [preview, setPreview] = useState<BatchCreateProfilesResponse | null>(null);
  const [previewLoading, setPreviewLoading] = useState(false);
  const [previewError, setPreviewError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [submitError, setSubmitError] = useState<string | null>(null);

  const parsedTags = useMemo(() => parseBatchTags(tagsInput), [tagsInput]);

  const requestInput = useMemo<BatchCreateProfilesInput>(() => ({
    count,
    namePattern: namePattern.trim() || "Env-{index}",
    startNumber,
    engine,
    ...(engine === "chromium" ? { chromiumRuntime } : {}),
    archetypeMode,
    ...(group.trim() ? { group: group.trim() } : {}),
    ...(platform.trim() ? { platform: platform.trim() } : {}),
    ...(parsedTags.length > 0 ? { tags: parsedTags } : {}),
    proxyBindMode,
    ...(proxyBindMode !== "none" && proxyVaultGroup.trim()
      ? { proxyVaultGroup: proxyVaultGroup.trim() }
      : {}),
    ...(proxyBindMode !== "none" ? { alignGeoFromVault } : {}),
  }), [
    count,
    namePattern,
    startNumber,
    engine,
    chromiumRuntime,
    archetypeMode,
    group,
    platform,
    parsedTags,
    proxyBindMode,
    proxyVaultGroup,
    alignGeoFromVault,
  ]);

  // Reset transient error state when closing modal.
  useEffect(() => {
    if (!open) {
      setPreviewError(null);
      setSubmitError(null);
      setSubmitting(false);
      submitGuardRef.current = false;
    }
  }, [open]);

  // Opportunistically load Proxy Vault group suggestions when proxy binding is enabled.
  useEffect(() => {
    if (!open || proxyBindMode === "none") return;
    const controller = new AbortController();
    fetchProxyVault({}, controller.signal)
      .then((res) => {
        if (!controller.signal.aborted) setVaultGroups(res.groups);
      })
      .catch(() => {
        // Optional helper metadata only; manual group entry still works offline.
      });
    return () => controller.abort();
  }, [open, proxyBindMode]);

  // Fetch live matrix preview whenever open, config changes, or user clicks re-roll.
  useEffect(() => {
    if (!open) return;
    const seq = ++previewSeqRef.current;
    const controller = new AbortController();
    setPreviewLoading(true);
    setPreviewError(null);

    const runPreview = () => {
      previewBatchCreateProfiles(requestInput, controller.signal)
        .then((res) => {
          if (controller.signal.aborted || previewSeqRef.current !== seq) return;
          setPreview(res);
          setPreviewError(null);
          setPreviewLoading(false);
        })
        .catch((err) => {
          if (controller.signal.aborted || previewSeqRef.current !== seq) return;
          setPreviewError(err instanceof Error ? err.message : String(err));
          setPreviewLoading(false);
        });
    };

    // Run immediately on initial open or manual re-roll; tiny debounce on rapid typing.
    const isManualReroll = rerollSeq !== lastRerollSeqRef.current;
    lastRerollSeqRef.current = rerollSeq;
    if (preview === null || isManualReroll) {
      runPreview();
      return () => controller.abort();
    }
    const timer = setTimeout(runPreview, 60);
    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [open, requestInput, rerollSeq]);

  const handleSelectCountPreset = useCallback((preset: number) => {
    setCount(preset);
    setCountText(String(preset));
    setSubmitError(null);
  }, []);

  const handleCountTextChange = useCallback((raw: string) => {
    setCountText(raw);
    setSubmitError(null);
    const trimmed = raw.trim();
    if (/^\d+$/.test(trimmed)) {
      const parsed = Number(trimmed);
      if (parsed >= 1 && parsed <= 100) {
        setCount(parsed);
      }
    }
  }, []);

  const handleCountBlur = useCallback(() => {
    const parsed = Number(countText.trim());
    const clamped = Number.isFinite(parsed) && countText.trim() !== "" ? clampBatchCount(parsed) : count;
    setCount(clamped);
    setCountText(String(clamped));
  }, [count, countText]);

  const handleStartNumberChange = useCallback((raw: string) => {
    setStartNumberText(raw);
    setSubmitError(null);
    const trimmed = raw.trim();
    if (/^\d+$/.test(trimmed)) {
      const parsed = Number(trimmed);
      if (parsed >= 1 && parsed <= 99999) {
        setStartNumber(parsed);
      }
    }
  }, []);

  const handleStartNumberBlur = useCallback(() => {
    const parsed = Number(startNumberText.trim());
    const clamped =
      Number.isFinite(parsed) && startNumberText.trim() !== ""
        ? clampBatchStartNumber(parsed)
        : startNumber;
    setStartNumber(clamped);
    setStartNumberText(String(clamped));
  }, [startNumber, startNumberText]);

  const handleInsertToken = useCallback((token: string) => {
    const inputEl = nameInputRef.current;
    setNamePattern((prev) => {
      if (
        inputEl &&
        typeof inputEl.selectionStart === "number" &&
        typeof inputEl.selectionEnd === "number"
      ) {
        const start = inputEl.selectionStart;
        const end = inputEl.selectionEnd;
        return `${prev.slice(0, start)}${token}${prev.slice(end)}`;
      }
      if (!prev) return token;
      const needsDash = !prev.endsWith("-") && !prev.endsWith("_") && !prev.endsWith(" ");
      return `${prev}${needsDash ? "-" : ""}${token}`;
    });
    setSubmitError(null);
    if (typeof requestAnimationFrame === "function") {
      requestAnimationFrame(() => inputEl?.focus());
    } else {
      inputEl?.focus();
    }
  }, []);

  const handleCreate = useCallback(async () => {
    if (submitting || submitGuardRef.current) return;
    submitGuardRef.current = true;
    setSubmitting(true);
    setSubmitError(null);
    try {
      const result = await batchCreateProfiles(requestInput);
      await onCreated(result);
      onClose();
    } catch (err) {
      setSubmitError(err instanceof Error ? err.message : String(err));
    } finally {
      submitGuardRef.current = false;
      setSubmitting(false);
    }
  }, [onClose, onCreated, requestInput, submitting]);

  const summary = preview?.summary;
  const rows: BatchCreatePreviewRow[] = preview?.rows ?? [];

  return (
    <ModalDialog
      open={open}
      onClose={onClose}
      closeOnBackdrop={!submitting}
      busy={submitting}
      size="lg"
      className="batch-create-dialog"
      title={
        <span className="bcm-title-row">
          <span className="modal-title-icon">
            <AppIcon name="fingerprint" />
          </span>
          <span>{t("Batch Matrix Factory")}</span>
          <span className="bcm-title-badge">{t("Zero-collision CSPRNG")}</span>
        </span>
      }
      footer={
        <div className="bcm-footer">
          <div className="bcm-summary-bar" aria-live="polite">
            <span className="bcm-summary-chip is-strong">
              {t("{count} environments", { count: summary?.total ?? count })}
            </span>
            <span className="bcm-summary-chip is-ok">
              <AppIcon name="shieldCheck" className="sm" />
              {t("{unique}/{total} unique seeds", {
                unique: summary?.uniqueSeeds ?? count,
                total: summary?.total ?? count,
              })}
            </span>
            {proxyBindMode !== "none" && summary && (
              <span className="bcm-summary-chip">
                {t("{assigned} proxies bound", { assigned: summary.assignedProxies })}
              </span>
            )}
            {proxyBindMode !== "none" && summary && summary.unassignedProxies > 0 && (
              <span className="bcm-summary-chip is-warn">
                {t("{count} unassigned", { count: summary.unassignedProxies })}
              </span>
            )}
            {summary && summary.sharedRiskCount > 0 && (
              <span className="bcm-summary-chip is-danger">
                <AppIcon name="warning" className="sm" />
                {t("{count} shared risk", { count: summary.sharedRiskCount })}
              </span>
            )}
          </div>
          <div className="bcm-footer-actions">
            <button
              type="button"
              className="btn ghost"
              onClick={onClose}
              disabled={submitting}
            >
              {t("Cancel")}
            </button>
            <button
              type="button"
              className="btn primary"
              onClick={() => void handleCreate()}
              disabled={submitting || count < 1 || count > 100}
              data-bcm-submit
            >
              <AppIcon name="plus" className="sm" />
              {submitting
                ? t("Creating matrix…")
                : t("Create {count} environments", { count })}
            </button>
          </div>
        </div>
      }
    >
      <div className="bcm-layout">
        {/* Left column: configuration controls */}
        <div className="bcm-config-pane">
          {/* Quantity & Start Number */}
          <section className="bcm-section">
            <div className="bcm-section-head">
              <span className="bcm-section-title">{t("Matrix scale & naming")}</span>
            </div>

            <div className="bcm-field">
              <div className="bcm-label-row">
                <label className="bcm-label" htmlFor="bcm-count">
                  {t("Environment count")}
                </label>
                <span className="bcm-hint">{t("1–100 per batch")}</span>
              </div>
              <div className="bcm-count-controls">
                <div className="bcm-pill-group" role="group" aria-label={t("Quick count presets")}>
                  {BATCH_COUNT_PRESETS.map((preset) => (
                    <button
                      key={preset}
                      type="button"
                      className={`bcm-pill${count === preset ? " is-active" : ""}`}
                      aria-pressed={count === preset}
                      disabled={submitting}
                      onClick={() => handleSelectCountPreset(preset)}
                    >
                      {preset}
                    </button>
                  ))}
                </div>
                <input
                  id="bcm-count"
                  className="bcm-input bcm-num-input"
                  type="number"
                  min={1}
                  max={100}
                  step={1}
                  value={countText}
                  disabled={submitting}
                  onChange={(e) => handleCountTextChange(e.target.value)}
                  onBlur={handleCountBlur}
                />
              </div>
            </div>

            <div className="bcm-two-col">
              <div className="bcm-field">
                <label className="bcm-label" htmlFor="bcm-name-pattern">
                  {t("Name template")}
                </label>
                <input
                  ref={nameInputRef}
                  id="bcm-name-pattern"
                  className="bcm-input"
                  type="text"
                  value={namePattern}
                  placeholder="Env-{index}"
                  disabled={submitting}
                  onChange={(e) => {
                    setNamePattern(e.target.value);
                    setSubmitError(null);
                  }}
                />
                <div className="bcm-token-row" role="group" aria-label={t("Template placeholders")}>
                  {BATCH_NAME_TOKENS.map((token) => (
                    <button
                      key={token}
                      type="button"
                      className="bcm-token-pill"
                      disabled={submitting}
                      onClick={() => handleInsertToken(token)}
                    >
                      {token}
                    </button>
                  ))}
                </div>
              </div>

              <div className="bcm-field bcm-start-field">
                <label className="bcm-label" htmlFor="bcm-start-number">
                  {t("Start number")}
                </label>
                <input
                  id="bcm-start-number"
                  className="bcm-input"
                  type="number"
                  min={1}
                  max={99999}
                  step={1}
                  value={startNumberText}
                  disabled={submitting}
                  onChange={(e) => handleStartNumberChange(e.target.value)}
                  onBlur={handleStartNumberBlur}
                />
              </div>
            </div>
          </section>

          {/* Engine & Hardware Diversity */}
          <section className="bcm-section">
            <div className="bcm-section-head">
              <span className="bcm-section-title">{t("Browser & hardware diversity")}</span>
            </div>

            <div className="bcm-two-col">
              <div className="bcm-field">
                <span className="bcm-label">{t("Browser engine")}</span>
                <div className="bcm-seg-group" role="group" aria-label={t("Browser engine")}>
                  <button
                    type="button"
                    className={`bcm-seg-btn${engine === "chromium" && chromiumRuntime === "aliasmode" ? " is-active" : ""}`}
                    aria-pressed={engine === "chromium" && chromiumRuntime === "aliasmode"}
                    disabled={submitting}
                    onClick={() => {
                      setEngine("chromium");
                      setChromiumRuntime("aliasmode");
                    }}
                  >
                    {t("Chromium 155")}
                  </button>
                  <button
                    type="button"
                    className={`bcm-seg-btn${engine === "chromium" && chromiumRuntime === "cloakbrowser" ? " is-active" : ""}`}
                    aria-pressed={engine === "chromium" && chromiumRuntime === "cloakbrowser"}
                    disabled={submitting}
                    onClick={() => {
                      setEngine("chromium");
                      setChromiumRuntime("cloakbrowser");
                    }}
                  >
                    {t("CloakBrowser")}
                  </button>
                  <button
                    type="button"
                    className={`bcm-seg-btn${engine === "firefox" ? " is-active" : ""}`}
                    aria-pressed={engine === "firefox"}
                    disabled={submitting}
                    onClick={() => setEngine("firefox")}
                  >
                    {t("Firefox")}
                  </button>
                </div>
              </div>

              <div className="bcm-field">
                <label className="bcm-label" htmlFor="bcm-archetype">
                  {t("Hardware persona mix")}
                </label>
                <select
                  id="bcm-archetype"
                  className="bcm-select"
                  value={archetypeMode}
                  disabled={submitting}
                  onChange={(e) => setArchetypeMode(e.target.value as BatchArchetypeMode)}
                >
                  <optgroup label={t("Diversity presets")}>
                    {BATCH_ARCHETYPE_OPTIONS.filter((o) => o.group === "matrix").map((opt) => (
                      <option key={opt.value} value={opt.value}>
                        {t(opt.label)}
                      </option>
                    ))}
                  </optgroup>
                  <optgroup label={t("Single device archetype")}>
                    {BATCH_ARCHETYPE_OPTIONS.filter((o) => o.group === "single").map((opt) => (
                      <option key={opt.value} value={opt.value}>
                        {t(opt.label)}
                      </option>
                    ))}
                  </optgroup>
                </select>
              </div>
            </div>
          </section>

          {/* Organization & Proxy Vault Auto-Binding */}
          <section className="bcm-section">
            <div className="bcm-section-head">
              <span className="bcm-section-title">{t("Workspace metadata & proxy vault")}</span>
            </div>

            <div className="bcm-three-col">
              <div className="bcm-field">
                <label className="bcm-label" htmlFor="bcm-group">
                  {t("Group")}
                </label>
                <input
                  id="bcm-group"
                  className="bcm-input"
                  type="text"
                  list={groupListId}
                  value={group}
                  placeholder={t("Ungrouped")}
                  disabled={submitting}
                  onChange={(e) => setGroup(e.target.value)}
                />
                <datalist id={groupListId}>
                  {groups.map((g) => (
                    <option key={g} value={g} />
                  ))}
                </datalist>
              </div>

              <div className="bcm-field">
                <label className="bcm-label" htmlFor="bcm-platform">
                  {t("Target platform")}
                </label>
                <input
                  id="bcm-platform"
                  className="bcm-input"
                  type="text"
                  value={platform}
                  placeholder="x.com, amazon.com"
                  disabled={submitting}
                  onChange={(e) => setPlatform(e.target.value)}
                />
              </div>

              <div className="bcm-field">
                <label className="bcm-label" htmlFor="bcm-tags">
                  {t("Tags")}
                </label>
                <input
                  id="bcm-tags"
                  className="bcm-input"
                  type="text"
                  value={tagsInput}
                  placeholder={t("Comma-separated tags")}
                  disabled={submitting}
                  onChange={(e) => setTagsInput(e.target.value)}
                />
              </div>
            </div>

            <div className="bcm-field">
              <span className="bcm-label">{t("Proxy vault auto-binding")}</span>
              <div className="bcm-seg-group" role="group" aria-label={t("Proxy vault auto-binding")}>
                <button
                  type="button"
                  className={`bcm-seg-btn${proxyBindMode === "none" ? " is-active" : ""}`}
                  aria-pressed={proxyBindMode === "none"}
                  disabled={submitting}
                  onClick={() => setProxyBindMode("none")}
                >
                  {t("No proxy")}
                </button>
                <button
                  type="button"
                  className={`bcm-seg-btn${proxyBindMode === "vault-1to1" ? " is-active" : ""}`}
                  aria-pressed={proxyBindMode === "vault-1to1"}
                  disabled={submitting}
                  onClick={() => setProxyBindMode("vault-1to1")}
                >
                  {t("1:1 Exclusive")}
                </button>
                <button
                  type="button"
                  className={`bcm-seg-btn${proxyBindMode === "vault-round-robin" ? " is-active" : ""}`}
                  aria-pressed={proxyBindMode === "vault-round-robin"}
                  disabled={submitting}
                  onClick={() => setProxyBindMode("vault-round-robin")}
                >
                  {t("Round-robin")}
                </button>
              </div>
            </div>

            {proxyBindMode !== "none" && (
              <div className="bcm-proxy-extra">
                <div className="bcm-field">
                  <label className="bcm-label" htmlFor="bcm-vault-group">
                    {t("Proxy vault group (optional)")}
                  </label>
                  <input
                    id="bcm-vault-group"
                    className="bcm-input"
                    type="text"
                    list={vaultGroupListId}
                    value={proxyVaultGroup}
                    placeholder={t("All vault proxies")}
                    disabled={submitting}
                    onChange={(e) => setProxyVaultGroup(e.target.value)}
                  />
                  <datalist id={vaultGroupListId}>
                    {vaultGroups.map((vg) => (
                      <option key={vg} value={vg} />
                    ))}
                  </datalist>
                </div>

                <label className="bcm-checkbox">
                  <input
                    type="checkbox"
                    checked={alignGeoFromVault}
                    disabled={submitting}
                    onChange={(e) => setAlignGeoFromVault(e.target.checked)}
                  />
                  <span>{t("Auto-align timezone and locale from proxy exit country")}</span>
                </label>
              </div>
            )}
          </section>
        </div>

        {/* Right / Bottom pane: Live Matrix Preview Table */}
        <section className="bcm-preview-pane" aria-label={t("Live matrix preview")}>
          <div className="bcm-preview-head">
            <div className="bcm-preview-title-wrap">
              <span className="bcm-preview-title">{t("Live matrix preview")}</span>
              <span className="bcm-preview-sub">
                {t("Every row receives a workspace-unique 32-bit hardware seed.")}
              </span>
            </div>
            <button
              type="button"
              className="btn ghost sm bcm-reroll-btn"
              disabled={submitting || previewLoading}
              onClick={() => setRerollSeq((prev) => prev + 1)}
              data-bcm-reroll
            >
              <AppIcon name="refresh" className={previewLoading ? "sm is-spinning" : "sm"} />
              {t("Re-roll matrix")}
            </button>
          </div>

          {submitError && (
            <p className="bcm-banner is-error" role="alert">
              <AppIcon name="alert" className="sm" />
              <span>{submitError}</span>
            </p>
          )}

          {previewError && (
            <p className="bcm-banner is-error" role="alert">
              <AppIcon name="alert" className="sm" />
              <span>{previewError}</span>
            </p>
          )}

          <div className="bcm-table-wrap">
            {rows.length === 0 && previewLoading ? (
              <div className="bcm-empty-state">{t("Synthesizing isolated device matrix…")}</div>
            ) : rows.length === 0 ? (
              <div className="bcm-empty-state">{t("Adjust matrix settings to preview environments.")}</div>
            ) : (
              <table className="bcm-table">
                <thead>
                  <tr>
                    <th className="bcm-col-index">#</th>
                    <th>{t("Environment")}</th>
                    <th>{t("Device & Hardware")}</th>
                    <th>{t("Fingerprint DNA")}</th>
                    <th>{t("Locale & Timezone")}</th>
                    <th>{t("Proxy & Risk")}</th>
                  </tr>
                </thead>
                <tbody>
                  {rows.map((row) => {
                    const hasProxy = row.proxySummary !== null;
                    const tone = riskBadgeTone(row.risk, hasProxy);
                    return (
                      <tr key={`${row.index}-${row.seedHex}`} className="bcm-row">
                        <td className="bcm-col-index">#{row.index}</td>
                        <td className="bcm-col-name">
                          <span className="bcm-env-name">{row.name}</span>
                          <span className="bcm-env-meta">
                            {row.engine === "firefox" ? "Firefox" : "Chromium"}
                          </span>
                        </td>
                        <td className="bcm-col-hw">
                          <div className="bcm-hw-primary">
                            <span className="bcm-os-pill">{OS_DISPLAY_LABELS[row.platformOs]}</span>
                            <span className="bcm-mono-cell">{row.screen}</span>
                            <span className="bcm-cores-pill">{row.cores}C</span>
                          </div>
                          <span className="bcm-hw-arch">{t(ARCHETYPE_SHORT_LABELS[row.archetype])}</span>
                        </td>
                        <td className="bcm-col-dna">
                          <div className="bcm-dna-cell">
                            <span
                              className="bcm-dna-bar"
                              aria-label={t("6-color fingerprint DNA spectrum")}
                            >
                              {row.dnaColors.slice(0, 6).map((color, colorIndex) => (
                                <span
                                  key={`${row.seedHex}-${colorIndex}`}
                                  style={{ backgroundColor: color }}
                                />
                              ))}
                            </span>
                            <code className="bcm-seed-hex">#{row.seedHex}</code>
                          </div>
                        </td>
                        <td className="bcm-col-geo">
                          <span className="bcm-locale-tag">{row.locale}</span>
                          <span className="bcm-tz-tag">{row.timezone}</span>
                        </td>
                        <td className="bcm-col-proxy">
                          <div className="bcm-proxy-cell">
                            {row.proxySummary ? (
                              <span className="bcm-proxy-endpoint" title={row.proxySummary}>
                                {row.proxySummary}
                              </span>
                            ) : (
                              <span className="bcm-proxy-none">{t("No proxy")}</span>
                            )}
                            <div className="bcm-risk-row">
                              {row.proxyExitCountry && (
                                <span className="bcm-country-pill">{row.proxyExitCountry}</span>
                              )}
                              <span className={`bcm-risk-badge is-${tone}`}>
                                {riskBadgeLabel(row.risk, hasProxy, t)}
                              </span>
                            </div>
                          </div>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            )}
          </div>
        </section>
      </div>
    </ModalDialog>
  );
}
