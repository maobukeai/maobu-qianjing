import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  cloneTemplateToScriptInput,
  getRpaTemplate,
  isRpaTemplateId,
  listRpaTemplates,
  validateTemplateInputs,
} from "../src/rpa-templates.ts";
import { ScriptLibrary } from "../src/scripts.ts";

test("built-in RPA template library ships all 7 offline templates with valid ESM source, step summaries, and schemas", () => {
  const templates = listRpaTemplates();
  expect(templates.map((item) => item.id)).toEqual([
    "cookie-warmup",
    "batch-status-check",
    "page-health-snapshot",
    "form-fill-skeleton",
    "fingerprint-self-audit",
    "natural-feed-reader",
    "storage-hygiene-audit",
  ]);

  const transpiler = new Bun.Transpiler({ loader: "js" });
  for (const template of templates) {
    expect(isRpaTemplateId(template.id)).toBe(true);
    expect(template.language).toBe("javascript");
    expect(template.inputSchema.length).toBeGreaterThan(0);
    expect(template.stepsSummary?.length ?? 0).toBeGreaterThanOrEqual(3);
    expect(typeof template.estimatedSeconds).toBe("number");
    expect(template.estimatedSeconds!).toBeGreaterThan(0);
    expect(template.source).toContain("export default async");
    // Must never contain CAPTCHA solving or bypass attempts.
    expect(template.source).not.toMatch(/solveCaptcha|bypassCaptcha|2captcha|anticaptcha|capsolver/i);
    // Must parse cleanly as ESM JavaScript without syntax errors.
    expect(() => transpiler.transformSync(template.source)).not.toThrow();
    // Default inputs must always validate cleanly against the template schema.
    const validated = validateTemplateInputs(template, template.defaultInputs);
    expect(validated.ok).toBe(true);
  }
  expect(isRpaTemplateId("non-existent")).toBe(false);
  expect(getRpaTemplate("non-existent")).toBeNull();
});

test("page-health-snapshot is strictly passive and never attempts challenge bypass", () => {
  const template = getRpaTemplate("page-health-snapshot")!;
  expect(template.safetyNote).toContain("Passive");
  expect(template.source).not.toContain(".click(");
  expect(template.source).not.toContain("mouse.click");
  expect(template.source).toContain("signals");
});

