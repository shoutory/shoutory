import { randomUUID } from "node:crypto";
import { SealedSecret } from "@shoutory/core/crypto";
import { manifestSchema } from "@shoutory/provider-sdk/manifest";
import { fixtureOAuthManifest } from "@shoutory/testkit/fixture-oauth/manifest";
import { createFixtureAdapter } from "@shoutory/testkit/fixture-provider/adapter";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import {
  addWorkspaceMember,
  seedChannel,
  seedOrganization,
  seedWorkspace,
  signedUser,
} from "../support/tenancy.js";
import { type Fixture, PEPPER, startFixture } from "./auth/harness.js";

// The label, campaign and attach routes: who may call each (reads need posts.view, writes posts.edit), what another
// workspace's id answers, the key of the creates, the audit row of each write, and the filters of the posts list.
type User = { id: string; cookie: string };
const manifest = manifestSchema.parse({
  ...fixtureOAuthManifest,
  providerDefault: { max_length: 280, sensitive: false, tag: "x" },
});
let fx: Fixture;
let ws: string;
let other: string;
let channel: string;
const users: Record<string, User> = {};
const user = (name: string): User => {
  const found = users[name];
  if (!found) throw new Error(`no user ${name}`);
  return found;
};
const SEATS = ["owner", "admin", "editor", "approver", "viewer"] as const;
let keyNo = 0;
const key = () => `label-key-${++keyNo}`;
const base = (workspace: string) => `/api/v1/workspaces/${workspace}`;
const send = (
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
const errorOf = async (answer: Response) =>
  ((await answer.json()) as { error?: { code: string; details?: Record<string, unknown> } }).error;
const dataOf = async (answer: Response) => ((await answer.json()) as { data: Record<string, unknown> }).data;
const listOf = async (answer: Response) =>
  ((await answer.json()) as { data: Record<string, unknown>[] }).data;

async function makePost(workspace: string, who: User, target: string): Promise<string> {
  const variant = {
    channel_id: target,
    locale: null,
    post_type: "text",
    text: "tagged",
    parts: [],
    settings: {},
    media: [],
  };
  const made = await send(who, "POST", `${base(workspace)}/posts`, { draft: { variants: [variant] } });
  return (await dataOf(made)).id as string;
}
async function makeLabel(workspace: string, who: User, name = `Label ${++keyNo}`): Promise<string> {
  const made = await send(
    who,
    "POST",
    `${base(workspace)}/labels`,
    { name, colour: "red" },
    { "idempotency-key": key() },
  );
  expect(made.status).toBe(201);
  return (await dataOf(made)).id as string;
}
async function makeCampaign(workspace: string, who: User, name = `Campaign ${++keyNo}`): Promise<string> {
  const made = await send(
    who,
    "POST",
    `${base(workspace)}/campaigns`,
    { name, colour: "teal" },
    { "idempotency-key": key() },
  );
  expect(made.status).toBe(201);
  return (await dataOf(made)).id as string;
}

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
  const founder = await signedUser(fx, "label-org");
  ws = await seedWorkspace(fx, await seedOrganization(fx, founder.id));
  for (const seatName of SEATS) {
    users[seatName] = await signedUser(fx, `label-${seatName}`);
    await addWorkspaceMember(fx, ws, user(seatName).id, seatName);
  }
  users.foreign = await signedUser(fx, "label-foreign");
  other = await seedWorkspace(fx, await seedOrganization(fx, user("foreign").id));
  await addWorkspaceMember(fx, other, user("foreign").id, "owner");
  channel = await seedChannel(fx, ws, "connected", "label-c1", "fixture_oauth");
});
afterAll(() => fx.close());
afterEach(() =>
  fx.admin(async (client) => {
    await client.query("UPDATE app.posts SET campaign_id = NULL WHERE workspace_id = $1", [ws]);
    await client.query("DELETE FROM app.post_labels WHERE workspace_id = $1", [ws]);
    await client.query("DELETE FROM app.labels WHERE workspace_id IN ($1, $2)", [ws, other]);
    await client.query("DELETE FROM app.campaigns WHERE workspace_id IN ($1, $2)", [ws, other]);
  }),
);

