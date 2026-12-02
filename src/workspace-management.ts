import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { createReadStream, unlinkSync } from "node:fs";
import { lstat, open, readFile, readdir } from "node:fs/promises";
import { join, resolve } from "node:path";
import type { Launcher } from "./launcher.ts";
import type { ProfileStore } from "./store.ts";
import type { StatePaths } from "./paths.ts";
import type { ScriptSupervisor } from "./scripts.ts";
import { validAgentAuthorization } from "./agent-control.ts";
import { WorkspaceCatalog, plainDirectory, workspaceEntryExists, writeWorkspaceJson } from "./workspaces.ts";
import { renameWithWindowsRetrySync } from "./windows-rename.ts";
import { validateBackupPassword, WorkspaceBackupService, WORKSPACE_DATA_ENTRIES } from "./workspace-backups.ts";
import { WorkspaceBusyError, WorkspaceMaintenance, workspaceRequestMutates } from "./workspace-maintenance.ts";
import { recoverWorkspaceUploads, stageWorkspaceUpload } from "./workspace-upload-staging.ts";
import { GROUP_DISCLOSURE_KEY, isGroupDisclosureValue } from "./profile-group-state.ts";
import { FAVORITE_PROFILES_KEY, SAVED_PROFILE_VIEWS_KEY, parseFavoriteProfiles, parseSavedProfileViews } from "./profile-view-state.ts";
import { ROSTER_DENSITY_KEY, isRosterDensity } from "./roster-density-state.ts";

const PREFIX = "/ui/api/workspace";
export const ONBOARDING_STATE_KEY = "aliasmode.onboarding.state";
export type OnboardingStateValue = "open" | "collapsed" | "dismissed";
export function isOnboardingStateValue(value: unknown): value is OnboardingStateValue {
  return value === "open" || value === "collapsed" || value === "dismissed";
}
const MAX_JSON_BYTES = 16 * 1024;
const MAX_CUSTOM_ICON_BYTES = 2 * 1024 * 1024;
const MAX_UPLOAD_BYTES = 20 * 1024 ** 3;
const CUSTOM_ICON_MIME_BY_EXT: Record<string, string> = {
  png: "image/png",
  jpg: "image/jpeg",
  webp: "image/webp",
  gif: "image/gif",
};

function detectImageFormat(bytes: Uint8Array): { ext: "png" | "jpg" | "webp" | "gif"; contentType: string } | null {
  if (bytes.length >= 8
    && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47
    && bytes[4] === 0x0d && bytes[5] === 0x0a && bytes[6] === 0x1a && bytes[7] === 0x0a) {
    return { ext: "png", contentType: "image/png" };
  }
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return { ext: "jpg", contentType: "image/jpeg" };
  }
  if (bytes.length >= 6
    && bytes[0] === 0x47 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x38
    && (bytes[4] === 0x37 || bytes[4] === 0x39) && bytes[5] === 0x61) {
    return { ext: "gif", contentType: "image/gif" };
  }
  if (bytes.length >= 12
    && bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x46
    && bytes[8] === 0x57 && bytes[9] === 0x45 && bytes[10] === 0x42 && bytes[11] === 0x50) {
    return { ext: "webp", contentType: "image/webp" };
  }
  return null;
}
const NO_STORE = { "Cache-Control": "no-store", "Referrer-Policy": "no-referrer" };
const json = (value: unknown, status = 200) => Response.json(value, { status, headers: NO_STORE });
const detail = (error: unknown) => error instanceof Error ? error.message : String(error);

export interface WorkspaceManagementOptions {
  home: string;
  paths: StatePaths;
  store: ProfileStore;
  launcher: Launcher;
  agentNonce?: string;
  /** Optional session gate for `GET /ui/api/workspace/capability` (e.g. desktop/standalone browser session). */
  authorizeSession?: (request: Request) => boolean;
}

