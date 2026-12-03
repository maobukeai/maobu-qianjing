#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const DEV_STUB_SIDECAR_MARKER = "MAOBU_DEV_STUB_SIDECAR";
const APPROVED_FIREFOX_VERSION = "156.0.1-beta.36";

function resolveTargetTriple(platform = process.platform, arch = process.arch) {
  if (platform === "win32") {
    return arch === "arm64" ? "aarch64-pc-windows-msvc" : "x86_64-pc-windows-msvc";
  }
  if (platform === "darwin") {
    return arch === "arm64" ? "aarch64-apple-darwin" : "x86_64-apple-darwin";
  }
  if (platform === "linux") {
    return arch === "arm64" ? "aarch64-unknown-linux-gnu" : "x86_64-unknown-linux-gnu";
  }
  throw new Error(`Unsupported host platform for Tauri dev stubs: ${platform}/${arch}`);
}

function writeIfMissing(filePath, content, { executable = false } = {}) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  try {
    const fd = fs.openSync(filePath, "wx");
    try {
      fs.writeFileSync(fd, content, "utf8");
    } finally {
      fs.closeSync(fd);
    }
    if (executable && process.platform !== "win32") {
      fs.chmodSync(filePath, 0o755);
    }
    return true;
  } catch (error) {
    if (error && typeof error === "object" && error.code === "EEXIST") {
      return false;
    }
    throw error;
  }
}

function buildBrowserMetadataStub(platform = process.platform) {
  if (platform === "win32") {
    return `${JSON.stringify({ firefox: null })}\n`;
  }
  const stubHash = "deadbeef".repeat(8);
  return `${JSON.stringify(
    {
      firefox: {
        executable: "aliasmode",
        sha256: stubHash,
        archiveSha256: stubHash,
        version: APPROVED_FIREFOX_VERSION,
      },
    },
    null,
    2,
  )}\n`;
}

export function ensureTauriDevStubs(repoRoot) {
  const packageJsonPath = path.join(repoRoot, "package.json");
  const pkg = JSON.parse(fs.readFileSync(packageJsonPath, "utf8"));
  const version = typeof pkg.version === "string" && pkg.version.trim() ? pkg.version.trim() : "0.0.0";

  const tauriDir = path.join(repoRoot, "src-tauri");
  const triple = resolveTargetTriple();
  const exeSuffix = process.platform === "win32" ? ".exe" : "";

  writeIfMissing(path.join(tauriDir, "generated", "VERSION.txt"), `${version}\n`);
  writeIfMissing(path.join(tauriDir, "generated", "browser.json"), buildBrowserMetadataStub());
  writeIfMissing(
    path.join(tauriDir, "binaries", `aliasmode-sidecar-${triple}${exeSuffix}`),
    DEV_STUB_SIDECAR_MARKER,
    { executable: true },
  );

  fs.mkdirSync(path.join(tauriDir, "resources", "firefox"), { recursive: true });
  fs.mkdirSync(path.join(tauriDir, "resources", "playwright"), { recursive: true });
}

const currentFile = fileURLToPath(import.meta.url);
if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(currentFile)) {
  const repoRoot = path.resolve(path.dirname(currentFile), "..");
  ensureTauriDevStubs(repoRoot);
}
