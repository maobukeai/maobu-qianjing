import type { RpaTemplate, RpaTemplateId, ScriptInput } from "../contracts/local.ts";

const COOKIE_WARMUP_SOURCE = `// Cookie Warmup Bot — smoothly browses local-configured URLs to build natural cookie state.
// Uses only standard HTTP(S) URLs supplied in inputs; zero remote template fetches.
export default async ({ page, context, profile, inputs, log, step }) => {
  const rawUrls = Array.isArray(inputs?.urls) ? inputs.urls : [];
  const urls = rawUrls
    .map((item) => (typeof item === "string" ? item.trim() : ""))
    .filter((item) => /^https?:\\/\\//i.test(item));
  if (urls.length === 0) {
    throw new Error("Provide at least one http:// or https:// URL in inputs.urls");
  }
  const dwellMinSec = Math.max(1, Number(inputs?.dwellMinSec ?? 3));
  const dwellMaxSec = Math.max(dwellMinSec, Number(inputs?.dwellMaxSec ?? 8));
  const scrollSteps = Math.max(0, Math.min(30, Math.trunc(Number(inputs?.scrollSteps ?? 4))));
  const shuffle = inputs?.shuffle !== false;

  const targetUrls = [...urls];
  if (shuffle && targetUrls.length > 1) {
    for (let i = targetUrls.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      [targetUrls[i], targetUrls[j]] = [targetUrls[j], targetUrls[i]];
    }
  }

  const beforeCookies = (await context.cookies()).length;
  log(\`[\${profile.name || profile.id}] Cookie warmup starting (\${targetUrls.length} URLs, cookies before: \${beforeCookies})\`);

  for (let index = 0; index < targetUrls.length; index++) {
    const url = targetUrls[index];
    await step(\`Visit \${url}\`, async () => {
      await page.goto(url, { waitUntil: "domcontentloaded", timeout: 30_000 });
      for (let s = 0; s < scrollSteps; s++) {
        await page.evaluate(() => {
          const delta = Math.max(180, Math.round(window.innerHeight * 0.45));
          window.scrollBy({ top: delta, behavior: "smooth" });
        }).catch(() => {});
        await page.waitForTimeout(350 + Math.floor(Math.random() * 450));
      }
      const dwellMs = Math.round((dwellMinSec + Math.random() * (dwellMaxSec - dwellMinSec)) * 1000);
      await page.waitForTimeout(dwellMs);
      log(\`Visited (\${index + 1}/\${targetUrls.length}): \${page.url()} | title="\${await page.title()}"\`);
    });
  }

  const afterCookies = (await context.cookies()).length;
  const delta = afterCookies - beforeCookies;
  log(JSON.stringify({
    template: "cookie-warmup",
    profileId: profile.id,
    visited: targetUrls.length,
    cookiesBefore: beforeCookies,
    cookiesAfter: afterCookies,
    cookieDelta: delta,
  }));
};
`;

const BATCH_STATUS_CHECK_SOURCE = `// Batch Page Status Check — inspects HTTP status, redirect URL, title, and login state.
// Captures a receipt screenshot automatically when an anomaly or logged-out state is detected.
export default async ({ page, profile, inputs, log, step, screenshot }) => {
  const targetUrl = typeof inputs?.targetUrl === "string" ? inputs.targetUrl.trim() : "";
  if (!/^https?:\\/\\//i.test(targetUrl)) {
    throw new Error("inputs.targetUrl must be a valid http:// or https:// URL");
  }
  const loggedInSelector = typeof inputs?.loggedInSelector === "string" ? inputs.loggedInSelector.trim() : "";
  const loggedOutSelector = typeof inputs?.loggedOutSelector === "string" ? inputs.loggedOutSelector.trim() : "";
  const captureScreenshotOnFail = inputs?.captureScreenshotOnFail !== false;
  const timeoutMs = Math.max(1000, Math.min(120_000, Number(inputs?.timeoutMs ?? 20_000)));

  let httpStatus = null;
  let finalUrl = targetUrl;
  let title = "";

  await step("Open target page", async () => {
    const response = await page.goto(targetUrl, { waitUntil: "domcontentloaded", timeout: timeoutMs });
    httpStatus = response ? response.status() : null;
    finalUrl = page.url();
    title = await page.title().catch(() => "");
  });

  let loginState = "unknown";
  await step("Check session selectors", async () => {
    const hasLoggedIn = loggedInSelector
      ? await page.locator(loggedInSelector).first().isVisible({ timeout: 3000 }).catch(() => false)
      : false;
    const hasLoggedOut = loggedOutSelector
      ? await page.locator(loggedOutSelector).first().isVisible({ timeout: 3000 }).catch(() => false)
      : false;
    if (hasLoggedIn && !hasLoggedOut) loginState = "logged_in";
    else if (hasLoggedOut) loginState = "logged_out";
  });

  const healthy = (httpStatus === null || httpStatus < 400) && loginState !== "logged_out";
  log(JSON.stringify({
    template: "batch-status-check",
    profileId: profile.id,
    httpStatus,
    finalUrl,
    title,
    loginState,
    healthy,
  }));

  if (!healthy && captureScreenshotOnFail) {
    await step("Capture anomaly screenshot", async () => {
      await screenshot?.("status-check-anomaly");
    });
  }
};
`;

