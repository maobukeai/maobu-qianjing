import { createHash } from "node:crypto";
import { BrowserLaunchError, CLOSE_SESSION_CAPTURE_OPTIONS, defaultSetCookies, type Launcher } from "../launcher.ts";
import type { ProfileStore } from "../store.ts";
import type { CookieRecord, Profile } from "../types.ts";
import { importInbox, importBuffers, ProfileImportError } from "../inbox.ts";
import { buildNewProfile, type NewProfileInput } from "../create.ts";
import { createBatchProfiles, type BatchCreateProfilesInput } from "../batch-profile-factory.ts";
import { attachTimezones, lookupExitLocation } from "../geoip.ts";
import { localeForCountry, localeForTimezone } from "../profile-locale.ts";
import {
  parseUpdateFile,
  rowsToUpdates,
  serializeCsv,
  serializeAdsTxt,
  serializeXlsxRows,
  decodeText,
  parseCookieText,
  cookiesForEngine,
  type ProfileExport,
} from "../parse.ts";
import { writeXlsx, readXlsx } from "../xlsx.ts";
import { generateTotp } from "../totp.ts";
import { isSafeProfileId, PROFILE_ID_ERROR } from "../profile-id.ts";
import { ProfileNotesValidationError } from "../profile-notes.ts";
import { ProfileTagsValidationError } from "../profile-tags.ts";
import { inferLaunchFailureRecoveryKind, recordProfileEvent } from "../profile-timeline.ts";
import { convertMobilePersonaToDesktop, generateProfileHardware, isMobileUserAgent } from "../fingerprint.ts";
import { clearStaleFingerprintMeasurement, collectWorkspaceSeeds } from "../fingerprint-fleet.ts";
import {
  formatSeedHex,
  getPersonaArchetype,
  mintUniqueFingerprintSeed,
  pickArchetypeCores,
  pickArchetypeScreen,
  suggestLocaleForTimezone,
  synthesizePersonaBlueprint,
  type PersonaArchetypeSpec,
  type PersonaBlueprintInput,
} from "../fingerprint-persona.ts";
import { firefoxPersonaOs, regenerateFirefoxProfileConfig, syncFirefoxTimezone } from "../firefox-config.ts";
import {
  BATCH_OPEN_URL_MAX_PROFILES,
  BATCH_OPEN_URL_MAX_URLS,
  buildCookieExport,
  clampStaggerMs,
  planCookiePrune,
  summarizeCookieVault,
  validateLaunchUrl,
  type CookieExportFormat,
  type CookiePruneMode,
} from "../cookie-vault.ts";
import {
  applyEdits,
  importOverridesFromForm,
  listUiProfiles,
  msg,
  noStoreJson,
  openResponse,
  profileEditView,
  profileEngine,
  rejectCrossOriginMutation,
  rejectUntrustedJsonMutation,
  restartRequired,
  reusableProfileView,
  safeDecodeIdParam,
  singleCookie,
  type UiRuntimeOptions,
} from "./shared.ts";

interface RegeneratedFingerprintReceipt {
  id: string;
  previousSeed: number;
  fingerprintSeed: number;
  seedHex: string;
  platformOs: string;
  screen: string;
  locale: string;
}

