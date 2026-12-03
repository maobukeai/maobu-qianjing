import { join } from "node:path";
import { pathToFileURL } from "node:url";
import type { Profile } from "../types.ts";
import { writeFileAtomic } from "./profile-bootstrap.ts";

export const START_PAGE_FILENAME = "maobu-start.html";

export interface StartPageInput {
  profile: Profile;
  serial?: number | null;
  exitIp?: string;
  engineLabel: string;
  kernelVersion?: string;
}

const TEST_SITES = [
  {
    name: "BrowserScan（中文）",
    url: "https://www.browserscan.net/zh",
    desc: "综合指纹 / IP / 时区 / WebRTC / 自动化检测（跨境首选）",
  },
  {
    name: "Ping0.cc",
    url: "https://ping0.cc/",
    desc: "原生 IP 纯净度 / 家宽与机房属性 / 风控值速查",
  },
  {
    name: "IPCheck.ing",
    url: "https://ipcheck.ing/",
    desc: "开源多源 IP 归属 / WebRTC 与 DNS 泄漏检测",
  },
  {
    name: "鸭啦啦 (Yalala)",
    url: "https://www.yalala.com/",
    desc: "全中文浏览器指纹防关联与环境一致性检测",
  },
  {
    name: "Whoer（中文）",
    url: "https://whoer.net/zh",
    desc: "经典伪装度评分 / 时区语言匹配 / 黑名单速查",
  },
  {
    name: "CreepJS",
    url: "https://abrahamjuliot.github.io/creepjs/",
    desc: "深度反欺骗验真 / Canvas・Audio・Worker 熵值与异常检测",
  },
  {
    name: "Pixelscan",
    url: "https://pixelscan.net/",
    desc: "代理与指纹一致性 / 自动化痕迹与硬件特征综合核验",
  },
  {
    name: "FV.Pro",
    url: "https://fv.pro/",
    desc: "全维度指纹特征矩阵 / WebGL・字体与防关联隔离评测",
  },
] as const;

export function escapeHtml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

function escapeJsonForInlineScript(value: unknown): string {
  return JSON.stringify(value)
    .replaceAll("<", "\\u003c")
    .replaceAll(">", "\\u003e")
    .replaceAll("&", "\\u0026")
    .replaceAll("\u2028", "\\u2028")
    .replaceAll("\u2029", "\\u2029");
}

function sanitizeProxyLine(profile: Profile): { route: string; hasProxy: boolean } {
  if (!profile.proxy) {
    return { route: "直连 (未配置代理)", hasProxy: false };
  }
  const type = String(profile.proxy.type || "http").toLowerCase();
  const host = String(profile.proxy.host || "").trim();
  const port = String(profile.proxy.port ?? "").trim();
  // Security: intentionally omit username/password from persisted start-page HTML.
  return {
    route: host && port ? `${type}://${host}:${port}` : `${type} 代理`,
    hasProxy: true,
  };
}

function formatConfiguredOs(profile: Profile): string {
  const os = (profile.platformOs || "").trim().toLowerCase();
  if (os === "windows") return "Windows";
  if (os === "macos") return "macOS";
  if (os === "linux") return "Linux";
  return "自动 · 与本机一致";
}

