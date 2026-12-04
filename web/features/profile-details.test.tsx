import { expect, test } from "bun:test";
import { resolve } from "node:path";
import { act, createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { HTMLButtonElement, HTMLTextAreaElement } from "happy-dom";
import { createWebDomHarness } from "../../test-fixtures/web-dom.ts";
import type { TotpResult, UiProfile } from "../api.ts";
import { createCookieImportTask } from "../cookie-import-task.ts";
import {
  CookieImportTaskDialog,
  inspectCookieDraft,
  stripExpiredCookiesFromDraft,
} from "../cookie-import-task-panel.tsx";
import { I18nProvider } from "../i18n.tsx";
import { deriveProfileDna, ProfileDetailsPanel } from "./profile-details.tsx";

test("details expose only roster summary fields without credentials or verification claims", () => {
  const profile = {
    id: "environment-a", name: "QA profile", engine: "chromium", chromiumRuntime: "aliasmode", group: "QA", platform: "example.test", tags: ["test"],
    proxy: "user:PRIVATE_PROXY_PASSWORD@127.0.0.1:8080", timezone: "Asia/Shanghai", cookieCount: 3, seeded: true, screen: "1920x1080", has2fa: true,
    serial: 7, running: true, restartPending: true, debugPort: 49999,
    fpVerdict: { verdict: "match", differences: [] }, fpCapturedAt: "PRIVATE_SAMPLE", password: "PRIVATE_ACCOUNT_PASSWORD", controlURL: "PRIVATE_CONTROL_URL",
  } as UiProfile;
  const html = renderToStaticMarkup(createElement(I18nProvider, { children: createElement(ProfileDetailsPanel, { profile, onClose() {}, onEdit() {}, onInspect() {} }) }));
  expect(html).toContain('role="complementary"');
  expect(html).toContain("QA profile"); expect(html).toContain("Chromium"); expect(html).toContain("Proxy details unavailable");
  expect(html).toContain("Saved changes apply at the next start."); expect(html).toContain("Saved cookies");
  expect(html).not.toMatch(/PRIVATE_|49999|aria-modal|role="dialog"|Stored import match|Fingerprint passed/);
  const empty = renderToStaticMarkup(createElement(I18nProvider, { children: createElement(ProfileDetailsPanel, { profile: null, onClose() {}, onEdit() {}, onInspect() {} }) }));
  expect(empty).toBe("");
});

test("details panel renders Overview and Activity timeline tabs plus notes section without leaking credentials", () => {
  const profile = {
    id: "environment-notes",
    name: "Notes profile",
    engine: "chromium",
    group: "Ops",
    platform: "x.com",
    tags: ["vip"],
    notes: "Warmup phase 2",
    proxy: "127.0.0.1:1080",
    timezone: "UTC",
    cookieCount: 1,
    seeded: true,
    screen: "1920x1080",
    has2fa: false,
    running: false,
  } as UiProfile & { notes?: string };
  const html = renderToStaticMarkup(
    createElement(I18nProvider, {
      children: createElement(ProfileDetailsPanel, { profile, onClose() {}, onEdit() {}, onInspect() {} }),
    }),
  );
  expect(html).toContain('role="tablist"');
  expect(html).toContain("Overview");
  expect(html).toContain("Activity timeline");
  expect(html).toContain("Warmup phase 2");
  expect(html).toContain("Edit notes");
  expect(html).toContain("127.0.0.1:1080");
  expect(html).toContain('aria-label="Copy proxy"');
  expect(html).toContain("1 cookies");
  expect(html).not.toContain("Focus window");
  expect(html).not.toMatch(/aria-modal|role="dialog"/);
});

test("readiness strip shows 2FA configured, hides Copy proxy for unsafe proxies, and exposes Focus window on desktop", () => {
  const prevWindow = Object.getOwnPropertyDescriptor(globalThis, "window");
  Object.defineProperty(globalThis, "window", {
    configurable: true,
    value: { __TAURI_INTERNALS__: { invoke: async () => ({ ok: true, action: "focus", affected: ["env-live"], missing: [], failed: [] }) } },
  });
  try {
    const runningProfile = {
      id: "env-live",
      name: "Live profile",
      engine: "chromium",
      chromiumRuntime: "aliasmode",
      group: "Ops",
      platform: "shop.example",
      tags: [],
      proxy: "10.0.0.2:8080",
      timezone: "UTC",
      cookieCount: 5,
      seeded: true,
      screen: "1920x1080",
      has2fa: true,
      running: true,
    } as UiProfile;
    const html = renderToStaticMarkup(
      createElement(I18nProvider, {
        children: createElement(ProfileDetailsPanel, { profile: runningProfile, onClose() {}, onEdit() {}, onInspect() {} }),
      }),
    );
    expect(html).toContain("2FA configured");
    expect(html).toContain("5 cookies");
    expect(html).toContain('aria-label="Copy proxy"');
    expect(html).toContain("Focus window");

    const unsafeProxyHtml = renderToStaticMarkup(
      createElement(I18nProvider, {
        children: createElement(ProfileDetailsPanel, {
          profile: { ...runningProfile, proxy: "secret:pass@10.0.0.2:8080", running: false },
          onClose() {},
          onEdit() {},
          onInspect() {},
        }),
      }),
    );
    expect(unsafeProxyHtml).toContain("Proxy hidden");
    expect(unsafeProxyHtml).not.toContain('aria-label="Copy proxy"');
    expect(unsafeProxyHtml).not.toContain("Focus window");
    expect(unsafeProxyHtml).not.toContain("secret:pass");
  } finally {
    if (prevWindow) Object.defineProperty(globalThis, "window", prevWindow);
    else Reflect.deleteProperty(globalThis, "window");
  }
});

test("details DOM keeps table focus available and actions target the current profile", async () => {
  const child = Bun.spawn([process.execPath, "--no-env-file", resolve(import.meta.dir, "../../test-fixtures/profile-details-dom.tsx")], {
    cwd: resolve(import.meta.dir, "../.."), stdout: "pipe", stderr: "pipe",
  });
  const timer = setTimeout(() => child.kill(), 10_000);
  try {
    const [code, stdout, stderr] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
    expect({ code, stderr }).toEqual({ code: 0, stderr: "" });
    expect(stdout).toContain("profile details DOM passed");
  } finally { clearTimeout(timer); if (child.exitCode === null) child.kill(); }
}, 12_000);

test("Device DNA card displays seedHex, 6-color spectrum, OS and locale, with deterministic ID fallback", () => {
  const withMeta = {
    id: "dna-env-1",
    name: "DNA Profile",
    engine: "chromium",
    group: "Ops",
    platform: "x.com",
    tags: [],
    proxy: null,
    timezone: "America/New_York",
    cookieCount: 2,
    seeded: true,
    screen: "1920x1080",
    has2fa: true,
    running: false,
    seedHex: "34F2C819",
    platformOs: "macos",
    locale: "en-US",
  } as UiProfile & { seedHex?: string; platformOs?: string; locale?: string };

  const html = renderToStaticMarkup(
    createElement(I18nProvider, {
      children: createElement(ProfileDetailsPanel, {
        profile: withMeta,
        onClose() {},
        onEdit() {},
        onInspect() {},
      }),
    }),
  );
  expect(html).toContain("#34F2C819");
  expect(html).toContain("macOS");
  expect(html).toContain("en-US");
  expect(html).toContain('aria-label="Copy fingerprint ID"');
  expect(html).toContain("Reveal 2FA");

  const dnaA = deriveProfileDna(undefined, "legacy-env-99");
  const dnaB = deriveProfileDna(undefined, "legacy-env-99");
  expect(dnaA).toEqual(dnaB);
  expect(dnaA.seedHex).toMatch(/^[0-9A-F]{8}$/);
  expect(dnaA.colors).toHaveLength(6);

  const fallbackHtml = renderToStaticMarkup(
    createElement(I18nProvider, {
      children: createElement(ProfileDetailsPanel, {
        profile: { ...withMeta, id: "legacy-env-99", has2fa: false, seedHex: undefined, platformOs: undefined, locale: undefined } as UiProfile,
        onClose() {},
        onEdit() {},
        onInspect() {},
      }),
    }),
  );
  expect(fallbackHtml).toContain(`#${dnaA.seedHex}`);
  expect(fallbackHtml).toContain("Auto OS");
  expect(fallbackHtml).toContain("Auto locale");
  expect(fallbackHtml).not.toContain("Reveal 2FA");
});

test("on-demand 2FA authenticator issues zero mount requests, reveals formatted code, auto-refreshes at zero, and cleans up on switch/hide", async () => {
  const dom = await createWebDomHarness();
  const fetchedIds: string[] = [];
  let fetchCount = 0;
  const mockFetchTotp = async (id: string): Promise<TotpResult> => {
    fetchedIds.push(id);
    fetchCount++;
    if (fetchCount === 1) return { code: "482915", secondsRemaining: 1, period: 30 };
    return { code: "991204", secondsRemaining: 30, period: 30 };
  };
  const profileA = {
    id: "env-2fa-a",
    name: "Alpha 2FA",
    engine: "chromium",
    group: "Ops",
    platform: "x.com",
    tags: [],
    proxy: null,
    timezone: "UTC",
    cookieCount: 1,
    seeded: true,
    screen: "1920x1080",
    has2fa: true,
    running: false,
    seedHex: "ABCDEF01",
    platformOs: "windows",
    locale: "zh-CN",
  } as UiProfile & { seedHex?: string; platformOs?: string; locale?: string };
  const profileB = { ...profileA, id: "env-2fa-b", name: "Beta 2FA", seedHex: "12345678" };

  try {
    const renderProfile = (profile: UiProfile | null) =>
      dom.render(
        createElement(I18nProvider, {
          children: createElement(ProfileDetailsPanel, {
            profile,
            onClose() {},
            onEdit() {},
            onInspect() {},
            onFetchTotp: mockFetchTotp,
          }),
        }),
      );

    await renderProfile(profileA);
    // Red line: zero automatic network/TOTP calls on mount
    expect(fetchedIds).toEqual([]);
    const revealBtn = dom.container.querySelector<HTMLButtonElement>("[data-totp-reveal]");
    expect(revealBtn?.textContent).toBe("Reveal 2FA");
    expect(dom.container.querySelector("[data-totp-code]")).toBeNull();
    expect(dom.container.querySelectorAll("[data-dna-spectrum] > span")).toHaveLength(6);

    // Click Reveal 2FA
    await act(async () => {
      revealBtn!.click();
    });
    await dom.flush();
    expect(fetchedIds).toEqual(["env-2fa-a"]);
    expect(dom.container.querySelector("[data-totp-code]")?.textContent).toBe("482 915");
    expect(dom.container.querySelector("[data-totp-remaining]")?.textContent).toBe("1s remaining");
    expect(dom.container.querySelector("[data-totp-copy]")?.textContent).toContain("Copy code");

    // Wait > 1s for countdown to hit 0 and auto-refresh next cycle
    await act(async () => {
      await new Promise((r) => setTimeout(r, 1150));
    });
    await dom.flush();
    expect(fetchedIds).toEqual(["env-2fa-a", "env-2fa-a"]);
    expect(dom.container.querySelector("[data-totp-code]")?.textContent).toBe("991 204");
    expect(dom.container.querySelector("[data-totp-remaining]")?.textContent).toBe("30s remaining");

    // Switching profile immediately collapses and resets 2FA with zero auto-fetch for new profile
    await renderProfile(profileB);
    expect(fetchedIds).toEqual(["env-2fa-a", "env-2fa-a"]);
    expect(dom.container.querySelector("[data-totp-code]")).toBeNull();
    expect(dom.container.querySelector("[data-totp-reveal]")?.textContent).toBe("Reveal 2FA");

    // Reveal on profile B then Hide immediately clears state
    await act(async () => {
      dom.container.querySelector<HTMLButtonElement>("[data-totp-reveal]")!.click();
    });
    await dom.flush();
    expect(fetchedIds).toEqual(["env-2fa-a", "env-2fa-a", "env-2fa-b"]);
    expect(dom.container.querySelector("[data-totp-code]")?.textContent).toBe("991 204");
    await act(async () => {
      dom.container.querySelector<HTMLButtonElement>("[data-totp-hide]")!.click();
    });
    expect(dom.container.querySelector("[data-totp-code]")).toBeNull();
    expect(dom.container.querySelector("[data-totp-reveal]")?.textContent).toBe("Reveal 2FA");
  } finally {
    await dom.cleanup();
  }
});

test("cookie preflight inspects JSON and Netscape drafts locally, strips expired losslessly, and never leaks secrets or blocks submit", async () => {
  const nowSec = 1_800_000_000;
  const jsonDraft = JSON.stringify([
    { name: "sid", value: "SECRET_ACTIVE_VAL", domain: ".example.com", path: "/", expirationDate: nowSec + 3600 },
    { name: "old", value: "SECRET_EXPIRED_VAL", domain: "shop.example.org", path: "/", expires: nowSec - 100 },
    { name: "sess", value: "SECRET_SESSION_VAL", domain: "example.com", path: "/" },
  ]);
  const jsonInfo = inspectCookieDraft("json", jsonDraft, nowSec);
  expect(jsonInfo).toEqual({
    status: "valid",
    validCount: 2,
    domainCount: 2,
    expiredCount: 1,
    canStripExpired: true,
  });
  const cleanedJson = stripExpiredCookiesFromDraft("json", jsonDraft, nowSec);
  expect(cleanedJson).not.toContain("SECRET_EXPIRED_VAL");
  expect(cleanedJson).toContain("SECRET_ACTIVE_VAL");
  expect(cleanedJson).toContain("SECRET_SESSION_VAL");
  expect(inspectCookieDraft("json", cleanedJson, nowSec)).toEqual({
    status: "valid",
    validCount: 2,
    domainCount: 1,
    expiredCount: 0,
    canStripExpired: false,
  });

  const netscapeDraft = [
    "# Netscape HTTP Cookie File",
    `.example.com\tTRUE\t/\tTRUE\t${nowSec + 600}\tsid\tACTIVE_TOK`,
    `#HttpOnly_old.test\tFALSE\t/\tTRUE\t${nowSec - 50}\told\tEXPIRED_TOK`,
  ].join("\n");
  const netscapeInfo = inspectCookieDraft("netscape", netscapeDraft, nowSec);
  expect(netscapeInfo).toEqual({
    status: "valid",
    validCount: 1,
    domainCount: 2,
    expiredCount: 1,
    canStripExpired: true,
  });
  const cleanedNetscape = stripExpiredCookiesFromDraft("netscape", netscapeDraft, nowSec);
  expect(cleanedNetscape).toContain("# Netscape HTTP Cookie File");
  expect(cleanedNetscape).toContain("ACTIVE_TOK");
  expect(cleanedNetscape).not.toContain("EXPIRED_TOK");

  expect(inspectCookieDraft("json", "PRIVATE_INVALID_JSON", nowSec).status).toBe("invalid");

  // Real DOM check: preflight strip removes expired, syntax error never disables Import cookies, zero secret echo
  const dom = await createWebDomHarness();
  const task = createCookieImportTask({
    post: async () => Response.json({ ok: true, count: 1, live: 0, nextStart: 1, errors: [] }),
  });
  try {
    await dom.render(
      createElement(I18nProvider, {
        children: createElement(CookieImportTaskDialog, {
          open: true,
          task,
          targets: [{ id: "p1", name: "Profile 1" }],
          onClose() {},
        }),
      }),
    );
    const surface = dom.window.document.body;
    const fill = async (val: string) => {
      await act(async () => {
        const ta = surface.querySelector<HTMLTextAreaElement>("textarea")!;
        ta.focus();
        Object.getOwnPropertyDescriptor(dom.window.HTMLTextAreaElement.prototype, "value")!.set!.call(ta, val);
        ta.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
        ta.dispatchEvent(new dom.window.Event("change", { bubbles: true }));
        ta.dispatchEvent(new dom.window.KeyboardEvent("keyup", { bubbles: true }));
      });
    };

    // Valid + expired draft
    const past = Math.floor(Date.now() / 1000) - 3600;
    const future = Math.floor(Date.now() / 1000) + 3600;
    await fill(JSON.stringify([
      { name: "auth", value: "COOKIE_PRIVATE_729", domain: "secret-domain.internal", expirationDate: future },
      { name: "stale", value: "COOKIE_PRIVATE_OLD", domain: "stale-domain.internal", expirationDate: past },
    ]));
    const preflightEl = surface.querySelector("[data-cookie-preflight]")!;
    expect(preflightEl.getAttribute("data-cookie-preflight")).toBe("valid");
    expect(preflightEl.textContent).toContain("1 valid");
    expect(preflightEl.textContent).toContain("2 domains");
    expect(preflightEl.textContent).toContain("1 expired");
    expect(preflightEl.textContent).not.toMatch(/COOKIE_PRIVATE|secret-domain|stale-domain|auth|stale/);

    // Click Remove 1 expired
    await act(async () => {
      surface.querySelector<HTMLButtonElement>("[data-preflight-remove-expired]")!.click();
    });
    expect(surface.querySelector("[data-preflight-remove-expired]")).toBeNull();
    expect(surface.querySelector("[data-cookie-preflight]")?.textContent).toContain("1 valid");
    expect(surface.querySelector<HTMLTextAreaElement>("textarea")?.value).not.toContain("COOKIE_PRIVATE_OLD");

    // Syntax error draft: neutral hint, submit button stays enabled, zero raw echo
    await fill("PRIVATE_INVALID_JSON");
    const warnEl = surface.querySelector("[data-cookie-preflight]")!;
    expect(warnEl.getAttribute("data-cookie-preflight")).toBe("invalid");
    expect(warnEl.textContent).toContain("Check cookie format syntax before importing");
    expect(warnEl.textContent).not.toContain("PRIVATE");
    const submitBtn = [...surface.querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent === "Import cookies")!;
    expect(submitBtn.disabled).toBe(false);
  } finally {
    await dom.cleanup();
  }
});
