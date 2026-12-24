import { randomUUID } from "node:crypto";
import { SealedSecret } from "@shoutory/core/crypto";
import { manifestSchema } from "@shoutory/provider-sdk/manifest";
import { fixtureOAuthManifest } from "@shoutory/testkit/fixture-oauth/manifest";
import { createFixtureAdapter } from "@shoutory/testkit/fixture-provider/adapter";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { bearer, mintKey, postsPath, variantOf } from "../support/public-posts-world.js";
import {
  addWorkspaceMember,
  seedChannel,
  seedOrganization,
  seedWorkspace,
  signedUser,
} from "../support/tenancy.js";
import { type Fixture, PEPPER, startFixture, WEB } from "./auth/harness.js";

// A channel's default signature and UTM preset: who may set them, what another workspace's ids answer, what a deleted
// signature or preset leaves behind and what the audit log keeps.
type User = { id: string; cookie: string };
let fx: Fixture;
let ws: string;
let org: string;
let other: string;
let channel: string;
const users: Record<string, User> = {};
let counter = 0;
const user = (name: string): User => {
  const found = users[name];
  if (!found) throw new Error(`no user ${name}`);
  return found;
};

beforeAll(async () => {
  fx = await startFixture({
    channels: {
      providers: {
        fixture_oauth: {
          adapter: createFixtureAdapter({ baseUrl: "http://127.0.0.1:1", clientId: "c" }),
          manifest: manifestSchema.parse(fixtureOAuthManifest),
        },
      },
      fetch,
      pepper: new SealedSecret(PEPPER),
    },
  });
  const founder = await signedUser(fx, "defaults-org");
  org = await seedOrganization(fx, founder.id);
  ws = await seedWorkspace(fx, org);
  for (const seat of ["owner", "admin", "editor", "viewer"]) {
    users[seat] = await signedUser(fx, `defaults-${seat}`);
    await addWorkspaceMember(fx, ws, user(seat).id, seat);
  }
  users.foreign = await signedUser(fx, "defaults-foreign");
  other = await seedWorkspace(fx, await seedOrganization(fx, user("foreign").id));
  await addWorkspaceMember(fx, other, user("foreign").id, "owner");
  channel = await seedChannel(fx, ws, "connected", "defaults-c1", "fixture_oauth");
}, 60_000);
afterAll(() => fx.close());

