import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { resolve } from "node:path";
import { ProfileActionMenu } from "./profile-action-menu.tsx";

test("an unopened row menu renders an accessible trigger without a server-side portal", () => {
  const markup = renderToStaticMarkup(<ProfileActionMenu label="Actions for fixture" icon={null}><button role="menuitem">Edit</button></ProfileActionMenu>);
  expect(markup).toContain('aria-haspopup="menu"'); expect(markup).toContain('aria-expanded="false"');
  expect(markup).not.toContain('role="menu"'); expect(markup).not.toContain("desktop-motion-presence");
});
for (const scenario of ["row-activation-exit", "row-reopen-position", "row-outside-reduce", "row-layout-focus", "row-keyboard-refresh"]) {
  test(`row action menu motion: ${scenario}`, async () => {
    const child = Bun.spawn([process.execPath, "--no-env-file", resolve(import.meta.dir, "../test-fixtures/menu-motion-dom.tsx"), scenario], { cwd: resolve(import.meta.dir, ".."), stdout: "pipe", stderr: "pipe" });
    const timer = setTimeout(() => child.kill(), 12_000);
    try {
      const [code, stdout, stderr] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
      expect({ code, stderr }).toEqual({ code: 0, stderr: "" }); expect(stdout).toContain("menu motion interaction fixture passed");
    } finally { clearTimeout(timer); if (child.exitCode === null) child.kill(); }
  }, 15_000);
}

test("profile roster row menu exposes Delete environment (enabled when stopped, disabled when running)", async () => {
  const script = `
    import assert from "node:assert/strict";
    import { act } from "react";
    import { createWebDomHarness } from "./test-fixtures/web-dom.ts";
    import { I18nProvider } from "./web/i18n.tsx";
    import { ProfileRosterRow } from "./web/features/profile-roster-row.tsx";

    const dom = await createWebDomHarness();
    const deleted = [];
    const baseProfile = {
      id: "p1", name: "Env One", group: "", engine: "chromium", runtime: "aliasmode", runtimeLabel: "Chromium",
      proxy: "", proxyError: null, os: "windows", running: false, pid: null, debugPort: null,
      notes: "", tags: [], lastOpenedAt: null, mobilePersona: null, has2fa: false,
      extensions: [], cookieCount: 0, dirty: false,
    };
    const handlers = {
      openDetails: () => {}, openEdit: () => {}, openPendingCookies: async () => {}, openCookie: () => {},
      act: async () => {}, openInspection: () => {}, reuseProfileConfiguration: async () => {}, openProfileTags: () => {},
      copy2fa: async () => {}, toggleFavorite: async () => {}, changeProfileSelection: () => {},
      setLaunchFailure: () => {}, openNetworkSettings: () => {}, openLogs: () => {},
      deleteProfile: async (p) => { deleted.push(p.id); },
    };
    const rowProps = (p) => ({
      p, no: { value: "1", custom: false }, isSelected: false, isBusy: false, isFavorite: false,
      isReuseLoading: false, twoFaFlashed: false, startLabel: "Start", launchFailure: undefined,
      rosterScope: "all", language: "en-US", hiddenCols: new Set(), viewPreferencesReady: true,
      viewPreferenceBusy: false, rangeKeyboardActivation: { current: null }, handlers, t: (s) => s,
    });

    try {
      await dom.render(<I18nProvider><table><tbody><ProfileRosterRow {...rowProps(baseProfile)} /></tbody></table></I18nProvider>);
      const primary = dom.container.querySelector(".profile-name-primary");
      assert.ok(primary);
      assert.ok(primary.querySelector(".profile-name-line"));
      assert.ok(primary.querySelector(".sub .profile-engine-chip"));
      const trigger = dom.container.querySelector(".profile-menu-trigger");
      assert.ok(trigger);
      await act(async () => { trigger.click(); });
      const menu = dom.window.document.querySelector(".profile-actions-menu[role='menu']");
      assert.ok(menu);
      const delBtn = [...menu.querySelectorAll("button")].find((b) => b.textContent?.includes("Delete environment"));
      assert.ok(delBtn);
      assert.equal(delBtn.disabled, false);
      await act(async () => { delBtn.click(); });
      assert.deepEqual(deleted, ["p1"]);

      await dom.render(<I18nProvider><table><tbody><ProfileRosterRow {...rowProps({ ...baseProfile, running: true })} /></tbody></table></I18nProvider>);
      const stopBtn = dom.container.querySelector(".row-stop");
      assert.ok(stopBtn);
      assert.equal(stopBtn.disabled, false);
      assert.ok(stopBtn.textContent?.includes("Stop"));

      await dom.render(<I18nProvider><table><tbody><ProfileRosterRow {...{ ...rowProps({ ...baseProfile, running: true }), isBusy: true }} /></tbody></table></I18nProvider>);
      const busyStopBtn = dom.container.querySelector(".row-stop");
      assert.ok(busyStopBtn);
      assert.equal(busyStopBtn.disabled, true);
      assert.ok(busyStopBtn.textContent?.includes("Stopping…"));

      const trigger2 = dom.container.querySelector(".profile-menu-trigger");
      await act(async () => { trigger2.click(); });
      const menu2 = dom.window.document.querySelector(".profile-actions-menu[role='menu']");
      const delBtn2 = [...menu2.querySelectorAll("button")].find((b) => b.textContent?.includes("Delete environment"));
      assert.ok(delBtn2);
      assert.equal(delBtn2.disabled, true);
      assert.equal(delBtn2.getAttribute("title"), "Stop this environment before deleting it.");
      console.log("row-delete-option passed");
    } finally {
      await dom.unmount();
    }
  `;
  const child = Bun.spawn([process.execPath, "--no-env-file", "-e", script], { cwd: resolve(import.meta.dir, ".."), stdout: "pipe", stderr: "pipe" });
  const timer = setTimeout(() => child.kill(), 12_000);
  try {
    const [code, stdout, stderr] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
    expect({ code, stderr }).toEqual({ code: 0, stderr: "" });
    expect(stdout).toContain("row-delete-option passed");
  } finally {
    clearTimeout(timer);
    if (child.exitCode === null) child.kill();
  }
}, 15_000);

