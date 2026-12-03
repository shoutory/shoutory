import { SealedSecret } from "@shoutory/core/crypto";
import { manifestSchema } from "@shoutory/provider-sdk/manifest";
import { fixtureOAuthManifest } from "@shoutory/testkit/fixture-oauth/manifest";
import { createFixtureAdapter } from "@shoutory/testkit/fixture-provider/adapter";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  addWorkspaceMember,
  seedChannel,
  seedOrganization,
  seedWorkspace,
  signedUser,
} from "../support/tenancy.js";
import { type Fixture, PEPPER, startFixture } from "./auth/harness.js";

// The composer helper routes: who may write, the audit row of each write, and the replay of apply and convert under one
// key.
type User = { id: string; cookie: string };
const manifest = manifestSchema.parse({
  ...fixtureOAuthManifest,
  providerDefault: { max_length: 280, sensitive: false, tag: "x" },
});

let fx: Fixture;
let ws: string;
let other: string;
let channel: string;
let theirChannel: string;
const users: Record<string, User> = {};
const user = (name: string): User => {
  const found = users[name];
  if (!found) throw new Error(`no user ${name}`);
  return found;
};
const SEATS = ["owner", "admin", "editor", "approver", "viewer"] as const;

let keyNo = 0;
const key = () => `helpers-key-${++keyNo}`;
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
const base = (workspace: string) => `/api/v1/workspaces/${workspace}`;
const errorOf = async (answer: Response) =>
  ((await answer.json()) as { error?: { code: string; details?: Record<string, unknown> } }).error;
const dataOf = async (answer: Response) => ((await answer.json()) as { data: Record<string, unknown> }).data;
const count = async (table: string) =>
  Number(
    (
      await fx.admin((client) =>
        client.query(`SELECT count(*) AS n FROM app.${table} WHERE workspace_id = $1`, [ws]),
      )
    ).rows[0]?.n,
  );
const draftFor = (target: string) => ({
  variants: [
    {
      channel_id: target,
      locale: null,
      post_type: "text",
      text: "Hello {{name}}",
      parts: [],
      settings: {},
      media: [],
    },
  ],
});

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
  const founder = await signedUser(fx, "helpers-org");
  ws = await seedWorkspace(fx, await seedOrganization(fx, founder.id));
  for (const seatName of SEATS) {
    users[seatName] = await signedUser(fx, `helpers-${seatName}`);
    await addWorkspaceMember(fx, ws, user(seatName).id, seatName);
  }
  users.foreign = await signedUser(fx, "helpers-foreign");
  other = await seedWorkspace(fx, await seedOrganization(fx, user("foreign").id));
  await addWorkspaceMember(fx, other, user("foreign").id, "owner");
  channel = await seedChannel(fx, ws, "connected", "helpers-c1", "fixture_oauth");
  theirChannel = await seedChannel(fx, other, "connected", "helpers-c2", "fixture_oauth");
});
afterAll(() => fx.close());

interface Kind {
  readonly name: string;
  readonly path: string;
  readonly body: (target?: string) => unknown;
  readonly created: string;
  readonly deleted: string;
  readonly table: string;
}
const KINDS: readonly Kind[] = [
  {
    name: "snippet",
    path: "snippets",
    body: () => ({ kind: "snippet", name: "Sign-off", body: "Thanks for reading" }),
    created: "snippet.created",
    deleted: "snippet.deleted",
    table: "snippets",
  },
  {
    name: "hashtag group",
    path: "hashtag-groups",
    body: () => ({ name: "Launch", tags: ["launch", "news"] }),
    created: "hashtag.group_created",
    deleted: "hashtag.group_deleted",
    table: "hashtag_groups",
  },
  {
    name: "template",
    path: "templates",
    body: (target = channel) => ({ name: "Weekly", draft: draftFor(target) }),
    created: "template.created",
    deleted: "template.deleted",
    table: "templates",
  },
  {
    name: "idea",
    path: "ideas",
    body: () => ({ title: "An idea", body: "Its body" }),
    created: "idea.created",
    deleted: "idea.deleted",
    table: "ideas",
  },
];
const audited = (action: string, resource: string) =>
  fx.admin(
    async (client) =>
      (
        await client.query("SELECT 1 FROM app.audit_logs WHERE action = $1 AND resource_id = $2", [
          action,
          resource,
        ])
      ).rowCount,
  );

