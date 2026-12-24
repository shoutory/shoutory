import { randomUUID } from "node:crypto";
import { SealedSecret } from "@shoutory/core/crypto";
import { manifestSchema } from "@shoutory/provider-sdk/manifest";
import { fixtureOAuthManifest } from "@shoutory/testkit/fixture-oauth/manifest";
import { createFixtureAdapter } from "@shoutory/testkit/fixture-provider/adapter";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { bearer, mintKey } from "../support/public-posts-world.js";
import {
  addWorkspaceMember,
  seedChannel,
  seedOrganization,
  seedWorkspace,
  signedUser,
} from "../support/tenancy.js";
import { type Fixture, PEPPER, startFixture } from "./auth/harness.js";

// Who may use the comment routes, what each refuses at the boundary, and the pages of the list.
type User = { id: string; cookie: string };
const SEATS = ["owner", "admin", "editor", "approver", "viewer"] as const;
const TEXT = "the quick brown fox";
const manifest = manifestSchema.parse({
  ...fixtureOAuthManifest,
  providerDefault: { max_length: 280, sensitive: false, tag: "x" },
});
let fx: Fixture;
let ws: string;
let channel: string;
let foreignWs: string;
const users: Record<string, User> = {};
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
          manifest,
        },
      },
      fetch,
      pepper: new SealedSecret(PEPPER),
    },
  });
  const founder = await signedUser(fx, "comments-org");
  ws = await seedWorkspace(fx, await seedOrganization(fx, founder.id));
  for (const name of [...SEATS, "outsider", "foreign"]) {
    users[name] = await signedUser(fx, `comments-${name}`);
  }
  for (const seat of SEATS) await addWorkspaceMember(fx, ws, user(seat).id, seat);
  foreignWs = await seedWorkspace(fx, await seedOrganization(fx, user("foreign").id));
  await addWorkspaceMember(fx, foreignWs, user("foreign").id, "owner");
  channel = await seedChannel(fx, ws, "connected", "comments-channel", "fixture_oauth");
}, 60_000);
afterAll(() => fx.close());

const call = (
  who: User,
  method: string,
  path: string,
  body?: unknown,
  headers: Record<string, string> = {},
) =>
  fx.request(path, {
    method,
    headers: { cookie: who.cookie, ...headers },
    ...(body === undefined ? {} : { body }),
  });
const base = (workspace = ws) => `/api/v1/workspaces/${workspace}`;
const match = (version: string) => ({ "if-match": `"${version}"` });
const dataOf = async (response: Response) =>
  ((await response.json()) as { data: Record<string, unknown> }).data;
const refusal = async (response: Response) => {
  const found = (await response.json()) as { error?: { code: string; details?: { reason?: string } } };
  return [response.status, found.error?.code, found.error?.details?.reason] as const;
};
const touchPost = (post: string, set: string) =>
  fx.admin((client) => client.query(`UPDATE app.posts SET ${set} WHERE id = $1`, [post]));
const commentCount = async (post: string) =>
  (await fx.admin((client) => client.query("SELECT 1 FROM app.content_comments WHERE post_id = $1", [post])))
    .rowCount;

interface Made {
  post: string;
  version: string;
}
const draftOf = (text: string) => ({
  draft: {
    variants: [
      { channel_id: channel, locale: null, post_type: "text", text, parts: [], settings: {}, media: [] },
    ],
  },
});
async function plantPost(text = TEXT): Promise<Made> {
  const data = await dataOf(await call(user("editor"), "POST", `${base()}/posts`, draftOf(text)));
  return { post: data.id as string, version: data.version_id as string };
}
const anchorOf = (start = 4, end = 9, quote = "quick", variantChannel = channel) => ({
  variant: { channel_id: variantChannel, locale: null },
  start,
  end,
  quote,
});
const commentBody = (m: Made, change: Record<string, unknown> = {}) => ({
  version_id: m.version,
  anchor: anchorOf(),
  visibility: "team",
  body: "reads well",
  suggestion: null,
  ...change,
});
const commentsOf = (m: Made, workspace = ws) => `${base(workspace)}/posts/${m.post}/comments`;
const commentUrl = (id: string, workspace = ws) => `${base(workspace)}/comments/${id}`;
async function plantComment(m: Made, change: Record<string, unknown> = {}): Promise<string> {
  const made = await call(user("editor"), "POST", commentsOf(m), commentBody(m, change));
  return (await dataOf(made)).id as string;
}
const suggestion = (m: Made) => plantComment(m, { suggestion: { replacement: "slow" } });
const applyTo = (who: string, id: string, version?: string) =>
  call(user(who), "POST", `${commentUrl(id)}/apply`, undefined, version ? match(version) : {});