interface Ctx {
  label: string;
  campaign: string;
  post: string;
}
interface Route {
  readonly name: string;
  readonly method: "GET" | "POST" | "PUT" | "DELETE";
  readonly path: (c: Ctx) => string;
  readonly body?: (c: Ctx) => unknown;
  readonly write: boolean;
  /** The audit row the write leaves: its action and the id it names. */
  readonly audit?: [string, (c: Ctx) => string];
}
const ROUTES: readonly Route[] = [
  { name: "list labels", method: "GET", path: () => "/labels", write: false },
  { name: "list campaigns", method: "GET", path: () => "/campaigns", write: false },
  {
    name: "create label",
    method: "POST",
    path: () => "/labels",
    body: () => ({ name: "Fresh", colour: "blue" }),
    write: true,
    audit: ["label.created", () => ""],
  },
  {
    name: "update label",
    method: "PUT",
    path: (c) => `/labels/${c.label}`,
    body: () => ({ name: "Renamed", colour: "pink", version: 1 }),
    write: true,
    audit: ["label.updated", (c) => c.label],
  },
  {
    name: "delete label",
    method: "DELETE",
    path: (c) => `/labels/${c.label}`,
    write: true,
    audit: ["label.deleted", (c) => c.label],
  },
  {
    name: "create campaign",
    method: "POST",
    path: () => "/campaigns",
    body: () => ({ name: "Fresh", colour: "green" }),
    write: true,
    audit: ["campaign.created", () => ""],
  },
  {
    name: "update campaign",
    method: "PUT",
    path: (c) => `/campaigns/${c.campaign}`,
    body: () => ({ name: "Renamed", colour: "pink", version: 1 }),
    write: true,
    audit: ["campaign.updated", (c) => c.campaign],
  },
  {
    name: "archive campaign",
    method: "POST",
    path: (c) => `/campaigns/${c.campaign}/archive`,
    body: () => ({}),
    write: true,
    audit: ["campaign.archived", (c) => c.campaign],
  },
  {
    name: "set the labels of a post",
    method: "PUT",
    path: (c) => `/posts/${c.post}/labels`,
    body: (c) => ({ label_ids: [c.label] }),
    write: true,
    audit: ["post.labels_set", (c) => c.post],
  },
  {
    name: "set the campaign of a post",
    method: "PUT",
    path: (c) => `/posts/${c.post}/campaign`,
    body: (c) => ({ campaign_id: c.campaign }),
    write: true,
    audit: ["post.campaign_set", (c) => c.post],
  },
];
const routeNamed = (name: string): Route => {
  const found = ROUTES.find((route) => route.name === name);
  if (!found) throw new Error(`no route ${name}`);
  return found;
};
async function context(): Promise<Ctx> {
  return {
    label: await makeLabel(ws, user("owner")),
    campaign: await makeCampaign(ws, user("owner")),
    post: await makePost(ws, user("editor"), channel),
  };
}
const call = (who: User, route: Route, c: Ctx, headers: Record<string, string> = {}) =>
  send(who, route.method, `${base(ws)}${route.path(c)}`, route.body?.(c), {
    ...(route.method === "POST" ? { "idempotency-key": key() } : {}),
    ...headers,
  });
const auditRows = (action: string) =>
  fx.admin(
    async (client) =>
      (await client.query("SELECT resource_id FROM app.audit_logs WHERE action = $1", [action])).rows,
  );

describe("who may call the label and campaign routes", () => {
  const EDIT: Record<string, boolean> = {
    owner: true,
    admin: true,
    editor: true,
    approver: false,
    viewer: false,
  };
  const cases = ROUTES.flatMap((route) =>
    SEATS.map((seatName) => [route.name, seatName, route.write && !EDIT[seatName] ? 403 : 0] as const),
  );
  it.each(cases)("%s: %s answers %i (0 means allowed)", async (name, seatName, status) => {
    const c = await context();
    const answered = await call(user(seatName), routeNamed(name), c);
    if (status === 403) {
      expect([answered.status, (await errorOf(answered))?.code]).toEqual([403, "forbidden"]);
      return;
    }
    expect(answered.status).toBeLessThan(300);
  });
});