const PAGE_HEALTH_SNAPSHOT_SOURCE = `// Page Health & Risk Signal Snapshot — passive reachability and interstitial telemetry only.
// Strictly read-only inspection: reports anomalies without ever attempting to bypass verifications.
export default async ({ page, profile, inputs, log, step, screenshot }) => {
  const rawUrls = Array.isArray(inputs?.urls) ? inputs.urls : [];
  const urls = rawUrls
    .map((item) => (typeof item === "string" ? item.trim() : ""))
    .filter((item) => /^https?:\\/\\//i.test(item));
  if (urls.length === 0) {
    throw new Error("Provide at least one http:// or https:// URL in inputs.urls");
  }
  const timeoutMs = Math.max(1000, Math.min(120_000, Number(inputs?.timeoutMs ?? 20_000)));
  const captureScreenshot = inputs?.captureScreenshot !== false;

  const results = [];
  for (let i = 0; i < urls.length; i++) {
    const url = urls[i];
    await step(\`Inspect \${url}\`, async () => {
      const started = Date.now();
      let httpStatus = null;
      let loadError = null;
      try {
        const response = await page.goto(url, { waitUntil: "domcontentloaded", timeout: timeoutMs });
        httpStatus = response ? response.status() : null;
      } catch (err) {
        loadError = err instanceof Error ? err.message : String(err);
      }
      const loadMs = Date.now() - started;
      const finalUrl = page.url();
      const title = await page.title().catch(() => "");

      // Passive read-only signal scan: never clicks or interacts with challenge UI.
      const signals = [];
      if (loadError) signals.push("navigation_error");
      if (httpStatus === 403) signals.push("http_403_forbidden");
      if (httpStatus === 429) signals.push("http_429_rate_limited");
      if (httpStatus !== null && httpStatus >= 500) signals.push(\`http_\${httpStatus}_server_error\`);

      const pageSignals = await page.evaluate(() => {
        const found = [];
        const text = ((document.title || "") + " " + (document.body?.innerText || "").slice(0, 1200)).toLowerCase();
        if (/(access denied|attention required|verify you are human|just a moment|unusual traffic|too many requests)/.test(text)) {
          found.push("interstitial_text_detected");
        }
        if (document.querySelector('iframe[src*="captcha"], iframe[src*="turnstile"], .g-recaptcha, .h-captcha, #cf-challenge-running')) {
          found.push("verification_gate_present");
        }
        return found;
      }).catch(() => []);

      for (const signal of pageSignals) {
        if (!signals.includes(signal)) signals.push(signal);
      }

      const report = {
        url,
        finalUrl,
        httpStatus,
        loadMs,
        title,
        healthy: signals.length === 0,
        signals,
        ...(loadError ? { error: loadError } : {}),
      };
      results.push(report);
      log(JSON.stringify({ template: "page-health-snapshot", profileId: profile.id, ...report }));

      if (captureScreenshot && i < 4) {
        await screenshot?.(\`health-\${i + 1}\`);
      }
    });
  }

  log(\`Health snapshot finished for \${profile.name || profile.id}: \${results.filter((r) => r.healthy).length}/\${results.length} healthy\`);
};
`;

const FORM_FILL_SKELETON_SOURCE = `// Safe Credential Form Fill Skeleton — fills fields from saved profile credentials.
// dryRun defaults to true: pauses BEFORE submit and saves a preview screenshot for review.
export default async ({ page, profile, inputs, credentials, log, step, screenshot }) => {
  const targetUrl = typeof inputs?.targetUrl === "string" ? inputs.targetUrl.trim() : "";
  if (!/^https?:\\/\\//i.test(targetUrl)) {
    throw new Error("inputs.targetUrl must be a valid http:// or https:// URL");
  }
  const usernameSelector = typeof inputs?.usernameSelector === "string" && inputs.usernameSelector.trim()
    ? inputs.usernameSelector.trim()
    : "input[name='username'], input[type='email']";
  const passwordSelector = typeof inputs?.passwordSelector === "string" && inputs.passwordSelector.trim()
    ? inputs.passwordSelector.trim()
    : "input[type='password']";
  const submitSelector = typeof inputs?.submitSelector === "string" && inputs.submitSelector.trim()
    ? inputs.submitSelector.trim()
    : "button[type='submit']";
  const dryRun = inputs?.dryRun !== false;
  const waitAfterFillMs = Math.max(0, Math.min(30_000, Number(inputs?.waitAfterFillMs ?? 1000)));

  const username = credentials?.username || (typeof inputs?.username === "string" ? inputs.username : "");
  const password = credentials?.password || "";

  await step("Open form page", async () => {
    await page.goto(targetUrl, { waitUntil: "domcontentloaded", timeout: 30_000 });
  });

  await step("Fill credential fields", async () => {
    if (username) {
      const userField = page.locator(usernameSelector).first();
      await userField.waitFor({ state: "visible", timeout: 10_000 });
      await userField.fill(username);
      log(\`[\${profile.name || profile.id}] Filled username field (value redacted)\`);
    } else {
      log(\`[\${profile.name || profile.id}] Skipped username: no credential provided\`);
    }
    if (password) {
      const passField = page.locator(passwordSelector).first();
      await passField.waitFor({ state: "visible", timeout: 10_000 });
      await passField.fill(password);
      log(\`[\${profile.name || profile.id}] Filled password field (value redacted)\`);
    } else {
      log(\`[\${profile.name || profile.id}] Skipped password: enable "Use saved profile login details" to fill\`);
    }
    if (waitAfterFillMs > 0) {
      await page.waitForTimeout(waitAfterFillMs);
    }
  });

  await step(dryRun ? "Dry-run pause before submit" : "Submit form", async () => {
    if (dryRun) {
      await screenshot?.("form-dry-run-preview");
      log("Dry run is enabled: stopped before clicking submit for manual review.");
      return;
    }
    const submitBtn = page.locator(submitSelector).first();
    await submitBtn.waitFor({ state: "visible", timeout: 10_000 });
    await submitBtn.click();
    log("Form submit triggered.");
  });
};
`;