describe("what each seat may do with comments", () => {
  it.each([...SEATS])("%s lists, creates, resolves and reopens", async (seat) => {
    const m = await plantPost();
    const who = user(seat);
    const made = await call(who, "POST", commentsOf(m), commentBody(m));
    const id = (await dataOf(made.clone())).id as string;
    const list = await call(who, "GET", commentsOf(m));
    const resolved = await call(who, "POST", `${commentUrl(id)}/resolve`);
    const reopened = await call(who, "POST", `${commentUrl(id)}/reopen`);
    expect([made, list, resolved, reopened].map((answer) => answer.status)).toEqual([201, 200, 200, 200]);
  });

  it.each([
    ["owner", 200],
    ["admin", 200],
    ["editor", 200],
    ["approver", 403],
    ["viewer", 403],
  ])("%s applying a suggestion answers %i", async (seat, status) => {
    const m = await plantPost();
    const answer = await applyTo(seat, await suggestion(m), m.version);
    expect(answer.status).toBe(status);
    if (status !== 200) return;
    const data = await dataOf(answer);
    expect(data.version_id).toBeDefined();
    expect(data.version_no).toBe(2);
    expect(data.pending_changes).toEqual([]);
  });

  it("changing the visibility needs the author or an admin", async () => {
    const m = await plantPost();
    const id = await plantComment(m);
    const patch = (seat: string, visibility: string) =>
      call(user(seat), "PATCH", commentUrl(id), { visibility });
    expect((await patch("viewer", "client")).status).toBe(403);
    expect((await patch("approver", "client")).status).toBe(403);
    expect((await patch("admin", "client")).status).toBe(200);
    expect((await patch("editor", "team")).status).toBe(200);
  });
});

describe("who may edit or delete a comment", () => {
  type Caller = () => Promise<{ who: User; headers?: Record<string, string>; workspace?: string }>;
  // A custom role with nothing but posts.view, the least a role can hold.
  const customRole: Caller = async () => {
    const made = await call(user("owner"), "POST", `${base()}/roles`, {
      name: `Reader ${randomUUID().slice(0, 8)}`,
      permissions: ["posts.view"],
    });
    const role = (await dataOf(made)).id as string;
    const who = await signedUser(fx, "comments-custom");
    await fx.admin((client) =>
      client.query("INSERT INTO app.workspace_members (workspace_id, user_id, role_id) VALUES ($1, $2, $3)", [
        ws,
        who.id,
        role,
      ]),
    );
    return { who };
  };
  const apiKey: Caller = async () => {
    const org = (
      await fx.admin((client) =>
        client.query("SELECT organization_id FROM app.workspaces WHERE id = $1", [ws]),
      )
    ).rows[0]?.organization_id as string;
    const minted = await mintKey({ fx, org, ws, owner: user("owner") }, ["posts:read", "drafts:create"]);
    return { who: { id: minted.id, cookie: "" }, headers: bearer(minted.key) };
  };
  const CALLERS: [string, number, Caller][] = [
    ["a Viewer", 403, async () => ({ who: user("viewer") })],
    ["a custom role without the permission", 403, customRole],
    ["an API key", 401, apiKey],
    ["the owner of another workspace", 404, async () => ({ who: user("foreign") })],
  ];
  const ROUTES = [
    ["edit", "PATCH", { body: "rewritten" }],
    ["delete", "DELETE", undefined],
  ] as const;
  const bodyOf = async (id: string) =>
    (await fx.admin((client) => client.query("SELECT body FROM app.content_comments WHERE id = $1", [id])))
      .rows[0]?.body as string;

  it.each(
    CALLERS.flatMap(([title, status, as]) =>
      ROUTES.map(([route, method, sent]) => [title, route, status, as, method, sent] as const),
    ),
  )("%s is refused the %s of another's comment", async (_title, _route, status, as, method, sent) => {
    const id = await plantComment(await plantPost());
    const { who, headers } = await as();
    const answer = await call(who, method, commentUrl(id), sent, headers);
    expect(answer.status).toBe(status);
    expect(await bodyOf(id)).toBe("reads well");
    // The route exists and the comment was there: its author uses it, so the refusal was the caller's.
    expect((await call(user("editor"), method, commentUrl(id), sent)).status).toBe(200);
  });
});