describe("another workspace's label, campaign and post", () => {
  const FOREIGN: [string, (f: Ctx) => string, (f: Ctx) => unknown, string][] = [
    ["update label", (f) => `/labels/${f.label}`, () => ({ name: "x", colour: "red", version: 1 }), "PUT"],
    ["delete label", (f) => `/labels/${f.label}`, () => undefined, "DELETE"],
    [
      "update campaign",
      (f) => `/campaigns/${f.campaign}`,
      () => ({ name: "x", colour: "red", version: 1 }),
      "PUT",
    ],
    ["archive campaign", (f) => `/campaigns/${f.campaign}/archive`, () => ({}), "POST"],
  ];
  it.each(FOREIGN)(
    "%s answers not_found like a missing id and changes nothing",
    async (_name, path, body, method) => {
      const theirs = {
        label: await makeLabel(other, user("foreign")),
        campaign: await makeCampaign(other, user("foreign")),
        post: "",
      };
      const missing = { label: randomUUID(), campaign: randomUUID(), post: "" };
      const headers = method === "POST" ? { "idempotency-key": key() } : {};
      const [foreign, gone] = [
        await send(user("editor"), method, `${base(ws)}${path(theirs)}`, body(theirs), headers),
        await send(user("editor"), method, `${base(ws)}${path(missing)}`, body(missing), headers),
      ];
      expect([foreign.status, (await errorOf(foreign))?.code]).toEqual([
        gone.status,
        (await errorOf(gone))?.code,
      ]);
      expect(foreign.status).toBe(404);
      const stillThere = await fx.admin((c) =>
        c.query("SELECT count(*)::int AS n FROM app.labels WHERE workspace_id = $1", [other]),
      );
      expect(stillThere.rows[0].n).toBe(1);
    },
  );
});

describe("attaching what belongs to another workspace", () => {
  it("attaching a foreign label or campaign, or touching a foreign post, answers not_found", async () => {
    const post = await makePost(ws, user("editor"), channel);
    const theirs = {
      label: await makeLabel(other, user("foreign")),
      campaign: await makeCampaign(other, user("foreign")),
    };
    const labels = await send(user("editor"), "PUT", `${base(ws)}/posts/${post}/labels`, {
      label_ids: [theirs.label],
    });
    const campaign = await send(user("editor"), "PUT", `${base(ws)}/posts/${post}/campaign`, {
      campaign_id: theirs.campaign,
    });
    const foreignPost = await makePost(
      other,
      user("foreign"),
      await seedChannel(fx, other, "connected", "label-c2", "fixture_oauth"),
    );
    const touched = await send(user("editor"), "PUT", `${base(ws)}/posts/${foreignPost}/labels`, {
      label_ids: [],
    });
    expect([labels.status, campaign.status, touched.status]).toEqual([404, 404, 404]);
  });
});

describe("the key and the audit row of a write", () => {
  const CREATES = ROUTES.filter((route) => route.method === "POST").map((route) => route.name);
  it.each(CREATES)("%s: a missing Idempotency-Key is 400 idempotency_key_required", async (name) => {
    const route = routeNamed(name);
    const c = await context();
    const refused = await send(user("owner"), "POST", `${base(ws)}${route.path(c)}`, route.body?.(c));
    const error = await errorOf(refused);
    expect([refused.status, error?.code, error?.details?.reason]).toEqual([
      400,
      "validation_failed",
      "idempotency_key_required",
    ]);
  });

  const AUDITED = ROUTES.filter((route) => route.audit).map((route) => route.name);
  it.each(AUDITED)("%s leaves one audit row", async (name) => {
    const route = routeNamed(name);
    const c = await context();
    const [action, resource] = route.audit as [string, (c: Ctx) => string];
    const before = (await auditRows(action)).length;
    const done = await call(user("editor"), route, c);
    expect(done.status).toBeLessThan(300);
    const rows = await auditRows(action);
    expect(rows).toHaveLength(before + 1);
    if (resource(c) !== "") expect(rows.filter((row) => row.resource_id === resource(c))).toHaveLength(1);
  });
});