const FINGERPRINT_SELF_AUDIT_SOURCE = `// Environment & Fingerprint Self-Audit — inspects local browser runtime signals on about:blank
// (zero external requests by default) or an optional user-supplied http(s):// check URL.
export default async ({ page, profile, inputs, log, step, screenshot }) => {
  const rawCheckUrl = typeof inputs?.checkUrl === "string" ? inputs.checkUrl.trim() : "";
  if (rawCheckUrl && !/^https?:\\/\\//i.test(rawCheckUrl)) {
    throw new Error("inputs.checkUrl must be a valid http:// or https:// URL");
  }
  const targetUrl = rawCheckUrl || "about:blank";
  const captureScreenshot = inputs?.captureScreenshot === true;
  const timeoutMs = Math.max(1000, Math.min(120_000, Number(inputs?.timeoutMs ?? 15_000)));

  await step(\`Open \${targetUrl}\`, async () => {
    await page.goto(targetUrl, { waitUntil: "domcontentloaded", timeout: timeoutMs });
  });

  const signals = await step("Collect runtime environment signals", async () => {
    return await page.evaluate(() => {
      let webglAvailable = false;
      let isSoftwareRenderer = false;
      let webglRendererType = "unavailable";

      try {
        const canvas = document.createElement("canvas");
        const gl = canvas.getContext("webgl") || canvas.getContext("experimental-webgl");
        if (gl) {
          webglAvailable = true;
          const debugExt = gl.getExtension("WEBGL_debug_renderer_info");
          const rawRenderer = debugExt
            ? String(gl.getParameter(debugExt.UNMASKED_RENDERER_WEBGL) || "")
            : String(gl.getParameter(gl.RENDERER) || "");
          isSoftwareRenderer = /(swiftshader|llvmpipe|softpipe|software|mesa offscreen|basic render driver)/i.test(rawRenderer);
          webglRendererType = isSoftwareRenderer ? "software" : "hardware";
        }
      } catch {
        webglAvailable = false;
        webglRendererType = "unavailable";
      }

      const timeZone = (() => {
        try {
          return Intl.DateTimeFormat().resolvedOptions().timeZone || "";
        } catch {
          return "";
        }
      })();

      return {
        userAgent: typeof navigator.userAgent === "string" ? navigator.userAgent : "",
        webdriver: Boolean(navigator.webdriver),
        timeZone,
        language: typeof navigator.language === "string" ? navigator.language : "",
        languages: Array.isArray(navigator.languages) ? [...navigator.languages] : [],
        screen: {
          width: window.screen?.width ?? 0,
          height: window.screen?.height ?? 0,
          availWidth: window.screen?.availWidth ?? 0,
          availHeight: window.screen?.availHeight ?? 0,
          colorDepth: window.screen?.colorDepth ?? 0,
          devicePixelRatio: Number(window.devicePixelRatio ?? 1),
        },
        webglAvailable,
        webglRendererType,
        isSoftwareRenderer,
      };
    });
  });

  const warnings = [];
  if (signals.webdriver) warnings.push("webdriver_flag_exposed");
  if (!signals.timeZone) warnings.push("timezone_missing");
  if (!signals.language) warnings.push("language_missing");
  if (!signals.screen || signals.screen.width <= 0 || signals.screen.height <= 0) {
    warnings.push("screen_dimensions_invalid");
  }
  if (!signals.webglAvailable) warnings.push("webgl_unavailable");
  else if (signals.isSoftwareRenderer) warnings.push("webgl_software_renderer");

  const status = warnings.length === 0 ? "pass" : "warn";
  log(JSON.stringify({
    template: "fingerprint-self-audit",
    profileId: profile.id,
    targetUrl,
    offlineMode: !rawCheckUrl,
    status,
    warnings,
    signals,
  }));

  if (captureScreenshot) {
    await step("Capture audit receipt screenshot", async () => {
      await screenshot?.("fingerprint-self-audit");
    });
  }
};
`;