function sleepWithAbort(ms: number, signal?: AbortSignal): Promise<boolean> {
  if (ms <= 0) return Promise.resolve(!signal?.aborted);
  if (signal?.aborted) return Promise.resolve(false);
  return new Promise((resolve) => {
    const onAbort = () => {
      clearTimeout(timer);
      resolve(false);
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve(true);
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

async function readOptionalJsonObject(req: Request): Promise<Record<string, unknown>> {
  const raw = (await req.text()).trim();
  if (!raw) return {};
  const parsed: unknown = JSON.parse(raw);
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("expected a JSON object");
  }
  return parsed as Record<string, unknown>;
}

function regenerateProfileFingerprint(
  store: ProfileStore,
  profile: Profile,
  options: { archetype?: PersonaArchetypeSpec; alignLocale?: boolean; takenSeeds: Set<number> },
): RegeneratedFingerprintReceipt {
  const previousSeed = profile.fingerprintSeed;
  options.takenSeeds.add(previousSeed);
  const nextSeed = mintUniqueFingerprintSeed((candidate) => options.takenSeeds.has(candidate));
  options.takenSeeds.add(nextSeed);

  const engine = profileEngine(profile);
  const next: Profile = { ...profile, fingerprintSeed: nextSeed };
  const archetype = options.archetype;

  if (archetype) {
    const screen = pickArchetypeScreen(archetype, nextSeed);
    next.platformOs = archetype.platformOs;
    next.screenWidth = screen.width;
    next.screenHeight = screen.height;
    if (engine === "chromium" && !next.chromiumRuntime) {
      next.hardware = { cores: pickArchetypeCores(archetype, nextSeed) };
    }
  } else if (engine === "chromium" && !next.chromiumRuntime) {
    next.hardware = generateProfileHardware(nextSeed);
  }

  if (engine === "firefox") {
    next.firefox = regenerateFirefoxProfileConfig(nextSeed, next.firefox, {
      screenWidth: next.screenWidth,
      screenHeight: next.screenHeight,
      platformOs: archetype?.platformOs ?? firefoxPersonaOs(next),
      timezone: next.timezone || undefined,
    });
    const ua = next.firefox.config["navigator.userAgent"];
    if (typeof ua === "string" && ua) next.ua = ua;
  }

  if (options.alignLocale && next.timezone) {
    next.locale = suggestLocaleForTimezone(next.timezone);
  }

  store.withTransaction(() => {
    store.upsertProfile(next);
    clearStaleFingerprintMeasurement(store, next.id);
    recordProfileEvent(store, {
      profileId: next.id,
      eventType: "config.updated",
      status: "ok",
      actor: "user",
      summary: "Regenerated fresh device fingerprint.",
      detail: {
        previousSeed,
        fingerprintSeed: nextSeed,
        ...(archetype ? { archetype: archetype.id } : {}),
        ...(options.alignLocale ? { alignLocale: true } : {}),
      },
    });
  }, "immediate");

  const saved = store.getProfile(next.id) ?? next;
  return {
    id: saved.id,
    previousSeed,
    fingerprintSeed: saved.fingerprintSeed,
    seedHex: formatSeedHex(saved.fingerprintSeed),
    platformOs: saved.platformOs ?? "",
    screen: `${saved.screenWidth}x${saved.screenHeight}`,
    locale: saved.locale ?? "",
  };
}

/** Profile CRUD, import/export, cookies, timezone, 2FA, and launch action UI routes. */
export async function handleProfilesUiRoutes(
  req: Request,
  pathname: string,
  launcher: Launcher,
  store: ProfileStore,
  options: UiRuntimeOptions,
): Promise<Response | null> {
  if (pathname === "/ui/api/profiles" && req.method === "GET") {
    try {
      await launcher.reconcileOrphans();
      const requestedTag = req.headers.get("If-None-Match");
      const tags = options.rosterTags;
      const revision = tags ? store.readRevision() : null;
      const previous = tags?.get(store);
      const serialize = () => JSON.stringify({
        profiles: listUiProfiles(store),
        groups: store.listGroups(),
        folders: store.listFolders(),
      });
      let body: string | null = null;
      let etag: string;
      if (revision !== null && previous?.revision === revision && requestedTag === previous.etag) {
        etag = previous.etag;
      } else {
        // Build a consistent SQLite snapshot. An external commit during this
        // read invalidates reuse even if the response still represents the old snapshot.
        body = revision === null ? serialize() : store.withTransaction(serialize);
        etag = `"sha256-${createHash("sha256").update(body).digest("hex")}"`;
        if (revision !== null && store.readRevision() === revision) tags?.set(store, { revision, etag });
        else tags?.delete(store);
      }
      const headers = {
        "Cache-Control": "no-store",
        ETag: etag,
        "Content-Type": "application/json; charset=utf-8",
      };
      if (requestedTag === etag) return new Response(null, { status: 304, headers });
      return new Response(body, { headers });
    } catch (error) {
      return noStoreJson({ ok: false, error: `profile roster failed: ${msg(error)}` }, 500);
    }
  }

  if (pathname === "/ui/api/profiles" && req.method === "POST") {
    const rejected = rejectUntrustedJsonMutation(req);
    if (rejected) return rejected;
    try {
      const input = (await req.json()) as NewProfileInput;
      const takenSeeds = collectWorkspaceSeeds(store);
      const profile = buildNewProfile(
        input,
        (id) => !!store.getProfile(id) || store.isTrashed(id),
        (seed) => takenSeeds.has(seed),
      );
      store.applyGroupExtensionDefaults(profile, null, false);
      if (profile.proxy && !profile.timezoneManual) {
        await attachTimezones([profile], options.timezoneFetch, true).catch(() => {});
        syncFirefoxTimezone(profile);
      }
      store.upsertProfile(profile);
      recordProfileEvent(store, {
        profileId: profile.id,
        eventType: "profile.created",
        status: "ok",
        actor: "user",
        summary: "Created environment.",
        detail: { engine: profileEngine(profile), hasProxy: !!profile.proxy },
      });
      launcher.prefetchFirefoxFontPacks?.([profile]);
      return Response.json({ ok: true, id: profile.id });
    } catch (e) {
      return Response.json({ ok: false, error: msg(e) }, { status: 400 });
    }
  }

  if (pathname === "/ui/api/profiles/batch-create" && req.method === "POST") {
    const rejected = rejectUntrustedJsonMutation(req);
    if (rejected) return rejected;
    try {
      const input = (await readOptionalJsonObject(req)) as unknown as BatchCreateProfilesInput;
      const result = createBatchProfiles(store, input, {
        onCreated: (created) => {
          if (created.length > 0) launcher.prefetchFirefoxFontPacks?.(created);
        },
      });
      return noStoreJson(result);
    } catch (e) {
      return noStoreJson({ ok: false, error: msg(e) }, 400);
    }
  }

  if (pathname === "/ui/api/fingerprints/preview" && req.method === "POST") {
    const rejected = rejectUntrustedJsonMutation(req);
    if (rejected) return rejected;
    try {
      const input = (await readOptionalJsonObject(req)) as PersonaBlueprintInput;
      const takenSeeds = collectWorkspaceSeeds(store);
      const blueprint = synthesizePersonaBlueprint(input, (seed) => takenSeeds.has(seed));
      return noStoreJson({ ok: true, blueprint });
    } catch (e) {
      return Response.json({ ok: false, error: msg(e) }, { status: 400 });
    }
  }

  if (pathname === "/ui/api/profiles/regenerate-fingerprint" && req.method === "POST") {
    const rejected = rejectUntrustedJsonMutation(req);
    if (rejected) return rejected;
    try {
      const body = await readOptionalJsonObject(req);
      const rawIds: unknown[] = Array.isArray(body.ids) ? body.ids : [];
      if (rawIds.length === 0) return Response.json({ ok: false, error: "no profiles selected" }, { status: 400 });
      if (!rawIds.every(isSafeProfileId)) {
        return Response.json({ ok: false, error: PROFILE_ID_ERROR }, { status: 400 });
      }
      const archetype = body.archetype !== undefined && String(body.archetype).trim() !== ""
        ? getPersonaArchetype(String(body.archetype).trim())
        : undefined;
      const alignLocale = body.alignLocale === true;
      const takenSeeds = collectWorkspaceSeeds(store);
      const regenerated: RegeneratedFingerprintReceipt[] = [];
      const skippedRunning: string[] = [];
      const missing: string[] = [];
      for (const id of new Set(rawIds)) {
        const profile = store.getProfile(id);
        if (!profile) {
          missing.push(id);
          continue;
        }
        if (store.getLaunch(id)) {
          skippedRunning.push(id);
          continue;
        }
        regenerated.push(regenerateProfileFingerprint(store, profile, { archetype, alignLocale, takenSeeds }));
      }
      return Response.json({ ok: true, regenerated, skippedRunning, missing });
    } catch (e) {
      return Response.json({ ok: false, error: msg(e) }, { status: 400 });
    }
  }

  if (pathname === "/ui/api/profiles/move" && req.method === "POST") {
    const rejected = rejectUntrustedJsonMutation(req);
    if (rejected) return rejected;
    try {
      const body = (await req.json()) as { ids?: unknown; group?: unknown };
      const ids = Array.isArray(body.ids) ? body.ids.map(String) : [];
      const group = typeof body.group === "string" ? body.group.trim() : "";
      if (ids.length === 0) return Response.json({ ok: false, error: "no profiles selected" }, { status: 400 });
      if (ids.some((id) => !isSafeProfileId(id))) {
        return Response.json({ ok: false, error: PROFILE_ID_ERROR }, { status: 400 });
      }
      const moved = store.setGroup(ids, group);
      if (moved > 0) {
        for (const id of ids) {
          if (!store.getProfile(id)) continue;
          recordProfileEvent(store, {
            profileId: id,
            eventType: "group.changed",
            status: "ok",
            actor: "user",
            summary: group ? `Moved to group "${group}".` : "Removed from group.",
            detail: { group },
          });
        }
      }
      return Response.json({ ok: true, moved, group });
    } catch (e) {
      return Response.json({ ok: false, error: msg(e) }, { status: 500 });
    }
  }

  if (pathname === "/ui/api/profiles/delete" && req.method === "POST") {
    const rejected = rejectUntrustedJsonMutation(req);
    if (rejected) return rejected;
    try {
      const body = await req.json().catch(() => null);
      const ids: unknown[] = Array.isArray(body?.ids) ? body.ids : [];
      if (ids.length === 0) return Response.json({ ok: false, error: "no profiles selected" }, { status: 400 });
      if (!ids.every(isSafeProfileId)) {
        return Response.json({ ok: false, error: PROFILE_ID_ERROR, deleted: 0 }, { status: 400 });
      }
      const selected = new Map<string, string>();
      for (const id of new Set(ids)) {
        const identity = store.getProfileIncarnation(id);
        if (identity) selected.set(id, identity);
      }
      await Promise.all([...selected.keys()].map((id) => launcher.cacheCleanupSettled(id)));
      if (req.signal.aborted) return Response.json({ ok: false, error: "Operation cancelled", deleted: 0 }, { status: 409 });
      return store.withTransaction(() => {
        const existing = [...selected.keys()].filter(id => selected.get(id) === store.getProfileIncarnation(id));
        const locked = existing.filter(id => launcher.profileDeletionBlocked(id));
        if (locked.length > 0) {
          return Response.json(
            { ok: false, error: "close open profiles before deleting them", deleted: 0, locked },
            { status: 409 },
          );
        }
        let deleted = 0;
        for (const id of existing) {
          if (!store.trashProfile(id)) continue;
          deleted++;
          recordProfileEvent(store, {
            profileId: id,
            eventType: "profile.trashed",
            status: "info",
            actor: "user",
            summary: "Moved environment to Trash.",
          });
        }
        return Response.json({ ok: true, deleted, locked: [] });
      }, "immediate");
    } catch (e) {
      return Response.json({ ok: false, error: msg(e) }, { status: 500 });
    }
  }

  if (pathname === "/ui/api/import" && req.method === "POST") {
    const rejected = rejectCrossOriginMutation(req);
    if (rejected) return rejected;
    try {
      const r = await importInbox(store, options.paths?.inbox);
      launcher.prefetchFirefoxFontPacks?.(store.listProfiles());
      return Response.json({ ok: true, ...r });
    } catch (e) {
      return Response.json({ ok: false, error: msg(e) }, { status: 500 });
    }
  }

  if (pathname === "/ui/api/import/upload" && req.method === "POST") {
    const rejected = rejectCrossOriginMutation(req);
    if (rejected) return rejected;
    try {
      const form = await req.formData();
      const uploads: { name: string; bytes: Uint8Array }[] = [];
      const override = importOverridesFromForm(form);
      for (const [, value] of form) {
        if (value instanceof File) uploads.push({ name: value.name, bytes: new Uint8Array(await value.arrayBuffer()) });
      }
      if (uploads.length === 0) return Response.json({ ok: false, error: "no files uploaded" }, { status: 400 });
      const imported = await importBuffers(store, uploads, console.log, override, options.timezoneFetch);
      launcher.prefetchFirefoxFontPacks?.(store.listProfiles());
      return Response.json({ ok: true, ...imported });
    } catch (error) {
      const status = error instanceof ProfileImportError ? error.status : 500;
      return Response.json({ ok: false, error: msg(error) }, { status });
    }
  }

  if (pathname === "/ui/api/export" && req.method === "POST") {
    return Response.json({ ok: false, error: "export is not available" }, { status: 404 });
  }

  if (pathname === "/ui/api/profiles/export" && req.method === "POST") {
    const rejected = rejectCrossOriginMutation(req);
    if (rejected) return rejected;
    let body: { ids?: unknown; format?: unknown; stream?: unknown };
    try {
      body = (await req.json()) as { ids?: unknown; format?: unknown; stream?: unknown };
    } catch (error) {
      return Response.json({ ok: false, error: msg(error) }, { status: 400 });
    }
    const ids = Array.isArray(body.ids) ? body.ids.map(String) : [];
    if (ids.length === 0) return Response.json({ ok: false, error: "select at least one profile to export" }, { status: 400 });
    if (ids.some((id) => !isSafeProfileId(id))) return Response.json({ ok: false, error: PROFILE_ID_ERROR }, { status: 400 });
    if (body.format !== "txt" && body.format !== "xlsx" && body.format !== "csv") {
      return Response.json({ ok: false, error: "format must be csv, txt, or xlsx" }, { status: 400 });
    }
    const format = body.format;
    const full = format !== "csv";
    try {
      const collectProfiles = async (
        onProgress: (completed: number) => void,
        aborted: () => boolean,
      ): Promise<ProfileExport[]> => {
        const profiles: ProfileExport[] = [];
        let processed = 0;
        for (const id of ids) {
          if (aborted()) return profiles;
          const fresh = full && await launcher.captureLocalSession(id);
          const profile = store.getProfile(id);
          if (profile) {
            const sessionBundle = full ? store.getSessionBundle(id) ?? undefined : undefined;
            profiles.push({
              ...profile,
              sessionBundle,
              sessionSource: fresh ? "live" : sessionBundle ? "saved" : "stored-cookies",
            });
          }
          onProgress(++processed);
        }
        return profiles;
      };
      const buildExportFile = async (profiles: ProfileExport[]): Promise<{ mime: string; bytes: Uint8Array }> => {
        if (format === "xlsx") {
          const { headers, rows } = serializeXlsxRows(profiles);
          return {
            mime: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
            bytes: await writeXlsx(headers, rows),
          };
        }
        const text = format === "txt" ? serializeAdsTxt(profiles) : serializeCsv(profiles);
        return {
          mime: `${format === "txt" ? "text/plain" : "text/csv"}; charset=utf-8`,
          bytes: new TextEncoder().encode(text),
        };
      };
      if (body.stream !== true) {
        const { mime, bytes } = await buildExportFile(await collectProfiles(() => {}, () => false));
        return new Response(bytes as unknown as BodyInit, {
          headers: {
            "content-type": mime,
            "content-disposition": `attachment; filename=aliasmode-export.${format}`,
            "cache-control": "no-store",
          },
        });
      }
      let releaseLease: (() => void) | null = null;
      try {
        releaseLease = options.workspaceManagement?.acquireMutationLease() ?? null;
      } catch (error) {
        return Response.json({ ok: false, error: msg(error) }, { status: 423 });
      }
      const finishLease = () => {
        const release = releaseLease;
        releaseLease = null;
        release?.();
      };
      let clientGone = false;
      req.signal.addEventListener("abort", () => { clientGone = true; });
      const encoder = new TextEncoder();
      let records: ReadableStream<Uint8Array>;
      try {
        records = new ReadableStream<Uint8Array>({
          async start(controller) {
            const send = (record: unknown) => {
              if (clientGone) return;
              try {
                controller.enqueue(encoder.encode(JSON.stringify(record) + "\n"));
              } catch {
                clientGone = true;
              }
            };
            try {
              send({ type: "progress", completed: 0, total: ids.length });
              const profiles = await collectProfiles(
                (completed) => send({ type: "progress", completed, total: ids.length }),
                () => clientGone,
              );
              if (clientGone) return;
              const { mime, bytes } = await buildExportFile(profiles);
              send({ type: "file", mime, data: Buffer.from(bytes).toString("base64") });
            } catch (error) {
              send({ type: "error", error: msg(error) });
            } finally {
              finishLease();
              try { controller.close(); } catch {}
            }
          },
          cancel() {
            clientGone = true;
            finishLease();
          },
        });
      } catch (error) {
        finishLease();
        throw error;
      }
      return new Response(records, {
        headers: { "content-type": "application/x-ndjson; charset=utf-8", "cache-control": "no-store" },
      });
    } catch (error) {
      return Response.json({ ok: false, error: msg(error) }, { status: 500 });
    }
  }

  if (pathname === "/ui/api/profiles/update-file" && req.method === "POST") {
    const rejected = rejectCrossOriginMutation(req);
    if (rejected) return rejected;
    const summaries: ReturnType<typeof parseUpdateFile>[] = [];
    try {
      const form = await req.formData();
      for (const [, value] of form) {
        if (!(value instanceof File)) continue;
        const bytes = new Uint8Array(await value.arrayBuffer());
        const isWorkbook = bytes[0] === 0x50 && bytes[1] === 0x4b;
        summaries.push(isWorkbook ? rowsToUpdates(await readXlsx(bytes)) : parseUpdateFile(decodeText(bytes)));
      }
      if (!summaries.length) throw new Error("No update file");
    } catch {
      return Response.json(
        { ok: false, updated: 0, skipped: 0, notFound: [], errors: [{ id: "", error: "update file could not be parsed" }] },
        { status: 400 },
      );
    }
    try {
      let skipped = 0;
      const notFound: string[] = [];
      const errors: Array<{ id: string; error: string }> = [];
      const pending = new Map<string, Profile>();
      const proxyChanged = new Set<string>();
      const applied: Array<{ id: string; set: Record<string, string> }> = [];
      for (const summary of summaries) {
        skipped += summary.skipped;
        for (const u of summary.updates) {
          if (!isSafeProfileId(u.id)) {
            errors.push({ id: u.id, error: PROFILE_ID_ERROR });
            continue;
          }
          const p = pending.get(u.id) ?? store.getProfile(u.id);
          if (!p) {
            notFound.push(u.id);
            continue;
          }
          try {
            const previousGroup = p.group;
            if (applyEdits(p, u.set)) proxyChanged.add(u.id);
            store.applyGroupExtensionDefaults(p, previousGroup, "extensions" in u.set);
            pending.set(u.id, p);
            applied.push(u);
          } catch (error) {
            errors.push({ id: u.id, error: msg(error) });
          }
        }
      }
      if (errors.length) {
        return Response.json({ ok: false, updated: 0, skipped, notFound, errors }, { status: 400 });
      }
      const located = [...proxyChanged]
        .map((id) => pending.get(id))
        .filter((profile): profile is Profile => !!profile?.proxy && !profile.timezoneManual)
        .map((profile) => ({ ...profile, timezone: "" }));
      if (located.length > 0) {
        await attachTimezones(located, options.timezoneFetch).catch(() => {});
        pending.clear();
        for (const { id, set } of applied) {
          const p = pending.get(id) ?? store.getProfile(id);
          if (!p) continue;
          const previousGroup = p.group;
          applyEdits(p, set);
          store.applyGroupExtensionDefaults(p, previousGroup, "extensions" in set);
          pending.set(id, p);
        }
        for (const { id, timezone } of located) {
          const p = pending.get(id);
          if (p && timezone) {
            p.timezone = timezone;
            syncFirefoxTimezone(p);
          }
        }
      }
      store.upsertProfiles([...pending.values()]);
      return Response.json({ ok: true, updated: pending.size, skipped, notFound, errors: [] });
    } catch (e) {
      return Response.json({ ok: false, error: msg(e) }, { status: 500 });
    }
  }

  if (pathname === "/ui/api/profiles/extensions" && req.method === "POST") {
    const rejected = rejectUntrustedJsonMutation(req);
    if (rejected) return rejected;
    try {
      const body = (await req.json()) as { ids?: unknown; extensionId?: unknown; op?: unknown };
      const ids = Array.isArray(body.ids) ? body.ids.map(String) : [];
      const extId = String(body.extensionId ?? "").trim();
      const add = body.op !== "remove";
      if (!ids.length || !extId) return Response.json({ ok: false, error: "ids and extensionId required" }, { status: 400 });
      if (ids.some((id) => !isSafeProfileId(id))) return Response.json({ ok: false, error: PROFILE_ID_ERROR }, { status: 400 });
      const firefoxIds = ids.filter((id) => profileEngine(store.getProfile(id)) === "firefox");
      if (firefoxIds.length > 0) {
        return Response.json({ ok: false, error: "Chrome extensions are unavailable for Firefox profiles" }, { status: 400 });
      }
      if (add && !store.getExtension(extId)) return Response.json({ ok: false, error: "unknown extension" }, { status: 404 });
      return Response.json({ ok: true, updated: store.assignExtension(ids, extId, add) });
    } catch (e) {
      return Response.json({ ok: false, error: msg(e) }, { status: 500 });
    }
  }

  const timezoneRoute = pathname.match(/^\/ui\/api\/profiles\/([^/]+)\/timezone$/);
  if (timezoneRoute && req.method === "POST") {
    const rejected = rejectUntrustedJsonMutation(req);
    if (rejected) return rejected;
    const decoded = safeDecodeIdParam(timezoneRoute[1]!);
    if (!decoded.ok) return decoded.response;
    const id = decoded.id;
    try {
      const profile = store.getProfile(id);
      if (!profile) return Response.json({ ok: false, error: "no such profile" }, { status: 404 });
      if (profile.proxyError) {
        return Response.json({ ok: false, error: "Fix or remove the invalid proxy before setting the timezone." }, { status: 400 });
      }
      const location = await lookupExitLocation(profile.proxy, options.timezoneFetch);
      if (!location) {
        return Response.json({ ok: false, error: "Could not determine the connection timezone. The saved timezone is unchanged." }, { status: 502 });
      }
      const current = store.getProfile(id);
      if (!current || current.proxyError || JSON.stringify(current.proxy) !== JSON.stringify(profile.proxy)) {
        return Response.json({ ok: false, error: "Profile connection changed. Reopen Edit and try again." }, { status: 409 });
      }
      current.timezone = location.timezone;
      delete current.timezoneManual;
      current.locale = localeForCountry(location.country) ?? localeForTimezone(location.timezone);
      syncFirefoxTimezone(current);
      store.upsertProfile(current);
      return Response.json({ ok: true, timezone: current.timezone, locale: current.locale, ...restartRequired(store, id) });
    } catch (error) {
      return Response.json({ ok: false, error: msg(error) }, { status: 500 });
    }
  }

  const cookieRoute = pathname.match(/^\/ui\/api\/profiles\/([^/]+)\/cookies$/);
  if ((cookieRoute || pathname === "/ui/api/profiles/cookies") && req.method === "POST") {
    const rejected = rejectUntrustedJsonMutation(req);
    if (rejected) return rejected;
    let body: Record<string, unknown>;
    try {
      const parsed = await req.json();
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error();
      body = parsed as Record<string, unknown>;
    } catch {
      return Response.json({ ok: false, error: "invalid cookie request" }, { status: 400 });
    }
    let ids: string[];
    if (cookieRoute) {
      const decoded = safeDecodeIdParam(cookieRoute[1]!);
      if (!decoded.ok) return decoded.response;
      ids = [decoded.id];
    } else {
      ids = Array.isArray(body.ids) ? [...new Set(body.ids.map(String))] : [];
    }
    if (!ids.length) return Response.json({ ok: false, error: "no profiles selected" }, { status: 400 });
    if (!ids.every(isSafeProfileId)) return Response.json({ ok: false, error: PROFILE_ID_ERROR }, { status: 400 });
    let cookies: CookieRecord[];
    if (typeof body.text === "string") {
      try {
        cookies = parseCookieText(body.text);
      } catch (error) {
        return Response.json({ ok: false, error: msg(error) }, { status: 400 });
      }
    } else {
      const cookie = singleCookie(body);
      if (typeof cookie === "string") return Response.json({ ok: false, error: cookie }, { status: 400 });
      cookies = [cookie];
    }
    const setCookies = options.setCookies ?? defaultSetCookies;
    let live = 0, nextStart = 0;
    const errors: Array<{ id: string; error: string; status: number }> = [];
    for (const id of ids) {
      try {
        const launch = store.getLaunch(id);
        if (launch) {
          if (!await launcher.certifiedActive(id).catch(() => false) || !store.getLaunch(id)?.ws) {
            errors.push({ id, error: "profile browser is not open", status: 409 });
            continue;
          }
          const engine = launch.engine === "firefox" || profileEngine(store.getProfile(id)) === "firefox" ? "firefox" : "chromium";
          try {
            await setCookies(store.getLaunch(id)!.ws, cookiesForEngine(cookies, engine));
          } catch {
            errors.push({ id, error: "cookie could not be added", status: 500 });
            continue;
          }
          live++;
          recordProfileEvent(store, {
            profileId: id,
            eventType: "cookies.updated",
            status: "ok",
            actor: "user",
            summary: `Applied ${cookies.length} cookie(s) to running browser.`,
            detail: { count: cookies.length, applied: "now" },
          });
        } else {
          if (!store.getProfile(id)) {
            errors.push({ id, error: "no such profile", status: 404 });
            continue;
          }
          store.addPendingCookies(id, cookies);
          nextStart++;
          recordProfileEvent(store, {
            profileId: id,
            eventType: "cookies.updated",
            status: "ok",
            actor: "user",
            summary: `Queued ${cookies.length} cookie(s) for next launch.`,
            detail: { count: cookies.length, applied: "next-start" },
          });
        }
      } catch (error) {
        errors.push({ id, error: msg(error), status: 500 });
      }
    }
    if (cookieRoute) {
      const error = errors[0];
      if (error) return Response.json({ ok: false, error: error.error }, { status: error.status });
      return Response.json(live
        ? { ok: true, applied: "now", count: cookies.length }
        : { ok: true, applied: "next-start", count: cookies.length });
    }
    return Response.json({
      ok: errors.length === 0,
      count: cookies.length,
      live,
      nextStart,
      errors: errors.map(({ id, error }) => ({ id, error })),
    });
  }

  const cookieSummaryRoute = pathname.match(/^\/ui\/api\/profiles\/([^/]+)\/cookies\/summary$/);
  if (cookieSummaryRoute && req.method === "GET") {
    const decoded = safeDecodeIdParam(cookieSummaryRoute[1]!);
    if (!decoded.ok) return decoded.response;
    const id = decoded.id;
    const profile = store.getProfile(id);
    if (!profile) return noStoreJson({ ok: false, error: "no such profile" }, 404);
    const pending = store.getPendingCookies(id);
    const summary = summarizeCookieVault({
      profileId: id,
      running: !!store.getLaunch(id),
      savedCookies: profile.cookies,
      pendingCookies: pending,
    });
    return noStoreJson({ ok: true, ...summary });
  }

  const cookieExportRoute = pathname.match(/^\/ui\/api\/profiles\/([^/]+)\/cookies\/export$/);
  if (cookieExportRoute && req.method === "POST") {
    const rejected = rejectUntrustedJsonMutation(req);
    if (rejected) return rejected;
    const decoded = safeDecodeIdParam(cookieExportRoute[1]!);
    if (!decoded.ok) return decoded.response;
    const id = decoded.id;
    let body: { format?: unknown; excludeExpired?: unknown };
    try {
      const parsed = await req.json();
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error();
      body = parsed as { format?: unknown; excludeExpired?: unknown };
    } catch {
      return noStoreJson({ ok: false, error: "invalid cookie export request" }, 400);
    }
    if (body.format !== "json" && body.format !== "netscape") {
      return noStoreJson({ ok: false, error: 'format must be "json" or "netscape"' }, 400);
    }
    if (body.excludeExpired !== undefined && typeof body.excludeExpired !== "boolean") {
      return noStoreJson({ ok: false, error: "excludeExpired must be a boolean" }, 400);
    }
    const profile = store.getProfile(id);
    if (!profile) return noStoreJson({ ok: false, error: "no such profile" }, 404);
    const pending = store.getPendingCookies(id);
    const exported = buildCookieExport({
      profileId: id,
      profileName: profile.name,
      savedCookies: profile.cookies,
      pendingCookies: pending,
      format: body.format as CookieExportFormat,
      excludeExpired: body.excludeExpired === true,
    });
    return noStoreJson({ ok: true, ...exported });
  }

  const cookiePruneRoute = pathname.match(/^\/ui\/api\/profiles\/([^/]+)\/cookies\/prune$/);
  if (cookiePruneRoute && req.method === "POST") {
    const rejected = rejectUntrustedJsonMutation(req);
    if (rejected) return rejected;
    const decoded = safeDecodeIdParam(cookiePruneRoute[1]!);
    if (!decoded.ok) return decoded.response;
    const id = decoded.id;
    let body: { mode?: unknown; domains?: unknown };
    try {
      const parsed = await req.json();
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error();
      body = parsed as { mode?: unknown; domains?: unknown };
    } catch {
      return noStoreJson({ ok: false, error: "invalid cookie prune request" }, 400);
    }
    if (body.mode !== "expired" && body.mode !== "domains") {
      return noStoreJson({ ok: false, error: 'mode must be "expired" or "domains"' }, 400);
    }
    const mode = body.mode as CookiePruneMode;
    let domains: string[] = [];
    if (mode === "domains") {
      if (
        !Array.isArray(body.domains) ||
        body.domains.length === 0 ||
        body.domains.length > 500 ||
        !body.domains.every((entry) => typeof entry === "string" && entry.trim().length > 0)
      ) {
        return noStoreJson({ ok: false, error: "domains must be a non-empty array of domain strings" }, 400);
      }
      domains = [...new Set(body.domains.map((entry) => (entry as string).trim()))];
    }
    if (!store.getProfile(id)) return noStoreJson({ ok: false, error: "no such profile" }, 404);
    if (store.getLaunch(id)) {
      return noStoreJson(
        { ok: false, error: "profile is currently open; close it before pruning saved cookies" },
        409,
      );
    }
    const txResult = store.withTransaction(() => {
      const current = store.getProfile(id);
      if (!current) return { kind: "not_found" as const };
      if (store.getLaunch(id)) return { kind: "running" as const };
      const pending = store.getPendingCookies(id);
      const plan = planCookiePrune({
        savedCookies: current.cookies,
        pendingCookies: pending,
        mode,
        domains,
      });
      if (plan.keptSaved.length !== current.cookies.length) {
        store.upsertProfile({ ...current, cookies: plan.keptSaved });
      }
      if (plan.removedPending.length > 0) {
        store.clearPendingCookies(id, plan.removedPending);
      }
      const summary = summarizeCookieVault({
        profileId: id,
        running: false,
        savedCookies: plan.keptSaved,
        pendingCookies: plan.keptPending,
      });
      recordProfileEvent(store, {
        profileId: id,
        eventType: "cookies.updated",
        status: "ok",
        actor: "user",
        summary: mode === "expired"
          ? `Pruned ${plan.removedCount} expired cookie(s).`
          : `Removed ${plan.removedCount} cookie(s) across ${domains.length} domain(s).`,
        detail: {
          mode,
          removedCount: plan.removedCount,
          remainingCount: plan.remainingCount,
          ...(mode === "domains" ? { domainCount: domains.length } : {}),
        },
      });
      return {
        kind: "ok" as const,
        removedCount: plan.removedCount,
        remainingCount: plan.remainingCount,
        summary,
      };
    }, "immediate");

    if (txResult.kind === "not_found") {
      return noStoreJson({ ok: false, error: "no such profile" }, 404);
    }
    if (txResult.kind === "running") {
      return noStoreJson(
        { ok: false, error: "profile is currently open; close it before pruning saved cookies" },
        409,
      );
    }
    return noStoreJson({
      ok: true,
      removedCount: txResult.removedCount,
      remainingCount: txResult.remainingCount,
      summary: txResult.summary,
    });
  }

  const pendingCookieRoute = pathname.match(/^\/ui\/api\/profiles\/([^/]+)\/pending-cookies(\/clear)?$/);
  if (pendingCookieRoute && (pendingCookieRoute[2] ? req.method === "POST" : req.method === "GET")) {
    if (req.method === "POST") {
      const rejected = rejectUntrustedJsonMutation(req);
      if (rejected) return rejected;
    }
    const decoded = safeDecodeIdParam(pendingCookieRoute[1]!);
    if (!decoded.ok) return decoded.response;
    const id = decoded.id;
    if (!store.getProfile(id)) return Response.json({ ok: false, error: "no such profile" }, { status: 404 });
    const pending = store.getPendingCookies(id);
    if (pendingCookieRoute[2]) {
      store.clearPendingCookies(id, pending);
      return Response.json({ ok: true, removed: pending.length });
    }
    return noStoreJson({ ok: true, cookies: pending.map(({ domain, name }) => ({ domain, name })) });
  }

  const raise = pathname.match(/^\/ui\/api\/profiles\/([^/]+)\/raise$/);
  if (raise && req.method === "POST") {
    const rejected = rejectCrossOriginMutation(req);
    if (rejected) return rejected;
    const decoded = safeDecodeIdParam(raise[1]!);
    if (!decoded.ok) return decoded.response;
    const id = decoded.id;
    try {
      if (profileEngine(store.getProfile(id)) === "firefox") {
        return Response.json({ ok: false, error: "bringing a Firefox profile to the front is unavailable" }, { status: 400 });
      }
      await launcher.bringToFront(id);
      return Response.json({ ok: true });
    } catch (e) {
      return Response.json({ ok: false, error: msg(e) }, { status: 500 });
    }
  }

  if (pathname === "/ui/api/profiles/open-url-batch" && req.method === "POST") {
    const rejected = rejectUntrustedJsonMutation(req);
    if (rejected) return rejected;
    let body: { ids?: unknown; urls?: unknown; staggerMs?: unknown };
    try {
      const parsed = await req.json();
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error();
      body = parsed as { ids?: unknown; urls?: unknown; staggerMs?: unknown };
    } catch {
      return noStoreJson({ ok: false, error: "invalid batch open-url request" }, 400);
    }

    if (
      !Array.isArray(body.ids) ||
      body.ids.length === 0 ||
      body.ids.length > BATCH_OPEN_URL_MAX_PROFILES ||
      !body.ids.every((item) => typeof item === "string")
    ) {
      return noStoreJson(
        { ok: false, error: `ids must contain between 1 and ${BATCH_OPEN_URL_MAX_PROFILES} profile IDs` },
        400,
      );
    }
    const rawIds = body.ids as string[];
    if (!rawIds.every(isSafeProfileId)) {
      return noStoreJson({ ok: false, error: PROFILE_ID_ERROR }, 400);
    }
    const ids = [...new Set(rawIds)];

    if (
      !Array.isArray(body.urls) ||
      body.urls.length === 0 ||
      body.urls.length > BATCH_OPEN_URL_MAX_URLS
    ) {
      return noStoreJson(
        { ok: false, error: `urls must contain between 1 and ${BATCH_OPEN_URL_MAX_URLS} valid http:// or https:// addresses` },
        400,
      );
    }
    const parsedUrls: URL[] = [];
    const canonicalUrls: string[] = [];
    for (const entry of body.urls) {
      const validated = validateLaunchUrl(entry);
      if (!validated.ok) {
        return noStoreJson({ ok: false, error: validated.error }, 400);
      }
      parsedUrls.push(validated.url);
      canonicalUrls.push(validated.canonical);
    }

    let staggerMs: number;
    try {
      staggerMs = clampStaggerMs(body.staggerMs);
    } catch (error) {
      return noStoreJson({ ok: false, error: msg(error) }, 400);
    }

    const hosts = [...new Set(parsedUrls.map((u) => u.hostname))];
    const results: Array<{ id: string; ok: boolean; started?: boolean; error?: string }> = [];
    let succeededCount = 0;
    let failedCount = 0;

    for (let i = 0; i < ids.length; i++) {
      if (req.signal?.aborted) break;
      if (i > 0 && staggerMs > 0) {
        const shouldContinue = await sleepWithAbort(staggerMs, req.signal);
        if (!shouldContinue) break;
      }
      const id = ids[i]!;
      const profile = store.getProfile(id);
      if (!profile) {
        results.push({ id, ok: false, error: "no such profile" });
        failedCount++;
        continue;
      }
      const engine = profileEngine(profile);
      try {
        const hadLaunch = !!store.getLaunch(id);
        const started = await launcher.start(id, hadLaunch ? [] : canonicalUrls);
        if (started.reattached) {
          await launcher.navigate(started.ws, canonicalUrls, false);
        }
        if (ids.length === 1 && engine !== "firefox") {
          await launcher.bringToFront(id).catch(() => {});
        }
        recordProfileEvent(store, {
          profileId: id,
          eventType: "external.url_opened",
          status: "ok",
          actor: "user",
          summary: parsedUrls.length === 1
            ? `Opened external link (${hosts[0]}).`
            : `Opened ${parsedUrls.length} external links (${hosts.slice(0, 3).join(", ")}).`,
          detail: {
            host: hosts[0],
            hosts: hosts.slice(0, 10),
            urlCount: parsedUrls.length,
            startedProfile: !started.reattached,
            engine,
            batch: ids.length > 1,
          },
        });
        results.push({ id, ok: true, started: !started.reattached });
        succeededCount++;
      } catch (e) {
        const errorMessage = e instanceof BrowserLaunchError && e.guidance ? e.guidance : msg(e);
        results.push({ id, ok: false, error: errorMessage });
        failedCount++;
      }
    }

    return noStoreJson({ ok: true, succeededCount, failedCount, results });
  }

  const openUrl = pathname.match(/^\/ui\/api\/profiles\/([^/]+)\/open-url$/);
  if (openUrl && req.method === "POST") {
    const rejected = rejectUntrustedJsonMutation(req);
    if (rejected) return rejected;
    const decoded = safeDecodeIdParam(openUrl[1]!);
    if (!decoded.ok) return decoded.response;
    const id = decoded.id;
    let body: { url?: unknown };
    try {
      body = (await req.json()) as { url?: unknown };
    } catch {
      return Response.json({ ok: false, error: "URL must be a valid http:// or https:// address" }, { status: 400 });
    }
    const validated = validateLaunchUrl(body.url);
    if (!validated.ok) {
      return Response.json({ ok: false, error: validated.error }, { status: 400 });
    }
    const parsedUrl = validated.url;
    const profile = store.getProfile(id);
    if (!profile) return Response.json({ ok: false, error: "no such profile" }, { status: 404 });
    const canonicalUrl = validated.canonical;
    const engine = profileEngine(profile);
    try {
      const hadLaunch = !!store.getLaunch(id);
      const started = await launcher.start(id, hadLaunch ? [] : [canonicalUrl]);
      if (started.reattached) {
        await launcher.navigate(started.ws, [canonicalUrl], false);
      }
      if (engine !== "firefox") {
        await launcher.bringToFront(id).catch(() => {});
      }
      recordProfileEvent(store, {
        profileId: id,
        eventType: "external.url_opened",
        status: "ok",
        actor: "user",
        summary: `Opened external link (${parsedUrl.hostname}).`,
        detail: { host: parsedUrl.hostname, startedProfile: !started.reattached, engine },
      });
      return Response.json({ ok: true, id, url: canonicalUrl, started: !started.reattached, engine });
    } catch (e) {
      const errorMessage = e instanceof BrowserLaunchError && e.guidance ? e.guidance : msg(e);
      return Response.json({ ok: false, error: errorMessage }, { status: 500 });
    }
  }

  const totp = pathname.match(/^\/ui\/api\/profiles\/([^/]+)\/totp$/);
  if (totp && req.method === "GET") {
    const decoded = safeDecodeIdParam(totp[1]!);
    if (!decoded.ok) return decoded.response;
    const p = store.getProfile(decoded.id);
    if (!p) return noStoreJson({ ok: false, error: "no such profile" }, 404);
    const r = generateTotp(p.twofa ?? "");
    if (!r) return noStoreJson({ ok: true, code: null });
    return noStoreJson({ ok: true, code: r.code, secondsRemaining: r.secondsRemaining, period: r.period });
  }

  const reuse = pathname.match(/^\/ui\/api\/profiles\/([^/]*)\/reuse$/);
  if (reuse) {
    if (req.method !== "GET") {
      return Response.json(
        { ok: false, code: "method-not-allowed", error: "Source configuration is read-only. Use GET to prepare a new draft." },
        { status: 405, headers: { "Cache-Control": "no-store", Allow: "GET" } },
      );
    }
    let id: string;
    try {
      id = decodeURIComponent(reuse[1]!);
    } catch {
      return noStoreJson({ ok: false, code: "invalid-id", error: "The source environment ID is invalid." }, 400);
    }
    if (!isSafeProfileId(id)) {
      return noStoreJson({ ok: false, code: "invalid-id", error: "The source environment ID is invalid." }, 400);
    }
    const source = store.getProfile(id);
    if (!source) return noStoreJson({ ok: false, code: "not-found", error: "The source environment no longer exists." }, 404);
    if (isMobileUserAgent(source.ua)) {
      return noStoreJson({
        ok: false,
        code: "mobile-profile",
        error: "Convert this mobile profile to a desktop environment before reusing its settings.",
      }, 409);
    }
    const profile = reusableProfileView(source);
    if (!profile) {
      return noStoreJson({
        ok: false,
        code: "invalid-settings",
        error: "The source has legacy or unsupported settings. Create a new environment with reviewed settings instead.",
      }, 409);
    }
    return noStoreJson({ ok: true, profile });
  }

  const single = pathname.match(/^\/ui\/api\/profiles\/([^/]+)$/);
  if (single && req.method === "GET") {
    const decoded = safeDecodeIdParam(single[1]!);
    if (!decoded.ok) return decoded.response;
    const p = store.getProfile(decoded.id);
    if (!p) return noStoreJson({ ok: false, error: "no such profile" }, 404);
    return noStoreJson({ ok: true, profile: profileEditView(p) });
  }

  const upd = pathname.match(/^\/ui\/api\/profiles\/([^/]+)\/update$/);
  if (upd && req.method === "POST") {
    const rejected = rejectUntrustedJsonMutation(req);
    if (rejected) return rejected;
    const decoded = safeDecodeIdParam(upd[1]!);
    if (!decoded.ok) return decoded.response;
    const id = decoded.id;
    try {
      const body = (await req.json()) as { set?: unknown };
      const set = body.set && typeof body.set === "object" ? (body.set as Record<string, unknown>) : {};
      let p = store.getProfile(id);
      if (!p) return Response.json({ ok: false, error: "no such profile" }, { status: 404 });
      let previousGroup = p.group;
      const proxyChanged = applyEdits(p, set);

      if (proxyChanged && p.proxy && !("timezone" in set) && !p.timezoneManual) {
        const location = await lookupExitLocation(p.proxy, options.timezoneFetch);
        p = store.getProfile(id);
        if (!p) return Response.json({ ok: false, error: "no such profile" }, { status: 404 });
        previousGroup = p.group;
        applyEdits(p, set);
        if (location) {
          p.timezone = location.timezone;
          syncFirefoxTimezone(p);
        }
      }
      store.applyGroupExtensionDefaults(p, previousGroup, "extensions" in set);
      store.upsertProfile(p);
      if ("timezone" in set) store.setTimezone(id, p.timezone);
      if ("cores" in set) store.setHardware(id, p.hardware);
      const KNOWN_EDIT_FIELDS = new Set([
        "name", "group", "platform", "username", "password", "email", "emailPassword", "twofa",
        "resolution", "platformOs", "locale", "timezone", "fingerprintSeed", "cores",
        "proxy", "proxyType", "extensions", "tags", "notes", "customNo",
      ]);
      const fields = Object.keys(set).filter((key) => KNOWN_EDIT_FIELDS.has(key));
      if (proxyChanged) {
        recordProfileEvent(store, {
          profileId: id,
          eventType: "proxy.updated",
          status: "ok",
          actor: "user",
          summary: p.proxy ? "Updated saved proxy settings." : "Cleared saved proxy.",
          detail: { fields, hasProxy: !!p.proxy },
        });
      } else if (fields.length === 1 && fields[0] === "notes") {
        recordProfileEvent(store, {
          profileId: id,
          eventType: "notes.updated",
          status: "ok",
          actor: "user",
          summary: p.notes ? "Updated environment notes." : "Cleared environment notes.",
          detail: { fields: ["notes"], hasNotes: !!p.notes },
        });
      } else if (fields.length === 1 && fields[0] === "tags") {
        recordProfileEvent(store, {
          profileId: id,
          eventType: "tags.updated",
          status: "ok",
          actor: "user",
          summary: `Updated tags (${p.tags?.length ?? 0}).`,
          detail: { fields: ["tags"], tagCount: p.tags?.length ?? 0 },
        });
      } else if (fields.length === 1 && fields[0] === "group") {
        recordProfileEvent(store, {
          profileId: id,
          eventType: "group.changed",
          status: "ok",
          actor: "user",
          summary: p.group ? `Moved to group "${p.group}".` : "Removed from group.",
          detail: { fields: ["group"], group: p.group },
        });
      } else if (fields.length > 0) {
        recordProfileEvent(store, {
          profileId: id,
          eventType: "config.updated",
          status: "ok",
          actor: "user",
          summary: `Updated configuration fields: ${fields.join(", ")}.`,
          detail: { fields },
        });
      }
      return Response.json({ ok: true, ...(restartRequired(store, id)) });
    } catch (e) {
      const badInput = e instanceof ProfileTagsValidationError || e instanceof ProfileNotesValidationError;
      return Response.json({ ok: false, error: msg(e) }, { status: badInput ? 400 : 500 });
    }
  }

  const regenerateFp = pathname.match(/^\/ui\/api\/profiles\/([^/]+)\/regenerate-fingerprint$/);
  if (regenerateFp && req.method === "POST") {
    const rejected = rejectUntrustedJsonMutation(req);
    if (rejected) return rejected;
    const decoded = safeDecodeIdParam(regenerateFp[1]!);
    if (!decoded.ok) return decoded.response;
    const id = decoded.id;
    try {
      const body = await readOptionalJsonObject(req);
      const archetype = body.archetype !== undefined && String(body.archetype).trim() !== ""
        ? getPersonaArchetype(String(body.archetype).trim())
        : undefined;
      const alignLocale = body.alignLocale === true;
      const profile = store.getProfile(id);
      if (!profile) return Response.json({ ok: false, error: "no such profile" }, { status: 404 });
      if (store.getLaunch(id)) {
        return Response.json(
          { ok: false, error: "profile is currently open; close it before regenerating its fingerprint" },
          { status: 409 },
        );
      }
      const takenSeeds = collectWorkspaceSeeds(store);
      const receipt = regenerateProfileFingerprint(store, profile, { archetype, alignLocale, takenSeeds });
      return Response.json({ ok: true, ...receipt });
    } catch (e) {
      return Response.json({ ok: false, error: msg(e) }, { status: 400 });
    }
  }

  const convertMobile = pathname.match(/^\/ui\/api\/profiles\/([^/]+)\/convert-mobile$/);
  if (convertMobile && req.method === "POST") {
    const rejected = rejectCrossOriginMutation(req);
    if (rejected) return rejected;
    const decoded = safeDecodeIdParam(convertMobile[1]!);
    if (!decoded.ok) return decoded.response;
    const id = decoded.id;
    try {
      const p = store.getProfile(id);
      if (!p) return Response.json({ ok: false, error: "no such profile" }, { status: 404 });
      if (!isMobileUserAgent(p.ua)) return Response.json({ ok: true, changed: false });
      if (store.getLaunch(id)) {
        return Response.json({ ok: false, error: "profile is currently open; close it before converting its device persona" }, { status: 409 });
      }
      const conversion = convertMobilePersonaToDesktop(p);
      store.upsertProfile(conversion.profile);
      return Response.json({
        ok: true,
        changed: true,
        platform: conversion.platform,
        resolution: `${conversion.profile.screenWidth}x${conversion.profile.screenHeight}`,
        screenChanged: conversion.screenChanged,
      });
    } catch (e) {
      const error = msg(e);
      const status = /currently open|in use/i.test(error) ? 409 : 500;
      return Response.json({ ok: false, error }, { status });
    }
  }

  const action = pathname.match(/^\/ui\/api\/profiles\/([^/]+)\/(open|close|clear-cache)$/);
  if (action && req.method === "POST") {
    const rejected = rejectCrossOriginMutation(req);
    if (rejected) return rejected;
    const decoded = safeDecodeIdParam(action[1]!);
    if (!decoded.ok) return decoded.response;
    const id = decoded.id;
    const profile = store.getProfile(id);
    if (!profile) return Response.json({ ok: false, error: "no such profile" }, { status: 404 });
    try {
      if (action[2] === "open") {
        const r = await launcher.start(id);
        const warning = "warning" in r && typeof (r as { warning?: unknown }).warning === "string"
          ? (r as { warning: string }).warning
          : undefined;
        recordProfileEvent(store, {
          profileId: id,
          eventType: "launch.started",
          status: warning ? "warn" : "ok",
          actor: "user",
          summary: warning ? `Launched browser with warning: ${warning}` : "Launched browser environment.",
          detail: { engine: profileEngine(profile) },
          ...(warning ? { recoveryKind: "logs" as const } : {}),
        });
        return openResponse(profile, r);
      }
      if (action[2] === "close") {
        const launch = store.getLaunch(id);
        await launcher.captureLocalSession(id, CLOSE_SESSION_CAPTURE_OPTIONS);
        const stopped = await launcher.stop(id, launch ?? undefined);
        if (stopped) {
          recordProfileEvent(store, {
            profileId: id,
            eventType: "launch.stopped",
            status: "ok",
            actor: "user",
            summary: "Closed browser environment.",
            detail: { engine: profileEngine(profile) },
          });
          return Response.json({ ok: true });
        }
        recordProfileEvent(store, {
          profileId: id,
          eventType: "launch.stop_failed",
          status: "failed",
          actor: "user",
          summary: "Browser teardown could not be confirmed.",
          recoveryKind: "logs",
        });
        return Response.json({ ok: false, error: "browser teardown unconfirmed" }, { status: 500 });
      }
      const r = await launcher.clearCache(id);
      recordProfileEvent(store, {
        profileId: id,
        eventType: "cache.cleared",
        status: "ok",
        actor: "user",
        summary: "Cleared local browser cache.",
      });
      return Response.json({ ok: true, cleared: r.cleared });
    } catch (e) {
      const errorMessage = e instanceof BrowserLaunchError && e.guidance ? e.guidance : msg(e);
      if (action[2] === "open") {
        recordProfileEvent(store, {
          profileId: id,
          eventType: "launch.failed",
          status: "failed",
          actor: "user",
          summary: `Launch failed: ${errorMessage}`,
          recoveryKind: inferLaunchFailureRecoveryKind(errorMessage),
        });
      } else if (action[2] === "close") {
        recordProfileEvent(store, {
          profileId: id,
          eventType: "launch.stop_failed",
          status: "failed",
          actor: "user",
          summary: `Stop failed: ${errorMessage}`,
          recoveryKind: "logs",
        });
      }
      return Response.json(
        { ok: false, error: errorMessage },
        { status: 500 },
      );
    }
  }

  return null;
}