test("form-fill-skeleton defaults to dryRun=true, requests credentials safely, and never logs passwords", () => {
  const template = getRpaTemplate("form-fill-skeleton")!;
  expect(template.useCredentialsDefault).toBe(true);
  expect(template.defaultInputs.dryRun).toBe(true);
  const dryRunField = template.inputSchema.find((f) => f.key === "dryRun");
  expect(dryRunField?.defaultValue).toBe(true);
  expect(template.source).toContain("inputs?.dryRun !== false");
  expect(template.source).toContain("form-dry-run-preview");
  expect(template.source).not.toMatch(/log\([^)]*(\$\{\s*password|\bcredentials\??\.password|,\s*password\b)/);
});

test("validateTemplateInputs rejects unsafe URL schemes, inverted ranges, and missing required values", () => {
  const warmup = getRpaTemplate("cookie-warmup")!;
  expect(validateTemplateInputs(warmup, { urls: ["file:///C:/Windows/win.ini"] })).toMatchObject({ ok: false });
  expect(validateTemplateInputs(warmup, { urls: ["javascript:alert(1)"] })).toMatchObject({ ok: false });
  expect(validateTemplateInputs(warmup, { urls: [] })).toMatchObject({ ok: false });
  expect(validateTemplateInputs(warmup, { urls: ["https://example.com"], dwellMinSec: 10, dwellMaxSec: 3 })).toMatchObject({ ok: false });

  const normalized = validateTemplateInputs(warmup, {
    urls: "https://example.com\nhttps://example.org\n",
    dwellMinSec: "2",
    dwellMaxSec: "5",
    scrollSteps: 3,
    shuffle: false,
  });
  expect(normalized).toEqual({
    ok: true,
    inputs: {
      urls: ["https://example.com", "https://example.org"],
      dwellMinSec: 2,
      dwellMaxSec: 5,
      scrollSteps: 3,
      shuffle: false,
    },
  });

  const statusCheck = getRpaTemplate("batch-status-check")!;
  expect(validateTemplateInputs(statusCheck, { targetUrl: "ftp://invalid.test" })).toMatchObject({ ok: false });
  expect(validateTemplateInputs(statusCheck, { targetUrl: "https://example.com", timeoutMs: 500 })).toMatchObject({ ok: false });

  const selfAudit = getRpaTemplate("fingerprint-self-audit")!;
  expect(validateTemplateInputs(selfAudit, { checkUrl: "" })).toMatchObject({ ok: true });
  expect(validateTemplateInputs(selfAudit, { checkUrl: "https://example.com" })).toMatchObject({ ok: true });
  expect(validateTemplateInputs(selfAudit, { checkUrl: "file:///etc/passwd" })).toMatchObject({ ok: false });
  expect(validateTemplateInputs(selfAudit, { checkUrl: "javascript:alert(1)" })).toMatchObject({ ok: false });

  const feedReader = getRpaTemplate("natural-feed-reader")!;
  expect(validateTemplateInputs(feedReader, { urls: ["https://example.com"], readMinSec: 12, readMaxSec: 5 })).toMatchObject({ ok: false });
  expect(validateTemplateInputs(feedReader, { urls: ["https://example.com"], maxOpenTabs: 9 })).toMatchObject({ ok: false });
  expect(validateTemplateInputs(feedReader, {
    urls: "https://example.com\nhttps://example.org",
    readMinSec: 3,
    readMaxSec: 8,
    scrollSegments: 4,
    multiTab: true,
    maxOpenTabs: 2,
  })).toMatchObject({ ok: true });

  const hygiene = getRpaTemplate("storage-hygiene-audit")!;
  expect(validateTemplateInputs(hygiene, { inspectOriginUrl: "" })).toMatchObject({ ok: true });
  expect(validateTemplateInputs(hygiene, { inspectOriginUrl: "ftp://bad.local" })).toMatchObject({ ok: false });
  expect(validateTemplateInputs(hygiene, { warnExpiringSoonHours: 0 })).toMatchObject({ ok: false });
});

test("fingerprint-self-audit defaults to zero outbound requests (about:blank) and classifies WebGL renderer passively", () => {
  const template = getRpaTemplate("fingerprint-self-audit")!;
  expect(template.category).toBe("inspection");
  expect(template.defaultInputs.checkUrl).toBe("");
  expect(template.source).toContain('rawCheckUrl || "about:blank"');
  expect(template.source).toContain("isSoftwareRenderer");
  expect(template.source).toContain("webglRendererType");
  expect(template.source).not.toContain(".click(");
  expect(template.source).not.toContain("mouse.click");
});

test("natural-feed-reader supports multi-tab rotation, back-scrolls, and closes extra tabs cleanly", () => {
  const template = getRpaTemplate("natural-feed-reader")!;
  expect(template.category).toBe("warmup");
  expect(template.source).toContain("context.newPage()");
  expect(template.source).toContain("tab.close()");
  expect(template.source).toContain("cookieDelta");
  expect(template.source).not.toContain(".click(");
});

test("storage-hygiene-audit inspects only cookie metadata and never reads or logs cookie values", async () => {
  const template = getRpaTemplate("storage-hygiene-audit")!;
  expect(template.category).toBe("health");
  expect(template.safetyNote).toContain("Metadata-only");
  expect(template.source).not.toContain(".value");
  expect(template.source).not.toContain('["value"]');
  expect(template.source).not.toContain("['value']");
  expect(template.source).not.toContain(".click(");

  // Execute the compiled ESM function against a mock context with secret cookie values to verify zero leakage.
  const moduleUrl = `data:text/javascript;base64,${Buffer.from(template.source, "utf8").toString("base64")}`;
  const mod = await import(moduleUrl);
  const logs: string[] = [];
  const nowSec = Math.floor(Date.now() / 1000);
  await mod.default({
    page: { goto: async () => {}, evaluate: async () => ({}) },
    context: {
      cookies: async () => [
        { name: "sid", value: "SUPER_SECRET_TOKEN_12345", domain: ".example.com", expires: -1, httpOnly: true, secure: true },
        { name: "exp24", value: "ANOTHER_SECRET_99999", domain: ".example.com", expires: nowSec + 3600, httpOnly: true, secure: true },
        { name: "exp7d", value: "WEEK_SECRET_77777", domain: "shop.example.org", expires: nowSec + 3 * 24 * 3600, httpOnly: false, secure: true },
      ],
    },
    profile: { id: "prof_audit", name: "Audit" },
    inputs: template.defaultInputs,
    log: (line: string) => logs.push(line),
    step: async (_title: string, fn: () => Promise<unknown>) => await fn(),
  });

  expect(logs).toHaveLength(1);
  const rawOutput = logs[0]!;
  expect(rawOutput).not.toContain("SUPER_SECRET_TOKEN_12345");
  expect(rawOutput).not.toContain("ANOTHER_SECRET_99999");
  expect(rawOutput).not.toContain("WEEK_SECRET_77777");
  const parsed = JSON.parse(rawOutput);
  expect(parsed).toMatchObject({
    template: "storage-hygiene-audit",
    totalCookies: 3,
    uniqueDomains: 2,
    sessionCookies: 1,
    persistentCookies: 2,
    expiringWithin24h: 1,
    expiringWithin7d: 2,
    healthy: false,
  });
});

test("cloneTemplateToScriptInput saves cleanly into local ScriptLibrary", async () => {
  const root = mkdtempSync(join(tmpdir(), "maobu-rpa-templates-"));
  try {
    const library = new ScriptLibrary(root);
    const template = getRpaTemplate("batch-status-check")!;
    const saved = await library.save(cloneTemplateToScriptInput(template, "My Status Inspector"));
    expect(saved.name).toBe("My Status Inspector");
    expect(saved.language).toBe("javascript");
    expect(saved.source).toBe(template.source);
    expect(saved.revision).toBe(1);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
