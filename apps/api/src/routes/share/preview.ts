import { previewChannelId, type SharePreviewRow, sharePreviewAnswer } from "@shoutory/core/portal/share-view";
import type { MarksByProvider } from "@shoutory/core/portal/shown-extras";
import type { StorageDriver } from "@shoutory/core/storage";
import type { AppPool } from "@shoutory/db/pool";
import { z } from "zod";
import type { AuthService } from "../../auth/auth.js";
import { servePicture } from "../../channels/picture.js";
import { callDefiner } from "../../errors/definer-refusal.js";
import { type App, defineRoute } from "../../http/define-route.js";
import { requirePortal, withPortal } from "../../portal/session.js";
import { servedProfile } from "../media/library.js";
import { type CommentChallenge, spendComment } from "../portal/comments.js";
import { type Served, serveStored } from "../portal/media.js";

// The one post a preview link pins, its media and its comments. Every route answers only to a live preview session.
const mediaParams = z.strictObject({
  media_id: z.uuid().transform((id) => id.toLowerCase()),
  profile: servedProfile,
});
const commentBody = z.strictObject({
  body: z.string().trim().min(1).max(2000),
  name: z.string().trim().min(1).max(80),
});
const pictureParams = z.strictObject({ ref: z.coerce.number().int().nonnegative() });
const PREVIEW = "SELECT app.share_preview($1) AS view";
const refuse: CommentChallenge = async () => false;

export function registerSharePreview(
  app: App,
  auth: AuthService,
  pool: AppPool,
  providers: MarksByProvider,
  challenge: CommentChallenge = refuse,
): void {
  defineRoute(app, {
    method: "get",
    path: "/api/share/preview",
    policy: "portal",
    access: "none",
    handler: async ({ portal }) => {
      const session = await requirePortal(portal, "preview");
      const { view } = await withPortal(pool, session, (tx) =>
        callDefiner<{ view: SharePreviewRow }>(tx, PREVIEW, [session.workspaceId]),
      );
      return sharePreviewAnswer(view, providers);
    },
  });
  defineRoute(app, {
    method: "post",
    path: "/api/share/preview/comment",
    policy: "portal",
    access: "none",
    body: commentBody,
    status: 201,
    handler: async ({ c, portal, body }) => {
      const session = await requirePortal(portal, "preview");
      const who = { grantId: session.grantId, clientAddress: c.get("clientAddress") };
      await spendComment(auth, challenge, who, "share_comment");
      await withPortal(pool, session, (tx) =>
        callDefiner(tx, "SELECT app.share_preview_comment($1, $2, $3, $4, $5) AS made", [
          session.workspaceId,
          body.body,
          body.name,
          c.get("requestId"),
          auth.ipHmac(who.clientAddress),
        ]),
      );
      return { stored: true };
    },
  });
}

// The picture of a channel the link shows, under the number the page gives it.
function registerSharePicture(app: App, pool: AppPool, storage: StorageDriver): void {
  defineRoute(app, {
    method: "get",
    path: "/api/share/preview/picture/{ref}",
    policy: "portal",
    access: "none",
    params: pictureParams,
    handler: async ({ c, portal, params }) => {
      const session = await requirePortal(portal, "preview");
      const { key } = await withPortal(pool, session, async (tx) => {
        const { view } = await callDefiner<{ view: SharePreviewRow }>(tx, PREVIEW, [session.workspaceId]);
        const channel = previewChannelId(view, params.ref) ?? null;
        return callDefiner<{ key: string | null }>(tx, "SELECT app.share_preview_picture($1, $2) AS key", [
          session.workspaceId,
          channel,
        ]);
      });
      return servePicture(storage, key, c.req.raw);
    },
  });
}

export function registerShareMedia(app: App, pool: AppPool, storage: StorageDriver): void {
  registerSharePicture(app, pool, storage);
  defineRoute(app, {
    method: "get",
    path: "/api/share/media/{media_id}/{profile}",
    policy: "portal",
    access: "none",
    params: mediaParams,
    handler: async ({ c, portal, params: ids }) => {
      const session = await requirePortal(portal, "preview");
      const found = await withPortal(pool, session, (tx) =>
        callDefiner<Served>(tx, "SELECT * FROM app.share_media($1, $2, $3)", [
          session.workspaceId,
          ids.media_id,
          ids.profile,
        ]),
      );
      return serveStored(storage, found, ids.profile, c.req.raw);
    },
  });
}