const NATURAL_FEED_READER_SOURCE = `// Natural Multi-Tab Reading & Warm-up — simulates segmented smooth scrolling, occasional slight
// back-scrolls, human-like reading pauses, and optional multi-tab rotation with cookie delta tracking.
export default async ({ page, context, profile, inputs, log, step }) => {
  const rawUrls = Array.isArray(inputs?.urls) ? inputs.urls : [];
  const urls = rawUrls
    .map((item) => (typeof item === "string" ? item.trim() : ""))
    .filter((item) => /^https?:\\/\\//i.test(item));
  if (urls.length === 0) {
    throw new Error("Provide at least one http:// or https:// URL in inputs.urls");
  }

  const readMinSec = Math.max(1, Number(inputs?.readMinSec ?? 4));
  const readMaxSec = Math.max(readMinSec, Number(inputs?.readMaxSec ?? 10));
  const scrollSegments = Math.max(1, Math.min(25, Math.trunc(Number(inputs?.scrollSegments ?? 5))));
  const multiTab = inputs?.multiTab !== false;
  const maxOpenTabs = Math.max(1, Math.min(5, Math.trunc(Number(inputs?.maxOpenTabs ?? 2))));

  const beforeCookies = (await context.cookies()).length;
  const desiredTabCount = multiTab ? Math.min(maxOpenTabs, urls.length) : 1;
  const tabs = [page];
  const extraTabs = [];

  log(\`[\${profile.name || profile.id}] Natural feed reader starting (\${urls.length} URLs, tabs: \${desiredTabCount}, cookies before: \${beforeCookies})\`);

  try {
    if (desiredTabCount > 1) {
      await step(\`Prepare \${desiredTabCount} reading tabs\`, async () => {
        for (let t = 1; t < desiredTabCount; t++) {
          const tab = await context.newPage();
          tabs.push(tab);
          extraTabs.push(tab);
        }
      });
    }

    for (let index = 0; index < urls.length; index++) {
      const url = urls[index];
      const activePage = tabs[index % tabs.length];
      const tabLabel = desiredTabCount > 1 ? \` [tab \${(index % tabs.length) + 1}/\${tabs.length}]\` : "";

      await step(\`Read \${url}\${tabLabel}\`, async () => {
        await activePage.bringToFront().catch(() => {});
        await activePage.goto(url, { waitUntil: "domcontentloaded", timeout: 30_000 });

        for (let s = 0; s < scrollSegments; s++) {
          await activePage.evaluate(() => {
            const stepPx = Math.max(160, Math.round(window.innerHeight * (0.35 + Math.random() * 0.3)));
            window.scrollBy({ top: stepPx, behavior: "smooth" });
          }).catch(() => {});
          await activePage.waitForTimeout(450 + Math.floor(Math.random() * 650));

          if (s > 0 && Math.random() < 0.32) {
            await activePage.evaluate(() => {
              const backPx = -Math.round(60 + Math.random() * 120);
              window.scrollBy({ top: backPx, behavior: "smooth" });
            }).catch(() => {});
            await activePage.waitForTimeout(250 + Math.floor(Math.random() * 350));
          }
        }

        const dwellMs = Math.round((readMinSec + Math.random() * (readMaxSec - readMinSec)) * 1000);
        await activePage.waitForTimeout(dwellMs);
        log(\`Read (\${index + 1}/\${urls.length})\${tabLabel}: \${activePage.url()} | title="\${await activePage.title().catch(() => "")}"\`);
      });
    }
  } finally {
    for (const tab of extraTabs) {
      await tab.close().catch(() => {});
    }
  }

  const afterCookies = (await context.cookies()).length;
  const cookieDelta = afterCookies - beforeCookies;
  log(JSON.stringify({
    template: "natural-feed-reader",
    profileId: profile.id,
    visited: urls.length,
    tabsUsed: tabs.length,
    cookiesBefore: beforeCookies,
    cookiesAfter: afterCookies,
    cookieDelta,
  }));
};
`;

