import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  buildCookieExport,
  clampStaggerMs,
  normalizeCookieDomain,
  planCookiePrune,
  summarizeCookieVault,
  validateLaunchUrl,
} from "../src/cookie-vault.ts";
import { buildNewProfile } from "../src/create.ts";
import { type Launcher } from "../src/launcher.ts";
import { parseCookieText } from "../src/parse.ts";
import { listProfileEvents } from "../src/profile-timeline.ts";
import { ProfileStore } from "../src/store.ts";
import type { CookieRecord } from "../src/types.ts";
import { handleProfilesUiRoutes } from "../src/ui/profiles-routes.ts";

function makeJsonReq(
  path: string,
  method: "GET" | "POST",
  body?: unknown,
  options: { origin?: string; signal?: AbortSignal } = {},
): Request {
  const headers: Record<string, string> = {};
  if (method === "POST") {
    headers["Content-Type"] = "application/json";
    headers.Origin = options.origin ?? "http://127.0.0.1:4010";
  }
  return new Request(`http://127.0.0.1:4010${path}`, {
    method,
    headers,
    body: method === "POST" ? (typeof body === "string" ? body : JSON.stringify(body)) : undefined,
    signal: options.signal,
  });
}

describe("cookie-vault pure domain logic", () => {
  const nowSec = Math.floor(Date.now() / 1000);
  const futureNear = nowSec + 3600;
  const futureFar = nowSec + 86_400;
  const past = nowSec - 3600;

  const savedCookies: CookieRecord[] = [
    {
      name: "secret_auth_token",
      value: "SUPER_SECRET_VALUE_1",
      domain: ".x.com",
      path: "/",
      expires: futureFar,
      httpOnly: true,
      secure: true,
      sameSite: "None",
    },
    {
      name: "session_sid",
      value: "SESSION_SECRET_2",
      domain: "X.COM",
      path: "/",
      secure: true,
    },
    {
      name: "stale_pref",
      value: "EXPIRED_SECRET_3",
      domain: ".youtube.com",
      path: "/",
      expires: past,
      httpOnly: false,
      secure: false,
    },
    {
      name: "yt_active",
      value: "YT_SECRET_4",
      domain: ".youtube.com",
      path: "/",
      expires: futureNear,
      httpOnly: true,
      secure: true,
    },
  ];

  const pendingCookies: CookieRecord[] = [
    // Overrides saved secret_auth_token with closer expiry
    {
      name: "secret_auth_token",
      value: "UPDATED_SUPER_SECRET_1",
      domain: ".x.com",
      path: "/",
      expires: futureNear,
      httpOnly: true,
      secure: true,
      sameSite: "None",
    },
    {
      name: "pending_gh",
      value: "GH_PENDING_SECRET_5",
      domain: "github.com",
      path: "/",
      expires: past - 100,
      httpOnly: true,
      secure: true,
    },
  ];

  test("summarizeCookieVault deduplicates saved + pending cookies and strictly redacts names and values", () => {
    const summary = summarizeCookieVault({
      profileId: "p1",
      running: false,
      savedCookies,
      pendingCookies,
      nowMs: nowSec * 1000,
    });

    expect(summary.profileId).toBe("p1");
    expect(summary.running).toBe(false);
    // 4 saved + 2 pending - 1 duplicate override = 5 unique cookies
    expect(summary.totalCount).toBe(5);
    expect(summary.pendingCount).toBe(2);
    expect(summary.sessionCount).toBe(1);
    expect(summary.persistentCount).toBe(4);
    expect(summary.expiredCount).toBe(2);

    // Sorted by count desc, then domain asc: x.com (2), youtube.com (2), github.com (1)
    expect(summary.domainStats).toEqual([
      {
        domain: "x.com",
        count: 2,
        secureCount: 2,
        httpOnlyCount: 1,
        expiredCount: 0,
        nextExpiry: futureNear,
      },
      {
        domain: "youtube.com",
        count: 2,
        secureCount: 1,
        httpOnlyCount: 1,
        expiredCount: 1,
        nextExpiry: futureNear,
      },
      {
        domain: "github.com",
        count: 1,
        secureCount: 1,
        httpOnlyCount: 1,
        expiredCount: 1,
        nextExpiry: null,
      },
    ]);

    const serialized = JSON.stringify(summary);
    for (const secret of [
      "secret_auth_token",
      "SUPER_SECRET_VALUE_1",
      "UPDATED_SUPER_SECRET_1",
      "session_sid",
      "SESSION_SECRET_2",
      "stale_pref",
      "EXPIRED_SECRET_3",
      "yt_active",
      "YT_SECRET_4",
      "pending_gh",
      "GH_PENDING_SECRET_5",
    ]) {
      expect(serialized).not.toContain(secret);
    }
  });

  test("buildCookieExport exports JSON and Netscape cookies.txt that round-trip cleanly", () => {
    const jsonExport = buildCookieExport({
      profileId: "p1",
      profileName: "Growth Alpha",
      savedCookies,
      pendingCookies,
      format: "json",
      excludeExpired: true,
      nowMs: nowSec * 1000,
    });
    expect(jsonExport.format).toBe("json");
    expect(jsonExport.count).toBe(3);
    expect(jsonExport.filename).toBe("cookies-growth-alpha-p1.json");
    const parsedJson = parseCookieText(jsonExport.content);
    expect(parsedJson).toHaveLength(3);
    expect(parsedJson.find((c) => c.name === "secret_auth_token")?.value).toBe("UPDATED_SUPER_SECRET_1");

    const netscapeExport = buildCookieExport({
      profileId: "p1",
      profileName: "Growth Alpha",
      savedCookies,
      pendingCookies,
      format: "netscape",
      excludeExpired: false,
      nowMs: nowSec * 1000,
    });
    expect(netscapeExport.format).toBe("netscape");
    expect(netscapeExport.count).toBe(5);
    expect(netscapeExport.filename).toBe("cookies-growth-alpha-p1.txt");
    expect(netscapeExport.content.startsWith("# Netscape HTTP Cookie File\n")).toBe(true);
    expect(netscapeExport.content).toContain("#HttpOnly_.x.com\tTRUE\t/\tTRUE\t");
    const parsedNetscape = parseCookieText(netscapeExport.content);
    expect(parsedNetscape).toHaveLength(5);
  });

  test("planCookiePrune supports expired and normalized domain pruning across saved and pending", () => {
    const expiredPlan = planCookiePrune({
      savedCookies,
      pendingCookies,
      mode: "expired",
      nowMs: nowSec * 1000,
    });
    expect(expiredPlan.removedCount).toBe(2);
    expect(expiredPlan.remainingCount).toBe(3);
    expect(expiredPlan.keptSaved).toHaveLength(3);
    expect(expiredPlan.removedPending).toHaveLength(1);
    expect(expiredPlan.removedPending[0]!.name).toBe("pending_gh");

    const domainPlan = planCookiePrune({
      savedCookies,
      pendingCookies,
      mode: "domains",
      domains: [".X.COM", "github.com"],
      nowMs: nowSec * 1000,
    });
    expect(domainPlan.removedCount).toBe(3);
    expect(domainPlan.remainingCount).toBe(2);
    expect(domainPlan.keptSaved.every((c) => normalizeCookieDomain(c.domain) === "youtube.com")).toBe(true);
    expect(domainPlan.keptPending).toHaveLength(0);
    expect(domainPlan.removedPending).toHaveLength(2);
  });

  test("validateLaunchUrl and clampStaggerMs enforce strict bounds", () => {
    expect(validateLaunchUrl("https://x.com/home").ok).toBe(true);
    expect(validateLaunchUrl("http://example.com").ok).toBe(true);
    expect(validateLaunchUrl("javascript:alert(1)").ok).toBe(false);
    expect(validateLaunchUrl("file:///etc/passwd").ok).toBe(false);
    expect(validateLaunchUrl("https://x.com/\r\n").ok).toBe(false);
    expect(validateLaunchUrl("").ok).toBe(false);

    expect(clampStaggerMs(undefined)).toBe(0);
    expect(clampStaggerMs(-50)).toBe(0);
    expect(clampStaggerMs(1500.4)).toBe(1500);
    expect(clampStaggerMs(99999)).toBe(5000);
    expect(() => clampStaggerMs("500")).toThrow();
    expect(() => clampStaggerMs(Number.NaN)).toThrow();
  });
});