describe("who is not a member of the workspace", () => {
  type Route = (who: User, m: Made, id: string) => Promise<Response>;
  const ROUTES: [string, Route][] = [
    ["list", (who, m) => call(who, "GET", commentsOf(m))],
    ["create", (who, m) => call(who, "POST", commentsOf(m), commentBody(m))],
    ["visibility", (who, _m, id) => call(who, "PATCH", commentUrl(id), { visibility: "client" })],
    ["resolve", (who, _m, id) => call(who, "POST", `${commentUrl(id)}/resolve`)],
    ["reopen", (who, _m, id) => call(who, "POST", `${commentUrl(id)}/reopen`)],
    ["apply", (who, m, id) => call(who, "POST", `${commentUrl(id)}/apply`, undefined, match(m.version))],
  ];
  const AS = [
    ["a non-member", "outsider"],
    ["the owner of another workspace", "foreign"],
  ] as const;
  it.each(AS.flatMap(([who, name]) => ROUTES.map(([route, run]) => [who, name, route, run] as const)))(
    "%s gets 404 on the %s route",
    async (_who, name, _route, run) => {
      const m = await plantPost();
      const id = await suggestion(m);
      expect((await run(user(name), m, id)).status).toBe(404);
    },
  );

  it("a comment of one workspace is not reached through another workspace's path", async () => {
    const m = await plantPost();
    const id = await plantComment(m);
    const answer = await call(user("foreign"), "POST", `${commentUrl(id, foreignWs)}/resolve`);
    expect(answer.status).toBe(404);
    expect((await call(user("foreign"), "GET", commentsOf(m, foreignWs))).status).toBe(404);
  });
});

describe("the state of the post", () => {
  it("refuses a comment on a deleted post, takes one on an archived post and refuses its apply", async () => {
    const deleted = await plantPost();
    await touchPost(deleted.post, "deleted_at = now()");
    const refused = await call(user("editor"), "POST", commentsOf(deleted), commentBody(deleted));
    expect(refused.status).toBe(404);

    const archived = await plantPost();
    const id = await suggestion(archived);
    await touchPost(archived.post, "status = 'archived'");
    const taken = await call(user("editor"), "POST", commentsOf(archived), commentBody(archived));
    expect(taken.status).toBe(201);
    expect(await refusal(await applyTo("editor", id, archived.version))).toEqual([
      409,
      "conflict",
      "post_archived",
    ]);
  });

  it("refuses an apply with no If-Match and answers a second apply with a conflict", async () => {
    const m = await plantPost();
    const id = await suggestion(m);
    expect((await applyTo("editor", id)).status).toBe(428);
    expect((await applyTo("editor", id, m.version)).status).toBe(200);
    expect(await refusal(await applyTo("editor", id, m.version))).toEqual([
      409,
      "conflict",
      "not_open_suggestion",
    ]);
  });

  it("answers a suggestion whose text moved with a conflict that names the anchor", async () => {
    const m = await plantPost();
    const id = await suggestion(m);
    const saved = await call(
      user("editor"),
      "PATCH",
      `${base()}/posts/${m.post}`,
      draftOf(`Note: ${TEXT}`),
      match(m.version),
    );
    const current = (await dataOf(saved)).version_id as string;
    expect(await refusal(await applyTo("editor", id, current))).toEqual([409, "conflict", "anchor_moved"]);
  });
});

describe("an anchor is checked against the version it names", () => {
  it.each([
    ["a variant the version lacks", anchorOf(4, 9, "quick", "0190a000-0000-7000-8000-0000000000ff")],
    ["a range past the text", anchorOf(4, 400, "quick")],
    ["a quote that differs from the slice", anchorOf(4, 9, "quack")],
    ["a range that starts where it ends", anchorOf(4, 4, "")],
  ])("refuses %s with 400", async (_name, anchor) => {
    const m = await plantPost();
    const answer = await call(user("editor"), "POST", commentsOf(m), commentBody(m, { anchor }));
    expect((await refusal(answer))[0]).toBe(400);
    expect(await commentCount(m.post)).toBe(0);
  });

  it("answers 404 for a version of another post of the same workspace, and stores nothing", async () => {
    const [mine, other] = [await plantPost(), await plantPost()];
    const answer = await call(
      user("editor"),
      "POST",
      commentsOf(mine),
      commentBody(mine, { version_id: other.version }),
    );
    expect(answer.status).toBe(404);
    expect(await commentCount(mine.post)).toBe(0);
    expect(await commentCount(other.post)).toBe(0);
  });

  it("takes a comment with no anchor, on the whole post", async () => {
    const m = await plantPost();
    const answer = await call(user("editor"), "POST", commentsOf(m), commentBody(m, { anchor: null }));
    expect(answer.status).toBe(201);
  });
});