/** Management has one authoritative context for both HTTP servers and agent sockets. */
export class WorkspaceManagement {
  readonly catalog: WorkspaceCatalog;
  readonly maintenance = new WorkspaceMaintenance();
  readonly backups: WorkspaceBackupService;
  private readonly token = randomBytes(32).toString("hex");
  private scripts?: ScriptSupervisor;
  private readonly uploadRecovery: Promise<void>;
  private upload: Promise<Response> | null = null;
  private cleanups = new Set<Promise<unknown>>();
  private pendingMutations = new Set<Promise<void>>();
  private activationRelease: (() => void) | null = null;
  private overviewScan?: { expiresAt: number; promise: Promise<number> };
  private preferenceWrite: Promise<unknown> = Promise.resolve();

  constructor(readonly options: WorkspaceManagementOptions) {
    this.catalog = new WorkspaceCatalog(resolve(options.home), resolve(options.paths.root));
    this.backups = new WorkspaceBackupService({
      catalog: this.catalog,
      assertIdle: () => this.assertIdle(),
      exclusive: (work) => this.maintenance.exclusive(work),
    });
    this.uploadRecovery = recoverWorkspaceUploads(this.backups.directory).catch(() => {});
    options.launcher.setWorkspaceMaintenanceGuard?.(() => this.maintenance.assertWritable());
  }

