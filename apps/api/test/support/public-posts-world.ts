import { randomUUID } from "node:crypto";
import { permissionsOfScopes, type Scope } from "@shoutory/core/authz/scopes";
import { SealedSecret } from "@shoutory/core/crypto";
import type { StorageDriver } from "@shoutory/core/storage";
import { withUser } from "@shoutory/db/context/scope";
import { type Manifest, manifestSchema } from "@shoutory/provider-sdk/manifest";
import { fixtureOAuthManifest } from "@shoutory/testkit/fixture-oauth/manifest";
import { createFixtureAdapter } from "@shoutory/testkit/fixture-provider/adapter";
import { generateApiKey, keyDigest } from "../../src/auth/api-key.js";
import type { S3Multipart } from "../../src/storage/s3-driver.js";
import { type Fixture, type FixtureOptions, PEPPER, startFixture } from "../integration/auth/harness.js";
import { addWorkspaceMember, seedChannel, seedOrganization, seedWorkspace, signedUser } from "./tenancy.js";

// The world of the public post route tests: an organization with a workspace, its Owner and Editor, a connected
// channel, and a foreign organization of its own. Posts are made through the web route by a session, and keys are
// minted through the definer, so a test reaches the public routes with exactly the key it names.
export const CANARY = "provider-refs-canary-1";
const manifest = manifestSchema.parse({
  ...fixtureOAuthManifest,
  providerDefault: { max_length: 280, sensitive: false, tag: "x" },
  actionWindows: { edit: 3600, delete: 3600 },
});

export type User = { id: string; cookie: string };
export interface World {
  fx: Fixture;
  org: string;
  ws: string;
  other: string;
  channel: string;
  otherChannel: string;
  owner: User;
  editor: User;
  foreign: User;
}

type MoreNetworks = Readonly<Record<string, { counting: object; limits: object }>>;

/** The fixture network, and each other one as what its manifest counts and limits otherwise. */
function networks(first: Manifest, more: MoreNetworks = {}) {
  const of = (manifest: Manifest) => ({
    adapter: createFixtureAdapter({ baseUrl: "http://127.0.0.1:1", clientId: "c" }),
    manifest,
  });
  const others = Object.entries(more).map(([id, stated]) => {
    // A limit named as undefined is one this network does not state.
    const merged = Object.entries({ ...first.limits, ...stated.limits });
    const limits = Object.fromEntries(merged.filter(([, value]) => value !== undefined));
    return [id, of(manifestSchema.parse({ ...first, id, counting: stated.counting, limits }))];
  });
  return { fixture_oauth: of(first), ...Object.fromEntries(others) };
}