const STORAGE_HYGIENE_AUDIT_SOURCE = `// Cookie & Session Expiry Audit — inventories context.cookies() metadata and expiry windows.
// Strictly metadata-only: never reads, records, or prints any cookie secret payload.
export default async ({ page, context, profile, inputs, log, step }) => {
  const domainFilter = typeof inputs?.domainFilter === "string" ? inputs.domainFilter.trim().toLowerCase() : "";
  const inspectOriginUrl = typeof inputs?.inspectOriginUrl === "string" ? inputs.inspectOriginUrl.trim() : "";
  if (inspectOriginUrl && !/^https?:\\/\\//i.test(inspectOriginUrl)) {
    throw new Error("inputs.inspectOriginUrl must be a valid http:// or https:// URL");
  }
  const urgentHours = Math.max(1, Math.min(168, Number(inputs?.warnExpiringSoonHours ?? 24)));

  const cookieAudit = await step("Audit cookie metadata & expiry windows", async () => {
    const rawCookies = await context.cookies();
    const nowSec = Date.now() / 1000;
    const within24hCutoff = nowSec + 24 * 3600;
    const within7dCutoff = nowSec + 7 * 24 * 3600;
    const withinUrgentCutoff = nowSec + urgentHours * 3600;

    const domainCounts = new Map();
    let totalCookies = 0;
    let sessionCookies = 0;
    let persistentCookies = 0;
    let alreadyExpired = 0;
    let expiringWithin24h = 0;
    let expiringWithin7d = 0;
    let expiringWithinThreshold = 0;
    let httpOnlyCount = 0;
    let secureCount = 0;

    for (const cookie of rawCookies) {
      const domain = String(cookie.domain || "").toLowerCase();
      if (domainFilter && !domain.includes(domainFilter)) continue;

      totalCookies += 1;
      domainCounts.set(domain, (domainCounts.get(domain) ?? 0) + 1);
      if (cookie.httpOnly) httpOnlyCount += 1;
      if (cookie.secure) secureCount += 1;

      const expires = typeof cookie.expires === "number" ? cookie.expires : -1;
      if (expires <= 0) {
        sessionCookies += 1;
      } else {
        persistentCookies += 1;
        if (expires <= nowSec) {
          alreadyExpired += 1;
        } else {
          if (expires <= within24hCutoff) expiringWithin24h += 1;
          if (expires <= within7dCutoff) expiringWithin7d += 1;
          if (expires <= withinUrgentCutoff) expiringWithinThreshold += 1;
        }
      }
    }

    const topDomains = [...domainCounts.entries()]
      .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
      .slice(0, 10)
      .map(([domain, count]) => ({ domain, count }));

    return {
      totalCookies,
      uniqueDomains: domainCounts.size,
      sessionCookies,
      persistentCookies,
      sessionRatio: totalCookies > 0 ? Number((sessionCookies / totalCookies).toFixed(3)) : 0,
      persistentRatio: totalCookies > 0 ? Number((persistentCookies / totalCookies).toFixed(3)) : 0,
      alreadyExpired,
      expiringWithin24h,
      expiringWithin7d,
      expiringWithinThreshold,
      urgentThresholdHours: urgentHours,
      httpOnlyCount,
      secureCount,
      topDomains,
    };
  });

  let storageSummary = null;
  if (inspectOriginUrl) {
    storageSummary = await step(\`Count storage entries on \${inspectOriginUrl}\`, async () => {
      await page.goto(inspectOriginUrl, { waitUntil: "domcontentloaded", timeout: 20_000 });
      return await page.evaluate(() => ({
        origin: window.location.origin,
        localStorageKeys: window.localStorage.length,
        sessionStorageKeys: window.sessionStorage.length,
      })).catch(() => ({
        origin: inspectOriginUrl,
        localStorageKeys: 0,
        sessionStorageKeys: 0,
      }));
    });
  }

  const healthy = cookieAudit.alreadyExpired === 0 && cookieAudit.expiringWithin24h === 0;
  log(JSON.stringify({
    template: "storage-hygiene-audit",
    profileId: profile.id,
    domainFilter: domainFilter || null,
    healthy,
    ...cookieAudit,
    storageSummary,
  }));
};
`;