describe("the refusals of an attach and of a create", () => {
  it("an archived campaign cannot be attached (422 campaign_archived) and is hidden unless archived=true", async () => {
    const c = await context();
    await send(
      user("editor"),
      "POST",
      `${base(ws)}/campaigns/${c.campaign}/archive`,
      {},
      { "idempotency-key": key() },
    );
    const refused = await send(user("editor"), "PUT", `${base(ws)}/posts/${c.post}/campaign`, {
      campaign_id: c.campaign,
    });
    const error = await errorOf(refused);
    expect([refused.status, error?.code, error?.details?.reason]).toEqual([
      422,
      "unprocessable_content",
      "campaign_archived",
    ]);
    const shown = await listOf(await send(user("viewer"), "GET", `${base(ws)}/campaigns`));
    const archived = await listOf(await send(user("viewer"), "GET", `${base(ws)}/campaigns?archived=true`));
    expect([
      shown.some((row) => row.id === c.campaign),
      archived.some((row) => row.id === c.campaign),
    ]).toEqual([false, true]);
  });

  it("a name that exists is a conflict named label_exists, and the 11th label of a post a limit named post_label_cap", async () => {
    await makeLabel(ws, user("editor"), "Promo");
    const same = await send(
      user("editor"),
      "POST",
      `${base(ws)}/labels`,
      { name: "promo", colour: "red" },
      { "idempotency-key": key() },
    );
    const error = await errorOf(same);
    expect([same.status, error?.code, error?.details?.reason]).toEqual([409, "conflict", "label_exists"]);
    const post = await makePost(ws, user("editor"), channel);
    const ids = [];
    for (let at = 0; at < 11; at++) ids.push(await makeLabel(ws, user("editor")));
    const over = await send(user("editor"), "PUT", `${base(ws)}/posts/${post}/labels`, { label_ids: ids });
    const limit = await errorOf(over);
    expect([over.status, limit?.code, limit?.details?.reason]).toEqual([
      409,
      "limit_reached",
      "post_label_cap",
    ]);
  });
});

describe("the lists carry post counts and the posts carry their labels", () => {
  it("a label and a campaign list their post_count, and the post detail and list name them", async () => {
    const c = await context();
    const second = await makePost(ws, user("editor"), channel);
    await send(user("editor"), "PUT", `${base(ws)}/posts/${c.post}/labels`, { label_ids: [c.label] });
    await send(user("editor"), "PUT", `${base(ws)}/posts/${second}/labels`, { label_ids: [c.label] });
    await send(user("editor"), "PUT", `${base(ws)}/posts/${c.post}/campaign`, { campaign_id: c.campaign });
    const label = (await listOf(await send(user("viewer"), "GET", `${base(ws)}/labels`))).find(
      (row) => row.id === c.label,
    );
    const campaign = (await listOf(await send(user("viewer"), "GET", `${base(ws)}/campaigns`))).find(
      (row) => row.id === c.campaign,
    );
    expect([label?.post_count, campaign?.post_count]).toEqual([2, 1]);
    const detail = await dataOf(await send(user("viewer"), "GET", `${base(ws)}/posts/${c.post}`));
    expect((detail.labels as { id: string; name: string; colour: string }[]).map((row) => row.id)).toEqual([
      c.label,
    ]);
    expect((detail.campaign as { id: string })?.id).toBe(c.campaign);
    const row = (await listOf(await send(user("viewer"), "GET", `${base(ws)}/posts`))).find(
      (one) => one.id === c.post,
    );
    expect(((row?.labels ?? []) as { id: string }[]).map((one) => one.id)).toEqual([c.label]);
  });

  it("a label delete removes it from the posts and leaves the posts", async () => {
    const c = await context();
    await send(user("editor"), "PUT", `${base(ws)}/posts/${c.post}/labels`, { label_ids: [c.label] });
    const gone = await send(user("editor"), "DELETE", `${base(ws)}/labels/${c.label}`);
    expect((await dataOf(gone)).posts).toBe(1);
    const detail = await dataOf(await send(user("viewer"), "GET", `${base(ws)}/posts/${c.post}`));
    expect(detail.labels).toEqual([]);
  });
});