export async function startWorld(
  o: {
    storage?: StorageDriver;
    multipart?: S3Multipart;
    shortenerFetch?: FixtureOptions["shortenerFetch"];
    /** Counts a link by its own length, so a shortened link changes the text a post is frozen with. */
    plainLinkCounting?: boolean;
    /** The channel's network shows the card of a link. */
    linkCards?: boolean;
    /** The clock the app reads; absent, the real one. */
    now?: () => number;
    originPolicy?: FixtureOptions["originPolicy"];
    webhooks?: FixtureOptions["webhooks"];
    publicOrigin?: string;
    mediaImportFetch?: FixtureOptions["mediaImportFetch"];
    presigner?: FixtureOptions["presigner"];
    mcpDeadlineMs?: FixtureOptions["mcpDeadlineMs"];
    ai?: FixtureOptions["ai"];
    moreNetworks?: MoreNetworks;
  } = {},
): Promise<World> {
  const channelManifest = manifestSchema.parse({
    ...manifest,
    ...(o.plainLinkCounting ? { counting: { unit: "graphemes" } } : {}),
    ...(o.linkCards ? { capabilities: [...manifest.capabilities, "link_card"] } : {}),
  });
  const fx = await startFixture({
    ...(o.now ? { now: o.now } : {}),
    ...(o.originPolicy ? { originPolicy: o.originPolicy } : {}),
    ...(o.shortenerFetch ? { shortenerFetch: o.shortenerFetch } : {}),
    ...(o.storage ? { storage: o.storage } : {}),
    ...(o.multipart ? { multipart: o.multipart } : {}),
    ...(o.webhooks ? { webhooks: o.webhooks } : {}),
    ...(o.publicOrigin ? { publicOrigin: o.publicOrigin } : {}),
    ...(o.mediaImportFetch ? { mediaImportFetch: o.mediaImportFetch } : {}),
    ...(o.presigner ? { presigner: o.presigner } : {}),
    ...(o.mcpDeadlineMs ? { mcpDeadlineMs: o.mcpDeadlineMs } : {}),
    ...(o.ai ? { ai: o.ai } : {}),
    channels: {
      providers: networks(channelManifest, o.moreNetworks),
      fetch,
      pepper: new SealedSecret(PEPPER),
    },
  });
  const owner = await signedUser(fx, "pubapi-owner");
  const editor = await signedUser(fx, "pubapi-editor");
  const foreign = await signedUser(fx, "pubapi-foreign");
  const org = await seedOrganization(fx, owner.id);
  const ws = await seedWorkspace(fx, org);
  const other = await seedWorkspace(fx, await seedOrganization(fx, foreign.id));
  await addWorkspaceMember(fx, ws, owner.id, "owner");
  await addWorkspaceMember(fx, ws, editor.id, "editor");
  await addWorkspaceMember(fx, other, foreign.id, "owner");
  return {
    fx,
    org,
    ws,
    other,
    owner,
    editor,
    foreign,
    channel: await seedChannel(fx, ws, "connected", "pubapi-c1", "fixture_oauth"),
    otherChannel: await seedChannel(fx, other, "connected", "pubapi-c2", "fixture_oauth"),
  };
}

export interface Minted {
  id: string;
  key: string;
}
export async function mintKey(
  w: Pick<World, "fx" | "org" | "ws" | "owner">,
  scopes: Scope[],
  o: { creator?: User; workspaces?: string[] } = {},
): Promise<Minted> {
  const made = generateApiKey();
  const creator = o.creator ?? w.owner;
  const found = await withUser(w.fx.db.pool("app"), creator.id, (tx) =>
    tx.query(
      `SELECT app.create_api_key(organization_id => $1, name => 'public posts test', scopes => $2, permissions => $3,
         workspace_ids => $4, expires_at => NULL, never_expires_reason => 'a key made for a test', public_id => $5,
         secret_hmac => $6, request_id => 'req-public-posts', ip_hmac => decode(repeat('01', 32), 'hex')) AS id`,
      [
        w.org,
        scopes,
        permissionsOfScopes(scopes),
        o.workspaces ?? [w.ws],
        made.publicId,
        keyDigest(new SealedSecret(PEPPER), made.secret),
      ],
    ),
  );
  const id = found.rows[0]?.id as string;
  // A new key may write drafts and schedule up to three posts a day; the tests of other behaviour must meet neither limit.
  await w.fx.admin((a) =>
    a.query(
      "UPDATE app.agent_policies SET daily_post_cap = 1000, allowed_kinds = ARRAY['create_draft', 'schedule', 'publish_now', 'delete'] WHERE api_key_id = $1",
      [id],
    ),
  );
  return { id, key: made.key };
}

export const bearer = (key: string) => ({ authorization: `Bearer ${key}` });
export const variantOf = (channel: string, text = "hello") => ({
  channel_id: channel,
  locale: null,
  post_type: "text",
  text,
  parts: [],
  settings: {},
  media: [],
});
export const postsPath = (workspace: string, rest = "") => `/api/v1/workspaces/${workspace}/posts${rest}`;

let peerNo = 0;
export const send = (
  w: World,
  method: string,
  path: string,
  o: { body?: unknown; headers?: Record<string, string> } = {},
) =>
  w.fx.request(path, {
    method,
    peer: `198.51.100.${(++peerNo % 250) + 1}`,
    headers: o.headers ?? {},
    keyless: true,
    ...(o.body === undefined ? {} : { body: o.body }),
  });