const BUILTIN_TEMPLATES: readonly RpaTemplate[] = Object.freeze([
  {
    id: "cookie-warmup",
    name: "Cookie Warmup Bot",
    description: "Visits configured HTTP(S) URLs with smooth scrolling, natural dwell times, and cookie count delta reporting.",
    category: "warmup",
    language: "javascript",
    useCredentialsDefault: false,
    stepsSummary: [
      "Validate warmup URLs & shuffle order",
      "Open each page & perform smooth scrolls",
      "Dwell naturally between visits",
      "Report cookie count delta",
    ],
    estimatedSeconds: 20,
    inputSchema: [
      {
        key: "urls",
        label: "Warmup URLs",
        description: "One HTTP(S) URL per line to browse during warmup.",
        type: "url-list",
        required: true,
        defaultValue: ["https://example.com"],
        placeholder: "https://example.com\nhttps://news.ycombinator.com",
      },
      {
        key: "dwellMinSec",
        label: "Minimum dwell (seconds)",
        description: "Shortest pause on each page after scrolling.",
        type: "number",
        defaultValue: 3,
        min: 1,
        max: 120,
        step: 1,
      },
      {
        key: "dwellMaxSec",
        label: "Maximum dwell (seconds)",
        description: "Longest pause on each page after scrolling.",
        type: "number",
        defaultValue: 8,
        min: 1,
        max: 300,
        step: 1,
      },
      {
        key: "scrollSteps",
        label: "Smooth scroll steps",
        description: "Number of incremental scroll gestures per page.",
        type: "number",
        defaultValue: 4,
        min: 0,
        max: 30,
        step: 1,
      },
      {
        key: "shuffle",
        label: "Shuffle visit order",
        description: "Randomizes the URL sequence for each profile.",
        type: "boolean",
        defaultValue: true,
      },
    ],
    defaultInputs: {
      urls: ["https://example.com"],
      dwellMinSec: 3,
      dwellMaxSec: 8,
      scrollSteps: 4,
      shuffle: true,
    },
    source: COOKIE_WARMUP_SOURCE,
  },
  {
    id: "batch-status-check",
    name: "Batch Status Check",
    description: "Checks HTTP status, redirect URL, page title, and optional login/logout selectors across multiple profiles, auto-capturing screenshots on failure.",
    category: "inspection",
    language: "javascript",
    useCredentialsDefault: false,
    stepsSummary: [
      "Navigate to target page & capture HTTP status",
      "Probe optional logged-in / logged-out selectors",
      "Log structured status summary",
      "Capture receipt screenshot on anomaly",
    ],
    estimatedSeconds: 10,
    inputSchema: [
      {
        key: "targetUrl",
        label: "Target URL",
        description: "Page URL to inspect in each selected profile.",
        type: "url",
        required: true,
        defaultValue: "https://example.com",
        placeholder: "https://example.com/dashboard",
      },
      {
        key: "loggedInSelector",
        label: "Logged-in selector",
        description: "Optional CSS selector visible only when signed in.",
        type: "string",
        defaultValue: "",
        placeholder: "[data-testid='user-avatar']",
      },
      {
        key: "loggedOutSelector",
        label: "Logged-out selector",
        description: "Optional CSS selector visible when signed out.",
        type: "string",
        defaultValue: "",
        placeholder: "a[href*='login'], form[action*='login']",
      },
      {
        key: "captureScreenshotOnFail",
        label: "Capture screenshot on anomaly",
        description: "Saves a JPEG receipt when HTTP >= 400 or logged-out selector appears.",
        type: "boolean",
        defaultValue: true,
      },
      {
        key: "timeoutMs",
        label: "Navigation timeout (ms)",
        description: "Maximum wait time for page load.",
        type: "number",
        defaultValue: 20000,
        min: 1000,
        max: 120000,
        step: 1000,
      },
    ],
    defaultInputs: {
      targetUrl: "https://example.com",
      loggedInSelector: "",
      loggedOutSelector: "",
      captureScreenshotOnFail: true,
      timeoutMs: 20000,
    },
    source: BATCH_STATUS_CHECK_SOURCE,
  },
  {
    id: "page-health-snapshot",
    name: "Page Health & Risk Snapshot",
    description: "Passively measures load timing, HTTP codes, and access-block or verification-gate signals across profiles without interacting with challenges.",
    category: "health",
    language: "javascript",
    useCredentialsDefault: false,
    safetyNote: "Passive inspection only: reports access blocks or verification gates without clicking or bypassing them.",
    stepsSummary: [
      "Open configured URLs & record load timing",
      "Passively scan HTTP & interstitial signals",
      "Capture optional page snapshot receipts",
      "Summarize healthy vs flagged URLs",
    ],
    estimatedSeconds: 12,
    inputSchema: [
      {
        key: "urls",
        label: "URLs to inspect",
        description: "One HTTP(S) URL per line for passive reachability checks.",
        type: "url-list",
        required: true,
        defaultValue: ["https://example.com"],
        placeholder: "https://example.com",
      },
      {
        key: "timeoutMs",
        label: "Navigation timeout (ms)",
        description: "Maximum wait per URL before recording a navigation error.",
        type: "number",
        defaultValue: 20000,
        min: 1000,
        max: 120000,
        step: 1000,
      },
      {
        key: "captureScreenshot",
        label: "Capture page snapshot",
        description: "Saves a JPEG snapshot for each inspected URL (up to 4).",
        type: "boolean",
        defaultValue: true,
      },
    ],
    defaultInputs: {
      urls: ["https://example.com"],
      timeoutMs: 20000,
      captureScreenshot: true,
    },
    source: PAGE_HEALTH_SNAPSHOT_SOURCE,
  },
  {
    id: "form-fill-skeleton",
    name: "Safe Form Fill Skeleton",
    description: "Credential-aware form fill starter that reads saved profile credentials securely and defaults to Dry Run so you review before submitting.",
    category: "form",
    language: "javascript",
    useCredentialsDefault: true,
    safetyNote: "Dry run is enabled by default: fields are filled and screenshotted, stopping before clicking Submit.",
    stepsSummary: [
      "Open target form page",
      "Fill username & password from saved credentials",
      "Pause briefly after input",
      "Dry-run preview screenshot (or submit)",
    ],
    estimatedSeconds: 10,
    inputSchema: [
      {
        key: "targetUrl",
        label: "Form page URL",
        description: "HTTP(S) URL containing the target form.",
        type: "url",
        required: true,
        defaultValue: "https://example.com/login",
        placeholder: "https://example.com/login",
      },
      {
        key: "usernameSelector",
        label: "Username selector",
        description: "CSS selector for the account or email input.",
        type: "string",
        defaultValue: "input[name='username'], input[type='email']",
        placeholder: "input[name='username']",
      },
      {
        key: "passwordSelector",
        label: "Password selector",
        description: "CSS selector for the password input.",
        type: "string",
        defaultValue: "input[type='password']",
        placeholder: "input[type='password']",
      },
      {
        key: "submitSelector",
        label: "Submit button selector",
        description: "CSS selector clicked only when Dry Run is turned off.",
        type: "string",
        defaultValue: "button[type='submit']",
        placeholder: "button[type='submit']",
      },
      {
        key: "dryRun",
        label: "Dry run (stop before submit)",
        description: "Keep enabled to pause before submit and save a preview screenshot.",
        type: "boolean",
        defaultValue: true,
      },
      {
        key: "waitAfterFillMs",
        label: "Pause after fill (ms)",
        description: "Delay after typing before preview or submit.",
        type: "number",
        defaultValue: 1000,
        min: 0,
        max: 30000,
        step: 250,
      },
    ],
    defaultInputs: {
      targetUrl: "https://example.com/login",
      usernameSelector: "input[name='username'], input[type='email']",
      passwordSelector: "input[type='password']",
      submitSelector: "button[type='submit']",
      dryRun: true,
      waitAfterFillMs: 1000,
    },
    source: FORM_FILL_SKELETON_SOURCE,
  },
  {
    id: "fingerprint-self-audit",
    name: "Environment & Fingerprint Self-Audit",
    description: "Audits userAgent, webdriver flag, timezone, language, screen metrics, and WebGL renderer type on about:blank (or an optional HTTP(S) URL) with zero outbound requests by default.",
    category: "inspection",
    language: "javascript",
    useCredentialsDefault: false,
    safetyNote: "Defaults to about:blank with zero external requests. Reports only WebGL renderer classification (hardware vs software) and structured pass/warn telemetry.",
    stepsSummary: [
      "Open about:blank or optional check URL",
      "Collect UA, webdriver, timezone, locale & screen",
      "Classify WebGL renderer (hardware vs software)",
      "Emit JSON pass/warn summary & optional receipt",
    ],
    estimatedSeconds: 5,
    inputSchema: [
      {
        key: "checkUrl",
        label: "Optional check URL",
        description: "Leave blank to run offline on about:blank (zero outbound requests), or specify an http(s):// URL.",
        type: "url",
        required: false,
        defaultValue: "",
        placeholder: "https://example.com",
      },
      {
        key: "captureScreenshot",
        label: "Capture evidence screenshot",
        description: "Saves a JPEG receipt after the environment self-audit completes.",
        type: "boolean",
        defaultValue: false,
      },
      {
        key: "timeoutMs",
        label: "Navigation timeout (ms)",
        description: "Maximum wait time when an optional check URL is set.",
        type: "number",
        defaultValue: 15000,
        min: 1000,
        max: 120000,
        step: 1000,
      },
    ],
    defaultInputs: {
      checkUrl: "",
      captureScreenshot: false,
      timeoutMs: 15000,
    },
    source: FINGERPRINT_SELF_AUDIT_SOURCE,
  },
  {
    id: "natural-feed-reader",
    name: "Natural Multi-Tab Reading & Warm-up",
    description: "Opens configured HTTP(S) URLs with segmented smooth scrolling, occasional slight back-scrolls, natural reading pauses, optional multi-tab rotation, and cookie delta reporting.",
    category: "warmup",
    language: "javascript",
    useCredentialsDefault: false,
    stepsSummary: [
      "Record initial cookie count & prepare URL queue",
      "Open pages across single or rotated tabs",
      "Scroll in segments with slight back-scrolls & pauses",
      "Close extra tabs & report cookie delta",
    ],
    estimatedSeconds: 35,
    inputSchema: [
      {
        key: "urls",
        label: "Reading URLs",
        description: "One HTTP(S) URL per line to browse during natural reading warm-up.",
        type: "url-list",
        required: true,
        defaultValue: ["https://example.com"],
        placeholder: "https://example.com\nhttps://news.ycombinator.com",
      },
      {
        key: "readMinSec",
        label: "Minimum reading pause (seconds)",
        description: "Shortest reading pause per page after scrolling.",
        type: "number",
        defaultValue: 4,
        min: 1,
        max: 180,
        step: 1,
      },
      {
        key: "readMaxSec",
        label: "Maximum reading pause (seconds)",
        description: "Longest reading pause per page after scrolling.",
        type: "number",
        defaultValue: 10,
        min: 1,
        max: 300,
        step: 1,
      },
      {
        key: "scrollSegments",
        label: "Scroll segments per page",
        description: "Number of smooth reading segments with occasional slight back-scrolls.",
        type: "number",
        defaultValue: 5,
        min: 1,
        max: 25,
        step: 1,
      },
      {
        key: "multiTab",
        label: "Rotate across multiple tabs",
        description: "Opens multiple tabs and rotates between them naturally.",
        type: "boolean",
        defaultValue: true,
      },
      {
        key: "maxOpenTabs",
        label: "Max concurrent tabs",
        description: "Maximum number of open tabs kept active during rotation.",
        type: "number",
        defaultValue: 2,
        min: 1,
        max: 5,
        step: 1,
      },
    ],
    defaultInputs: {
      urls: ["https://example.com"],
      readMinSec: 4,
      readMaxSec: 10,
      scrollSegments: 5,
      multiTab: true,
      maxOpenTabs: 2,
    },
    source: NATURAL_FEED_READER_SOURCE,
  },
  {
    id: "storage-hygiene-audit",
    name: "Cookie & Session Expiry Audit",
    description: "Inventories context cookie metadata (total count, unique domains, session vs persistent ratio, 24h and 7d expiry windows) and optional storage key counts without ever reading cookie values.",
    category: "health",
    language: "javascript",
    useCredentialsDefault: false,
    safetyNote: "Metadata-only audit: inspects only cookie domains, flags, and expiry timestamps. Cookie values are never read or logged.",
    stepsSummary: [
      "Read context cookie metadata (excluding values)",
      "Aggregate domain counts & session vs persistent ratio",
      "Flag cookies expiring within 24h and 7d",
      "Count optional origin storage keys & emit JSON",
    ],
    estimatedSeconds: 5,
    inputSchema: [
      {
        key: "domainFilter",
        label: "Optional domain filter",
        description: "Only audit cookies whose domain matches this substring (leave blank for all domains).",
        type: "string",
        defaultValue: "",
        placeholder: "example.com",
      },
      {
        key: "inspectOriginUrl",
        label: "Optional origin URL for storage count",
        description: "Optional http(s):// URL to count localStorage and sessionStorage entry totals (keys and values are never logged).",
        type: "url",
        required: false,
        defaultValue: "",
        placeholder: "https://example.com",
      },
      {
        key: "warnExpiringSoonHours",
        label: "Urgent expiry threshold (hours)",
        description: "Counts persistent cookies expiring within this hour window (in addition to 24h and 7d buckets).",
        type: "number",
        defaultValue: 24,
        min: 1,
        max: 168,
        step: 1,
      },
    ],
    defaultInputs: {
      domainFilter: "",
      inspectOriginUrl: "",
      warnExpiringSoonHours: 24,
    },
    source: STORAGE_HYGIENE_AUDIT_SOURCE,
  },
]);