test("ProfileActionMenu optional session entries (onOpenWithUrl / onOpenCookieVault) render only when provided and preserve keyboard navigation", async () => {
  const script = `
    import assert from "node:assert/strict";
    import { act } from "react";
    import { createWebDomHarness } from "./test-fixtures/web-dom.ts";
    import { I18nProvider } from "./web/i18n.tsx";
    import { ProfileActionMenu } from "./web/profile-action-menu.tsx";

    const dom = await createWebDomHarness();
    const events = [];
    try {
      // Without callbacks -> neither optional entry is rendered
      await dom.render(
        <I18nProvider>
          <ProfileActionMenu label="Actions without extras" icon={<span>Menu</span>}>
            <button type="button" role="menuitem" onClick={() => events.push("edit")}>Edit profile</button>
          </ProfileActionMenu>
        </I18nProvider>
      );
      const trigger1 = dom.container.querySelector(".profile-menu-trigger");
      assert.ok(trigger1);
      await act(async () => { trigger1.click(); });
      const menu1 = dom.window.document.querySelector(".profile-actions-menu[role='menu']");
      assert.ok(menu1);
      const labels1 = [...menu1.querySelectorAll("[role='menuitem']")].map((b) => b.textContent?.trim());
      assert.deepEqual(labels1, ["Edit profile"]);

      // With both callbacks -> rendered with role="menuitem", navigable via keyboard, and trigger callbacks on click
      await dom.render(
        <I18nProvider>
          <ProfileActionMenu
            label="Actions with extras"
            icon={<span>Menu</span>}
            onOpenWithUrl={() => events.push("open-url")}
            onOpenCookieVault={() => events.push("cookie-vault")}
          >
            <button type="button" role="menuitem" onClick={() => events.push("edit")}>Edit profile</button>
          </ProfileActionMenu>
        </I18nProvider>
      );
      const trigger2 = dom.container.querySelector(".profile-menu-trigger");
      assert.ok(trigger2);
      if (trigger2.getAttribute("aria-expanded") !== "true") {
        await act(async () => { trigger2.click(); });
      }
      const menu2 = dom.window.document.querySelector(".profile-actions-menu[role='menu']");
      assert.ok(menu2);
      const items2 = [...menu2.querySelectorAll("[role='menuitem']")];
      const labels2 = items2.map((b) => b.textContent?.trim());
      assert.deepEqual(labels2, ["Open with URL…", "Cookie vault & export", "Edit profile"]);
      assert.ok(menu2.querySelector("[role='separator']"));

      items2[0].focus();
      await act(async () => {
        items2[0].dispatchEvent(new dom.window.KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true, cancelable: true }));
      });
      assert.equal(dom.window.document.activeElement, items2[1]);

      await act(async () => { items2[1].click(); });
      assert.deepEqual(events, ["cookie-vault"]);

      await act(async () => { trigger2.click(); });
      const menu3 = dom.window.document.querySelector(".profile-actions-menu[role='menu']");
      const urlBtn = [...menu3.querySelectorAll("[role='menuitem']")].find((b) => b.textContent?.trim() === "Open with URL…");
      assert.ok(urlBtn);
      await act(async () => { urlBtn.click(); });
      assert.deepEqual(events, ["cookie-vault", "open-url"]);
      console.log("menu-optional-session-entries passed");
    } finally {
      await dom.unmount();
    }
  `;
  const child = Bun.spawn([process.execPath, "--no-env-file", "-e", script], { cwd: resolve(import.meta.dir, ".."), stdout: "pipe", stderr: "pipe" });
  const timer = setTimeout(() => child.kill(), 12_000);
  try {
    const [code, stdout, stderr] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
    expect({ code, stderr }).toEqual({ code: 0, stderr: "" });
    expect(stdout).toContain("menu-optional-session-entries passed");
  } finally {
    clearTimeout(timer);
    if (child.exitCode === null) child.kill();
  }
}, 15_000);