export const idem = () => ({ "idempotency-key": `pubapi-${randomUUID()}` });
// Without its request id, which is different on every answer, so two refusals of one kind compare equal.
export const errorOf = async (answer: Response) => {
  const { error } = (await answer.clone().json()) as {
    error?: { code: string; message?: string; details?: Record<string, unknown>; requestId?: string };
  };
  if (!error) return undefined;
  const { requestId: _requestId, ...rest } = error;
  return rest;
};
export const dataOf = async (answer: Response) =>
  ((await answer.clone().json()) as { data: Record<string, unknown> }).data;

export type Stage = "draft" | "scheduled" | "published";
export interface Planted {
  post: string;
  version: string;
  variant: string;
  workspace: string;
}

// The post is made through the web route by a session, then moved to the stage by plain SQL.
export async function plantPost(
  w: World,
  stage: Stage,
  o: { workspace?: string; channel?: string; author?: User } = {},
): Promise<Planted> {
  const workspace = o.workspace ?? w.ws;
  const channel = o.channel ?? (workspace === w.ws ? w.channel : w.otherChannel);
  const author = o.author ?? (workspace === w.ws ? w.editor : w.foreign);
  const made = await send(w, "POST", postsPath(workspace), {
    headers: { cookie: author.cookie, ...idem() },
    body: { draft: { variants: [variantOf(channel)] } },
  });
  const created = await dataOf(made);
  const p: Planted = {
    post: created.id as string,
    version: created.version_id as string,
    variant: "",
    workspace,
  };
  await w.fx.admin(async (client) => {
    p.variant = (
      await client.query("SELECT id FROM app.post_variants WHERE post_id = $1", [p.post])
    ).rows[0].id;
    if (stage === "draft") return;
    const settled = stage === "published";
    await client.query("BEGIN");
    await client.query("SET LOCAL session_replication_role = replica");
    await client.query(
      `UPDATE app.post_variants SET schedule_state = $2, frozen_version_id = $3, local_due = '2099-01-05 09:00',
         due_tz = 'UTC', due_at = $4::timestamptz, external_id = CASE WHEN $5 THEN 'remote-1' END,
         presence = 'present', published_at = CASE WHEN $5 THEN now() - interval '5 minutes' END WHERE id = $1`,
      [
        p.variant,
        settled ? "settled" : "scheduled",
        p.version,
        settled ? new Date(Date.now() - 600_000) : new Date("2099-01-05T09:00:00Z"),
        settled,
      ],
    );
    await client.query("UPDATE app.posts SET status = $2 WHERE id = $1", [
      p.post,
      settled ? "published" : "scheduled",
    ]);
    await client.query("COMMIT");
    if (settled) await plantOperation(w, p, channel, "published");
  });
  return p;
}

export async function plantOperation(w: World, p: Planted, channel: string, state: string): Promise<string> {
  return w.fx.admin(async (client) => {
    await client.query("BEGIN");
    await client.query("SET LOCAL session_replication_role = replica");
    const made = await client.query(
      `INSERT INTO app.operations (workspace_id, variant_id, channel_id, provider_id, queue, kind, state, effect,
         last_actor, due_at, next_attempt_at, lateness_deadline, idempotency_marker, frozen_version_id,
         frozen_snapshot_hash, requested_by, lease_seconds, fencing_token, part_index, provider_refs)
       VALUES ($1, $2, $3, 'fixture_oauth', 'publish.fixture_oauth', 'publish', $4, 'confirmed', 'S',
         now() - interval '2 minutes', now() - interval '1 minute', now() + interval '2 hours', $5, $6,
         decode(repeat('ab', 32), 'hex'), (SELECT author_id FROM app.posts WHERE id = $7), 60, 1, 0, $8::jsonb)
       RETURNING id`,
      [
        p.workspace,
        p.variant,
        channel,
        state,
        `pubapi-${randomUUID()}`,
        p.version,
        p.post,
        JSON.stringify({ canary: CANARY }),
      ],
    );
    await client.query("COMMIT");
    return made.rows[0].id as string;
  });
}
