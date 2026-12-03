import { expect, test } from "bun:test";
import { resolve } from "node:path";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { UiProfile } from "../api.ts";
import { I18nProvider } from "../i18n.tsx";
import { ProfileDetailsPanel } from "./profile-details.tsx";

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
