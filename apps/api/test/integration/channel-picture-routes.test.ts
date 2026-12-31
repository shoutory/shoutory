import { createHash, randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { StorageDriver } from "@shoutory/core/storage";
import { manifestSchema } from "@shoutory/provider-sdk/manifest";
import { fixtureOAuthManifest } from "@shoutory/testkit/fixture-oauth/manifest";
import { createFixtureAdapter } from "@shoutory/testkit/fixture-provider/adapter";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createFsDriver } from "../../src/storage/fs-driver.js";
import { seedFrozenVersion } from "../support/ledger-seed.js";
import { goodPicture, serve } from "../support/picture-net.js";
import { type Pictured, picturedProvider } from "../support/pictured-connect.js";
import { cookieNamed, DEVICE_COOKIE, plantPortal } from "../support/portal.js";
import { plantShare, plantShared, postShareOpen, SHARE_MEDIA, SHARE_PREVIEW } from "../support/share.js";
import {
  addWorkspaceMember,
  seedChannel,
  seedOrganization,
  seedWorkspace,
  signedUser,
  unique,
} from "../support/tenancy.js";
import { type Fixture, freshPeer, startFixture } from "./auth/harness.js";

type User = { id: string; cookie: string };
type Db = Parameters<Parameters<Fixture["admin"]>[0]>[0];
let fx: Fixture;
let pictured: Pictured;
let storage: StorageDriver;
let storageDir: string;
let org: string;
let owner: User;
let viewer: User;
let stranger: User;

const manifest = manifestSchema.parse({
  ...fixtureOAuthManifest,
  providerDefault: { max_length: 280, sensitive: false, tag: "x" },
});

beforeAll(async () => {
  storageDir = await mkdtemp(join(tmpdir(), "shoutory-channel-pictures-"));
  storage = createFsDriver(storageDir);
  pictured = await picturedProvider();
  const { mediaImportFetch, channels } = pictured.options();
  const adapter = createFixtureAdapter({ baseUrl: "http://127.0.0.1:1", clientId: "c" });
  fx = await startFixture({
    storage,
    mediaImportFetch,
    channels: { ...channels, providers: { ...channels.providers, fixture_oauth: { adapter, manifest } } },
  });
  owner = await signedUser(fx, "picture-owner");
  viewer = await signedUser(fx, "picture-viewer");
  stranger = await signedUser(fx, "picture-stranger");
  org = await seedOrganization(fx, owner.id);
}, 90_000);
afterAll(async () => {
  await pictured.close();
  await fx.close();
  await rm(storageDir, { recursive: true, force: true });
});

const get = (cookie: string | undefined, path: string) =>
  fx.request(path, { headers: cookie === undefined ? {} : { cookie } });
const memberPath = (ws: string, channel: string) => `/api/v1/workspaces/${ws}/channels/${channel}/picture`;
const bytesOf = async (answer: Response) => Buffer.from(await answer.arrayBuffer());
/** What two refusals are compared on: the status and the code, not the id of the call. */
const refusal = async (answer: Response) => {
  const seen = (await answer.json()) as { error?: { code: string } };
  return [answer.status, seen.error?.code];
};

/** A workspace with one channel connected for real, and the picture its members read. */
async function connected() {
  const ws = await seedWorkspace(fx, org);
  await addWorkspaceMember(fx, ws, owner.id, "owner");
  await addWorkspaceMember(fx, ws, viewer.id, "viewer");
  pictured.net.answer("/good.png", serve(await goodPicture(), "image/png"));
  const { channel } = await pictured.connect(fx, owner.cookie, ws, pictured.net.url("/good.png"));
  const read = await get(viewer.cookie, memberPath(ws, channel));
  expect(read.status).toBe(200);
  return { ws, channel, picture: await bytesOf(read) };
}

/** Gives a planted channel of the same workspace the kept picture of the connected one. */
const lend = (from: string, to: string) =>
  fx.admin((c) =>
    c.query(
      `UPDATE app.channels SET picture_key = (SELECT picture_key FROM app.channels WHERE id = $1)
       WHERE id = $2`,
      [from, to],
    ),
  );

async function thumb(ws: string, version: string) {
  const media = randomUUID();
  const stored = Buffer.from("not a real picture, only bytes");
  const key = `ws/${ws}/${media}/thumb`;
  await storage.put(key, new Blob([new Uint8Array(stored)]).stream(), 1_000);
  const sha = createHash("sha256").update(stored).digest();
  await fx.admin(async (client) => {
    await client.query(
      `INSERT INTO app.media_assets (id, workspace_id, object_key, file_name, mime, byte_size, sha256, state,
         source, created_by)
       VALUES ($1, $2, $3, 'a.png', 'image/png', 10, $4, 'ready', 'upload', $5)`,
      [media, ws, `ws/${ws}/${media}`, sha, owner.id],
    );
    await client.query(
      `INSERT INTO app.media_derivatives (workspace_id, media_id, profile, object_key, state, sha256, byte_size)
       VALUES ($1, $2, 'thumb', $3, 'ready', $4, $5)`,
      [ws, media, key, sha, stored.length],
    );
    await client.query(
      `UPDATE app.post_versions SET snapshot = jsonb_set(snapshot, '{draft,variants,0,media}', $2::jsonb)
       WHERE id = $1`,
      [version, JSON.stringify([{ media_id: media, alt_text: null, crop: null }])],
    );
  });
  return media;
}

