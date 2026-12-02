/**
 * Per-profile browser extensions. An uploaded .zip/.crx is extracted under the
 * extensions data root; at launch the assigned extensions are passed to
 * CloakBrowser via --load-extension (unpacked). The SQLite `extensions` table
 * (see store.ts) is the registry; the files live on disk here.
 */

import { randomBytes } from "node:crypto";
import { join, relative, resolve } from "node:path";
import { existsSync, mkdirSync, readdirSync, renameSync, statSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { extractZipTo, parseArchive } from "./unzip.ts";

export const DEFAULT_EXTENSIONS_ROOT = "extensions";
const MAX_EXTENSION_DOWNLOAD_BYTES = 100 * 1024 * 1024;
const EXTENSION_DOWNLOAD_TIMEOUT_MS = 30_000;

const EXTENSION_ID = /^[a-p]{32}$/;
const WEB_STORE_DOWNLOAD_URL = "https://clients2.google.com/service/update2/crx";
const WEB_STORE_PRODUCT_VERSION = "9999.0.0.0";

export type ExtensionFetch = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

/** Extract an extension ID from a bare ID or an official Chrome Web Store detail URL. */
export function parseWebStoreExtensionId(source: string): string {
  const value = source.trim();
  if (EXTENSION_ID.test(value)) return value;
  try {
    const url = new URL(value);
    if (url.protocol !== "https:") throw new Error();
    const parts = url.pathname.split("/").filter(Boolean);
    const current = url.hostname === "chromewebstore.google.com"
      && parts[0] === "detail"
      && (parts.length === 2 || parts.length === 3);
    const legacy = url.hostname === "chrome.google.com"
      && parts[0] === "webstore"
      && parts[1] === "detail"
      && (parts.length === 3 || parts.length === 4);
    const id = parts.at(-1) ?? "";
    if ((current || legacy) && EXTENSION_ID.test(id)) return id;
  } catch {}
  throw new Error("enter a Chrome Web Store extension URL or 32-character ID");
}

function webStoreDownloadUrl(id: string): string {
  const url = new URL(WEB_STORE_DOWNLOAD_URL);
  url.searchParams.set("response", "redirect");
  url.searchParams.set("prodversion", WEB_STORE_PRODUCT_VERSION);
  url.searchParams.set("acceptformat", "crx2,crx3");
  url.searchParams.set("x", `id=${id}&uc`);
  return url.toString();
}

/**
 * The directory to hand to --load-extension: the one containing manifest.json.
 * Zips are sometimes flat (manifest at root) and sometimes wrap a single folder
 * (manifest one level down) — handle both. Returns null if no manifest is found.
 */
export function findManifestDir(root: string): string | null {
  if (existsSync(join(root, "manifest.json"))) return root;
  let only: string | null = null;
  for (const entry of readdirSync(root)) {
    const sub = join(root, entry);
    try {
      if (statSync(sub).isDirectory() && existsSync(join(sub, "manifest.json"))) {
        if (only) return null; // ambiguous: more than one candidate
        only = sub;
      }
    } catch {}
  }
  return only;
}

/** Read the extension's display name from its manifest, falling back to `fallback`. */
export function readManifestName(dir: string, fallback: string): string {
  try {
    const manifest = JSON.parse(readFileSync(join(dir, "manifest.json"), "utf8"));
    const name = typeof manifest.name === "string" ? manifest.name.trim() : "";
    if (name && !name.startsWith("__MSG_")) return name;
    const messageKey = /^__MSG_(.+)__$/.exec(name)?.[1];
    const locale = typeof manifest.default_locale === "string" ? manifest.default_locale.trim() : "";
    if (messageKey && /^[a-zA-Z0-9_-]+$/.test(locale)) {
      const messages = JSON.parse(readFileSync(join(dir, "_locales", locale, "messages.json"), "utf8"));
      const localized = typeof messages?.[messageKey]?.message === "string"
        ? messages[messageKey].message.trim()
        : "";
      if (localized) return localized;
    }
  } catch {}
  return fallback;
}

export interface InstalledExtension {
  /** Directory passed to --load-extension (contains manifest.json). */
  loadDir: string;
  name: string;
  extensionId?: string;
}

/**
 * Install an uploaded extension archive into `<root>/<id>/` and return where to
 * load it from plus its manifest name. Throws if the archive has no manifest.
 */
export async function installExtension(
  bytes: Uint8Array,
  id: string,
  fallbackName: string,
  root = DEFAULT_EXTENSIONS_ROOT,
): Promise<InstalledExtension> {
  if (!id || id.includes("/") || id.includes("\\") || id.includes("..")) {
    throw new Error("invalid extension id");
  }
  const baseRoot = resolve(root);
  const dest = resolve(baseRoot, id); // absolute, so --load-extension works from any cwd
  const archive = parseArchive(bytes);
  mkdirSync(baseRoot, { recursive: true });
  const suffix = randomBytes(6).toString("hex");
  const staging = resolve(baseRoot, `.staging-${id}-${suffix}`);
  const backup = resolve(baseRoot, `.backup-${id}-${suffix}`);
  try {
    await extractZipTo(archive.zip, staging);
    const stagedLoadDir = findManifestDir(staging);
    if (!stagedLoadDir) throw new Error("no manifest.json found in the uploaded extension");
    if (archive.manifestKey) {
      const manifestPath = join(stagedLoadDir, "manifest.json");
      const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
      manifest.key = archive.manifestKey;
      writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + "\n", "utf8");
    }
    const name = readManifestName(stagedLoadDir, fallbackName);
    const relLoadDir = relative(staging, stagedLoadDir);
    const loadDir = relLoadDir ? join(dest, relLoadDir) : dest;
    let movedExisting = false;
    if (existsSync(dest)) {
      renameSync(dest, backup);
      movedExisting = true;
    }
    try {
      renameSync(staging, dest);
    } catch (swapError) {
      if (movedExisting && !existsSync(dest) && existsSync(backup)) {
        try { renameSync(backup, dest); } catch {}
      }
      throw swapError;
    }
    if (movedExisting) {
      rmSync(backup, { recursive: true, force: true });
    }
    return {
      loadDir,
      name,
      ...(archive.extensionId ? { extensionId: archive.extensionId } : {}),
    };
  } finally {
    rmSync(staging, { recursive: true, force: true });
  }
}

