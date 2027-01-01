import { portalChannelId } from "@shoutory/core/portal/view-model";
import type { StorageDriver } from "@shoutory/core/storage";
import type { AppPool } from "@shoutory/db/pool";
import { z } from "zod";
import { servePicture } from "../../channels/picture.js";
import { callDefiner } from "../../errors/definer-refusal.js";
import { Refusal } from "../../errors/refusal.js";
import { type App, defineRoute } from "../../http/define-route.js";
import { requirePortal, withPortal } from "../../portal/session.js";
import { servedProfile, typeOf } from "../media/library.js";
import { rangedAnswer } from "../media/range.js";
import { readView } from "./review.js";

// A medium of a request the grant shows, as one of its copies; the original is never served here.
const params = z.strictObject({
  media_id: z.uuid().transform((id) => id.toLowerCase()),
  profile: servedProfile,
});

const pictureParams = z.strictObject({
  request_id: z.uuid().transform((id) => id.toLowerCase()),
  ref: z.coerce.number().int().nonnegative(),
});

// The picture of a channel of a request the grant shows, under the number the page gives it.
function registerPortalPicture(app: App, pool: AppPool, storage: StorageDriver): void {
  defineRoute(app, {
    method: "get",
    path: "/api/portal/review/{request_id}/picture/{ref}",
    policy: "portal",
    access: "none",
    params: pictureParams,
    handler: async ({ c, portal, params }) => {
      const session = await requirePortal(portal, "review");
      const { key } = await withPortal(pool, session, async (tx) => {
        const view = await readView(tx, session, params.request_id);
        return callDefiner<{ key: string | null }>(
          tx,
          "SELECT app.portal_review_picture($1, $2, $3) AS key",
          [session.workspaceId, params.request_id, portalChannelId(view, params.ref) ?? null],
        );
      });
      return servePicture(storage, key, c.req.raw);
    },
  });
}

export interface Served extends Record<string, unknown> {
  object_key: string;
  mime: string | null;
  byte_size: string;
  sha256: string;
}

export function registerPortalMedia(app: App, pool: AppPool, storage: StorageDriver): void {
  registerPortalPicture(app, pool, storage);
  defineRoute(app, {
    method: "get",
    path: "/api/portal/branding/logo",
    policy: "portal",
    access: "none",
    handler: async ({ c, portal }) => {
      const session = await requirePortal(portal, "review");
      const found = await withPortal(pool, session, (tx) =>
        callDefiner<Served>(tx, "SELECT * FROM app.portal_branding_logo($1)", [session.workspaceId]),
      );
      return serveStored(storage, found, "stripped", c.req.raw);
    },
  });
  defineRoute(app, {
    method: "get",
    path: "/api/portal/media/{media_id}/{profile}",
    policy: "portal",
    access: "none",
    params,
    handler: async ({ c, portal, params: ids }) => {
      const session = await requirePortal(portal, "review");
      const found = await withPortal(pool, session, (tx) =>
        callDefiner<Served>(tx, "SELECT * FROM app.portal_media($1, $2, $3)", [
          session.workspaceId,
          ids.media_id,
          ids.profile,
        ]),
      );
      return serveStored(storage, found, ids.profile, c.req.raw);
    },
  });
}

/**
 * The stored object of a medium a definer showed, whole or in the range asked for (a video player asks in parts), as a
 * download that no browser interprets.
 */
export async function serveStored(
  storage: StorageDriver,
  found: Served,
  profile: string,
  request: Request,
): Promise<Response> {
  const size = Number(found.byte_size);
  // Before any answer, so a HEAD or a 304 of a lost or cut object is refused too. The size alone: a player asks often.
  const stored = await storage.stat(found.object_key);
  if (stored === null || stored.size !== size) throw new Refusal("not_found", "media object is missing");
  const answer = await rangedAnswer(request, {
    size,
    sha256: found.sha256,
    headers: {
      "content-type": typeOf(profile, found.mime),
      "x-content-type-options": "nosniff",
      "cache-control": "private, no-cache",
    },
    open: (range) => storage.get(found.object_key, range ?? { start: 0, end: size - 1 }),
  });
  if (answer === null) throw new Refusal("not_found", "media object is missing");
  return answer;
}