describe("a member, a review link and a preview link read the picture of the channels they show, and no other reader or channel", () => {
  it("a member reads it, and nobody outside the workspace or through another one", async () => {
    const mine = await connected();
    const theirs = await connected();
    const outsider = await get(stranger.cookie, memberPath(mine.ws, mine.channel));
    const media = `/api/v1/workspaces/${mine.ws}/media/${randomUUID()}/derivatives/thumb`;
    expect(await refusal(outsider)).toEqual(await refusal(await get(stranger.cookie, media)));
    expect((await get(undefined, memberPath(mine.ws, mine.channel))).status).toBe(401);
    expect((await get(owner.cookie, memberPath(mine.ws, theirs.channel))).status).toBe(404);
  }, 60_000);
});

async function previewed() {
  const made = await connected();
  const content = await plantShared(fx, org, owner.id, { workspace: made.ws });
  await lend(made.channel, content.channel);
  const share = await plantShare(fx, made.ws, owner.id, "preview", {
    item: { post: content.post, version: content.version },
  });
  const { response } = await postShareOpen(fx, share.token, "preview", { peer: freshPeer() });
  const cookie = `${DEVICE_COOKIE}=${cookieNamed(response, DEVICE_COOKIE)?.value}`;
  const answer = (await (await get(cookie, SHARE_PREVIEW)).json()) as {
    data: { variants: { ref: number }[] };
  };
  const path = (ref: number) => `/api/share/preview/picture/${ref}`;
  return { ...made, share, cookie, ref: answer.data.variants[0]?.ref ?? -1, path };
}

describe("the picture of a channel a preview link shows", () => {
  it("is served to the link's browser, and refused as its media are", async () => {
    const seen = await previewed();
    const served = await get(seen.cookie, seen.path(seen.ref));
    expect(served.status).toBe(200);
    expect((await bytesOf(served)).equals(seen.picture)).toBe(true);
    const media = `${SHARE_MEDIA}/${randomUUID()}/thumb`;
    const outside = await get(seen.cookie, seen.path(99));
    expect(await refusal(outside)).toEqual(await refusal(await get(seen.cookie, media)));
    const signedOut = await get(undefined, seen.path(seen.ref));
    expect(await refusal(signedOut)).toEqual(await refusal(await get(undefined, media)));
    await fx.admin((c) =>
      c.query("UPDATE app.share_links SET revoked_at = now() WHERE id = $1", [seen.share.link]),
    );
    const revoked = await get(seen.cookie, seen.path(seen.ref));
    expect(await refusal(revoked)).toEqual(await refusal(await get(seen.cookie, media)));
    expect(revoked.status).toBeGreaterThanOrEqual(400);
  }, 60_000);
});

/** The cookie of a browser that opened a calendar link of the workspace. */
async function calendarSession(ws: string) {
  const share = await plantShare(fx, ws, owner.id, "calendar");
  const { response } = await postShareOpen(fx, share.token, "calendar", { peer: freshPeer() });
  const device = cookieNamed(response, DEVICE_COOKIE)?.value;
  expect(device).toEqual(expect.any(String));
  return `${DEVICE_COOKIE}=${device}`;
}

describe("a session of one kind reads no picture of another kind", () => {
  it("gives a calendar link and a review no preview picture, and a preview link no review picture", async () => {
    const seen = await previewed();
    const review = await reviewed();
    expect((await get(seen.cookie, seen.path(seen.ref))).status).toBe(200);
    expect((await get(review.cookie, review.path(review.request))).status).toBe(200);
    const media = `${SHARE_MEDIA}/${randomUUID()}/thumb`;
    for (const cookie of [await calendarSession(seen.ws), review.cookie]) {
      const answer = await get(cookie, seen.path(seen.ref));
      expect(answer.status).toBeGreaterThanOrEqual(400);
      expect(await refusal(answer)).toEqual(await refusal(await get(cookie, media)));
    }
    const answer = await get(seen.cookie, review.path(review.request));
    const unknown = `/api/portal/media/${randomUUID()}/thumb`;
    expect(answer.status).toBeGreaterThanOrEqual(400);
    expect(await refusal(answer)).toEqual(await refusal(await get(seen.cookie, unknown)));
  }, 90_000);
});

