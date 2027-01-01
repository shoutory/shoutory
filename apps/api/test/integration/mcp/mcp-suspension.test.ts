import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { withSystem } from "@shoutory/db/context/system";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createFsDriver } from "../../../src/storage/fs-driver.js";
import { png } from "../../support/images.js";
import { call, keyFor, type McpWorld, startMcpWorld } from "../../support/mcp-world.js";
import { API, issue, MCP, seedClient } from "../../support/oauth-world.js";
import {
  bearer,
  idem,
  plantPost,
  postsPath,
  send,
  type User,
  variantOf,
} from "../../support/public-posts-world.js";
import { addOrganizationMember, addWorkspaceMember, signedUser } from "../../support/tenancy.js";
import { versionRead } from "../../support/version-read.js";

let w: McpWorld;
let dir: string;
let operator: User;
beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), "shoutory-mcp-suspension-"));
  w = await startMcpWorld({ storage: createFsDriver(dir) });
  operator = await signedUser(w.fx, "suspension-operator");
  await w.fx.admin((c) =>
    c.query("INSERT INTO app.instance_admins (user_id, granted_by) VALUES ($1, $2)", [
      operator.id,
      randomUUID(),
    ]),
  );
}, 120_000);
afterAll(async () => {
  await w.fx.close();
  await rm(dir, { recursive: true, force: true });
});

const suspend = async (who: User, suspended: boolean) => {
  const answer = await send(w, "POST", `/api/v1/admin/users/${who.id}/suspension`, {
    headers: { cookie: operator.cookie, ...idem() },
    body: { suspended },
  });
  expect(answer.status).toBe(200);
};

// Opens an upload link: the link is made when the use is prepared and opened when it is used.
async function uploadLink(key: string): Promise<() => Promise<number>> {
  const bytes = await png();
  const made = await call(w, key, "create_upload_link", {
    workspace_id: w.ws,
    filename: "photo.png",
    content_type: "image/png",
    size_bytes: bytes.length,
  });
  return async () =>
    (
      await w.fx.app.request(
        String(made.data?.upload_url),
        {
          method: "PUT",
          headers: { "content-type": "image/png", "content-length": String(bytes.length) },
          body: bytes,
        },
        { incoming: { socket: { remoteAddress: "198.51.100.201" } } },
      )
    ).status;
}

const readsMe = async (key: string) => async () =>
  (await send(w, "GET", "/api/v1/me", { headers: bearer(key) })).status;
const writesOverRest = async (key: string) => async () =>
  (
    await send(w, "POST", postsPath(w.ws), {
      headers: { ...bearer(key), ...idem() },
      body: { draft: { variants: [variantOf(w.channel)] } },
    })
  ).status;
const listsOverMcp = async (key: string) => async () =>
  (await call(w, key, "list_posts", { workspace_id: w.ws })).status;

type Use = () => Promise<number>;
type Prepare = () => Promise<Use>;

const withKey =
  (prepare: (key: string) => Promise<Use>) =>
  async (creator: User): Promise<Prepare> => {
    const { key } = await keyFor(w, ["posts:read", "drafts:create"], { creator });
    return () => prepare(key);
  };

// The app is connected once, by the person while they can still sign in, and keeps the token it was given.
const connectedApp =
  (resource: string, use: (token: string) => Promise<Use>) =>
  async (who: User): Promise<Prepare> => {
    const clientId = await seedClient(w);
    const { access } = await issue(w, who, {
      clientId,
      workspaceIds: [w.ws],
      scope: "posts:read",
      resource,
    });
    return () => use(access);
  };

const listsPosts = async (token: string) => async () =>
  (await send(w, "GET", postsPath(w.ws), { headers: bearer(token) })).status;

// [the way of acting for the person, how it is set up, the answer when it works, when it is refused]
type Caller = [string, (creator: User) => Promise<Prepare>, number, number];
const CALLERS: Caller[] = [
  ["an API key that reads", withKey(readsMe), 200, 401],
  ["an agent that writes over REST", withKey(writesOverRest), 201, 401],
  ["an agent over MCP", withKey(listsOverMcp), 200, 401],
  ["an upload link", withKey(uploadLink), 200, 404],
  ["a connected app over MCP", connectedApp(MCP, listsOverMcp), 200, 401],
  ["a connected app over REST", connectedApp(API, listsPosts), 200, 401],
];

describe("a suspended account (floor)", () => {
  it.each(CALLERS)(
    "stops %s at once, and lets it work again when reinstated",
    async (_name, setUp, works, refused) => {
      const creator = await signedUser(w.fx, `suspended-creator-${randomUUID().slice(0, 8)}`);
      await addOrganizationMember(w.fx, w.org, creator.id, "member");
      await addWorkspaceMember(w.fx, w.ws, creator.id, "admin");
      const prepare = await setUp(creator);
      const before = await (await prepare())();
      const held = await prepare();
      await suspend(creator, true);
      const during = await held();
      await suspend(creator, false);
      const after = await (await prepare())();
      expect([before, during, after]).toEqual([works, refused, works]);
    },
  );

  // It belongs to the workspace and its clients; an operator stops a whole workspace by archiving it.
  it("still sends a post its author had scheduled before being suspended", async () => {
    const author = await signedUser(w.fx, "suspended-scheduler");
    await addOrganizationMember(w.fx, w.org, author.id, "member");
    await addWorkspaceMember(w.fx, w.ws, author.id, "admin");
    const planted = await plantPost(w, "draft", { author });
    const path = postsPath(w.ws, `/${planted.post}/schedule`);
    const scheduled = await send(w, "POST", path, {
      headers: { cookie: author.cookie, ...idem(), ...(await versionRead(w.fx, path)) },
      body: { local_due: "2099-01-05T09:00" },
    });
    expect(scheduled.status).toBe(200);
    await suspend(author, true);
    await w.fx.admin((c) =>
      c.query("UPDATE app.post_variants SET due_at = now() - interval '1 minute' WHERE id = $1", [
        planted.variant,
      ]),
    );
    await withSystem(w.fx.db.pool("worker"), "ledger", (tx) =>
      tx.query("SELECT * FROM app.admit_due_targets(100, $1::jsonb)", [
        JSON.stringify({ fixture_oauth: { margin_seconds: 300, lease_seconds: { publish: 60 } } }),
      ]),
    );
    const made = await w.fx.admin((c) =>
      c.query("SELECT state FROM app.operations WHERE variant_id = $1", [planted.variant]),
    );
    expect(made.rows).toEqual([{ state: "pending" }]);
  });
});