export function listRpaTemplates(): RpaTemplate[] {
  return BUILTIN_TEMPLATES.map((template) => structuredClone(template));
}

export function getRpaTemplate(id: string): RpaTemplate | null {
  const found = BUILTIN_TEMPLATES.find((template) => template.id === id);
  return found ? structuredClone(found) : null;
}

export function isRpaTemplateId(value: unknown): value is RpaTemplateId {
  return typeof value === "string" && BUILTIN_TEMPLATES.some((template) => template.id === value);
}

function isSafeHttpUrl(value: string): boolean {
  try {
    const parsed = new URL(value);
    return parsed.protocol === "http:" || parsed.protocol === "https:";
  } catch {
    return false;
  }
}

export interface TemplateInputValidationResult {
  ok: true;
  inputs: Record<string, unknown>;
}

export interface TemplateInputValidationError {
  ok: false;
  errors: string[];
}

export function validateTemplateInputs(
  template: RpaTemplate,
  raw: Record<string, unknown> = {},
): TemplateInputValidationResult | TemplateInputValidationError {
  const resolved: Record<string, unknown> = {};
  const errors: string[] = [];

  for (const field of template.inputSchema) {
    const candidate = Object.hasOwn(raw, field.key) ? raw[field.key] : field.defaultValue;
    switch (field.type) {
      case "boolean": {
        resolved[field.key] = Boolean(candidate);
        break;
      }
      case "number": {
        const numeric = typeof candidate === "number" ? candidate : Number(candidate);
        if (!Number.isFinite(numeric)) {
          errors.push(`${field.key} must be a valid number`);
          break;
        }
        if (field.min !== undefined && numeric < field.min) {
          errors.push(`${field.key} must be at least ${field.min}`);
          break;
        }
        if (field.max !== undefined && numeric > field.max) {
          errors.push(`${field.key} must be at most ${field.max}`);
          break;
        }
        resolved[field.key] = numeric;
        break;
      }
      case "url": {
        const value = typeof candidate === "string" ? candidate.trim() : "";
        if (field.required && !value) {
          errors.push(`${field.key} is required`);
        } else if (value && !isSafeHttpUrl(value)) {
          errors.push(`${field.key} must be a valid http:// or https:// URL`);
        } else {
          resolved[field.key] = value;
        }
        break;
      }
      case "url-list": {
        const list = Array.isArray(candidate)
          ? candidate.map((entry) => (typeof entry === "string" ? entry.trim() : "")).filter(Boolean)
          : typeof candidate === "string"
            ? candidate.split(/\r?\n/).map((entry) => entry.trim()).filter(Boolean)
            : [];
        if (field.required && list.length === 0) {
          errors.push(`${field.key} requires at least one URL`);
        } else {
          const invalid = list.find((item) => !isSafeHttpUrl(item));
          if (invalid) {
            errors.push(`${field.key} contains an invalid URL: ${invalid}`);
          } else {
            resolved[field.key] = list;
          }
        }
        break;
      }
      case "string-list": {
        const list = Array.isArray(candidate)
          ? candidate.map((entry) => (typeof entry === "string" ? entry.trim() : "")).filter(Boolean)
          : typeof candidate === "string"
            ? candidate.split(/\r?\n/).map((entry) => entry.trim()).filter(Boolean)
            : [];
        if (field.required && list.length === 0) {
          errors.push(`${field.key} requires at least one item`);
        } else {
          resolved[field.key] = list;
        }
        break;
      }
      case "select": {
        const value = typeof candidate === "string" ? candidate : "";
        const allowed = field.options?.map((option) => option.value) ?? [];
        if (allowed.length > 0 && !allowed.includes(value)) {
          errors.push(`${field.key} must be one of: ${allowed.join(", ")}`);
        } else {
          resolved[field.key] = value;
        }
        break;
      }
      case "string":
      default: {
        const value = typeof candidate === "string" ? candidate : "";
        if (field.required && !value.trim()) {
          errors.push(`${field.key} is required`);
        } else {
          resolved[field.key] = value;
        }
        break;
      }
    }
  }

  if (template.id === "cookie-warmup") {
    const min = Number(resolved.dwellMinSec ?? 0);
    const max = Number(resolved.dwellMaxSec ?? 0);
    if (Number.isFinite(min) && Number.isFinite(max) && max < min) {
      errors.push("dwellMaxSec must be greater than or equal to dwellMinSec");
    }
  }

  if (template.id === "natural-feed-reader") {
    const min = Number(resolved.readMinSec ?? 0);
    const max = Number(resolved.readMaxSec ?? 0);
    if (Number.isFinite(min) && Number.isFinite(max) && max < min) {
      errors.push("readMaxSec must be greater than or equal to readMinSec");
    }
  }

  if (errors.length > 0) {
    return { ok: false, errors };
  }
  return { ok: true, inputs: resolved };
}

export function cloneTemplateToScriptInput(template: RpaTemplate, customName?: string): ScriptInput {
  return {
    name: (customName?.trim() || template.name).slice(0, 120),
    description: template.description,
    language: template.language,
    source: template.source,
  };
}