  attachScripts(scripts?: ScriptSupervisor): void { this.scripts = scripts; }
  async settled(): Promise<void> {
    await this.uploadRecovery;
    await this.upload?.catch(() => {});
    await Promise.all(this.backups.jobs().filter((job) => job.status === "queued" || job.status === "running").map((job) => this.backups.wait(job.id)));
    await Promise.allSettled([...this.cleanups, ...this.pendingMutations]);
  }
  currentId(): string { return this.catalog.currentId(); }
  mutation<T>(work: () => Promise<T>): Promise<T> { return this.maintenance.mutation(work); }
  /** Keep streamed server work owned after its HTTP Response has been returned. */
  acquireMutationLease(): () => void {
    const release = this.maintenance.acquireMutationLease();
    let finish!: () => void;
    const pending = new Promise<void>((resolve) => { finish = resolve; });
    this.pendingMutations.add(pending);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      release();
      this.pendingMutations.delete(pending);
      finish();
    };
  }
  async cleanup<T>(work: () => Promise<T>): Promise<T> {
    const pending = this.maintenance.cleanup(work); this.cleanups.add(pending);
    try { return await pending; } finally { this.cleanups.delete(pending); }
  }

  /** The management routes acquire their own barrier; other writes share this lease. */
  async dispatch(request: Request, next: () => Promise<Response>): Promise<Response> {
    if (this.isManagementPath(new URL(request.url).pathname)) return next();
    if (!workspaceRequestMutates(request)) return next();
    try { return await this.mutation(next); }
    catch (error) {
      if (error instanceof WorkspaceBusyError) return json({ ok: false, code: "workspace_busy", error: error.message }, 423);
      throw error;
    }
  }

  isManagementPath(path: string): boolean { return path === PREFIX || path.startsWith(PREFIX + "/") || path === PREFIX + "s" || path.startsWith(PREFIX + "s/"); }
  private scriptRunning(): boolean { const run = this.scripts?.status(); return !!run && run.status !== "finished"; }
  private async assertIdle(): Promise<void> {
    if (this.scriptRunning()) throw new WorkspaceBusyError("Stop the running script before backing up or switching this workspace.");
    if (this.options.store.listLaunches().length || this.options.store.listAllProfileIds().some((id) => this.options.launcher.profileDeletionBlocked(id))) {
      throw new WorkspaceBusyError("Close running browsers and wait for pending browser operations before continuing.");
    }
  }

  private authorized(request: Request): boolean {
    if (this.options.agentNonce && validAgentAuthorization(request.headers.get("authorization"), this.options.agentNonce)) return true;
    const url = new URL(request.url);
    // A query capability is accepted only for the browser's native attachment download.
    const supplied = request.headers.get("X-Maobu-Workspace-Capability")
      ?? (request.method === "GET" && /\/backups\/bak_[a-f0-9]{32}\/download$/.test(url.pathname) ? url.searchParams.get("capability") : null);
    return typeof supplied === "string" && /^[a-f0-9]{64}$/.test(supplied) && timingSafeEqual(Buffer.from(supplied), Buffer.from(this.token));
  }

  private async body(request: Request): Promise<Record<string, unknown>> {
    if (!request.headers.get("content-type")?.toLowerCase().startsWith("application/json")) throw Object.assign(new Error("application/json is required"), { status: 415 });
    const length = Number(request.headers.get("content-length") || 0);
    if (length > MAX_JSON_BYTES) throw Object.assign(new Error("Workspace request is too large"), { status: 413 });
    const text = await request.text();
    if (Buffer.byteLength(text) > MAX_JSON_BYTES) throw Object.assign(new Error("Workspace request is too large"), { status: 413 });
    const body: unknown = JSON.parse(text || "{}");
    if (!body || typeof body !== "object" || Array.isArray(body)) throw new Error("Workspace request must be a JSON object");
    return body as Record<string, unknown>;
  }

  private jobView(job: any): Record<string, unknown> {
    return {
      ...job,
      kind: job.kind ?? (job.type === "create" ? "backup" : "restore"),
      completed: typeof job.completed === "number" ? job.completed : job.completedBytes ?? job.completedFiles ?? 0,
      total: typeof job.total === "number" ? job.total : job.totalBytes ?? job.totalFiles ?? 0,
      result: {
        ...(job.backupId ? { backupId: job.backupId } : {}),
        ...(job.restoredWorkspaceId ? { workspaceId: job.restoredWorkspaceId } : {}),
        ...(job.result ?? {}),
      },
    };
  }

  private async preferences(): Promise<Record<string, string>> {
    const path = join(this.options.paths.root, "workspace-settings.json");
    let entry;
    try { entry = await lstat(path); } catch (error: any) { if (error?.code === "ENOENT") return {}; throw error; }
    if (!entry.isFile() || entry.isSymbolicLink() || entry.size > 32 * 1024) throw new Error("Workspace display settings could not be read");
    const parsed = JSON.parse(await readFile(path, "utf8"));
    if (parsed?.version !== 1 || !parsed.values || typeof parsed.values !== "object" || Array.isArray(parsed.values)) throw new Error("Workspace display settings could not be read");
    const values: Record<string, string> = {};
    for (const [key, value] of Object.entries(parsed.values)) { this.validatePreference(key, value); values[key] = value as string; }
    return values;
  }

  private validatePreference(key: unknown, value: unknown): void {
    if (typeof value !== "string" || value.length > 4096) throw new Error("Invalid workspace display preference");
    if (key === "aliasmode.roster.pageSize" && ["20", "25", "50", "100", "200", "0"].includes(value)) return;
    if (key === "aliasmode.shell.sidebarCollapsed" && ["0", "1"].includes(value)) return;
    if (key === GROUP_DISCLOSURE_KEY && isGroupDisclosureValue(value)) return;
    if (key === FAVORITE_PROFILES_KEY && parseFavoriteProfiles(value) !== null) return;
    if (key === SAVED_PROFILE_VIEWS_KEY && parseSavedProfileViews(value) !== null) return;
    if (key === ROSTER_DENSITY_KEY && isRosterDensity(value)) return;
    if (key === ONBOARDING_STATE_KEY && isOnboardingStateValue(value)) return;
    if (key === "aliasmode.roster.hiddenColumns") {
      const parsed: unknown = JSON.parse(value);
      const known = ["no", "name", "group", "platform", "tags", "proxy", "status", "action"];
      if (Array.isArray(parsed) && parsed.length <= known.length && parsed.every((item) => known.includes(item)) && new Set(parsed).size === parsed.length) return;
    }
    throw new Error("Invalid workspace display preference");
  }

  private async savePreference(body: Record<string, unknown>): Promise<void> {
    this.validatePreference(body.key, body.value);
    await this.maintenance.mutation(() => {
      const pending = this.preferenceWrite.then(async () => {
        const values = await this.preferences();
        values[body.key as string] = body.value as string;
        this.currentId();
        writeWorkspaceJson(join(this.options.paths.root, "workspace-settings.json"), { version: 1, values });
      });
      this.preferenceWrite = pending.catch(() => {});
      return pending;
    });
  }

  private async workspaceBytes(): Promise<number> {
    if (this.overviewScan && Date.now() < this.overviewScan.expiresAt) return this.overviewScan.promise;
    const root = this.options.paths.root;
    const scan = async (path: string): Promise<number> => {
      let entry;
      try { entry = await lstat(path); } catch (error: any) { if (error?.code === "ENOENT") return 0; throw error; }
      if (entry.isSymbolicLink()) return 0;
      if (entry.isFile()) return entry.size;
      if (!entry.isDirectory()) return 0;
      let children: string[];
      try { children = await readdir(path); }
      catch (error: any) { if (error?.code === "ENOENT") return 0; throw error; }
      let bytes = 0;
      for (const child of children) bytes += await scan(join(path, child));
      return bytes;
    };
    const promise = (async () => {
      let bytes = 0;
      for (const name of [...WORKSPACE_DATA_ENTRIES, "profiles.sqlite-wal", "profiles.sqlite-shm", "inbox"])
        bytes += await scan(join(root, name));
      return bytes;
    })();
    // Share even a long-running scan. The cache lifetime starts after it finishes.
    const scanResult = { expiresAt: Infinity, promise };
    this.overviewScan = scanResult;
    try {
      const bytes = await promise;
      scanResult.expiresAt = Date.now() + 10_000;
      return bytes;
    } catch (error) { this.overviewScan = undefined; throw error; }
  }

  async overview(): Promise<Record<string, unknown>> {
    const run = this.scripts?.status();
    const records = this.backups.listBackups();
    return {
      ok: true, workspaceId: this.currentId(), root: this.options.paths.root,
      profileCount: this.options.store.count(), groupCount: this.options.store.listGroups().length,
      trashCount: this.options.store.countTrashed(), runningCount: this.options.store.listLaunches().length,
      bytes: await this.workspaceBytes(), freeBytes: await this.options.launcher.dataDriveFreeBytes(),
      lastBackupAt: records.reduce((latest, record) => Math.max(latest, Number(record.createdAt) || 0), 0) || null,
      backupBusy: this.backups.busy() || !!this.upload, uploading: !!this.upload, maintenance: this.maintenance.label(), scriptRunning: !!run && run.status !== "finished",
    };
  }

  private async activate(id: string, closeRunning: boolean): Promise<Response> {
    if (this.upload) throw new WorkspaceBusyError("Wait for the backup upload to finish before switching workspaces.");
    if (id === this.currentId()) return json({ ok: true, restartRequired: false, workspaceId: id });
    // Validate destination before closing anything in the current workspace.
    const destination = this.catalog.list().find((workspace) => workspace.id === id);
    if (!destination || destination.archived) return json({ ok: false, error: "Choose an available workspace" }, 404);
    const release = await this.maintenance.acquire("switch");
    try {
      if (closeRunning) {
        await this.scripts?.stop();
        const launches = this.options.store.listLaunches();
        const stopped = await Promise.allSettled(launches.map(async (launch) => {
          if (typeof (this.options.launcher as { captureLocalSession?: unknown }).captureLocalSession === "function") {
            await this.options.launcher.captureLocalSession(launch.profileId, { timeoutMs: 8_000 }).catch(() => false);
          }
          if (!await this.options.launcher.stop(launch.profileId)) throw new Error("A browser could not be closed safely");
          await this.options.launcher.cacheCleanupSettled(launch.profileId);
        }));
        if (stopped.some((result) => result.status === "rejected")) throw new WorkspaceBusyError("Some browsers could not be closed safely. The workspace has not changed.");
      }
      await this.assertIdle();
      this.catalog.setActive(id);
      this.activationRelease = release;
      return json({ ok: true, restartRequired: true, workspaceId: id });
    } catch (error) { release(); throw error; }
  }

  private async restore(request: Request): Promise<Response> {
    this.maintenance.assertWritable();
    if (this.upload || this.backups.busy()) throw new WorkspaceBusyError("A workspace backup or restore is already running.");
    const type = request.headers.get("content-type")?.toLowerCase() ?? "";
    if (type.startsWith("application/json")) {
      const body = await this.body(request);
      this.maintenance.assertWritable();
      if (this.upload || this.backups.busy()) throw new WorkspaceBusyError("A workspace backup or restore is already running.");
      if (typeof body.backupId !== "string") throw new Error("Choose a backup to restore");
      return json({ ok: true, job: this.jobView(this.backups.startRestore({ backupId: body.backupId, password: body.password, ...(typeof body.name === "string" ? { name: body.name } : {}) })) }, 202);
    }
    const pending = this.maintenance.mutation(() => this.receiveArchive(request, type));
    this.upload = pending;
    try { return await pending; } finally { this.upload = null; }
  }

  private async receiveArchive(request: Request, type: string): Promise<Response> {
    if (!type.startsWith("application/octet-stream")) {
      return json({ ok: false, error: "Upload a workspace backup file" }, 415);
    }
    const length = Number(request.headers.get("content-length") || 0);
    if (length > MAX_UPLOAD_BYTES) return json({ ok: false, error: "Backup files must be smaller than 20 GB" }, 413);
    const encodedPassword = request.headers.get("x-maobu-backup-password");
    let password: string | undefined;
    if (encodedPassword !== null) {
      // Streaming uploads keep the file as the body. Percent encoding allows Unicode in the bounded header.
      let decoded: string;
      try {
        if (encodedPassword.length > 3 * 1024) throw new Error();
        decoded = decodeURIComponent(encodedPassword);
      } catch { throw new Error("Backup password must contain at least 10 characters and at most 1024 UTF-8 bytes."); }
      password = validateBackupPassword(decoded);
    }
    this.currentId();
    await this.uploadRecovery;
    const staging = await stageWorkspaceUpload(this.backups.directory);
    let restoring = false;
    try {
      const stream = request.body;
      if (!stream) throw new Error("The backup file is empty");
      const reader = stream.getReader();
      let size = 0;
      try {
        const sink = await open(staging.path, "wx", 0o600);
        try {
          while (true) {
            const chunk = await reader.read();
            if (chunk.done) break;
            size += chunk.value.byteLength;
            if (size > MAX_UPLOAD_BYTES) throw new Error("Backup files must be smaller than 20 GB");
            let offset = 0;
            while (offset < chunk.value.byteLength) {
              const written = (await sink.write(chunk.value, offset)).bytesWritten;
              if (!written) throw new Error("Backup upload write could not make progress");
              offset += written;
            }
          }
        } finally { await sink.close(); }
      } finally { await reader.cancel().catch(() => {}); reader.releaseLock(); }
      if (!size) throw new Error("The backup file is empty");
      const job = this.backups.startRestore({ archivePath: staging.path, password });
      restoring = true;
      const cleanup = this.backups.wait(job.id).finally(staging.dispose).catch(() => {});
      this.cleanups.add(cleanup);
      void cleanup.then(() => this.cleanups.delete(cleanup));
      return json({ ok: true, job: this.jobView(job) }, 202);
    } finally {
      if (!restoring) await staging.dispose().catch(() => {});
    }
  }

  async handle(request: Request): Promise<Response | null> {
    const url = new URL(request.url);
    if (!this.isManagementPath(url.pathname)) return null;
    if (!["127.0.0.1", "localhost", "[::1]", "::1"].includes(url.hostname.toLowerCase()))
      return json({ ok: false, error: "Workspace management requires a loopback host" }, 403);
    const origin = request.headers.get("origin");
    if ((origin && origin !== url.origin) || request.headers.get("sec-fetch-site") === "cross-site")
      return json({ ok: false, error: "Cross-origin workspace requests are forbidden" }, 403);
    if (url.pathname === PREFIX + "/capability" && request.method === "GET") {
      const allowed = this.options.authorizeSession
        ? this.options.authorizeSession(request)
        : this.authorized(request);
      if (!allowed) return json({ ok: false, error: "Workspace authorization failed" }, 401);
      return json({ ok: true, token: this.token });
    }
    if (!this.authorized(request)) return json({ ok: false, error: "Workspace authorization failed" }, 401);
    try {
      if (url.pathname === PREFIX + "s" && request.method === "GET")
        return json({ ok: true, ...this.catalog.snapshot() });
      if (url.pathname === PREFIX + "s" && request.method === "POST") {
        const body = await this.body(request);
        return await this.maintenance.mutation(async () => json({ ok: true, workspace: this.catalog.create(body as any) }, 201));
      }
      if (url.pathname === PREFIX + "s/activation/cancel" && request.method === "POST") {
        await this.body(request);
        if (this.activationRelease) {
          try {
            this.catalog.setActive(this.currentId());
          } finally {
            const release = this.activationRelease;
            this.activationRelease = null;
            release?.();
          }
        }
        return json({ ok: true });
      }
      const workspace = /^\/ui\/api\/workspaces\/([^/]+)(?:\/(archive|activate))?$/.exec(url.pathname);
      if (workspace) {
        const id = workspace[1]!;
        const operation = workspace[2];
        if (!operation && request.method === "PATCH") {
          const body = await this.body(request);
          return await this.maintenance.mutation(async () => json({ ok: true, workspace: this.catalog.update(id, body as any) }));
        }
        if (operation === "archive" && request.method === "POST") {
          const body = await this.body(request);
          if (typeof body.archived !== "boolean") throw new Error("Choose whether to archive or restore the workspace");
          return await this.maintenance.mutation(async () => json({ ok: true, workspace: this.catalog.archive(id, body.archived as boolean) }));
        }
        if (operation === "activate" && request.method === "POST") {
          const body = await this.body(request);
          return await this.activate(id, body.closeRunning === true);
        }
      }
      if (url.pathname === PREFIX + "/overview" && request.method === "GET") return json(await this.overview());
      if (url.pathname === PREFIX + "/preferences" && request.method === "GET") return json({ ok: true, preferences: await this.preferences() });
      if (url.pathname === PREFIX + "/preferences" && request.method === "POST") { await this.savePreference(await this.body(request)); return json({ ok: true }); }
      if (url.pathname === PREFIX + "/backups" && request.method === "GET") return json({ ok: true, backups: this.backups.listBackups().map(({ path: _path, ...record }: any) => record), jobs: this.backups.jobs().map((job) => this.jobView(job)) });
      if (url.pathname === PREFIX + "/backups" && request.method === "POST") {
        const body = await this.body(request);
        this.maintenance.assertWritable();
        if (this.upload) throw new WorkspaceBusyError("Wait for the backup upload to finish before creating a backup.");
        const allowUnencrypted = body.allowUnencrypted === true;
        return json({ ok: true, job: this.jobView(this.backups.startCreate(body.password, { allowUnencrypted })) }, 202);
      }
      if (url.pathname === PREFIX + "/restore" && request.method === "POST") return await this.restore(request);
      const job = /^\/ui\/api\/workspace\/jobs\/(job_[a-f0-9]{32})$/.exec(url.pathname);
      if (job && request.method === "GET") {
        const current = this.backups.getJob(job[1]!);
        return current ? json({ ok: true, job: this.jobView(current) }) : json({ ok: false, error: "Workspace job was not found" }, 404);
      }
      const download = /^\/ui\/api\/workspace\/backups\/(bak_[a-f0-9]{32})\/download$/.exec(url.pathname);
      if (download && request.method === "GET") {
        const file = this.backups.getBackupFile(download[1]!);
        let hash = file.sha256;
        if (!hash) { const digest = createHash("sha256"); for await (const chunk of createReadStream(file.path)) digest.update(chunk); hash = digest.digest("hex"); }
        return new Response(Bun.file(file.path), { headers: { ...NO_STORE, "Content-Type": "application/octet-stream", "Content-Length": String(file.size), "Content-Disposition": `attachment; filename="${download[1]}.mqbackup"`, "X-Backup-SHA256": hash } });
      }
      if (url.pathname === PREFIX + "/icons" && request.method === "POST") {
        return await this.uploadCustomIcon(request);
      }
      const customIcon = /^\/ui\/api\/workspace\/icons\/([0-9a-f]{32}\.(png|jpg|webp|gif))$/.exec(url.pathname);
      if (customIcon && request.method === "GET") {
        return await this.readCustomIcon(customIcon[1]!, customIcon[2]!);
      }
      return json({ ok: false, error: "Unknown workspace operation" }, 404);
    } catch (error: any) {
      return json({ ok: false, ...(error instanceof WorkspaceBusyError ? { code: "workspace_busy" } : {}), error: detail(error) }, Number.isInteger(error?.status) ? error.status : 400);
    }
  }

  private async uploadCustomIcon(request: Request): Promise<Response> {
    const contentLength = Number(request.headers.get("content-length") || 0);
    if (contentLength > MAX_CUSTOM_ICON_BYTES) {
      throw Object.assign(new Error("Icon files must be 2 MB or smaller."), { status: 413 });
    }
    const stream = request.body;
    if (!stream) throw new Error("Only PNG, JPG, WebP, and GIF images are supported.");
    const reader = stream.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        total += value.byteLength;
        if (total > MAX_CUSTOM_ICON_BYTES) {
          throw Object.assign(new Error("Icon files must be 2 MB or smaller."), { status: 413 });
        }
        chunks.push(value);
      }
    } catch (error) {
      await reader.cancel().catch(() => {});
      throw error;
    } finally {
      try { reader.releaseLock(); } catch {}
    }
    const bytes = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) {
      bytes.set(chunk, offset);
      offset += chunk.byteLength;
    }
    const format = detectImageFormat(bytes);
    if (!format) throw new Error("Only PNG, JPG, WebP, and GIF images are supported.");

    const iconsDir = join(this.catalog.home, "workspace-icons");
    plainDirectory(iconsDir, true);
    const hash = createHash("sha256").update(bytes).digest("hex").slice(0, 32);
    const filename = `${hash}.${format.ext}`;
    const target = join(iconsDir, filename);
    if (workspaceEntryExists(target)) {
      const stat = await lstat(target);
      if (stat.isSymbolicLink() || !stat.isFile()) throw new Error("Linked workspace icon files are not supported");
    } else {
      const temporary = join(iconsDir, `.${filename}.${randomBytes(8).toString("hex")}.tmp`);
      const handle = await open(temporary, "wx", 0o600);
      let failed = false;
      try {
        let writtenOffset = 0;
        try {
          while (writtenOffset < bytes.byteLength) {
            const { bytesWritten } = await handle.write(bytes, writtenOffset);
            if (!bytesWritten) throw new Error("Could not save workspace icon");
            writtenOffset += bytesWritten;
          }
          await handle.sync();
        } finally {
          await handle.close();
        }
        renameWithWindowsRetrySync(temporary, target);
      } catch (error) {
        failed = true;
        throw error;
      } finally {
        try { if (workspaceEntryExists(temporary)) unlinkSync(temporary); }
        catch (error) { if (!failed) throw error; }
      }
    }
    return json({ ok: true, icon: `custom:${filename}` }, 201);
  }

  private async readCustomIcon(filename: string, ext: string): Promise<Response> {
    const iconsDir = join(this.catalog.home, "workspace-icons");
    if (!workspaceEntryExists(iconsDir)) return json({ ok: false, error: "Workspace icon not found" }, 404);
    plainDirectory(iconsDir);
    const target = join(iconsDir, filename);
    let stat;
    try {
      stat = await lstat(target);
    } catch (error: any) {
      if (error?.code === "ENOENT") return json({ ok: false, error: "Workspace icon not found" }, 404);
      throw error;
    }
    if (stat.isSymbolicLink() || !stat.isFile() || stat.size > MAX_CUSTOM_ICON_BYTES) {
      return json({ ok: false, error: "Linked workspace icon files are not supported" }, 403);
    }
    const contentType = CUSTOM_ICON_MIME_BY_EXT[ext] ?? "application/octet-stream";
    return new Response(Bun.file(target), {
      headers: {
        "Content-Type": contentType,
        "X-Content-Type-Options": "nosniff",
        "Cache-Control": "private, max-age=86400",
        "Referrer-Policy": "no-referrer",
      },
    });
  }
}