describe("who may write the saved helpers", () => {
  it.each(KINDS)(
    "$name: a viewer is refused 403 and an editor creates one, with one audit row",
    async (kind) => {
      const before = await count(kind.table);
      const refused = await send(user("viewer"), "POST", `${base(ws)}/${kind.path}`, kind.body(), {
        "idempotency-key": key(),
      });
      expect([refused.status, (await errorOf(refused))?.code]).toEqual([403, "forbidden"]);
      expect(await count(kind.table)).toBe(before);
      const made = await send(user("editor"), "POST", `${base(ws)}/${kind.path}`, kind.body(), {
        "idempotency-key": key(),
      });
      expect(made.status).toBe(201);
      const id = (await dataOf(made)).id as string;
      expect(await audited(kind.created, id)).toBe(1);
      const gone = await send(user("editor"), "DELETE", `${base(ws)}/${kind.path}/${id}`);
      expect(gone.status).toBeLessThan(300);
      expect(await audited(kind.deleted, id)).toBe(1);
    },
  );

  it.each(KINDS)("$name: another workspace's id answers 404 not_found", async (kind) => {
    const made = await send(user("foreign"), "POST", `${base(other)}/${kind.path}`, kind.body(theirChannel), {
      "idempotency-key": key(),
    });
    expect(made.status).toBe(201);
    const id = (await dataOf(made)).id as string;
    const gone = await send(user("owner"), "DELETE", `${base(ws)}/${kind.path}/${id}`);
    expect([gone.status, (await errorOf(gone))?.code]).toEqual([404, "not_found"]);
  });
});

const list = (who: User, path: string) => send(who, "GET", `${base(ws)}/${path}`);
const make = async (path: string, body: unknown) => {
  const made = await send(user("editor"), "POST", `${base(ws)}/${path}`, body, {
    "idempotency-key": key(),
  });
  expect(made.status).toBe(201);
  return (await dataOf(made)).id as string;
};

describe("the tags of a group", () => {
  it.each([["bad tag"], ["bad-tag"], ["bad,tag"], ["bad#tag"]])(
    "the table refuses %j, which is not letters, marks, digits and an underscore",
    async (tag) => {
      const stored = fx.admin((client) =>
        client.query(
          "INSERT INTO app.hashtag_groups (workspace_id, name, tags, created_by) VALUES ($1, 'x', $2, $3)",
          [ws, [tag], user("owner").id],
        ),
      );
      await expect(stored).rejects.toThrow(/hashtag_groups_tags_check|check constraint/);
    },
  );
});

describe("the lists", () => {
  it("a viewer reads every list and the full row of a snippet, and the list shows a preview of a long body", async () => {
    const body = "x".repeat(1500);
    const id = await make("snippets", { kind: "snippet", name: `long-${key()}`, body });
    for (const path of ["snippets", "hashtag-groups", "templates", "ideas"]) {
      expect((await list(user("viewer"), path)).status).toBe(200);
    }
    const rows = (
      (await (await list(user("viewer"), "snippets")).json()) as { data: Record<string, string>[] }
    ).data;
    expect(rows.find((row) => row.id === id)?.body_preview).toHaveLength(200);
    const full = await dataOf(await list(user("viewer"), `snippets/${id}`));
    expect(full.body).toBe(body);
  });

  it("a variable is listed whole, so the composer can write its value in", async () => {
    const value = "v".repeat(400);
    const id = await make("snippets", {
      kind: "variable",
      name: `v${key().replaceAll("-", "_")}`.slice(0, 32).toLowerCase(),
      body: value,
    });
    const rows = (
      (await (await list(user("viewer"), "snippets")).json()) as { data: Record<string, string>[] }
    ).data;
    expect(rows.find((row) => row.id === id)?.body_preview).toBe(value);
  });
});