/** Download and install a public Chrome Web Store extension as unpacked files. */
export async function installWebStoreExtension(
  source: string,
  root = DEFAULT_EXTENSIONS_ROOT,
  fetcher: ExtensionFetch = fetch,
): Promise<InstalledExtension & { id: string }> {
  const id = parseWebStoreExtensionId(source);
  const response = await fetcher(webStoreDownloadUrl(id), {
    redirect: "follow",
    signal: AbortSignal.timeout(EXTENSION_DOWNLOAD_TIMEOUT_MS),
  });
  if (!response.ok) throw new Error(`Chrome Web Store download failed (${response.status})`);
  const declaredLength = Number(response.headers.get("content-length") ?? "");
  if (Number.isFinite(declaredLength) && declaredLength > MAX_EXTENSION_DOWNLOAD_BYTES) {
    throw new Error("Chrome Web Store extension download exceeds 100 MiB size limit");
  }
  const bytes = new Uint8Array(await response.arrayBuffer());
  if (bytes.byteLength > MAX_EXTENSION_DOWNLOAD_BYTES) {
    throw new Error("Chrome Web Store extension download exceeds 100 MiB size limit");
  }
  const archive = parseArchive(bytes);
  if (!archive.extensionId) throw new Error("Chrome Web Store returned an unsigned extension archive");
  if (archive.extensionId !== id) throw new Error("downloaded extension identity does not match the requested Chrome Web Store ID");
  const installed = await installExtension(bytes, id, id, root);
  return { id, ...installed };
}

/** Remove an installed extension's files. `id` must be the install id (a path segment). */
export function removeExtensionFiles(id: string, root = DEFAULT_EXTENSIONS_ROOT): void {
  if (!id || id.includes("/") || id.includes("\\") || id.includes("..")) return; // never escape root
  rmSync(resolve(root, id), { recursive: true, force: true });
}
