import { isSafeProfileId } from "./profile-id.ts";
import { recordProfileEvent } from "./profile-timeline.ts";
import type { Launcher } from "./launcher.ts";
import type { ProfileStore } from "./store.ts";
import type { UiRuntimeOptions } from "./ui.ts";
import type { TrashMutationResult, TrashProfileView } from "./proxy-tools-types.ts";

export async function handleTrashRequest(req: Request, launcher: Launcher, store: ProfileStore, options: UiRuntimeOptions): Promise<Response> {
  const json = (body: unknown, status = 200) => Response.json(body, { status, headers: { "Cache-Control": "no-store" } });
  const current = () => !req.signal.aborted;
  try {
    if (!current()) return json({ ok: false, error: "Operation cancelled" }, 409);
    const path = new URL(req.url).pathname;
    if (req.method === "GET" && path === "/ui/api/trash") {
      const profiles: TrashProfileView[] = store.listTrashed().map((p) => ({ ...p, canRestore: true, canPurge: true }));
      return json({ ok: true, profiles });
    }
    if (req.method !== "POST" || !["/ui/api/trash/restore", "/ui/api/trash/purge"].includes(path)) return json({ ok: false, error: "Unknown Trash operation" }, 404);
    const body = await req.json().catch(() => null);
    if (!Array.isArray(body?.ids) || !body.ids.length || body.ids.some((id: unknown) => typeof id !== "string" || !isSafeProfileId(id))) return json({ ok: false, error: "Select profiles in Trash" }, 400);
    const purge = path.endsWith("/purge");
    const ids = [...new Set<string>(body.ids)];
    const revisions = new Map(ids.map(id => [id, store.getTrashEntryRevision(id)]));
    const results: TrashMutationResult["results"] = [];
    const mutate = async (id: string): Promise<TrashMutationResult["results"][number]> => {
      if (!current()) return { id, status: "failed", code: "cancelled" };
      try {
        const revision = revisions.get(id);
        if (!revision) return { id, status: "failed", code: "not_in_trash" };
        await launcher.cacheCleanupSettled(id);
        if (!current()) return { id, status: "failed", code: "cancelled" };
        return store.withTransaction<TrashMutationResult["results"][number]>(() => {
          if (store.getTrashEntryRevision(id) !== revision) return { id, status: "failed", code: "not_in_trash" };
          if (launcher.profileDeletionBlocked(id)) return { id, status: "failed", code: "profile_open" };
          if (purge) {
            if (!launcher.removeUserDataDir(id)) throw new Error("cleanup refused");
            store.deleteProfile(id);
          } else {
            store.restoreProfile(id);
            recordProfileEvent(store, { profileId: id, eventType: "profile.restored", status: "ok", summary: "Restored environment from Trash." });
          }
          return { id, status: purge ? "purged" : "restored" };
        }, "immediate");
      } catch {
        return { id, status: "failed", code: "operation_failed" };
      }
    };
    for (const id of ids) results.push(await mutate(id));
    if (!current()) return json({ ok: false, error: "Operation cancelled" }, 409);
    return json({ ok: true, results } satisfies TrashMutationResult);
  } catch {
    return json({ ok: false, error: "Trash could not be updated. Refresh and try again." }, 500);
  }
}