describe("the posts list filters", () => {
  const idsOf = async (query: string) =>
    (await listOf(await send(user("viewer"), "GET", `${base(ws)}/posts?${query}`)))
      .map((row) => row.id as string)
      .sort();
  async function sorted() {
    const [red, blue] = [await makeLabel(ws, user("editor")), await makeLabel(ws, user("editor"))];
    const campaign = await makeCampaign(ws, user("editor"));
    const [one, two, three] = [
      await makePost(ws, user("editor"), channel),
      await makePost(ws, user("editor"), channel),
      await makePost(ws, user("editor"), channel),
    ];
    const put = (post: string, path: string, body: unknown) =>
      send(user("editor"), "PUT", `${base(ws)}/posts/${post}/${path}`, body);
    await put(one, "labels", { label_ids: [red] });
    await put(two, "labels", { label_ids: [blue] });
    await put(two, "campaign", { campaign_id: campaign });
    await put(three, "campaign", { campaign_id: campaign });
    return { red, blue, campaign, one, two, three };
  }

  it("labels match any of the listed ids, campaigns match the listed campaign, and the filters combine with AND", async () => {
    const f = await sorted();
    expect(await idsOf(`labels=${f.red},${f.blue}`)).toEqual([f.one, f.two].sort());
    expect(await idsOf(`labels=${f.red}`)).toEqual([f.one]);
    expect(await idsOf(`campaigns=${f.campaign}`)).toEqual([f.two, f.three].sort());
    expect(await idsOf(`labels=${f.blue}&campaigns=${f.campaign}`)).toEqual([f.two]);
    expect(await idsOf(`labels=${f.red}&campaigns=${f.campaign}`)).toEqual([]);
    expect(await idsOf(`labels=${f.blue}&campaigns=${f.campaign}&status=scheduled`)).toEqual([]);
  });
});

describe("the bounds of the posts list filters", () => {
  it("ten ids are accepted; more than ten, and an id that is not one, are validation_failed", async () => {
    const ids = (count: number) => Array.from({ length: count }, () => randomUUID()).join(",");
    const accepted = await send(
      user("viewer"),
      "GET",
      `${base(ws)}/posts?labels=${ids(10)}&campaigns=${ids(10)}`,
    );
    expect(accepted.status).toBe(200);
    for (const query of [`labels=${ids(11)}`, `campaigns=${ids(11)}`, "labels=not-an-id"]) {
      const refused = await send(user("viewer"), "GET", `${base(ws)}/posts?${query}`);
      expect([refused.status, (await errorOf(refused))?.code]).toEqual([400, "validation_failed"]);
    }
  });

  it("another workspace's label or campaign id answers exactly as an unknown id", async () => {
    const theirs = {
      label: await makeLabel(other, user("foreign")),
      campaign: await makeCampaign(other, user("foreign")),
    };
    for (const [foreignQuery, unknownQuery] of [
      [`labels=${theirs.label}`, `labels=${randomUUID()}`],
      [`campaigns=${theirs.campaign}`, `campaigns=${randomUUID()}`],
    ] as const) {
      const [foreign, unknown] = [
        await send(user("viewer"), "GET", `${base(ws)}/posts?${foreignQuery}`),
        await send(user("viewer"), "GET", `${base(ws)}/posts?${unknownQuery}`),
      ];
      expect([foreign.status, await foreign.json()]).toEqual([unknown.status, await unknown.json()]);
    }
  });
});