test("ProfileRosterRow renders inline DNA chip strictly for valid seedHex, clickable cookie pill, proxy status dot, and menu session entries", async () => {
  const script = `
    import assert from "node:assert/strict";
    import { act } from "react";
    import { createWebDomHarness } from "./test-fixtures/web-dom.ts";
    import { I18nProvider } from "./web/i18n.tsx";
    import { ProfileRosterRow } from "./web/features/profile-roster-row.tsx";

    const dom = await createWebDomHarness();
    const events = [];
    const baseProfile = {
      id: "p1", name: "Env Alpha", group: "Ops", engine: "chromium", chromiumRuntime: "aliasmode",
      platform: "x.com", proxy: "10.0.1.5:8080", timezone: "UTC", cookieCount: 0, seeded: true,
      screen: "1920x1080", has2fa: false, tags: [], running: false,
    };
    const baseHandlers = {
      openDetails: () => {}, openEdit: () => {}, openPendingCookies: async () => {}, openCookie: () => {},
      act: async () => {}, openInspection: () => {}, reuseProfileConfiguration: async () => {}, openProfileTags: () => {},
      copy2fa: async () => {}, toggleFavorite: async () => {}, changeProfileSelection: () => {},
      setLaunchFailure: () => {}, openNetworkSettings: () => {}, openLogs: () => {},
    };
    const rowProps = (p, handlers = baseHandlers) => ({
      p, no: { value: "1", custom: false }, isSelected: false, isBusy: false, isFavorite: false,
      isReuseLoading: false, twoFaFlashed: false, startLabel: "Start", launchFailure: undefined,
      rosterScope: "all", language: "en-US", hiddenCols: new Set(), viewPreferencesReady: true,
      viewPreferenceBusy: false, rangeKeyboardActivation: { current: null }, handlers, t: (s, v) => {
        if (!v) return s;
        return s.replace(/\\{\\{?(\\w+)\\}?\\}/g, (m, k) => (k in v ? String(v[k]) : m));
      },
    });

    try {
      // 1. Without seedHex & without openCookieVault -> no DNA chip, no cookie pill; proxy text exact
      await dom.render(<I18nProvider><table><tbody><ProfileRosterRow {...rowProps(baseProfile)} /></tbody></table></I18nProvider>);
      assert.equal(dom.container.querySelector("[data-dna-chip]"), null);
      assert.equal(dom.container.querySelector(".profile-cookie-pill"), null);
      const proxyCell = dom.container.querySelector(".proxy-cell");
      assert.ok(proxyCell);
      assert.ok(proxyCell.querySelector(".proxy-status-dot"));
      assert.equal(proxyCell.textContent, "10.0.1.5:8080");

      // 2. Invalid seedHex -> still no DNA chip
      await dom.render(<I18nProvider><table><tbody><ProfileRosterRow {...rowProps({ ...baseProfile, seedHex: "XYZ123" })} /></tbody></table></I18nProvider>);
      assert.equal(dom.container.querySelector("[data-dna-chip]"), null);

      // 3. Valid seedHex + cookieCount > 0 + openCookieVault + openWithUrl
      const richHandlers = {
        ...baseHandlers,
        openCookieVault: (p) => events.push("vault:" + p.id),
        openWithUrl: (p) => events.push("url:" + p.id),
      };
      const richProfile = { ...baseProfile, seedHex: "34f2c819", cookieCount: 18, running: true };
      await dom.render(<I18nProvider><table><tbody><ProfileRosterRow {...rowProps(richProfile, richHandlers)} /></tbody></table></I18nProvider>);

      const dnaChip = dom.container.querySelector(".sub .profile-dna-chip[data-dna-chip]");
      assert.ok(dnaChip);
      const dots = [...dnaChip.querySelectorAll(".profile-dna-dot")];
      assert.equal(dots.length, 4);
      const colorsFirst = dots.map((d) => d.style.backgroundColor);
      assert.ok(colorsFirst.every((c) => Boolean(c)));
      assert.equal(dnaChip.textContent, "#34F2C8");

      // Deterministic check: re-rendering same seedHex produces identical 4 dot colors
      await dom.render(<I18nProvider><table><tbody><ProfileRosterRow {...rowProps({ ...richProfile }, richHandlers)} /></tbody></table></I18nProvider>);
      const colorsSecond = [...dom.container.querySelectorAll(".profile-dna-dot")].map((d) => d.style.backgroundColor);
      assert.deepEqual(colorsSecond, colorsFirst);

      // Clickable cookie vault pill in .sub
      const cookiePill = dom.container.querySelector(".sub button.profile-cookie-pill");
      assert.ok(cookiePill);
      assert.equal(cookiePill.textContent, "18");
      await act(async () => { cookiePill.click(); });
      assert.deepEqual(events, ["vault:p1"]);

      // Row action menu exposes Open with URL… and Cookie vault & export
      const trigger = dom.container.querySelector(".profile-menu-trigger");
      assert.ok(trigger);
      await act(async () => { trigger.click(); });
      const menu = dom.window.document.querySelector(".profile-actions-menu[role='menu']");
      assert.ok(menu);
      const menuButtons = [...menu.querySelectorAll("[role='menuitem']")];
      const urlBtn = menuButtons.find((b) => b.textContent?.trim() === "Open with URL…");
      const vaultBtn = menuButtons.find((b) => b.textContent?.trim() === "Cookie vault & export");
      assert.ok(urlBtn);
      assert.ok(vaultBtn);
      await act(async () => { urlBtn.click(); });
      assert.deepEqual(events, ["vault:p1", "url:p1"]);
      console.log("roster-row-dna-cookie-proxy passed");
    } finally {
      await dom.unmount();
    }
  `;
  const child = Bun.spawn([process.execPath, "--no-env-file", "-e", script], { cwd: resolve(import.meta.dir, ".."), stdout: "pipe", stderr: "pipe" });
  const timer = setTimeout(() => child.kill(), 12_000);
  try {
    const [code, stdout, stderr] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
    expect({ code, stderr }).toEqual({ code: 0, stderr: "" });
    expect(stdout).toContain("roster-row-dna-cookie-proxy passed");
  } finally {
    clearTimeout(timer);
    if (child.exitCode === null) child.kill();
  }
}, 15_000);