/** One open request for the client's review on a new channel of the workspace. */
async function plantRequest(client: Db, w: { ws: string; contact: string; grant: string; channel: string }) {
  const id = async (sql: string, params: unknown[]) => (await client.query(sql, params)).rows[0].id as string;
  const policy = await id("INSERT INTO app.approval_policies (workspace_id) VALUES ($1) RETURNING id", [
    w.ws,
  ]);
  const step = await id(
    `INSERT INTO app.approval_policy_steps (workspace_id, policy_id, step_no, kind, min_approvals)
     VALUES ($1, $2, 1, 'portal', 1) RETURNING id`,
    [w.ws, policy],
  );
  await client.query(
    "INSERT INTO app.approval_step_portal_contacts (workspace_id, step_id, portal_contact_id) VALUES ($1, $2, $3)",
    [w.ws, step, w.contact],
  );
  const post = await id(
    "INSERT INTO app.posts (workspace_id, author_kind, author_id, status) VALUES ($1, 'user', $2, 'in_review') RETURNING id",
    [w.ws, owner.id],
  );
  const version = await seedFrozenVersion(client, w.ws, post, w.channel);
  const variant = await id(
    `INSERT INTO app.post_variants (workspace_id, post_id, channel_id, schedule_state, due_at, local_due, due_tz,
       frozen_version_id)
     VALUES ($1, $2, $3, 'needs_approval', now() + interval '1 day', '2099-06-01 09:00', 'UTC', $4) RETURNING id`,
    [w.ws, post, w.channel, version],
  );
  const fingerprint = (
    await client.query("SELECT app.approval_fingerprint_for($1, $2, 'publish', NULL) AS fp", [w.ws, variant])
  ).rows[0].fp as string;
  const request = await id(
    `INSERT INTO app.approval_requests (workspace_id, post_id, version_id, kind, policy_id, policy_version, step_plan,
       state, variant_fingerprints, requested_by)
     VALUES ($1, $2, $3, 'publish', $4, 1, $5::jsonb, 'open', $6::jsonb, $7) RETURNING id`,
    [
      w.ws,
      post,
      version,
      policy,
      JSON.stringify([{ step_no: 1, kind: "portal", min_approvals: 1, contacts: [w.contact] }]),
      JSON.stringify({ [variant]: fingerprint }),
      owner.id,
    ],
  );
  await client.query(
    `INSERT INTO app.client_review_items (workspace_id, grant_id, post_id, version_id, expires_at)
     SELECT $1, g.id, $2, $3, g.expires_at FROM app.portal_grants g WHERE g.id = $4`,
    [w.ws, post, version, w.grant],
  );
  return { request, version };
}

async function reviewed() {
  const made = await connected();
  const world = await plantPortal(fx, org, owner.id, { workspace: made.ws, state: "consumed" });
  const channel = await seedChannel(fx, made.ws, "connected", unique("reviewed"), "fixture_oauth");
  await lend(made.channel, channel);
  const planted = await fx.admin((client) =>
    plantRequest(client, { ws: made.ws, contact: world.contact, grant: world.grant, channel }),
  );
  const media = await thumb(made.ws, planted.version);
  const cookie = `${DEVICE_COOKIE}=${world.device}`;
  const answer = (await (await get(cookie, `/api/portal/review/${planted.request}`)).json()) as {
    data: { variants: { ref: number }[] };
  };
  const ref = answer.data.variants[0]?.ref ?? -1;
  const path = (request: string, at = ref) => `/api/portal/review/${request}/picture/${at}`;
  return { ...made, ...planted, world, cookie, media: `/api/portal/media/${media}/thumb`, path };
}

describe("the picture of a channel a client's review shows", () => {
  it("is served to the reviewer, and for no other place, request or workspace", async () => {
    const mine = await reviewed();
    const theirs = await reviewed();
    const served = await get(mine.cookie, mine.path(mine.request));
    expect(served.status).toBe(200);
    expect((await bytesOf(served)).equals(mine.picture)).toBe(true);
    const unknown = `/api/portal/media/${randomUUID()}/thumb`;
    for (const path of [mine.path(mine.request, 99), mine.path(theirs.request), mine.path(randomUUID())]) {
      expect(await refusal(await get(mine.cookie, path)), path).toEqual(
        await refusal(await get(mine.cookie, unknown)),
      );
    }
  }, 60_000);

  it.each(["approved", "withdrawn", "revoked"])(
    "answers as the page's media do once %s",
    async (end) => {
      const seen = await reviewed();
      expect((await get(seen.cookie, seen.path(seen.request))).status).toBe(200);
      expect((await get(seen.cookie, seen.media)).status).toBe(200);
      await fx.admin((c) =>
        end === "revoked"
          ? c.query("UPDATE app.portal_grants SET revoked_at = now() WHERE id = $1", [seen.world.grant])
          : c.query("UPDATE app.approval_requests SET state = $2 WHERE id = $1", [seen.request, end]),
      );
      const picture = await get(seen.cookie, seen.path(seen.request));
      expect(picture.status).toBe((await get(seen.cookie, seen.media)).status);
    },
    60_000,
  );
});