export function renderStartPageHtml(input: StartPageInput): string {
  const { profile, serial, exitIp, engineLabel, kernelVersion } = input;
  const profileName = (profile.name || "未命名环境").trim();
  const serialBadge = profile.customNo?.trim()
    ? `#${profile.customNo.trim()}`
    : typeof serial === "number" && serial > 0
      ? `#${serial}`
      : "";
  const groupText = (profile.group || "").trim();
  const proxyInfo = sanitizeProxyLine(profile);
  const expectedTz = (profile.timezone || "").trim();
  const expectedLocale = (profile.locale || "").trim();
  const configuredOs = formatConfiguredOs(profile);
  const configuredOsKey = (profile.platformOs || "").trim().toLowerCase();
  const configuredScreen = profile.screenWidth && profile.screenHeight
    ? `${profile.screenWidth} × ${profile.screenHeight}`
    : "自动";
  const webRtcMode = proxyInfo.hasProxy
    ? (exitIp ? `代理感知 · 出口 ${exitIp}` : "代理感知 · 禁止 UDP 泄露")
    : "默认本地策略";
  const engineSummary = kernelVersion ? `${engineLabel} · ${kernelVersion}` : engineLabel;

  const expectedPayload = escapeJsonForInlineScript({
    profileId: profile.id,
    profileName,
    serial: serialBadge,
    group: groupText,
    engine: engineSummary,
    platformOs: configuredOsKey,
    platformOsLabel: configuredOs,
    timezone: expectedTz,
    locale: expectedLocale,
    screenWidth: profile.screenWidth || 0,
    screenHeight: profile.screenHeight || 0,
    cores: profile.hardware?.cores || 0,
    hasProxy: proxyInfo.hasProxy,
    proxyRoute: proxyInfo.route,
    exitIp: exitIp || "",
    webRtcMode,
  });

  const testSiteCards = TEST_SITES.map(
    (site) => `
      <a class="site-card" href="${escapeHtml(site.url)}" target="_blank" rel="noopener noreferrer">
        <div class="site-top">
          <strong>${escapeHtml(site.name)}</strong>
          <span class="site-arrow" aria-hidden="true">↗</span>
        </div>
        <p>${escapeHtml(site.desc)}</p>
      </a>
    `,
  ).join("");

  return `<!doctype html>
<html lang="zh-CN" data-theme="light">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>${escapeHtml(serialBadge ? `${serialBadge} ${profileName}` : profileName)} · 本机环境自检驾驶舱</title>
<style>
  /* 猫步·千境 Folded Index 双主题玻璃质感设计系统（默认浅色，支持显式明暗切换） */
  :root,
  html[data-theme="light"] {
    color-scheme: light;
    --bg: #f3f2f8;
    --bg-mesh-1: rgba(104, 90, 201, 0.10);
    --bg-mesh-2: rgba(14, 165, 233, 0.08);
    --surface: rgba(255, 255, 255, 0.88);
    --surface-solid: #ffffff;
    --surface-sunken: rgba(244, 245, 251, 0.86);
    --surface-hover: #eceef7;
    --ink: #151720;
    --ink-soft: #353948;
    --muted: #5d6375;
    --faint: #757c91;
    --line: rgba(21, 23, 32, 0.09);
    --line-soft: rgba(21, 23, 32, 0.055);
    --line-strong: rgba(21, 23, 32, 0.16);
    --accent: #6355c7;
    --accent-ink: #4b3da8;
    --accent-soft: rgba(99, 85, 199, 0.10);
    --accent-line: rgba(99, 85, 199, 0.28);
    --ok: #15803d;
    --ok-soft: rgba(22, 163, 74, 0.12);
    --ok-line: rgba(22, 163, 74, 0.26);
    --warn: #b45309;
    --warn-soft: rgba(217, 119, 6, 0.13);
    --warn-line: rgba(217, 119, 6, 0.28);
    --danger: #b91c1c;
    --danger-soft: rgba(220, 38, 38, 0.12);
    --danger-line: rgba(220, 38, 38, 0.28);
    --island-shadow: 0 8px 28px rgba(23, 25, 42, 0.06), 0 1px 2px rgba(23, 25, 42, 0.04);
    --island-highlight: inset 0 1px 0 rgba(255, 255, 255, 0.92);
    --ctl-shadow: 0 1px 2px rgba(15, 17, 26, 0.08);
    --ring-track: rgba(21, 23, 32, 0.08);
  }
  html[data-theme="dark"] {
    color-scheme: dark;
    --bg: #0c0e17;
    --bg-mesh-1: rgba(130, 118, 232, 0.18);
    --bg-mesh-2: rgba(56, 189, 248, 0.12);
    --surface: rgba(22, 26, 41, 0.84);
    --surface-solid: #181c2c;
    --surface-sunken: rgba(16, 19, 31, 0.85);
    --surface-hover: #21263c;
    --ink: #f2f4fa;
    --ink-soft: #cfd4e6;
    --muted: #949bb3;
    --faint: #6c738d;
    --line: rgba(255, 255, 255, 0.10);
    --line-soft: rgba(255, 255, 255, 0.06);
    --line-strong: rgba(255, 255, 255, 0.18);
    --accent: #8b7ff0;
    --accent-ink: #bfb8ff;
    --accent-soft: rgba(139, 127, 240, 0.16);
    --accent-line: rgba(139, 127, 240, 0.36);
    --ok: #4ade80;
    --ok-soft: rgba(34, 197, 94, 0.16);
    --ok-line: rgba(74, 222, 128, 0.32);
    --warn: #fbbf24;
    --warn-soft: rgba(245, 158, 11, 0.16);
    --warn-line: rgba(251, 191, 36, 0.32);
    --danger: #f87171;
    --danger-soft: rgba(248, 113, 113, 0.16);
    --danger-line: rgba(248, 113, 113, 0.34);
    --island-shadow: 0 12px 36px rgba(0, 0, 0, 0.44), 0 1px 2px rgba(0, 0, 0, 0.30);
    --island-highlight: inset 0 1px 0 rgba(255, 255, 255, 0.08);
    --ctl-shadow: 0 1px 3px rgba(0, 0, 0, 0.40);
    --ring-track: rgba(255, 255, 255, 0.10);
  }
  * { box-sizing: border-box; }
  html, body { margin: 0; padding: 0; }
  body {
    font-family: "Inter", "PingFang SC", "Microsoft YaHei UI", "Microsoft YaHei", system-ui, -apple-system, "Segoe UI Variable Text", "Segoe UI", sans-serif;
    background:
      radial-gradient(900px 420px at 8% -5%, var(--bg-mesh-1), transparent 62%),
      radial-gradient(760px 380px at 95% 0%, var(--bg-mesh-2), transparent 58%),
      var(--bg);
    color: var(--ink);
    min-height: 100vh;
    padding: 22px 20px 44px;
    line-height: 1.5;
    -webkit-font-smoothing: antialiased;
    transition: background-color 180ms ease, color 180ms ease;
  }
  .mono {
    font-family: ui-monospace, "Cascadia Mono", SFMono-Regular, Menlo, Consolas, monospace;
    font-variant-numeric: tabular-nums;
  }
  .ico {
    width: 14px;
    height: 14px;
    flex: 0 0 auto;
    fill: none;
    stroke: currentColor;
    stroke-width: 1.75;
    stroke-linecap: round;
    stroke-linejoin: round;
  }
  .wrap {
    max-width: 1120px;
    margin: 0 auto;
    display: grid;
    gap: 14px;
  }
  .card {
    background: var(--surface);
    backdrop-filter: blur(14px);
    -webkit-backdrop-filter: blur(14px);
    border: 1px solid var(--line);
    border-radius: 16px;
    padding: 16px 18px;
    box-shadow: var(--island-shadow), var(--island-highlight);
    transition: background-color 160ms ease, border-color 160ms ease;
  }
  .hero-card {
    display: grid;
    gap: 14px;
  }
  .header-row {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: space-between;
    gap: 12px 16px;
  }
  .brand-line {
    display: flex;
    align-items: center;
    flex-wrap: wrap;
    gap: 9px;
  }
  .brand-tag {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    padding: 4px 10px 4px 7px;
    border-radius: 999px;
    background: var(--accent-soft);
    border: 1px solid var(--accent-line);
    color: var(--accent-ink);
    font-size: 12px;
    font-weight: 650;
  }
  .brand-logo {
    width: 17px;
    height: 17px;
    border-radius: 6px;
    background: var(--accent);
    color: #fff;
    display: grid;
    place-items: center;
  }
  h1 {
    margin: 0;
    font-size: 19px;
    font-weight: 650;
    letter-spacing: -0.02em;
  }
  .pills {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 8px;
  }
  .pill {
    display: inline-flex;
    align-items: center;
    gap: 5px;
    padding: 3.5px 10px;
    border-radius: 999px;
    font-size: 11.5px;
    font-weight: 550;
    border: 1px solid var(--line);
    background: var(--surface-sunken);
    color: var(--ink-soft);
    white-space: nowrap;
  }
  .pill-ok {
    background: var(--ok-soft);
    border-color: var(--ok-line);
    color: var(--ok);
  }
  .pill-warn {
    background: var(--warn-soft);
    border-color: var(--warn-line);
    color: var(--warn);
  }
  .pill-danger {
    background: var(--danger-soft);
    border-color: var(--danger-line);
    color: var(--danger);
  }
  .dot {
    width: 7px;
    height: 7px;
    border-radius: 50%;
    background: currentColor;
  }
  /* 与顶栏一致的太阳 / 月亮分段主题切换 */
  .theme-seg {
    display: inline-flex;
    align-items: center;
    gap: 2px;
    padding: 2px;
    border-radius: 999px;
    background: var(--surface-sunken);
    border: 1px solid var(--line);
  }
  .theme-btn {
    border: 0;
    background: transparent;
    color: var(--muted);
    font-family: inherit;
    font-size: 11.5px;
    font-weight: 500;
    padding: 3px 9px;
    border-radius: 999px;
    display: inline-flex;
    align-items: center;
    gap: 4px;
    cursor: pointer;
    transition: background-color 140ms ease, color 140ms ease, box-shadow 140ms ease;
  }
  .theme-btn:hover { color: var(--ink); }
  .theme-btn[aria-checked="true"] {
    background: var(--surface-solid);
    color: var(--ink);
    font-weight: 600;
    box-shadow: var(--ctl-shadow);
  }
  .theme-btn:focus-visible,
  .btn-ctl:focus-visible,
  .site-card:focus-visible {
    outline: 2px solid var(--accent);
    outline-offset: 2px;
  }
  /* 6 色动态指纹 DNA 光谱舱 + 12 维护盾总览 */
  .cockpit-strip {
    display: grid;
    grid-template-columns: minmax(0, 1.5fr) minmax(0, 1fr);
    gap: 12px;
    align-items: stretch;
  }
  .dna-panel {
    background: var(--surface-sunken);
    border: 1px solid var(--line-soft);
    border-radius: 13px;
    padding: 13px 15px;
    display: grid;
    gap: 10px;
  }
  .dna-head {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
  }
  .dna-title {
    display: inline-flex;
    align-items: center;
    gap: 7px;
    font-size: 12.5px;
    font-weight: 600;
    color: var(--ink);
  }
  .dna-code {
    font-size: 12px;
    font-weight: 650;
    letter-spacing: 0.04em;
    color: var(--accent-ink);
    background: var(--accent-soft);
    border: 1px solid var(--accent-line);
    padding: 2px 9px;
    border-radius: 7px;
  }
  .dna-bar {
    display: grid;
    grid-template-columns: repeat(6, minmax(0, 1fr));
    gap: 5px;
    height: 16px;
    padding: 3px;
    border-radius: 999px;
    background: var(--surface-solid);
    border: 1px solid var(--line);
    box-shadow: inset 0 1px 2px rgba(0, 0, 0, 0.06);
  }
  .dna-seg {
    border-radius: 999px;
    background: var(--accent);
    position: relative;
    overflow: hidden;
    transition: background-color 280ms ease, transform 200ms ease;
  }
  .dna-seg::after {
    content: "";
    position: absolute;
    inset: 0;
    background: linear-gradient(180deg, rgba(255, 255, 255, 0.34), rgba(255, 255, 255, 0) 60%);
  }
  .dna-legend {
    display: grid;
    grid-template-columns: repeat(6, minmax(0, 1fr));
    gap: 6px;
  }
  .dna-chip {
    display: grid;
    gap: 1px;
    font-size: 10.5px;
    color: var(--muted);
    min-width: 0;
  }
  .dna-chip-label {
    display: inline-flex;
    align-items: center;
    gap: 4px;
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }
  .dna-chip-dot {
    width: 6px;
    height: 6px;
    border-radius: 50%;
    flex: 0 0 auto;
    background: var(--accent);
  }
  .dna-chip-val {
    font-size: 10.5px;
    color: var(--ink-soft);
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .shield-panel {
    background: var(--surface-sunken);
    border: 1px solid var(--line-soft);
    border-radius: 13px;
    padding: 13px 15px;
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 14px;
  }
  .shield-left {
    display: flex;
    align-items: center;
    gap: 12px;
    min-width: 0;
  }
  .ring-wrap {
    position: relative;
    width: 58px;
    height: 58px;
    flex: 0 0 auto;
  }
  .ring-svg {
    width: 58px;
    height: 58px;
    transform: rotate(-90deg);
  }
  .ring-track {
    fill: none;
    stroke: var(--ring-track);
    stroke-width: 5.5;
  }
  .ring-progress {
    fill: none;
    stroke: var(--ok);
    stroke-width: 5.5;
    stroke-linecap: round;
    stroke-dasharray: 150.8;
    stroke-dashoffset: 150.8;
    transition: stroke-dashoffset 420ms cubic-bezier(0.22, 1, 0.36, 1), stroke 200ms ease;
  }
  .ring-label {
    position: absolute;
    inset: 0;
    display: grid;
    place-items: center;
    font-size: 13px;
    font-weight: 700;
    color: var(--ink);
  }
  .shield-meta {
    display: grid;
    gap: 3px;
    min-width: 0;
  }
  .shield-title {
    font-size: 13px;
    font-weight: 650;
    color: var(--ink);
  }
  .shield-sub {
    font-size: 11.5px;
    color: var(--muted);
  }
  .shield-actions {
    display: flex;
    flex-wrap: wrap;
    justify-content: flex-end;
    gap: 6px;
  }
  .btn-ctl {
    border: 1px solid var(--line-strong);
    background: var(--surface-solid);
    color: var(--ink);
    font-family: inherit;
    font-size: 11.5px;
    font-weight: 550;
    padding: 5.5px 10.5px;
    border-radius: 9px;
    box-shadow: var(--ctl-shadow);
    cursor: pointer;
    display: inline-flex;
    align-items: center;
    gap: 5px;
    white-space: nowrap;
    transition: border-color 140ms ease, color 140ms ease, background-color 140ms ease, transform 120ms ease;
  }
  .btn-ctl:hover {
    border-color: var(--accent-line);
    background: var(--accent-soft);
    color: var(--accent-ink);
  }
  .btn-ctl:active { transform: translateY(1px); }
  .btn-primary {
    background: var(--accent);
    border-color: transparent;
    color: #fff;
  }
  .btn-primary:hover {
    background: var(--accent-ink);
    color: #fff;
    border-color: transparent;
  }
  /* 4 格核心概览 */
  .summary-grid {
    display: grid;
    grid-template-columns: repeat(4, minmax(0, 1fr));
    gap: 12px;
  }
  .stat-card {
    background: var(--surface);
    backdrop-filter: blur(12px);
    -webkit-backdrop-filter: blur(12px);
    border: 1px solid var(--line);
    border-radius: 14px;
    padding: 13px 15px;
    box-shadow: var(--island-shadow), var(--island-highlight);
    display: grid;
    gap: 5px;
    align-content: start;
    transition: background-color 160ms ease, border-color 160ms ease;
  }
  .stat-label {
    font-size: 12px;
    color: var(--muted);
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 6px;
  }
  .stat-label-title {
    display: inline-flex;
    align-items: center;
    gap: 5px;
  }
  .stat-value {
    font-size: 14px;
    font-weight: 600;
    color: var(--ink);
    overflow-wrap: anywhere;
    font-variant-numeric: tabular-nums;
  }
  .stat-sub {
    font-size: 11.5px;
    color: var(--muted);
    overflow-wrap: anywhere;
  }
  .section-head {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: space-between;
    gap: 8px 12px;
    margin-bottom: 12px;
  }
  .section-head h2 {
    margin: 0;
    font-size: 14.5px;
    font-weight: 650;
    letter-spacing: -0.015em;
    display: inline-flex;
    align-items: center;
    gap: 7px;
  }
  .section-meta {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 8px;
    font-size: 12px;
    color: var(--muted);
  }
  /* 12 维防关联向量矩阵（桌面 3x4 对称，平板 2x6，窄屏 1x12） */
  .vector-grid {
    display: grid;
    grid-template-columns: repeat(3, minmax(0, 1fr));
    gap: 10px;
  }
  .vec-card {
    padding: 12px 13px;
    border-radius: 12px;
    background: var(--surface-sunken);
    border: 1px solid var(--line-soft);
    display: grid;
    gap: 6px;
    align-content: start;
    transition: border-color 160ms ease, background-color 160ms ease;
  }
  .vec-card[data-state="warn"] {
    border-color: var(--warn-line);
  }
  .vec-card[data-state="danger"] {
    border-color: var(--danger-line);
    background: linear-gradient(180deg, var(--danger-soft), var(--surface-sunken) 65%);
  }
  .vec-top {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
  }
  .vec-name {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    font-size: 12px;
    font-weight: 600;
    color: var(--ink-soft);
    min-width: 0;
  }
  .vec-idx {
    font-size: 10.5px;
    font-weight: 650;
    color: var(--accent-ink);
    background: var(--accent-soft);
    padding: 1px 5.5px;
    border-radius: 5px;
    flex: 0 0 auto;
  }
  .vec-val {
    font-size: 13px;
    font-weight: 650;
    color: var(--ink);
    overflow-wrap: anywhere;
    line-height: 1.38;
  }
  .vec-detail {
    font-size: 11px;
    color: var(--muted);
    overflow-wrap: anywhere;
    line-height: 1.42;
  }
  .ua-box {
    margin-top: 12px;
    padding: 10px 12px;
    border-radius: 11px;
    background: var(--surface-sunken);
    border: 1px solid var(--line-soft);
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 12px;
  }
  .ua-text {
    min-width: 0;
    flex: 1;
    font-size: 11.5px;
    color: var(--ink-soft);
    overflow-wrap: anywhere;
  }
  /* 8 个外网检测站（桌面 2x4 严密对称） */
  .sites-grid {
    display: grid;
    grid-template-columns: repeat(4, minmax(0, 1fr));
    gap: 10px;
  }
  .site-card {
    display: grid;
    gap: 5px;
    align-content: start;
    padding: 11px 12px;
    border-radius: 11px;
    background: var(--surface-sunken);
    border: 1px solid var(--line-soft);
    color: inherit;
    text-decoration: none;
    transition: border-color 140ms ease, background-color 140ms ease, transform 140ms ease;
  }
  .site-card:hover {
    border-color: var(--accent-line);
    background: var(--surface-hover);
    transform: translateY(-1px);
  }
  .site-top {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 6px;
  }
  .site-top strong { font-size: 13px; font-weight: 600; color: var(--ink); }
  .site-arrow {
    font-size: 13px;
    color: var(--accent-ink);
    transition: transform 140ms ease;
  }
  .site-card:hover .site-arrow { transform: translate(1.5px, -1.5px); }
  .site-card p { margin: 0; font-size: 11.5px; color: var(--muted); line-height: 1.45; }
  .foot-note {
    margin: 2px 0 0;
    text-align: center;
    font-size: 11.5px;
    color: var(--faint);
  }
  @keyframes pulseScan {
    0% { opacity: 1; }
    50% { opacity: 0.55; }
    100% { opacity: 1; }
  }
  .is-scanning .vec-val { animation: pulseScan 520ms ease infinite; }
  @media (max-width: 980px) {
    .cockpit-strip { grid-template-columns: 1fr; }
    .vector-grid { grid-template-columns: repeat(2, minmax(0, 1fr)); }
    .sites-grid { grid-template-columns: repeat(2, minmax(0, 1fr)); }
    .summary-grid { grid-template-columns: repeat(2, minmax(0, 1fr)); }
  }
  @media (max-width: 620px) {
    .vector-grid { grid-template-columns: 1fr; }
    .dna-legend { grid-template-columns: repeat(3, minmax(0, 1fr)); }
    .shield-panel { flex-direction: column; align-items: stretch; }
    .shield-actions { justify-content: flex-start; }
  }
  @media (max-width: 500px) {
    .summary-grid { grid-template-columns: 1fr; }
    .sites-grid { grid-template-columns: 1fr; }
  }
</style>
</head>
<body>
  <main class="wrap">
    <section class="card hero-card" aria-label="环境身份与指纹 DNA 雷达">
      <div class="header-row">
        <div class="brand-line">
          <span class="brand-tag">
            <span class="brand-logo" aria-hidden="true">
              <svg class="ico" style="width:11px;height:11px;stroke-width:2.2" viewBox="0 0 24 24"><rect x="3" y="4" width="18" height="16" rx="3"/><path d="M3 9h18"/></svg>
            </span>
            猫步·千境
          </span>
          <h1>${escapeHtml(serialBadge ? `${serialBadge} · ${profileName}` : profileName)}</h1>
          ${groupText ? `<span class="pill">${escapeHtml(groupText)}</span>` : ""}
        </div>
        <div class="pills">
          <span class="pill">${escapeHtml(engineSummary)}</span>
          <span class="pill pill-ok"><span class="dot" aria-hidden="true"></span>本地零流量驾驶舱 · 0 代理消耗</span>
          <div class="theme-seg" role="radiogroup" aria-label="起始页主题">
            <button type="button" class="theme-btn" role="radio" data-theme-choice="light" aria-checked="true">
              <svg class="ico" viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="4"/><path d="M12 2v2M12 20v2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M2 12h2M20 12h2M4.9 19.1l1.4-1.4M17.7 6.3l1.4-1.4"/></svg>
              浅色
            </button>
            <button type="button" class="theme-btn" role="radio" data-theme-choice="dark" aria-checked="false">
              <svg class="ico" viewBox="0 0 24 24" aria-hidden="true"><path d="M21 12.8A9 9 0 1111.2 3a7 7 0 009.8 9.8z"/></svg>
              深色
            </button>
          </div>
        </div>
      </div>

      <div class="cockpit-strip">
        <div class="dna-panel" aria-label="指纹 DNA 6 色光谱">
          <div class="dna-head">
            <span class="dna-title">
              <svg class="ico" viewBox="0 0 24 24" aria-hidden="true"><path d="M2 15c6.667-6 13.333 0 20-6"/><path d="M9 22c1.798-1.998 2.518-3.995 2.807-5.993"/><path d="M15 2c-1.798 1.998-2.518 3.995-2.807 5.993"/><path d="M2 9c6.667 6 13.333 0 20 6"/></svg>
              实时指纹 DNA 光谱（6 通道本机熵聚合）
            </span>
            <span class="dna-code mono" id="dnaCompositeId">DNA-SCANNING</span>
          </div>
          <div class="dna-bar" id="dnaBar" aria-label="6 色动态指纹 DNA 光谱条">
            <div class="dna-seg" id="dnaSeg0"></div>
            <div class="dna-seg" id="dnaSeg1"></div>
            <div class="dna-seg" id="dnaSeg2"></div>
            <div class="dna-seg" id="dnaSeg3"></div>
            <div class="dna-seg" id="dnaSeg4"></div>
            <div class="dna-seg" id="dnaSeg5"></div>
          </div>
          <div class="dna-legend">
            <div class="dna-chip"><span class="dna-chip-label"><span class="dna-chip-dot" id="dnaDot0"></span>Canvas</span><span class="dna-chip-val mono" id="dnaLbl0">--</span></div>
            <div class="dna-chip"><span class="dna-chip-label"><span class="dna-chip-dot" id="dnaDot1"></span>WebGL</span><span class="dna-chip-val mono" id="dnaLbl1">--</span></div>
            <div class="dna-chip"><span class="dna-chip-label"><span class="dna-chip-dot" id="dnaDot2"></span>Audio</span><span class="dna-chip-val mono" id="dnaLbl2">--</span></div>
            <div class="dna-chip"><span class="dna-chip-label"><span class="dna-chip-dot" id="dnaDot3"></span>DOMRect</span><span class="dna-chip-val mono" id="dnaLbl3">--</span></div>
            <div class="dna-chip"><span class="dna-chip-label"><span class="dna-chip-dot" id="dnaDot4"></span>UA-CH</span><span class="dna-chip-val mono" id="dnaLbl4">--</span></div>
            <div class="dna-chip"><span class="dna-chip-label"><span class="dna-chip-dot" id="dnaDot5"></span>Env</span><span class="dna-chip-val mono" id="dnaLbl5">--</span></div>
          </div>
        </div>

        <div class="shield-panel" aria-label="12 维防风控护盾通过率">
          <div class="shield-left">
            <div class="ring-wrap">
              <svg class="ring-svg" viewBox="0 0 58 58" aria-hidden="true">
                <circle class="ring-track" cx="29" cy="29" r="24" />
                <circle class="ring-progress" id="shieldRing" cx="29" cy="29" r="24" />
              </svg>
              <div class="ring-label mono" id="shieldRatio">--/12</div>
            </div>
            <div class="shield-meta">
              <div class="shield-title" id="shieldHeadline">12 维设备画像核验中...</div>
              <div class="shield-sub" id="shieldSummary">纯本地浏览器原生 API 采集，不触发外网流量</div>
              <div class="shield-sub mono" id="scanTimestamp">等待扫描</div>
            </div>
          </div>
          <div class="shield-actions">
            <button type="button" class="btn-ctl btn-primary" id="btnRescan">
              <svg class="ico" viewBox="0 0 24 24" aria-hidden="true"><path d="M21 12a9 9 0 1 1-2.64-6.36"/><path d="M21 3v6h-6"/></svg>
              重新扫描
            </button>
            <button type="button" class="btn-ctl" id="btnCopyJson">
              <svg class="ico" viewBox="0 0 24 24" aria-hidden="true"><rect x="9" y="9" width="13" height="13" rx="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/></svg>
              复制 JSON 报告
            </button>
          </div>
        </div>
      </div>
    </section>

    <section class="summary-grid" aria-label="环境状态概览">
      <div class="stat-card">
        <div class="stat-label">
          <span class="stat-label-title">
            <svg class="ico" viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="9"/><path d="M3 12h18M12 3a14 14 0 0 1 0 18M12 3a14 14 0 0 0 0 18"/></svg>
            代理线路
          </span>
        </div>
        <div class="stat-value">${escapeHtml(proxyInfo.route)}</div>
        <div class="stat-sub">${escapeHtml(exitIp ? `已匹配出口 IP：${exitIp}` : proxyInfo.hasProxy ? "已脱敏隐藏账号密码 · 零探测流量" : "当前未启用代理")}</div>
      </div>

      <div class="stat-card">
        <div class="stat-label">
          <span class="stat-label-title">
            <svg class="ico" viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/></svg>
            时区一致性
          </span>
          <span class="pill" id="tzBadge">检测中</span>
        </div>
        <div class="stat-value" id="actualTz">--</div>
        <div class="stat-sub">预期：${escapeHtml(expectedTz || "跟随系统 / 启动匹配")}</div>
      </div>

      <div class="stat-card">
        <div class="stat-label">
          <span class="stat-label-title">
            <svg class="ico" viewBox="0 0 24 24" aria-hidden="true"><path d="m5 8 6 6M4 14l6-6 2-3M2 5h12M7 2h1M22 22l-5-10-5 10M14 18h6"/></svg>
            语言一致性
          </span>
          <span class="pill" id="langBadge">检测中</span>
        </div>
        <div class="stat-value" id="actualLang">--</div>
        <div class="stat-sub">预期：${escapeHtml(expectedLocale || "自动跟随")}</div>
      </div>

      <div class="stat-card">
        <div class="stat-label">
          <span class="stat-label-title">
            <svg class="ico" viewBox="0 0 24 24" aria-hidden="true"><path d="M12 2 4 5v6c0 5.5 3.4 9.8 8 11 4.6-1.2 8-5.5 8-11V5l-8-3z"/><path d="m9 12 2 2 4-4"/></svg>
            系统与 WebRTC 隔离
          </span>
        </div>
        <div class="stat-value">${escapeHtml(configuredOs)}</div>
        <div class="stat-sub">${escapeHtml(webRtcMode)}</div>
      </div>
    </section>

    <section class="card" id="matrixSection" aria-label="12 维实时指纹自检矩阵">
      <div class="section-head">
        <h2>
          <svg class="ico" viewBox="0 0 24 24" aria-hidden="true"><path d="M12 3l8 4.5v9L12 21l-8-4.5v-9L12 3z"/><path d="M12 12l8-4.5M12 12v9M12 12L4 7.5"/></svg>
          12 维防关联向量实时自检（离线本机采集）
        </h2>
        <div class="section-meta">
          <span class="pill" id="shieldBadge">核验中</span>
          <span id="hashEngineLabel">哈希引擎：初始化中</span>
          <span>配置屏幕：${escapeHtml(configuredScreen)}</span>
        </div>
      </div>

      <div class="vector-grid" id="vectorGrid">
        <article class="vec-card" id="vec-canvas" data-state="pending">
          <div class="vec-top"><span class="vec-name"><span class="vec-idx mono">01</span>Canvas 2D 指纹哈希</span><span class="pill" id="st-canvas">扫描中</span></div>
          <div class="vec-val mono" id="val-canvas">--</div>
          <div class="vec-detail" id="det-canvas">绘制多语文本、渐变与抗锯齿几何计算局部哈希</div>
        </article>

        <article class="vec-card" id="vec-webgl" data-state="pending">
          <div class="vec-top"><span class="vec-name"><span class="vec-idx mono">02</span>WebGL / WebGL2 显卡与渲染器</span><span class="pill" id="st-webgl">扫描中</span></div>
          <div class="vec-val mono" id="val-webgl">--</div>
          <div class="vec-detail" id="det-webgl">提取 UNMASKED_VENDOR / RENDERER 并校验软件渲染器</div>
        </article>

        <article class="vec-card" id="vec-audio" data-state="pending">
          <div class="vec-top"><span class="vec-name"><span class="vec-idx mono">03</span>AudioContext 音频指纹哈希</span><span class="pill" id="st-audio">扫描中</span></div>
          <div class="vec-val mono" id="val-audio">--</div>
          <div class="vec-detail" id="det-audio">OfflineAudioContext 离线压缩采样（DataView 浮点安全读取）</div>
        </article>

        <article class="vec-card" id="vec-rects" data-state="pending">
          <div class="vec-top"><span class="vec-name"><span class="vec-idx mono">04</span>ClientRects / DOMRect 微度量</span><span class="pill" id="st-rects">扫描中</span></div>
          <div class="vec-val mono" id="val-rects">--</div>
          <div class="vec-detail" id="det-rects">双次 DOM 排版几何度量一致性与短哈希核验</div>
        </article>

        <article class="vec-card" id="vec-webdriver" data-state="pending">
          <div class="vec-top"><span class="vec-name"><span class="vec-idx mono">05</span>WebDriver &amp; 自动化隐身核验</span><span class="pill" id="st-webdriver">扫描中</span></div>
          <div class="vec-val" id="val-webdriver">--</div>
          <div class="vec-detail" id="det-webdriver">扫描 navigator.webdriver、cdc_* 与自动化注入残留</div>
        </article>

        <article class="vec-card" id="vec-uach" data-state="pending">
          <div class="vec-top"><span class="vec-name"><span class="vec-idx mono">06</span>UA 与 High-Entropy UA-CH</span><span class="pill" id="st-uach">扫描中</span></div>
          <div class="vec-val" id="val-uach">--</div>
          <div class="vec-detail" id="det-uach">比对 User-Agent 与高熵 Client Hints 平台/架构/版本</div>
        </article>

        <article class="vec-card" id="vec-tz" data-state="pending">
          <div class="vec-top"><span class="vec-name"><span class="vec-idx mono">07</span>时区与 UTC 偏移</span><span class="pill" id="st-tz">扫描中</span></div>
          <div class="vec-val mono" id="val-tz">--</div>
          <div class="vec-detail" id="det-tz">Intl.DateTimeFormat 与 getTimezoneOffset() 联合核对</div>
        </article>

        <article class="vec-card" id="vec-lang" data-state="pending">
          <div class="vec-top"><span class="vec-name"><span class="vec-idx mono">08</span>语言与 Locale 列表</span><span class="pill" id="st-lang">扫描中</span></div>
          <div class="vec-val mono" id="val-lang">--</div>
          <div class="vec-detail" id="det-lang">核验 navigator.language 与 navigator.languages 顺序一致性</div>
        </article>

        <article class="vec-card" id="vec-screen" data-state="pending">
          <div class="vec-top"><span class="vec-name"><span class="vec-idx mono">09</span>屏幕 / 可用区 / DPR / 色深</span><span class="pill" id="st-screen">扫描中</span></div>
          <div class="vec-val mono" id="val-screen">--</div>
          <div class="vec-detail" id="det-screen">比对配置分辨率、avail 视口区、缩放倍率与色深</div>
        </article>

        <article class="vec-card" id="vec-hardware" data-state="pending">
          <div class="vec-top"><span class="vec-name"><span class="vec-idx mono">10</span>硬件并发与内存</span><span class="pill" id="st-hardware">扫描中</span></div>
          <div class="vec-val mono" id="val-hardware">--</div>
          <div class="vec-detail" id="det-hardware">检测 hardwareConcurrency 与 deviceMemory 合理性</div>
        </article>

        <article class="vec-card" id="vec-media" data-state="pending">
          <div class="vec-top"><span class="vec-name"><span class="vec-idx mono">11</span>媒体设备与语音列表隔离</span><span class="pill" id="st-media">扫描中</span></div>
          <div class="vec-val mono" id="val-media">--</div>
          <div class="vec-detail" id="det-media">无权限被动盘点设备计数、标签暴露与 speechSynthesis 语音</div>
        </article>

        <article class="vec-card" id="vec-webrtc" data-state="pending">
          <div class="vec-top"><span class="vec-name"><span class="vec-idx mono">12</span>WebRTC 本地隔离策略</span><span class="pill" id="st-webrtc">扫描中</span></div>
          <div class="vec-val" id="val-webrtc">--</div>
          <div class="vec-detail" id="det-webrtc">静态读取配置隔离策略与 API 状态（严禁发起 STUN 探测）</div>
        </article>
      </div>

      <div class="ua-box">
        <div class="ua-text mono" id="fpUa">--</div>
        <button type="button" class="btn-ctl" id="btnCopyUa">复制 UA</button>
      </div>
    </section>

    <section class="card" aria-label="按需外部权威检测站">
      <div class="section-head">
        <h2>
          <svg class="ico" viewBox="0 0 24 24" aria-hidden="true"><path d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6"/><polyline points="15 3 21 3 21 9"/><line x1="10" y1="14" x2="21" y2="3"/></svg>
          按需外网权威检测站（点击才打开，平时零流量）
        </h2>
        <div class="section-meta">
          <span>8 大主流指纹与代理纯度站点 · 建议新环境抽检 1 次</span>
        </div>
      </div>
      <div class="sites-grid">${testSiteCards}</div>
    </section>

    <p class="foot-note">本页用于本地环境隔离、一致性与新设备画像核验，全程离线运行不产生任何外网请求（不构成绝对匿名承诺）；可在「设置 → 网络与代理 → 浏览器启动」随时关闭。</p>
  </main>

<script>
(() => {
  const THEME_KEY = "maobu.startPage.theme";
  const EXPECTED = ${expectedPayload};

  const applyStartPageTheme = (choice) => {
    const next = choice === "dark" ? "dark" : "light";
    document.documentElement.dataset.theme = next;
    document.querySelectorAll("[data-theme-choice]").forEach((btn) => {
      btn.setAttribute("aria-checked", btn.getAttribute("data-theme-choice") === next ? "true" : "false");
    });
  };
  try {
    const saved = localStorage.getItem(THEME_KEY);
    if (saved === "dark" || saved === "light") applyStartPageTheme(saved);
    else applyStartPageTheme("light");
  } catch {
    applyStartPageTheme("light");
  }
  document.querySelectorAll("[data-theme-choice]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const choice = btn.getAttribute("data-theme-choice") === "dark" ? "dark" : "light";
      applyStartPageTheme(choice);
      try { localStorage.setItem(THEME_KEY, choice); } catch {}
    });
  });

  const byId = (id) => document.getElementById(id);
  const setText = (id, text) => {
    const el = byId(id);
    if (el) el.textContent = text;
  };
  const setBadge = (id, state, text) => {
    const el = byId(id);
    if (!el) return;
    el.textContent = text;
    el.className = "pill " + (state === "pass" ? "pill-ok" : state === "danger" ? "pill-danger" : state === "warn" ? "pill-warn" : "");
  };
  const setVector = (key, state, badgeText, valueText, detailText) => {
    const card = byId("vec-" + key);
    if (card) card.setAttribute("data-state", state);
    setBadge("st-" + key, state, badgeText);
    setText("val-" + key, valueText);
    setText("det-" + key, detailText);
  };

  /* 纯 JS SHA-256 兜底（兼容 file:// 非安全上下文）+ FNV-1a 最后兜底 */
  const fnv1aHex = (str) => {
    let h1 = 0x811c9dc5;
    let h2 = 0x9e3779b1;
    for (let i = 0; i < str.length; i++) {
      const c = str.charCodeAt(i);
      h1 ^= c;
      h1 = Math.imul(h1, 0x01000193) >>> 0;
      h2 ^= (c + i) & 0xff;
      h2 = Math.imul(h2, 0x85ebca6b) >>> 0;
    }
    return (h1.toString(16).padStart(8, "0") + h2.toString(16).padStart(8, "0")).toUpperCase();
  };

  const sha256Js = (input) => {
    const bytes = [];
    for (let i = 0; i < input.length; i++) {
      let cp = input.charCodeAt(i);
      if (cp < 0x80) bytes.push(cp);
      else if (cp < 0x800) bytes.push(0xc0 | (cp >> 6), 0x80 | (cp & 0x3f));
      else if (cp >= 0xd800 && cp <= 0xdbff && i + 1 < input.length) {
        const next = input.charCodeAt(++i);
        cp = 0x10000 + (((cp & 0x3ff) << 10) | (next & 0x3ff));
        bytes.push(0xf0 | (cp >> 18), 0x80 | ((cp >> 12) & 0x3f), 0x80 | ((cp >> 6) & 0x3f), 0x80 | (cp & 0x3f));
      } else {
        bytes.push(0xe0 | (cp >> 12), 0x80 | ((cp >> 6) & 0x3f), 0x80 | (cp & 0x3f));
      }
    }
    const K = [
      0x428a2f98,0x71374491,0xb5c0fbcf,0xe9b5dba5,0x3956c25b,0x59f111f1,0x923f82a4,0xab1c5ed5,
      0xd807aa98,0x12835b01,0x243185be,0x550c7dc3,0x72be5d74,0x80deb1fe,0x9bdc06a7,0xc19bf174,
      0xe49b69c1,0xefbe4786,0x0fc19dc6,0x240ca1cc,0x2de92c6f,0x4a7484aa,0x5cb0a9dc,0x76f988da,
      0x983e5152,0xa831c66d,0xb00327c8,0xbf597fc7,0xc6e00bf3,0xd5a79147,0x06ca6351,0x14292967,
      0x27b70a85,0x2e1b2138,0x4d2c6dfc,0x53380d13,0x650a7354,0x766a0abb,0x81c2c92e,0x92722c85,
      0xa2bfe8a1,0xa81a664b,0xc24b8b70,0xc76c51a3,0xd192e819,0xd6990624,0xf40e3585,0x106aa070,
      0x19a4c116,0x1e376c08,0x2748774c,0x34b0bcb5,0x391c0cb3,0x4ed8aa4a,0x5b9cca4f,0x682e6ff3,
      0x748f82ee,0x78a5636f,0x84c87814,0x8cc70208,0x90befffa,0xa4506ceb,0xbef9a3f7,0xc67178f2
    ];
    const H = [0x6a09e667,0xbb67ae85,0x3c6ef372,0xa54ff53a,0x510e527f,0x9b05688c,0x1f83d9ab,0x5be0cd19];
    const bitLen = bytes.length * 8;
    bytes.push(0x80);
    while ((bytes.length % 64) !== 56) bytes.push(0);
    const hi = Math.floor(bitLen / 0x100000000);
    const lo = bitLen >>> 0;
    bytes.push((hi >>> 24) & 255, (hi >>> 16) & 255, (hi >>> 8) & 255, hi & 255, (lo >>> 24) & 255, (lo >>> 16) & 255, (lo >>> 8) & 255, lo & 255);
    const W = new Array(64);
    for (let i = 0; i < bytes.length; i += 64) {
      for (let t = 0; t < 16; t++) {
        W[t] = ((bytes[i + t * 4] << 24) | (bytes[i + t * 4 + 1] << 16) | (bytes[i + t * 4 + 2] << 8) | bytes[i + t * 4 + 3]) >>> 0;
      }
      for (let t = 16; t < 64; t++) {
        const s0 = (((W[t - 15] >>> 7) | (W[t - 15] << 25)) ^ ((W[t - 15] >>> 18) | (W[t - 15] << 14)) ^ (W[t - 15] >>> 3)) >>> 0;
        const s1 = (((W[t - 2] >>> 17) | (W[t - 2] << 15)) ^ ((W[t - 2] >>> 19) | (W[t - 2] << 13)) ^ (W[t - 2] >>> 10)) >>> 0;
        W[t] = (W[t - 16] + s0 + W[t - 7] + s1) >>> 0;
      }
      let [a, b, c, d, e, f, g, h] = H;
      for (let t = 0; t < 64; t++) {
        const S1 = (((e >>> 6) | (e << 26)) ^ ((e >>> 11) | (e << 21)) ^ ((e >>> 25) | (e << 7))) >>> 0;
        const ch = ((e & f) ^ ((~e) & g)) >>> 0;
        const t1 = (h + S1 + ch + K[t] + W[t]) >>> 0;
        const S0 = (((a >>> 2) | (a << 30)) ^ ((a >>> 13) | (a << 19)) ^ ((a >>> 22) | (a << 10))) >>> 0;
        const maj = ((a & b) ^ (a & c) ^ (b & c)) >>> 0;
        const t2 = (S0 + maj) >>> 0;
        h = g; g = f; f = e; e = (d + t1) >>> 0; d = c; c = b; b = a; a = (t1 + t2) >>> 0;
      }
      H[0] = (H[0] + a) >>> 0; H[1] = (H[1] + b) >>> 0; H[2] = (H[2] + c) >>> 0; H[3] = (H[3] + d) >>> 0;
      H[4] = (H[4] + e) >>> 0; H[5] = (H[5] + f) >>> 0; H[6] = (H[6] + g) >>> 0; H[7] = (H[7] + h) >>> 0;
    }
    return H.map((x) => x.toString(16).padStart(8, "0")).join("").toUpperCase();
  };

  let hashModeUsed = "SHA-256 (纯 JS 本地兜底)";
  const digestHex = async (text) => {
    const raw = String(text ?? "");
    try {
      if (typeof crypto !== "undefined" && crypto.subtle && typeof crypto.subtle.digest === "function" && typeof TextEncoder !== "undefined") {
        const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(raw));
        const view = new DataView(buf);
        let out = "";
        for (let i = 0; i < view.byteLength; i++) out += view.getUint8(i).toString(16).padStart(2, "0");
        hashModeUsed = "SHA-256 (WebCrypto 原生)";
        return out.toUpperCase();
      }
    } catch {}
    try {
      hashModeUsed = "SHA-256 (本地纯 JS 兜底)";
      return sha256Js(raw);
    } catch {
      hashModeUsed = "FNV-1a (轻量降级)";
      return fnv1aHex(raw);
    }
  };
  const shortHash = (hex, len = 12) => (hex || "000000000000").slice(0, len).toUpperCase();

  const hashToColor = (hex, slot) => {
    const chunk = parseInt((hex || "").slice(0, 6) || "6355c7", 16);
    const hue = ((chunk % 360) + slot * 47) % 360;
    const sat = 66 + (chunk % 16);
    const light = 50 + ((chunk >> 4) % 12);
    return "hsl(" + hue + " " + sat + "% " + light + "%)";
  };

  const inferPlatformFromUa = (ua) => {
    const s = String(ua || "").toLowerCase();
    if (s.includes("mac os") || s.includes("macintosh")) return "macOS";
    if (s.includes("linux") && !s.includes("android")) return "Linux";
    if (s.includes("windows")) return "Windows";
    return "";
  };

  const extractChromeMajor = (ua) => {
    const m = String(ua || "").match(/(?:Chrome|Chromium|Edg)\\/(\\d+)/i);
    return m ? m[1] : "";
  };

  const formatUtcOffset = (offsetMinutes) => {
    const total = -Number(offsetMinutes || 0);
    const sign = total >= 0 ? "+" : "-";
    const abs = Math.abs(total);
    const hh = String(Math.floor(abs / 60)).padStart(2, "0");
    const mm = String(abs % 60).padStart(2, "0");
    return "UTC" + sign + hh + ":" + mm;
  };

  const copyTextSafely = async (text) => {
    try {
      if (navigator.clipboard && typeof navigator.clipboard.writeText === "function") {
        await navigator.clipboard.writeText(text);
        return true;
      }
    } catch {}
    try {
      const ta = document.createElement("textarea");
      ta.value = text;
      ta.setAttribute("readonly", "");
      ta.style.cssText = "position:fixed;left:-9999px;top:-9999px;opacity:0;";
      document.body.appendChild(ta);
      ta.select();
      const ok = document.execCommand("copy");
      ta.remove();
      return !!ok;
    } catch {
      return false;
    }
  };

  let lastReport = null;

  const probeCanvas = async () => {
    try {
      const c = document.createElement("canvas");
      c.width = 260;
      c.height = 68;
      const ctx = c.getContext("2d");
      if (!ctx) return { status: "warn", badge: "不可用", value: "2D Context 缺失", detail: "浏览器未返回 Canvas 2D 上下文", hash: "" };
      const grad = ctx.createLinearGradient(0, 0, 260, 68);
      grad.addColorStop(0, "#5b4bc4");
      grad.addColorStop(0.5, "#0ea5e9");
      grad.addColorStop(1, "#f97316");
      ctx.fillStyle = grad;
      ctx.fillRect(6, 6, 248, 56);
      ctx.beginPath();
      ctx.arc(224, 34, 18, 0, Math.PI * 1.65);
      ctx.strokeStyle = "rgba(255,255,255,0.85)";
      ctx.lineWidth = 2.5;
      ctx.stroke();
      ctx.textBaseline = "alphabetic";
      ctx.font = "600 15px Arial, sans-serif";
      ctx.fillStyle = "#0f172a";
      ctx.fillText("Maobu·千境 FP 0123456789", 14, 30);
      ctx.font = "13px Georgia, serif";
      ctx.fillStyle = "rgba(255,255,255,0.92)";
      ctx.fillText("Canvas2D Δ≈π ★", 14, 52);
      const dataUrl = c.toDataURL();
      if (!dataUrl || dataUrl.length < 32) {
        return { status: "warn", badge: "已屏蔽", value: "空数据输出", detail: "toDataURL() 返回异常长度，可能被扩展阻断", hash: "" };
      }
      const full = await digestHex(dataUrl);
      const h = shortHash(full, 12);
      return {
        status: "pass",
        badge: "已隔离",
        value: h,
        detail: "260×68 多语/渐变/抗锯齿几何哈希 · 字节数 " + dataUrl.length,
        hash: h,
      };
    } catch (e) {
      return { status: "warn", badge: "受限", value: "采集降级", detail: String(e && e.message || "Canvas API 异常"), hash: "" };
    }
  };

  const probeWebGL = async () => {
    try {
      const c = document.createElement("canvas");
      const gl2 = c.getContext("webgl2");
      const gl = gl2 || c.getContext("webgl") || c.getContext("experimental-webgl");
      if (!gl) {
        return { status: "warn", badge: "未启用", value: "WebGL 不可用", detail: "未获取到 WebGL / WebGL2 上下文", hash: "", vendor: "", renderer: "", isSoftware: false };
      }
      const ext = gl.getExtension("WEBGL_debug_renderer_info");
      const vendor = String((ext ? gl.getParameter(ext.UNMASKED_VENDOR_WEBGL) : gl.getParameter(gl.VENDOR)) || "未知厂商");
      const renderer = String((ext ? gl.getParameter(ext.UNMASKED_RENDERER_WEBGL) : gl.getParameter(gl.RENDERER)) || "未知渲染器");
      const version = String(gl.getParameter(gl.VERSION) || (gl2 ? "WebGL 2.0" : "WebGL 1.0"));
      const maxTex = String(gl.getParameter(gl.MAX_TEXTURE_SIZE) || "");
      const sig = [vendor, renderer, version, maxTex, gl2 ? "webgl2" : "webgl1"].join("|");
      const full = await digestHex(sig);
      const h = shortHash(full, 12);
      const swMatch = renderer.match(/\\bswiftshader\\b|\\bllvmpipe\\b|microsoft\\s+basic\\s+render|software\\s+rasterizer/i);
      if (swMatch) {
        return {
          status: "danger",
          badge: "软件渲染告警",
          value: h + " · " + swMatch[0],
          detail: "告警：命中软件渲染器 (" + renderer + ")，建议检查硬件加速与 GPU 配置",
          hash: h,
          vendor,
          renderer,
          isSoftware: true,
        };
      }
      return {
        status: "pass",
        badge: gl2 ? "WebGL2 正常" : "WebGL 正常",
        value: h + " · " + vendor,
        detail: renderer,
        hash: h,
        vendor,
        renderer,
        isSoftware: false,
      };
    } catch (e) {
      return { status: "warn", badge: "受限", value: "WebGL 采集降级", detail: String(e && e.message || "WebGL API 异常"), hash: "", vendor: "", renderer: "", isSoftware: false };
    }
  };

  const probeAudio = async () => {
    try {
      const Ctx = window.OfflineAudioContext || window.webkitOfflineAudioContext;
      if (!Ctx) {
        return { status: "warn", badge: "不支持", value: "OfflineAudioContext 缺失", detail: "当前环境未暴露离线音频渲染接口", hash: "" };
      }
      const ac = new Ctx(1, 5000, 44100);
      const osc = ac.createOscillator();
      osc.type = "triangle";
      osc.frequency.value = 10000;
      const comp = ac.createDynamicsCompressor();
      if (comp.threshold) comp.threshold.value = -50;
      if (comp.knee) comp.knee.value = 40;
      if (comp.ratio) comp.ratio.value = 12;
      if (comp.attack) comp.attack.value = 0;
      if (comp.release) comp.release.value = 0.25;
      osc.connect(comp);
      comp.connect(ac.destination);
      osc.start(0);
      let timerId = null;
      const rendered = await Promise.race([
        ac.startRendering(),
        new Promise((_, reject) => {
          timerId = setTimeout(() => reject(new Error("音频渲染超时")), 2200);
        }),
      ]).finally(() => {
        if (timerId !== null) clearTimeout(timerId);
      });
      const channel = rendered.getChannelData(0).slice(0, 1000);
      const view = new DataView(channel.buffer, channel.byteOffset, channel.byteLength);
      const littleEndian = new DataView(new Uint16Array([0x0102]).buffer).getUint8(0) === 0x02;
      let sum = 0;
      for (let i = 0; i < channel.length; i++) {
        sum += Math.abs(view.getFloat32(i * 4, littleEndian));
      }
      const full = await digestHex(sum.toFixed(10));
      const h = shortHash(full, 12);
      return {
        status: "pass",
        badge: "正常",
        value: h,
        detail: "1000 采样点 DataView 累加熵 · sum=" + sum.toFixed(4),
        hash: h,
      };
    } catch (e) {
      return { status: "warn", badge: "已降级", value: "离线音频采集受限", detail: String(e && e.message || "AudioContext 降级处理"), hash: "" };
    }
  };

  const probeClientRects = async () => {
    let el = null;
    try {
      if (!document.body) return { status: "warn", badge: "未就绪", value: "DOM 未挂载", detail: "document.body 暂不可用", hash: "" };
      el = document.createElement("span");
      el.textContent = "Maobu·千境 DOMRect 0123456789 汉字Aa";
      el.style.cssText = "position:fixed;left:-9999px;top:-9999px;visibility:hidden;font:14.25px/1.33 sans-serif;letter-spacing:0.35px;white-space:nowrap;";
      document.body.appendChild(el);
      const r1 = el.getBoundingClientRect();
      const r2 = el.getBoundingClientRect();
      const stable = r1.x === r2.x && r1.y === r2.y && r1.width === r2.width && r1.height === r2.height;
      const raw = [r1.x, r1.y, r1.width, r1.height, r1.top, r1.left].map((n) => Number(n).toFixed(4)).join(":");
      const full = await digestHex(raw);
      const h = shortHash(full, 12);
      return {
        status: stable ? "pass" : "warn",
        badge: stable ? "稳定一致" : "抖动",
        value: h,
        detail: Number(r1.width).toFixed(2) + " × " + Number(r1.height).toFixed(2) + " px · 双次采样" + (stable ? "一致" : "不一致"),
        hash: h,
      };
    } catch (e) {
      return { status: "warn", badge: "受限", value: "DOMRect 异常", detail: String(e && e.message || "无法度量元素矩形"), hash: "" };
    } finally {
      try { if (el && el.parentNode) el.parentNode.removeChild(el); } catch {}
    }
  };

  const probeWebDriver = () => {
    const hits = [];
    try {
      if (navigator.webdriver === true) hits.push("navigator.webdriver=true");
      if (/HeadlessChrome\\//i.test(navigator.userAgent || "")) hits.push("UA:HeadlessChrome");
      const winRe = /^(?:\\$?cdc_|__playwright|__pw_manual|__PW_inspect|__puppeteer|_phantom$|callPhantom$|__nightmare$|domAutomation(?:Controller)?$|__webdriver_|__selenium_|__driver_|__fxdriver_|_Selenium_IDE_Recorder$|_selenium$)/;
      for (const k of Object.getOwnPropertyNames(window)) {
        if (winRe.test(k)) hits.push("window." + k);
      }
      for (const k of Object.getOwnPropertyNames(document)) {
        if (/^(?:\\$?cdc_|__webdriver_|__driver_|__selenium_)/.test(k)) hits.push("document." + k);
      }
      if (document.documentElement && typeof document.documentElement.hasAttribute === "function" && document.documentElement.hasAttribute("webdriver")) {
        hits.push("html[webdriver]");
      }
    } catch {}
    if (hits.length > 0) {
      return {
        status: "danger",
        badge: "检出残留",
        value: "发现 " + hits.length + " 项自动化痕迹",
        detail: hits.slice(0, 4).join(" · "),
        hits,
      };
    }
    return {
      status: "pass",
      badge: "隐身通过",
      value: "webdriver = " + String(navigator.webdriver),
      detail: "未检出 cdc_*、__playwright、__puppeteer 等常见自动化残留",
      hits: [],
    };
  };

  const probeUaCh = async () => {
    const ua = navigator.userAgent || "";
    const uaOs = inferPlatformFromUa(ua);
    const uaMajor = extractChromeMajor(ua);
    const uaData = navigator.userAgentData;
    if (!uaData) {
      const h = shortHash(await digestHex(ua + "|" + (navigator.platform || "")), 10);
      return {
        status: "pass",
        badge: "无 UA-CH",
        value: (uaOs || navigator.platform || "未知平台") + " · 非 Chromium 特征",
        detail: "当前内核未暴露 userAgentData（符合 Firefox/经典引擎预期）",
        hash: h,
      };
    }
    try {
      const hi = typeof uaData.getHighEntropyValues === "function"
        ? await uaData.getHighEntropyValues(["platform", "platformVersion", "architecture", "model", "uaFullVersion", "fullVersionList"])
        : {};
      const chPlatform = String(hi.platform || uaData.platform || "");
      const chArch = String(hi.architecture || "");
      const chVer = String(hi.uaFullVersion || "");
      const chPlatVer = String(hi.platformVersion || "");
      const list = Array.isArray(hi.fullVersionList) && hi.fullVersionList.length ? hi.fullVersionList : (Array.isArray(uaData.brands) ? uaData.brands : []);
      const brandHit = list.find((b) => /chrom|edge|opera|brave/i.test(String(b && b.brand || "")));
      const chMajor = brandHit && brandHit.version ? String(brandHit.version).split(".")[0] : (chVer ? chVer.split(".")[0] : "");
      const issues = [];
      if (uaOs && chPlatform && uaOs.toLowerCase() !== chPlatform.toLowerCase()) {
        issues.push("平台冲突 (UA:" + uaOs + " ≠ CH:" + chPlatform + ")");
      }
      if (uaMajor && chMajor && uaMajor !== chMajor) {
        issues.push("主版本冲突 (UA:" + uaMajor + " ≠ CH:" + chMajor + ")");
      }
      const sig = [ua, chPlatform, chPlatVer, chArch, chVer].join("|");
      const h = shortHash(await digestHex(sig), 10);
      if (issues.length) {
        return {
          status: "danger",
          badge: "不一致",
          value: (chPlatform || "未知") + (chArch ? " / " + chArch : ""),
          detail: issues.join("；"),
          hash: h,
        };
      }
      return {
        status: "pass",
        badge: "一致",
        value: (chPlatform || uaOs || "未知") + (chArch ? " · " + chArch : "") + (chVer ? " · v" + chVer : uaMajor ? " · v" + uaMajor : ""),
        detail: "UA 与高熵 Client Hints 平台/版本号对齐" + (chPlatVer ? " (OS " + chPlatVer + ")" : ""),
        hash: h,
      };
    } catch (e) {
      const h = shortHash(await digestHex(ua), 10);
      return { status: "warn", badge: "降级", value: uaOs || "未知平台", detail: "高熵 UA-CH 读取受限：" + String(e && e.message || ""), hash: h };
    }
  };

  const probeTimezone = () => {
    let tz = "";
    let offsetMin = 0;
    try { tz = Intl.DateTimeFormat().resolvedOptions().timeZone || ""; } catch {}
    try { offsetMin = new Date().getTimezoneOffset(); } catch {}
    const utcStr = formatUtcOffset(offsetMin);
    setText("actualTz", (tz || "未知") + " (" + utcStr + ")");
    if (!EXPECTED.timezone) {
      setBadge("tzBadge", "info", "自动");
      return {
        status: tz ? "pass" : "warn",
        badge: tz ? "自动" : "未知",
        value: (tz || "未知") + " · " + utcStr,
        detail: "未显式固定时区，当前跟随启动策略 / 系统时区",
        tz,
        utcOffset: utcStr,
      };
    }
    const matched = tz === EXPECTED.timezone;
    setBadge("tzBadge", matched ? "pass" : "danger", matched ? "一致" : "不一致");
    return {
      status: matched ? "pass" : "danger",
      badge: matched ? "一致" : "偏移告警",
      value: (tz || "未知") + " · " + utcStr,
      detail: matched ? "与环境预期时区 " + EXPECTED.timezone + " 完全吻合" : "预期 " + EXPECTED.timezone + "，实测为 " + (tz || "空"),
      tz,
      utcOffset: utcStr,
    };
  };

  const probeLanguage = () => {
    const lang = navigator.language || "";
    const langs = Array.isArray(navigator.languages) ? navigator.languages.filter(Boolean) : (lang ? [lang] : []);
    const joined = langs.join(", ") || lang || "未知";
    setText("actualLang", joined);
    const primaryMatchesList = !langs.length || !lang || langs[0].toLowerCase() === lang.toLowerCase();
    if (!EXPECTED.locale) {
      setBadge("langBadge", primaryMatchesList ? "info" : "warn", primaryMatchesList ? "自动" : "顺序异常");
      return {
        status: primaryMatchesList ? "pass" : "warn",
        badge: primaryMatchesList ? "自动" : "顺序异常",
        value: lang || "未知",
        detail: "Accept 列表：" + joined,
        language: lang,
        languages: langs,
      };
    }
    const matched = lang.toLowerCase() === EXPECTED.locale.toLowerCase();
    setBadge("langBadge", matched ? "pass" : "warn", matched ? "一致" : "已覆盖");
    return {
      status: matched && primaryMatchesList ? "pass" : "warn",
      badge: matched ? "一致" : "不一致",
      value: lang || "未知",
      detail: (matched ? "与预期 " + EXPECTED.locale + " 一致" : "预期 " + EXPECTED.locale + "，实测 " + (lang || "空")) + " · 列表 [" + joined + "]",
      language: lang,
      languages: langs,
    };
  };

  const probeScreen = () => {
    const w = Number(screen.width || 0);
    const h = Number(screen.height || 0);
    const aw = Number(screen.availWidth || 0);
    const ah = Number(screen.availHeight || 0);
    const dpr = Number(window.devicePixelRatio || 1);
    const depth = Number(screen.colorDepth || 24);
    const value = w + " × " + h + " · @" + dpr + "x · " + depth + "bit";
    const availSane = aw <= w && ah <= h && w > 0 && h > 0;
    const hasExpected = EXPECTED.screenWidth > 0 && EXPECTED.screenHeight > 0;
    const expectedMatch = !hasExpected || (w === EXPECTED.screenWidth && h === EXPECTED.screenHeight);
    if (!availSane) {
      return { status: "warn", badge: "边界异常", value, detail: "可用区 " + aw + "×" + ah + " 超出物理分辨率边界", width: w, height: h, availWidth: aw, availHeight: ah, dpr, colorDepth: depth };
    }
    if (!expectedMatch) {
      return { status: "warn", badge: "与配置不同", value, detail: "配置 " + EXPECTED.screenWidth + "×" + EXPECTED.screenHeight + " · 可用区 " + aw + "×" + ah, width: w, height: h, availWidth: aw, availHeight: ah, dpr, colorDepth: depth };
    }
    return { status: "pass", badge: hasExpected ? "匹配" : "正常", value, detail: "可用区 " + aw + " × " + ah + " · 视口 " + window.innerWidth + " × " + window.innerHeight, width: w, height: h, availWidth: aw, availHeight: ah, dpr, colorDepth: depth };
  };

  const probeHardware = () => {
    const cores = Number(navigator.hardwareConcurrency || 0);
    const mem = typeof navigator.deviceMemory === "number" ? navigator.deviceMemory : null;
    const coreText = cores > 0 ? cores + " 核" : "未暴露";
    const memText = mem !== null ? mem + " GB" : "未暴露(非 Chromium)";
    const value = coreText + " · " + memText;
    if (EXPECTED.cores > 0 && cores > 0 && cores !== EXPECTED.cores) {
      return { status: "warn", badge: "核数偏差", value, detail: "环境配置 " + EXPECTED.cores + " 核，实测 " + cores + " 核 · 平台 " + (navigator.platform || "未知"), cores, memoryGb: mem };
    }
    if (cores > 0 && (cores < 2 || cores > 128)) {
      return { status: "warn", badge: "非常规值", value, detail: "核数偏离常见桌面区间 · 平台 " + (navigator.platform || "未知"), cores, memoryGb: mem };
    }
    return { status: "pass", badge: "正常", value, detail: "navigator.platform = " + (navigator.platform || "未知"), cores, memoryGb: mem };
  };

  const probeMediaAndSpeech = async () => {
    let devCount = null;
    let audioIn = 0;
    let videoIn = 0;
    let audioOut = 0;
    let labelsExposed = false;
    try {
      if (navigator.mediaDevices && typeof navigator.mediaDevices.enumerateDevices === "function") {
        const list = await navigator.mediaDevices.enumerateDevices();
        if (Array.isArray(list)) {
          devCount = list.length;
          for (const d of list) {
            if (d && d.kind === "audioinput") audioIn++;
            else if (d && d.kind === "videoinput") videoIn++;
            else if (d && d.kind === "audiooutput") audioOut++;
            if (d && typeof d.label === "string" && d.label.trim().length > 0) labelsExposed = true;
          }
        }
      }
    } catch {}
    let voiceCount = null;
    try {
      const ss = typeof speechSynthesis !== "undefined" ? speechSynthesis : window.speechSynthesis;
      if (ss && typeof ss.getVoices === "function") {
        const voices = ss.getVoices();
        if (Array.isArray(voices)) voiceCount = voices.length;
      }
    } catch {}
    const devText = devCount === null ? "设备 API 受限" : devCount + " 台设备 (" + audioIn + "麦/" + videoIn + "摄/" + audioOut + "扬)";
    const voiceText = voiceCount === null ? "语音不可用" : voiceCount + " 语音";
    if (labelsExposed) {
      return {
        status: "warn",
        badge: "标签暴露",
        value: devText + " · " + voiceText,
        detail: "未授权态检测到真实媒体设备名称，可能增加硬件区分度",
        devices: devCount,
        voices: voiceCount,
        labelsExposed: true,
      };
    }
    return {
      status: "pass",
      badge: "已脱敏",
      value: devText + " · " + voiceText,
      detail: "设备标签未裸露 · 被动读取无权限弹窗",
      devices: devCount,
      voices: voiceCount,
      labelsExposed: false,
    };
  };

  const probeWebRtcPolicy = () => {
    const apiPresent = typeof RTCPeerConnection !== "undefined" || typeof window.webkitRTCPeerConnection !== "undefined";
    const apiText = apiPresent ? "RTCPeerConnection 可见（受内核策略约束）" : "RTCPeerConnection 已屏蔽";
    if (EXPECTED.hasProxy) {
      return {
        status: "pass",
        badge: "策略隔离",
        value: EXPECTED.webRtcMode,
        detail: apiText + " · 本页零 STUN/ICE 探测，如需实测请点击下方外网检测站",
        apiPresent,
        hasProxy: true,
      };
    }
    return {
      status: "warn",
      badge: "直连模式",
      value: EXPECTED.webRtcMode,
      detail: apiText + " · 当前环境未配置独立代理，将使用系统网络路由",
      apiPresent,
      hasProxy: false,
    };
  };

  const runFullScan = async () => {
    const section = byId("matrixSection");
    if (section) section.classList.add("is-scanning");
    setText("fpUa", navigator.userAgent || "未知");

    const [canvasRes, webglRes, audioRes, rectsRes, uachRes, mediaRes] = await Promise.all([
      probeCanvas(),
      probeWebGL(),
      probeAudio(),
      probeClientRects(),
      probeUaCh(),
      probeMediaAndSpeech(),
    ]);
    const wdRes = probeWebDriver();
    const tzRes = probeTimezone();
    const langRes = probeLanguage();
    const screenRes = probeScreen();
    const hwRes = probeHardware();
    const rtcRes = probeWebRtcPolicy();

    const entries = [
      ["canvas", canvasRes],
      ["webgl", webglRes],
      ["audio", audioRes],
      ["rects", rectsRes],
      ["webdriver", wdRes],
      ["uach", uachRes],
      ["tz", tzRes],
      ["lang", langRes],
      ["screen", screenRes],
      ["hardware", hwRes],
      ["media", mediaRes],
      ["webrtc", rtcRes],
    ];

    let passCount = 0;
    let warnCount = 0;
    let dangerCount = 0;
    for (const [key, res] of entries) {
      setVector(key, res.status, res.badge, res.value, res.detail);
      if (res.status === "pass") passCount++;
      else if (res.status === "danger") dangerCount++;
      else warnCount++;
    }

    const envSig = [tzRes.tz, langRes.language, screenRes.width + "x" + screenRes.height, hwRes.cores, navigator.platform || ""].join("|");
    const envHash = shortHash(await digestHex(envSig), 10);

    const dnaChannels = [
      canvasRes.hash || shortHash(await digestHex(canvasRes.value), 8),
      webglRes.hash || shortHash(await digestHex(webglRes.value), 8),
      audioRes.hash || shortHash(await digestHex(audioRes.value), 8),
      rectsRes.hash || shortHash(await digestHex(rectsRes.value), 8),
      uachRes.hash || shortHash(await digestHex(uachRes.value), 8),
      envHash,
    ];
    const compositeHex = await digestHex(dnaChannels.join(":"));
    const dnaId = "DNA-" + compositeHex.slice(0, 4) + "-" + compositeHex.slice(4, 8) + "-" + compositeHex.slice(8, 12);
    setText("dnaCompositeId", dnaId);
    for (let i = 0; i < 6; i++) {
      const color = hashToColor(dnaChannels[i], i);
      const seg = byId("dnaSeg" + i);
      const dot = byId("dnaDot" + i);
      if (seg) seg.style.background = color;
      if (dot) dot.style.background = color;
      setText("dnaLbl" + i, dnaChannels[i].slice(0, 8));
    }

    const total = entries.length;
    const ratio = passCount / total;
    const circumference = 150.8;
    const ring = byId("shieldRing");
    if (ring) {
      ring.style.strokeDashoffset = String((circumference * (1 - ratio)).toFixed(2));
      ring.style.stroke = dangerCount > 0 ? "var(--danger)" : warnCount > 0 ? "var(--warn)" : "var(--ok)";
    }
    setText("shieldRatio", passCount + "/" + total);
    const issueCount = warnCount + dangerCount;
    if (dangerCount > 0) {
      setText("shieldHeadline", "发现 " + dangerCount + " 项高风险异常 · 建议排查");
      setBadge("shieldBadge", "danger", passCount + "/" + total + " 通过 · " + dangerCount + " 告警");
    } else if (warnCount > 0) {
      setText("shieldHeadline", passCount + "/" + total + " 维通过 · " + warnCount + " 项提示关注");
      setBadge("shieldBadge", "warn", passCount + "/" + total + " 通过 · " + warnCount + " 注意");
    } else {
      setText("shieldHeadline", "12 维本地自检全部通过");
      setBadge("shieldBadge", "pass", "12/12 全部通过");
    }
    setText(
      "shieldSummary",
      "通过 " + passCount + " 项 · 提示 " + warnCount + " 项 · 告警 " + dangerCount + " 项（零外网流量核验）",
    );
    setText("hashEngineLabel", "哈希引擎：" + hashModeUsed);
    const nowText = new Date().toLocaleTimeString([], { hour12: false });
    setText("scanTimestamp", "最近扫描：" + nowText);

    lastReport = {
      generatedAt: new Date().toISOString(),
      zeroNetworkTraffic: true,
      hashEngine: hashModeUsed,
      dnaId,
      profile: {
        id: EXPECTED.profileId,
        name: EXPECTED.profileName,
        serial: EXPECTED.serial,
        group: EXPECTED.group,
        engine: EXPECTED.engine,
        configuredOs: EXPECTED.platformOsLabel,
        proxyRoute: EXPECTED.proxyRoute,
        exitIp: EXPECTED.exitIp || null,
      },
      shield: {
        total,
        pass: passCount,
        warn: warnCount,
        danger: dangerCount,
        issues: issueCount,
      },
      userAgent: navigator.userAgent || "",
      vectors: {
        canvas: canvasRes,
        webgl: webglRes,
        audio: audioRes,
        clientRects: rectsRes,
        webdriver: wdRes,
        uaClientHints: uachRes,
        timezone: tzRes,
        language: langRes,
        screen: screenRes,
        hardware: hwRes,
        mediaAndSpeech: mediaRes,
        webrtcPolicy: rtcRes,
      },
    };
    window.__maobuStartPageReport = lastReport;
    if (section) section.classList.remove("is-scanning");
  };

  const btnRescan = byId("btnRescan");
  if (btnRescan) {
    btnRescan.addEventListener("click", () => {
      runFullScan();
    });
  }

  const btnCopyUa = byId("btnCopyUa");
  if (btnCopyUa) {
    btnCopyUa.addEventListener("click", async () => {
      const ok = await copyTextSafely(navigator.userAgent || "");
      btnCopyUa.textContent = ok ? "已复制 UA" : "复制失败";
      setTimeout(() => { btnCopyUa.textContent = "复制 UA"; }, 1800);
    });
  }

  const btnCopyJson = byId("btnCopyJson");
  if (btnCopyJson) {
    btnCopyJson.addEventListener("click", async () => {
      if (!lastReport) await runFullScan();
      const payload = JSON.stringify(lastReport, null, 2);
      const ok = await copyTextSafely(payload);
      btnCopyJson.textContent = ok ? "已复制报告" : "复制失败";
      setTimeout(() => { btnCopyJson.textContent = "复制 JSON 报告"; }, 1800);
    });
  }

  runFullScan();
})();
</script>
</body>
</html>`;
}

export async function writeProfileStartPage(userDataDir: string, input: StartPageInput): Promise<string> {
  const filePath = join(userDataDir, START_PAGE_FILENAME);
  await writeFileAtomic(filePath, renderStartPageHtml(input));
  return pathToFileURL(filePath).href;
}