describe("the bounds of a comment", () => {
  it.each([
    ["a body with a NUL character", { body: "bad\u0000body" }],
    ["a body over 2000 characters", { body: "a".repeat(2001) }],
    ["an empty body", { body: "" }],
    ["a quote over 500 characters", { anchor: anchorOf(0, 501, "a".repeat(501)) }],
    ["a replacement over the variant limit", { suggestion: { replacement: "a".repeat(100_001) } }],
    ["a suggestion with no anchor", { anchor: null, suggestion: { replacement: "x" } }],
    ["an unknown visibility", { visibility: "public" }],
    ["a field the route does not know", { author_id: "0190a000-0000-7000-8000-0000000000ee" }],
  ])("answers 400 for %s", async (_name, change) => {
    const m = await plantPost();
    const answer = await call(user("editor"), "POST", commentsOf(m), commentBody(m, change));
    expect((await refusal(answer))[0]).toBe(400);
    expect(await commentCount(m.post)).toBe(0);
  });
});

describe("the list of comments", () => {
  const SEED = `INSERT INTO app.content_comments (workspace_id, post_id, version_id, author_kind, author_id, body)
    SELECT $1, $2, $3, 'member', $4, 'comment ' || n FROM generate_series(1, 60) AS n`;
  type Page = { data: unknown[]; meta: { next_cursor: string | null } };

  it("pages at 50 with a cursor, and a malformed cursor answers 400", async () => {
    const m = await plantPost();
    await fx.admin((client) => client.query(SEED, [ws, m.post, m.version, user("editor").id]));
    const page = async (query = "") =>
      (await (await call(user("viewer"), "GET", `${commentsOf(m)}${query}`)).json()) as Page;
    const first = await page();
    expect(first.data).toHaveLength(50);
    expect(first.meta.next_cursor).not.toBeNull();
    const rest = await page(`?cursor=${encodeURIComponent(first.meta.next_cursor ?? "")}`);
    expect(rest.data).toHaveLength(10);
    expect((await call(user("viewer"), "GET", `${commentsOf(m)}?cursor=not-a-cursor`)).status).toBe(400);
    expect((await call(user("viewer"), "GET", `${commentsOf(m)}?limit=51`)).status).toBe(400);
  });

  it("answers only the allowlisted fields", async () => {
    const m = await plantPost();
    await plantComment(m);
    const body = (await (await call(user("viewer"), "GET", commentsOf(m))).json()) as {
      data: Record<string, unknown>[];
    };
    expect(Object.keys(body.data[0] ?? {}).sort()).toEqual([
      "anchor",
      "anchor_state",
      "applied_version_id",
      "author_kind",
      "author_name",
      "body",
      "can_change_visibility",
      "can_delete",
      "can_edit",
      "created_at",
      "edited_at",
      "id",
      "resolved_at",
      "suggestion",
      "version_id",
      "visibility",
    ]);
  });
});

describe("who the list says may change visibility", () => {
  it.each([
    ["editor", true],
    ["owner", true],
    ["admin", true],
    ["approver", false],
    ["viewer", false],
  ])("tells %s whether they can change a comment's visibility: %s", async (seat, expected) => {
    const m = await plantPost();
    await plantComment(m);
    const body = (await (await call(user(seat), "GET", commentsOf(m))).json()) as {
      data: Array<{ can_change_visibility: boolean }>;
    };
    expect(body.data[0]?.can_change_visibility).toBe(expected);
  });
});

describe("a comment left through a preview link", () => {
  it.each([
    ["editor", false],
    ["admin", true],
  ])("tells %s whether they can change its visibility: %s", async (seat, expected) => {
    const m = await plantPost();
    // The author id is the editor's own, so only the author kind can keep the editor from this comment.
    await fx.admin((client) =>
      client.query(
        `INSERT INTO app.content_comments (workspace_id, post_id, version_id, author_kind, author_id, body)
          VALUES ($1, $2, $3, 'share', $4, 'a comment of a preview link')`,
        [ws, m.post, m.version, user("editor").id],
      ),
    );
    const body = (await (await call(user(seat), "GET", commentsOf(m))).json()) as {
      data: Array<{ can_change_visibility: boolean }>;
    };
    expect(body.data[0]?.can_change_visibility).toBe(expected);
  });
});

describe("no comment text in any log line", () => {
  it("keeps the body of a comment and a replacement out of the logs", async () => {
    const m = await plantPost();
    const canary = "comment-canary-route-1";
    const change = { body: canary, suggestion: { replacement: canary } };
    const made = await call(user("editor"), "POST", commentsOf(m), commentBody(m, change));
    expect(made.status).toBe(201);
    expect(fx.logged.join("\n")).not.toContain(canary);
  });
});