describe("the pages and versions of the lists", () => {
  it("pages by a cursor of 1 to 100 rows, newest first, with no row twice", async () => {
    const ids = [await make("ideas", { title: "one" }), await make("ideas", { title: "two" })];
    const first = (await (await list(user("viewer"), "ideas?limit=1")).json()) as {
      data: { id: string }[];
      meta: { next_cursor: string | null };
    };
    expect(first.data).toHaveLength(1);
    expect(first.meta.next_cursor).toBe(first.data[0]?.id);
    const second = (await (
      await list(user("viewer"), `ideas?limit=1&cursor=${first.meta.next_cursor}`)
    ).json()) as { data: { id: string }[] };
    expect(second.data[0]?.id).not.toBe(first.data[0]?.id);
    expect(ids).toContain(first.data[0]?.id);
    expect((await list(user("viewer"), "ideas?limit=101")).status).toBe(400);
  });

  it("a save of a template or an idea writes one audit row naming it", async () => {
    const idea = await make("ideas", { title: "audited save" });
    const named = { ...(KINDS[2]?.body() as object), name: "Audited save" };
    const template = await make("templates", named);
    const saved = [
      await send(user("editor"), "PUT", `${base(ws)}/ideas/${idea}`, {
        title: "again",
        body: "",
        version: 1,
      }),
      await send(user("editor"), "PUT", `${base(ws)}/templates/${template}`, {
        ...named,
        version: 1,
      }),
    ];
    expect(saved.map((answer) => answer.status)).toEqual([200, 200]);
    expect([await audited("idea.updated", idea), await audited("template.updated", template)]).toEqual([
      1, 1,
    ]);
  });

  it("a stale version on a save is a conflict and the row is unchanged", async () => {
    const id = await make("ideas", { title: "versioned" });
    const stale = await send(user("editor"), "PUT", `${base(ws)}/ideas/${id}`, {
      title: "changed",
      body: "",
      version: 9,
    });
    expect([stale.status, (await errorOf(stale))?.code]).toEqual([409, "conflict"]);
    const kept = await dataOf(await list(user("viewer"), `ideas/${id}`));
    expect(kept.title).toBe("versioned");
  });
});

describe("the key of apply and convert", () => {
  const draftsOf = async () =>
    Number(
      (
        await fx.admin((client) =>
          client.query("SELECT count(*) AS n FROM app.posts WHERE workspace_id = $1", [ws]),
        )
      ).rows[0]?.n,
    );

  it.each(["apply", "convert"])(
    "%s without an Idempotency-Key is 400 idempotency_key_required and makes no draft",
    async (what) => {
      const made = await send(
        user("editor"),
        "POST",
        `${base(ws)}/${what === "apply" ? "templates" : "ideas"}`,
        what === "apply" ? KINDS[2]?.body() : KINDS[3]?.body(),
        { "idempotency-key": key() },
      );
      const id = (await dataOf(made)).id as string;
      const before = await draftsOf();
      const refused = await send(
        user("editor"),
        "POST",
        what === "apply" ? `${base(ws)}/templates/${id}/apply` : `${base(ws)}/ideas/${id}/convert`,
        what === "apply" ? {} : { channel_ids: [channel] },
      );
      expect([refused.status, (await errorOf(refused))?.details?.reason]).toEqual([
        400,
        "idempotency_key_required",
      ]);
      expect(await draftsOf()).toBe(before);
    },
  );
});

describe("a template applied while one of its labels is deleted", () => {
  it("is 409 version_changed and leaves no draft", async () => {
    const editor = user("editor");
    const labelMade = await send(
      editor,
      "POST",
      `${base(ws)}/labels`,
      { name: "Template race label", colour: "red" },
      { "idempotency-key": key() },
    );
    const label = (await dataOf(labelMade)).id as string;
    const template = await send(
      editor,
      "POST",
      `${base(ws)}/templates`,
      { name: "Labelled", draft: draftFor(channel), label_ids: [label] },
      { "idempotency-key": key() },
    );
    const id = (await dataOf(template)).id as string;
    const before = await count("posts");
    const refused = await fx.admin(async (client) => {
      await client.query("BEGIN");
      await client.query("DELETE FROM app.labels WHERE id = $1", [label]);
      const pending = send(
        editor,
        "POST",
        `${base(ws)}/templates/${id}/apply`,
        {},
        { "idempotency-key": key() },
      );
      for (let tries = 0; tries < 100; tries++) {
        const waiting = await client.query("SELECT count(*)::int AS n FROM pg_locks WHERE NOT granted");
        if (waiting.rows[0].n > 0) break;
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      await client.query("COMMIT");
      return pending;
    });
    const error = await errorOf(refused);
    expect([refused.status, error?.code, error?.details?.reason]).toEqual([
      409,
      "conflict",
      "version_changed",
    ]);
    expect(await count("posts")).toBe(before);
  });
});