const send = (method: string, path: string, headers: Record<string, string>, body?: unknown) =>
  fx.app.request(
    path,
    {
      method,
      headers: {
        ...WEB,
        "content-type": "application/json",
        "idempotency-key": `defaults-key-${++counter}`,
        ...headers,
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    },
    { incoming: { socket: { remoteAddress: `192.0.2.${(counter % 250) + 1}` } } },
  );
const as = (name: string) => ({ cookie: user(name).cookie });
const dataOf = async (answer: Response) => ((await answer.json()) as { data: Record<string, unknown> }).data;
const errorOf = async (answer: Response) =>
  ((await answer.json()) as { error?: { code: string; details?: Record<string, unknown> } }).error;

const made = async (workspace: string, who: string, kind: string, body: unknown): Promise<string> => {
  const answer = await send("POST", `/api/v1/workspaces/${workspace}/${kind}`, as(who), body);
  expect(answer.status).toBe(201);
  return (await dataOf(answer)).id as string;
};
const signature = (workspace = ws, who = "admin", body = "Sent with care") =>
  made(workspace, who, "snippets", { kind: "signature", name: `Sign ${++counter}`, body });
const preset = (workspace = ws, who = "admin") =>
  made(workspace, who, "utm-presets", {
    name: `Preset ${++counter}`,
    source: "social",
    medium: "post",
    campaign: "launch",
  });

async function listed() {
  const answer = await send("GET", `/api/v1/workspaces/${ws}/channels`, as("admin"));
  const rows = ((await answer.json()) as { data: Record<string, unknown>[] }).data;
  return rows.find((row) => row.id === channel) ?? {};
}
const stored = async () => {
  const row = await listed();
  return [row.default_signature_id, row.default_utm_preset_id];
};
const set = (signatureId: string | null, presetId: string | null, headers = as("admin")) =>
  send("PUT", `/api/v1/workspaces/${ws}/channels/${channel}/defaults`, headers, {
    signature_id: signatureId,
    utm_preset_id: presetId,
  });

describe("setting a channel's defaults", () => {
  it("lets an admin set a signature and a preset, serves them on the list and clears them", async () => {
    const [sign, utm] = [await signature(), await preset()];
    expect((await set(sign, utm)).status).toBe(200);
    expect(await stored()).toEqual([sign, utm]);
    expect((await set(null, null)).status).toBe(200);
    expect(await stored()).toEqual([null, null]);
  });

  it("serves a signed-in caller the signature's text and the preset's values", async () => {
    expect((await set(await signature(), await preset())).status).toBe(200);
    expect(await listed()).toMatchObject({
      default_signature: "Sent with care",
      default_utm: { source: "social", medium: "post", campaign: "launch", content: null, term: null },
    });
  });
});

describe("what an API key sees of a channel's defaults", () => {
  it("gets none of them on the list or on one channel", async () => {
    expect((await set(await signature(), await preset())).status).toBe(200);
    const headers = await apiKey();
    const list = await send("GET", `/api/v1/workspaces/${ws}/channels`, headers);
    const one = await send("GET", `/api/v1/workspaces/${ws}/channels/${channel}`, headers);
    expect([list.status, one.status]).toEqual([200, 200]);
    const text = (await list.text()) + (await one.text());
    expect(text).not.toContain("default_");
    expect(text).not.toContain("Sent with care");
  });

  it("makes a post with exactly the text the key sent", async () => {
    expect((await set(await signature(), await preset())).status).toBe(200);
    const key = await mintKey({ fx, org, ws, owner: user("owner") }, ["drafts:create", "posts:read"]);
    const words = "Plain words https://shop.example.test/a";
    const answer = await send("POST", postsPath(ws), bearer(key.key), {
      draft: { variants: [variantOf(channel, words)] },
    });
    expect(answer.status).toBe(201);
    const id = (await dataOf(answer)).id;
    const rows = await fx.admin(
      async (client) =>
        (await client.query("SELECT text FROM app.post_variants WHERE post_id = $1", [id])).rows,
    );
    expect(rows).toEqual([{ text: words }]);
  });
});

async function customRole(): Promise<Record<string, string>> {
  const role = await made(ws, "owner", "roles", {
    name: `Sees channels ${++counter}`,
    permissions: ["posts.view", "channels.view"],
  });
  const reader = await signedUser(fx, `defaults-reader-${counter}`);
  await fx.admin((client) =>
    client.query("INSERT INTO app.workspace_members (workspace_id, user_id, role_id) VALUES ($1, $2, $3)", [
      ws,
      reader.id,
      role,
    ]),
  );
  return { cookie: reader.cookie };
}
async function apiKey(): Promise<Record<string, string>> {
  const key = await mintKey({ fx, org, ws, owner: user("owner") }, ["channels:read", "posts:read"]);
  return bearer(key.key);
}

describe("who may not set a channel's defaults", () => {
  const outsiders: [string, () => Promise<Record<string, string>>, number][] = [
    ["an editor", async () => as("editor"), 403],
    ["a viewer", async () => as("viewer"), 403],
    ["a custom role without channels.manage", customRole, 403],
    ["an API key", apiKey, 401],
    ["a member of another workspace", async () => as("foreign"), 404],
  ];
  it.each(outsiders)("refuses %s and changes nothing", async (_who, headersOf, status) => {
    const sign = await signature();
    expect((await set(sign, null)).status).toBe(200);
    const refused = await set(null, null, (await headersOf()) as { cookie: string });
    expect(refused.status).toBe(status);
    expect(await stored()).toEqual([sign, null]);
  });
});

describe("what a channel's default may point at", () => {
  it.each([
    ["signature", () => signature(other, "foreign"), (id: string) => set(id, null)],
    ["preset", () => preset(other, "foreign"), (id: string) => set(null, id)],
  ])("answers a %s of another workspace as a missing one", async (_what, theirsOf, use) => {
    const own = [await signature(), await preset()] as const;
    expect((await set(...own)).status).toBe(200);
    const theirs = await use(await theirsOf());
    const missing = await use(randomUUID());
    const told = async (answer: Response) => [answer.status, (await errorOf(answer))?.code];
    expect(await told(theirs)).toEqual([404, "not_found"]);
    expect(await told(missing)).toEqual([404, "not_found"]);
    expect(await stored()).toEqual(own);
  });

  it("answers a snippet that is not a signature as a missing one", async () => {
    const own = [await signature(), await preset()] as const;
    expect((await set(...own)).status).toBe(200);
    const snippet = await made(ws, "admin", "snippets", {
      kind: "snippet",
      name: `Plain ${++counter}`,
      body: "Not a sign-off",
    });
    expect((await set(snippet, null)).status).toBe(404);
    expect(await stored()).toEqual(own);
  });

  it.each([
    ["signature", "snippets", 0],
    ["preset", "utm-presets", 1],
  ] as const)("clears the default when its %s is deleted", async (_what, path, at) => {
    const ids = [await signature(), await preset()] as const;
    expect((await set(...ids)).status).toBe(200);
    const deleted = await send("DELETE", `/api/v1/workspaces/${ws}/${path}/${ids[at]}`, as("admin"));
    expect(deleted.status).toBeLessThan(300);
    expect(await stored()).toEqual(at === 0 ? [null, ids[1]] : [ids[0], null]);
  });
});

describe("what the audit log keeps of a change of defaults", () => {
  it("names the channel and the ids, and no text of the signature", async () => {
    const [sign, utm] = [await signature(ws, "admin", "Words of the signature"), await preset()];
    expect((await set(sign, utm)).status).toBe(200);
    const rows = await fx.admin(
      async (client) =>
        (
          await client.query(
            `SELECT resource_id, metadata FROM app.audit_logs
             WHERE action = 'channel.defaults_set' ORDER BY at DESC, id DESC LIMIT 1`,
          )
        ).rows,
    );
    expect(rows).toEqual([{ resource_id: channel, metadata: { signature_id: sign, utm_preset_id: utm } }]);
  });
});
