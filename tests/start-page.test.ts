import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { runInNewContext } from "node:vm";
import { defaultAppSettings, parseAppSettings, resolveOpenStartPageOnLaunch } from "../src/app-settings.ts";
import { renderStartPageHtml, START_PAGE_FILENAME, writeProfileStartPage } from "../src/launcher/start-page.ts";
import type { Profile } from "../src/types.ts";

function makeProfile(overrides: Partial<Profile> = {}): Profile {
  return {
    id: "prof-test-1",
    accId: "acc-1",
    name: "Shop <script>alert(1)</script> Alpha",
    group: "US & EU",
    username: "",
    password: "",
    twofa: "",
    proxy: {
      type: "http",
      host: "198.51.100.42",
      port: "8080",
      user: "sensitive-proxy-user",
      pass: "super-secret-proxy-pass",
    },
    ua: "",
    platformOs: "windows",
    screenWidth: 1920,
    screenHeight: 1080,
    timezone: "America/New_York",
    locale: "en-US",
    fingerprintSeed: 123456789,
    cookies: [],
    seeded: false,
    extensions: [],
    ...overrides,
  };
}

describe("local start page generator", () => {
  test("escapes HTML fields, strips proxy credentials, and stays zero-traffic", () => {
    const html = renderStartPageHtml({
      profile: makeProfile(),
      serial: 7,
      exitIp: "203.0.113.99",
      engineLabel: "Chromium 155",
      kernelVersion: "155.0.8059.85",
    });

    expect(html).toContain("#7 · Shop &lt;script&gt;alert(1)&lt;/script&gt; Alpha");
    expect(html).toContain("US &amp; EU");
    expect(html).toContain("http://198.51.100.42:8080");
    expect(html).toContain("203.0.113.99");
    expect(html).toContain("America/New_York");
    expect(html).toContain("en-US");
    expect(html).not.toContain("<script>alert(1)</script>");
    expect(html).not.toContain("sensitive-proxy-user");
    expect(html).not.toContain("super-secret-proxy-pass");
    expect(html).not.toMatch(/<script\s+src=/i);
    expect(html).not.toMatch(/\bfetch\s*\(/);
    expect(html).toContain('<html lang="zh-CN" data-theme="light">');
    expect(html).toContain('data-theme-choice="light"');
    expect(html).toContain('data-theme-choice="dark"');
    expect(html).not.toContain("prefers-color-scheme: dark");
    for (const url of [
      "https://www.browserscan.net/zh",
      "https://ping0.cc/",
      "https://ipcheck.ing/",
      "https://www.yalala.com/",
      "https://whoer.net/zh",
    ]) {
      expect(html).toContain(url);
    }
  });

  test("writeProfileStartPage writes maobu-start.html atomically and returns a file:// URL", async () => {
    const dir = mkdtempSync(join(tmpdir(), "maobu-start-page-"));
    try {
      const url = await writeProfileStartPage(dir, {
        profile: makeProfile({ customNo: "88", proxy: null }),
        serial: 1,
        engineLabel: "Firefox",
      });
      expect(url.startsWith("file://")).toBe(true);
      const writtenPath = fileURLToPath(url);
      expect(writtenPath).toBe(join(dir, START_PAGE_FILENAME));
      const content = readFileSync(writtenPath, "utf8");
      expect(content).toContain("#88 · Shop");
      expect(content).toContain("直连 (未配置代理)");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("includes all 8 detection sites with safe rel attributes, 12 vector cards, DNA bar, and valid zero-traffic script", () => {
    const html = renderStartPageHtml({
      profile: makeProfile(),
      serial: 12,
      exitIp: "203.0.113.55",
      engineLabel: "Chromium 155",
      kernelVersion: "155.0.8059.85",
    });

    // Zero-traffic & theme redlines
    expect(html).not.toMatch(/<script\s+src=/i);
    expect(html).not.toMatch(/\bfetch\s*\(/);
    expect(html).not.toContain("XMLHttpRequest");
    expect(html).not.toContain("prefers-color-scheme: dark");
    expect(html).not.toMatch(/stun:/i);

    // 8 external sites, all with rel="noopener noreferrer"
    const expectedSites = [
      "https://www.browserscan.net/zh",
      "https://ping0.cc/",
      "https://ipcheck.ing/",
      "https://www.yalala.com/",
      "https://whoer.net/zh",
      "https://abrahamjuliot.github.io/creepjs/",
      "https://pixelscan.net/",
      "https://fv.pro/",
    ];
    for (const url of expectedSites) {
      expect(html).toContain(url);
    }
    const anchorMatches = [...html.matchAll(/<a\b[^>]*>/g)];
    expect(anchorMatches).toHaveLength(8);
    for (const match of anchorMatches) {
      expect(match[0]).toContain('rel="noopener noreferrer"');
      expect(match[0]).toContain('target="_blank"');
    }

    // 12 vector cards, DNA spectrum, shield & action controls
    for (const key of [
      "canvas", "webgl", "audio", "rects", "webdriver", "uach",
      "tz", "lang", "screen", "hardware", "media", "webrtc",
    ]) {
      expect(html).toContain(`id="vec-${key}"`);
    }
    expect(html).toContain('id="dnaBar"');
    expect(html).toContain('id="dnaCompositeId"');
    expect(html).toContain('id="shieldRing"');
    expect(html).toContain('id="btnRescan"');
    expect(html).toContain('id="btnCopyJson"');
    expect(html).toContain('id="btnCopyUa"');

    // Inline script must parse with zero syntax errors
    const scriptMatch = html.match(/<script>([\s\S]*?)<\/script>/);
    expect(scriptMatch).not.toBeNull();
    expect(() => new Function(scriptMatch![1]!)).not.toThrow();
  });

  test("inline cockpit script computes 12 vectors with pure-JS SHA-256 fallback on file:// and flags SwiftShader/WebDriver/UA-CH anomalies", async () => {
    function runCockpit(options: {
      profileOverrides?: Partial<Profile>;
      webglRenderer: string;
      webdriver: boolean;
      extraWindowProps?: Record<string, unknown>;
      uaDataPlatform: string;
      timezone: string;
    }) {
      const html = renderStartPageHtml({
        profile: makeProfile(options.profileOverrides),
        serial: 9,
        exitIp: "203.0.113.10",
        engineLabel: "Chromium 155",
      });
      const scriptBody = html.match(/<script>([\s\S]*?)<\/script>/)![1]!;

      const elements = new Map<string, any>();
      const getEl = (id: string) => {
        if (!elements.has(id)) {
          const attrs = new Map<string, string>();
          const classes = new Set<string>();
          elements.set(id, {
            id,
            textContent: "",
            className: "",
            style: {} as Record<string, string>,
            classList: {
              add: (c: string) => classes.add(c),
              remove: (c: string) => classes.delete(c),
            },
            setAttribute: (k: string, v: string) => attrs.set(k, v),
            getAttribute: (k: string) => attrs.get(k) ?? null,
            addEventListener: () => {},
          });
        }
        return elements.get(id);
      };

      const canvasDataUrl = "data:image/png;base64,maobu-startpage-canvas-fixture-0001";
      const audioSamples = new Float32Array([0.25, -0.5, 0.75, 0.5]);
      class FakeOfflineAudioContext {
        destination = {};
        createOscillator() { return { type: "", frequency: { value: 0 }, connect() {}, start() {} }; }
        createDynamicsCompressor() { return { threshold: { value: 0 }, knee: { value: 0 }, ratio: { value: 0 }, attack: { value: 0 }, release: { value: 0 }, connect() {} }; }
        async startRendering() {
          return { getChannelData: () => audioSamples };
        }
      }

      const glContext = {
        VENDOR: 1,
        RENDERER: 2,
        VERSION: 3,
        MAX_TEXTURE_SIZE: 4,
        getExtension: (name: string) =>
          name === "WEBGL_debug_renderer_info"
            ? { UNMASKED_VENDOR_WEBGL: 10, UNMASKED_RENDERER_WEBGL: 11 }
            : null,
        getParameter: (param: number) => {
          if (param === 10 || param === 1) return "Google Inc. (NVIDIA)";
          if (param === 11 || param === 2) return options.webglRenderer;
          if (param === 3) return "WebGL 2.0";
          if (param === 4) return 16384;
          return "";
        },
      };

      const ctx2d = {
        createLinearGradient: () => ({ addColorStop() {} }),
        fillStyle: "",
        fillRect() {},
        beginPath() {},
        arc() {},
        strokeStyle: "",
        lineWidth: 1,
        stroke() {},
        textBaseline: "",
        font: "",
        fillText() {},
      };

      const fakeWindow: Record<string, unknown> = {
        devicePixelRatio: 1,
        innerWidth: 1920,
        innerHeight: 1040,
        OfflineAudioContext: FakeOfflineAudioContext,
        RTCPeerConnection: function () {},
        speechSynthesis: { getVoices: () => [{ name: "US English", lang: "en-US" }] },
        ...(options.extraWindowProps ?? {}),
      };

      const fakeDocument = {
        documentElement: {
          dataset: { theme: "light" },
          hasAttribute: () => false,
        },
        body: {
          appendChild: (node: any) => { node.parentNode = fakeDocument.body; },
          removeChild: () => {},
        },
        getElementById: (id: string) => getEl(id),
        querySelectorAll: () => [],
        createElement: (tag: string) => {
          if (tag === "canvas") {
            return {
              width: 0,
              height: 0,
              getContext: (kind: string) => (kind === "2d" ? ctx2d : kind === "webgl2" ? glContext : null),
              toDataURL: () => canvasDataUrl,
            };
          }
          return {
            textContent: "",
            style: { cssText: "" },
            getBoundingClientRect: () => ({ x: 10, y: 12, width: 184.5, height: 19.25, top: 12, left: 10 }),
          };
        },
      };

      const fakeNavigator = {
        userAgent: "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/155.0.0.0 Safari/537.36",
        platform: "Win32",
        language: "en-US",
        languages: ["en-US", "en"],
        hardwareConcurrency: 8,
        deviceMemory: 8,
        webdriver: options.webdriver,
        userAgentData: {
          platform: options.uaDataPlatform,
          brands: [{ brand: "Google Chrome", version: "155" }],
          getHighEntropyValues: async () => ({
            platform: options.uaDataPlatform,
            platformVersion: "15.0.0",
            architecture: "x86",
            uaFullVersion: "155.0.8059.85",
            fullVersionList: [{ brand: "Google Chrome", version: "155.0.8059.85" }],
          }),
        },
        mediaDevices: {
          enumerateDevices: async () => [
            { kind: "audioinput", label: "" },
            { kind: "videoinput", label: "" },
            { kind: "audiooutput", label: "" },
          ],
        },
        clipboard: { writeText: async () => {} },
      };

      const sandbox: Record<string, unknown> = {
        window: fakeWindow,
        document: fakeDocument,
        navigator: fakeNavigator,
        screen: { width: 1920, height: 1080, availWidth: 1920, availHeight: 1040, colorDepth: 24 },
        // Deliberately omit crypto.subtle to test file:// non-secure context pure-JS SHA-256 fallback!
        crypto: {},
        Intl: {
          DateTimeFormat: () => ({ resolvedOptions: () => ({ timeZone: options.timezone }) }),
        },
        Date,
        Promise,
        Math,
        Number,
        String,
        Array,
        Object,
        JSON,
        Error,
        DataView,
        Uint16Array,
        Float32Array,
        setTimeout,
        clearTimeout,
        localStorage: { getItem: () => null, setItem: () => {} },
      };

      runInNewContext(scriptBody, sandbox);
      return new Promise<{ report: any; elements: Map<string, any> }>((resolve, reject) => {
        const start = Date.now();
        const poll = () => {
          if (fakeWindow.__maobuStartPageReport) {
            resolve({ report: fakeWindow.__maobuStartPageReport, elements });
            return;
          }
          if (Date.now() - start > 1500) {
            reject(new Error("Timed out waiting for start-page scan report"));
            return;
          }
          setTimeout(poll, 10);
        };
        poll();
      });
    }

    return (async () => {
      // 1. Clean hardware profile on file:// (pure-JS SHA-256 fallback)
      const clean = await runCockpit({
        webglRenderer: "ANGLE (NVIDIA, NVIDIA GeForce RTX 4070 Direct3D11 vs_5_0 ps_5_0, D3D11)",
        webdriver: false,
        uaDataPlatform: "Windows",
        timezone: "America/New_York",
      });
      const expectedCanvasHash = createHash("sha256")
        .update("data:image/png;base64,maobu-startpage-canvas-fixture-0001")
        .digest("hex")
        .slice(0, 12)
        .toUpperCase();
      expect(clean.report.zeroNetworkTraffic).toBe(true);
      expect(clean.report.hashEngine).toContain("SHA-256");
      expect(clean.report.shield).toEqual({ total: 12, pass: 12, warn: 0, danger: 0, issues: 0 });
      expect(clean.report.vectors.canvas.hash).toBe(expectedCanvasHash);
      expect(clean.report.dnaId).toMatch(/^DNA-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{4}$/);
      expect(JSON.stringify(clean.report)).not.toContain("sensitive-proxy-user");
      expect(JSON.stringify(clean.report)).not.toContain("super-secret-proxy-pass");
      expect(clean.elements.get("shieldRatio").textContent).toBe("12/12");

      // 2. Anomalous profile with SwiftShader + WebDriver/cdc_* + UA-CH mismatch + timezone drift
      const risky = await runCockpit({
        webglRenderer: "ANGLE (Google, Vulkan 1.3.0 (SwiftShader Device (Subzero)))",
        webdriver: true,
        extraWindowProps: { cdc_adoQpoasnfa76pfcZLmcfl_Array: [], __playwright: {} },
        uaDataPlatform: "macOS",
        timezone: "Asia/Shanghai",
      });
      expect(risky.report.vectors.webgl.status).toBe("danger");
      expect(risky.report.vectors.webgl.isSoftware).toBe(true);
      expect(risky.report.vectors.webdriver.status).toBe("danger");
      expect(risky.report.vectors.webdriver.hits).toContain("navigator.webdriver=true");
      expect(risky.report.vectors.webdriver.hits).toContain("window.cdc_adoQpoasnfa76pfcZLmcfl_Array");
      expect(risky.report.vectors.webdriver.hits).toContain("window.__playwright");
      expect(risky.report.vectors.uaClientHints.status).toBe("danger");
      expect(risky.report.vectors.timezone.status).toBe("danger");
      expect(risky.report.shield.danger).toBe(4);
      expect(risky.report.shield.pass).toBe(8);
    })();
  });
});

describe("openStartPageOnLaunch settings", () => {
  test("defaults to true via resolver while keeping serialized default clean", () => {
    const def = defaultAppSettings();
    expect(def.network?.openStartPageOnLaunch).toBeUndefined();
    expect(resolveOpenStartPageOnLaunch(def.network)).toBe(true);

    const parsedFalse = parseAppSettings({
      ...def,
      network: { checkLocalProxyBeforeLaunch: false, openStartPageOnLaunch: false },
    });
    expect(parsedFalse.network?.openStartPageOnLaunch).toBe(false);
    expect(resolveOpenStartPageOnLaunch(parsedFalse.network)).toBe(false);

    const parsedTrue = parseAppSettings({
      ...def,
      network: { checkLocalProxyBeforeLaunch: false, openStartPageOnLaunch: true },
    });
    expect(parsedTrue.network?.openStartPageOnLaunch).toBe(true);
    expect(resolveOpenStartPageOnLaunch(parsedTrue.network)).toBe(true);

    expect(() =>
      parseAppSettings({
        ...def,
        network: { checkLocalProxyBeforeLaunch: false, openStartPageOnLaunch: "yes" },
      }),
    ).toThrow("Invalid network settings");
  });
});
