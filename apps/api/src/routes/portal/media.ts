import type { StorageDriver } from "@shoutory/core/storage";
import type { AppPool } from "@shoutory/db/pool";
import { z } from "zod";
import { Refusal } from "../../errors/refusal.js";
import { requirePortal, withPortal } from "../../portal/session.js";
import { type App, defineRoute } from "../define-route.js";
import { callDefiner } from "../definer-refusal.js";
import { typeOf } from "../media/library.js";

// A medium of a request the grant shows, as a thumbnail or a stripped copy; the original is never served here.
const params = z.strictObject({
  media_id: z.uuid().transform((id) => id.toLowerCase()),
  profile: z.enum(["thumb", "stripped"]),
});

export interface Served extends Record<string, unknown> {
  object_key: string;
  mime: string | null;
  byte_size: string;
  sha256: string;
}

export function registerPortalMedia(app: App, pool: AppPool, storage: StorageDriver): void {
  defineRoute(app, {
    method: "get",
    path: "/api/portal/branding/logo",
    policy: "portal",
    access: "none",
    handler: async ({ portal }) => {
      const session = await requirePortal(portal, "review");
      const found = await withPortal(pool, session, (tx) =>
        callDefiner<Served>(tx, "SELECT * FROM app.portal_branding_logo($1)", [session.workspaceId]),
      );
      return serveStored(storage, found, "stripped");
    },
  });
  defineRoute(app, {
    method: "get",
    path: "/api/portal/media/{media_id}/{profile}",
    policy: "portal",
    access: "none",
    params,
    handler: async ({ portal, params: ids }) => {
      const session = await requirePortal(portal, "review");
      const found = await withPortal(pool, session, (tx) =>
        callDefiner<Served>(tx, "SELECT * FROM app.portal_media($1, $2, $3)", [
          session.workspaceId,
          ids.media_id,
          ids.profile,
        ]),
      );
      return serveStored(storage, found, ids.profile);
    },
  });
}

/** The stored object of a medium a definer showed, in full, as a download that no browser interprets. */
export async function serveStored(
  storage: StorageDriver,
  found: Served,
  profile: "thumb" | "stripped",
): Promise<Response> {
  const size = Number(found.byte_size);
  const head = await storage.head(found.object_key);
  if (head === null || head.size !== size) throw new Refusal("not_found", "media object is missing");
  const body = await storage.get(found.object_key, { start: 0, end: size - 1 });
  if (body === null) throw new Refusal("not_found", "media object is missing");
  return new Response(body, {
    status: 200,
    headers: {
      "content-type": typeOf(profile, found.mime),
      "content-length": String(size),
      "x-content-type-options": "nosniff",
      etag: `"${found.sha256}"`,
      "cache-control": "private, no-cache",
    },
  });
}