describe("Cookie Vault & Batch Open URL HTTP routes", () => {
  let root = "";
  let store: ProfileStore;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "maobu-cookie-vault-"));
    store = new ProfileStore(join(root, "profiles.sqlite"));
  });

  afterEach(() => {
    store?.close();
    rmSync(root, { recursive: true, force: true });
  });

  test("GET /cookies/summary returns strictly redacted metadata with Cache-Control: no-store", async () => {
    const nowSec = Math.floor(Date.now() / 1000);
    const profile = buildNewProfile({ name: "Vault Env", engine: "chromium" }, (id) => !!store.getProfile(id));
    profile.cookies = [
      {
        name: "top_secret_cookie_name",
        value: "top_secret_cookie_value",
        domain: ".amazon.com",
        path: "/",
        expires: nowSec + 7200,
        httpOnly: true,
        secure: true,
      },
    ];
    store.upsertProfile(profile);
    store.addPendingCookies(profile.id, [
      {
        name: "pending_secret_name",
        value: "pending_secret_value",
        domain: "reddit.com",
        path: "/",
        expires: nowSec - 60,
        secure: true,
      },
    ]);

    const res = await handleProfilesUiRoutes(
      makeJsonReq(`/ui/api/profiles/${profile.id}/cookies/summary`, "GET"),
      `/ui/api/profiles/${profile.id}/cookies/summary`,
      {} as Launcher,
      store,
      {},
    );
    expect(res?.status).toBe(200);
    expect(res?.headers.get("Cache-Control")).toBe("no-store");
    const body = await res!.json() as Record<string, unknown>;
    expect(body).toMatchObject({
      ok: true,
      profileId: profile.id,
      running: false,
      totalCount: 2,
      pendingCount: 1,
      sessionCount: 0,
      persistentCount: 2,
      expiredCount: 1,
    });
    const text = JSON.stringify(body);
    expect(text).not.toContain("top_secret_cookie_name");
    expect(text).not.toContain("top_secret_cookie_value");
    expect(text).not.toContain("pending_secret_name");
    expect(text).not.toContain("pending_secret_value");

    const missing = await handleProfilesUiRoutes(
      makeJsonReq("/ui/api/profiles/missing1/cookies/summary", "GET"),
      "/ui/api/profiles/missing1/cookies/summary",
      {} as Launcher,
      store,
      {},
    );
    expect(missing?.status).toBe(404);
  });

  test("POST /cookies/export enforces origin protection and exports JSON and Netscape", async () => {
    const nowSec = Math.floor(Date.now() / 1000);
    const profile = buildNewProfile({ name: "Export Env", engine: "chromium" }, (id) => !!store.getProfile(id));
    profile.cookies = [
      { name: "live", value: "abc", domain: ".x.com", path: "/", expires: nowSec + 7200, secure: true, httpOnly: true },
      { name: "old", value: "xyz", domain: ".x.com", path: "/", expires: nowSec - 10, secure: false },
    ];
    store.upsertProfile(profile);

    const crossOrigin = await handleProfilesUiRoutes(
      makeJsonReq(`/ui/api/profiles/${profile.id}/cookies/export`, "POST", { format: "json" }, { origin: "https://evil.example" }),
      `/ui/api/profiles/${profile.id}/cookies/export`,
      {} as Launcher,
      store,
      {},
    );
    expect(crossOrigin?.status).toBe(403);

    const badFormat = await handleProfilesUiRoutes(
      makeJsonReq(`/ui/api/profiles/${profile.id}/cookies/export`, "POST", { format: "csv" }),
      `/ui/api/profiles/${profile.id}/cookies/export`,
      {} as Launcher,
      store,
      {},
    );
    expect(badFormat?.status).toBe(400);

    const jsonRes = await handleProfilesUiRoutes(
      makeJsonReq(`/ui/api/profiles/${profile.id}/cookies/export`, "POST", { format: "json", excludeExpired: true }),
      `/ui/api/profiles/${profile.id}/cookies/export`,
      {} as Launcher,
      store,
      {},
    );
    expect(jsonRes?.status).toBe(200);
    expect(jsonRes?.headers.get("Cache-Control")).toBe("no-store");
    const jsonBody = await jsonRes!.json() as { ok: boolean; format: string; count: number; filename: string; content: string };
    expect(jsonBody.ok).toBe(true);
    expect(jsonBody.format).toBe("json");
    expect(jsonBody.count).toBe(1);
    expect(jsonBody.filename).toContain(".json");
    expect(jsonBody.content).toContain('"live"');
    expect(jsonBody.content).not.toContain('"old"');

    const netscapeRes = await handleProfilesUiRoutes(
      makeJsonReq(`/ui/api/profiles/${profile.id}/cookies/export`, "POST", { format: "netscape" }),
      `/ui/api/profiles/${profile.id}/cookies/export`,
      {} as Launcher,
      store,
      {},
    );
    expect(netscapeRes?.status).toBe(200);
    const netBody = await netscapeRes!.json() as { ok: boolean; format: string; count: number; content: string };
    expect(netBody.count).toBe(2);
    expect(netBody.content.startsWith("# Netscape HTTP Cookie File\n")).toBe(true);
  });

  test("POST /cookies/prune blocks running profiles with 409 and prunes stopped profiles transactionally", async () => {
    const nowSec = Math.floor(Date.now() / 1000);
    const profile = buildNewProfile({ name: "Prune Env", engine: "chromium" }, (id) => !!store.getProfile(id));
    profile.cookies = [
      { name: "keep_x", value: "1", domain: ".x.com", path: "/", expires: nowSec + 7200, secure: true },
      { name: "expired_x", value: "2", domain: ".x.com", path: "/", expires: nowSec - 120, secure: true },
      { name: "keep_yt", value: "3", domain: ".youtube.com", path: "/", expires: nowSec + 7200, secure: true },
    ];
    store.upsertProfile(profile);
    store.addPendingCookies(profile.id, [
      { name: "pending_exp", value: "4", domain: "shopee.com", path: "/", expires: nowSec - 60, secure: true },
      { name: "pending_yt", value: "5", domain: "youtube.com", path: "/", expires: nowSec + 7200, secure: true },
    ]);

    // Mark profile running -> 409
    store.recordLaunch({
      profileId: profile.id,
      pid: 4444,
      debugPort: 9444,
      ws: "ws://127.0.0.1:9444/devtools/browser/1",
      startedAt: Date.now(),
      userDataDir: join(root, "ud"),
    });
    const conflict = await handleProfilesUiRoutes(
      makeJsonReq(`/ui/api/profiles/${profile.id}/cookies/prune`, "POST", { mode: "expired" }),
      `/ui/api/profiles/${profile.id}/cookies/prune`,
      {} as Launcher,
      store,
      {},
    );
    expect(conflict?.status).toBe(409);
    expect(await conflict!.json()).toEqual({
      ok: false,
      error: "profile is currently open; close it before pruning saved cookies",
    });

    // Stop profile -> prune expired
    store.clearLaunch(profile.id);
    const pruneExpired = await handleProfilesUiRoutes(
      makeJsonReq(`/ui/api/profiles/${profile.id}/cookies/prune`, "POST", { mode: "expired" }),
      `/ui/api/profiles/${profile.id}/cookies/prune`,
      {} as Launcher,
      store,
      {},
    );
    expect(pruneExpired?.status).toBe(200);
    const expBody = await pruneExpired!.json() as {
      ok: boolean;
      removedCount: number;
      remainingCount: number;
      summary: { totalCount: number; expiredCount: number; pendingCount: number };
    };
    expect(expBody.ok).toBe(true);
    expect(expBody.removedCount).toBe(2);
    expect(expBody.remainingCount).toBe(3);
    expect(expBody.summary.expiredCount).toBe(0);
    expect(expBody.summary.pendingCount).toBe(1);

    // Prune domain youtube.com (clears both saved .youtube.com and pending youtube.com)
    const pruneDomain = await handleProfilesUiRoutes(
      makeJsonReq(`/ui/api/profiles/${profile.id}/cookies/prune`, "POST", { mode: "domains", domains: ["youtube.com"] }),
      `/ui/api/profiles/${profile.id}/cookies/prune`,
      {} as Launcher,
      store,
      {},
    );
    expect(pruneDomain?.status).toBe(200);
    const domBody = await pruneDomain!.json() as {
      ok: boolean;
      removedCount: number;
      remainingCount: number;
      summary: { totalCount: number; pendingCount: number; domainStats: Array<{ domain: string }> };
    };
    expect(domBody.removedCount).toBe(2);
    expect(domBody.remainingCount).toBe(1);
    expect(domBody.summary.pendingCount).toBe(0);
    expect(domBody.summary.domainStats.map((d) => d.domain)).toEqual(["x.com"]);

    const events = listProfileEvents(store, profile.id).events;
    expect(events.filter((e) => e.eventType === "cookies.updated")).toHaveLength(2);
  });

  test("POST /open-url-batch validates bounds, launches stopped & running profiles, handles bringToFront and errors", async () => {
    const pCold = buildNewProfile({ name: "Cold Chrome", engine: "chromium" }, (id) => !!store.getProfile(id));
    const pLive = buildNewProfile({ name: "Live Chrome", engine: "chromium" }, (id) => !!store.getProfile(id));
    const pFail = buildNewProfile({ name: "Fail Chrome", engine: "chromium" }, (id) => !!store.getProfile(id));
    store.upsertProfile(pCold);
    store.upsertProfile(pLive);
    store.upsertProfile(pFail);
    store.recordLaunch({
      profileId: pLive.id,
      pid: 5555,
      debugPort: 9555,
      ws: "ws://127.0.0.1:9555/devtools/browser/live",
      startedAt: Date.now(),
      userDataDir: join(root, "ud-live"),
    });

    const startMock = mock(async (id: string, _urls?: string[]) => {
      if (id === pFail.id) {
        throw new Error("Check proxy credentials before launching.");
      }
      if (id === pLive.id) {
        return { ws: "ws://127.0.0.1:9555/devtools/browser/live", port: 9555, reattached: true };
      }
      return { ws: "ws://127.0.0.1:9666/devtools/browser/cold", port: 9666, reattached: false };
    });
    const navigateMock = mock(async () => {});
    const bringMock = mock(async () => {});
    const launcher = {
      start: startMock,
      navigate: navigateMock,
      bringToFront: bringMock,
    } as unknown as Launcher;

    // Validation failures
    for (const badBody of [
      { ids: [], urls: ["https://x.com"] },
      { ids: Array.from({ length: 51 }, (_, i) => `p${i}`), urls: ["https://x.com"] },
      { ids: ["bad id!"], urls: ["https://x.com"] },
      { ids: [pCold.id], urls: [] },
      { ids: [pCold.id], urls: Array.from({ length: 11 }, (_, i) => `https://example.com/${i}`) },
      { ids: [pCold.id], urls: ["javascript:alert(1)"] },
      { ids: [pCold.id], urls: ["https://x.com"], staggerMs: "fast" },
    ]) {
      const bad = await handleProfilesUiRoutes(
        makeJsonReq("/ui/api/profiles/open-url-batch", "POST", badBody),
        "/ui/api/profiles/open-url-batch",
        launcher,
        store,
        {},
      );
      expect(bad?.status).toBe(400);
    }

    // Batch of 4 profiles (cold, live, missing, fail) -> bringToFront MUST NOT be called when ids.length > 1
    const urls = ["https://x.com/home", "https://github.com/"];
    const batchRes = await handleProfilesUiRoutes(
      makeJsonReq("/ui/api/profiles/open-url-batch", "POST", {
        ids: [pCold.id, pLive.id, "missing99", pFail.id],
        urls,
        staggerMs: 0,
      }),
      "/ui/api/profiles/open-url-batch",
      launcher,
      store,
      {},
    );
    expect(batchRes?.status).toBe(200);
    const batchBody = await batchRes!.json() as {
      ok: boolean;
      succeededCount: number;
      failedCount: number;
      results: Array<{ id: string; ok: boolean; started?: boolean; error?: string }>;
    };
    expect(batchBody).toEqual({
      ok: true,
      succeededCount: 2,
      failedCount: 2,
      results: [
        { id: pCold.id, ok: true, started: true },
        { id: pLive.id, ok: true, started: false },
        { id: "missing99", ok: false, error: "no such profile" },
        { id: pFail.id, ok: false, error: "Check proxy credentials before launching." },
      ],
    });
    expect(startMock).toHaveBeenCalledWith(pCold.id, urls);
    expect(startMock).toHaveBeenCalledWith(pLive.id, []);
    expect(navigateMock).toHaveBeenCalledWith("ws://127.0.0.1:9555/devtools/browser/live", urls, false);
    expect(bringMock).not.toHaveBeenCalled();

    // Timeline events recorded only for succeeded profiles
    expect(listProfileEvents(store, pCold.id).events.some((e) => e.eventType === "external.url_opened")).toBe(true);
    expect(listProfileEvents(store, pLive.id).events.some((e) => e.eventType === "external.url_opened")).toBe(true);
    expect(listProfileEvents(store, pFail.id).events.some((e) => e.eventType === "external.url_opened")).toBe(false);

    // Single-profile batch on Chromium calls bringToFront
    const singleRes = await handleProfilesUiRoutes(
      makeJsonReq("/ui/api/profiles/open-url-batch", "POST", {
        ids: [pCold.id],
        urls: ["https://youtube.com"],
      }),
      "/ui/api/profiles/open-url-batch",
      launcher,
      store,
      {},
    );
    expect(singleRes?.status).toBe(200);
    expect(bringMock).toHaveBeenCalledWith(pCold.id);
  });

  test("POST /open-url-batch respects staggerMs and aborts cleanly via req.signal", async () => {
    const p1 = buildNewProfile({ name: "Env 1", engine: "chromium" }, (id) => !!store.getProfile(id));
    const p2 = buildNewProfile({ name: "Env 2", engine: "chromium" }, (id) => !!store.getProfile(id));
    const p3 = buildNewProfile({ name: "Env 3", engine: "chromium" }, (id) => !!store.getProfile(id));
    store.upsertProfile(p1);
    store.upsertProfile(p2);
    store.upsertProfile(p3);

    const controller = new AbortController();
    const startedIds: string[] = [];
    const launcher = {
      start: mock(async (id: string) => {
        startedIds.push(id);
        if (startedIds.length === 1) {
          setTimeout(() => controller.abort(), 15);
        }
        return { ws: "ws://127.0.0.1:9777/devtools/browser/1", port: 9777, reattached: false };
      }),
      navigate: mock(async () => {}),
      bringToFront: mock(async () => {}),
    } as unknown as Launcher;

    const startedAt = Date.now();
    const res = await handleProfilesUiRoutes(
      makeJsonReq(
        "/ui/api/profiles/open-url-batch",
        "POST",
        { ids: [p1.id, p2.id, p3.id], urls: ["https://x.com"], staggerMs: 2000 },
        { signal: controller.signal },
      ),
      "/ui/api/profiles/open-url-batch",
      launcher,
      store,
      {},
    );
    const elapsed = Date.now() - startedAt;
    expect(res?.status).toBe(200);
    expect(elapsed).toBeLessThan(1000);
    const body = await res!.json() as { succeededCount: number; results: Array<{ id: string }> };
    expect(body.succeededCount).toBe(1);
    expect(body.results.map((r) => r.id)).toEqual([p1.id]);
  });
});
