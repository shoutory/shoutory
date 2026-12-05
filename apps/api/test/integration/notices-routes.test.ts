import { randomUUID } from "node:crypto";
import { withSystem } from "@shoutory/db/context/system";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { addWorkspaceMember, seedOrganization, seedWorkspace, signedUser } from "../support/tenancy.js";
import { type Fixture, startFixture } from "./auth/harness.js";

// The reader's own notices, newest first, one page at a time: the list a person opens from the card on the screen.
type User = { id: string; cookie: string };
type Row = Record<string, unknown>;
let fx: Fixture;
let ws: string;
let other: string;
const users: Record<string, User> = {};
const MISSING = "019a0000-0000-7000-8000-000000000000";

const list = (workspace: string, who: User | undefined, query = "") =>
  fx.request(`/api/v1/workspaces/${workspace}/notifications${query}`, {
    headers: who === undefined ? {} : { cookie: who.cookie },
  });
const pageOf = async (answer: Response) => {
  expect(answer.status).toBe(200);
  return (await answer.json()) as { data: Row[]; meta: { next_cursor: string | null } };
};
async function notice(workspace: string, who: User, kind: string, level: string, vars = {}): Promise<string> {
  const subject = randomUUID();
  await withSystem(fx.db.pool("worker"), "ledger", (tx) =>
    tx.query("SELECT app.notice_create($1, $2, $3, $4, $5, $6::jsonb)", [
      workspace,
      who.id,
      kind,
      subject,
      level,
      JSON.stringify(vars),
    ]),
  );
  return subject;
}

beforeAll(async () => {
  fx = await startFixture();
  for (const name of ["owner", "admin", "editor", "viewer", "outsider", "foreign"]) {
    users[name] = await signedUser(fx, `ntc-${name}`);
  }
  ws = await seedWorkspace(fx, await seedOrganization(fx, users.owner?.id ?? ""));
  other = await seedWorkspace(fx, await seedOrganization(fx, users.foreign?.id ?? ""));
  for (const [name, role] of [
    ["owner", "owner"],
    ["admin", "admin"],
    ["editor", "editor"],
    ["viewer", "viewer"],
  ] as const) {
    await addWorkspaceMember(fx, ws, users[name]?.id ?? "", role);
  }
  await addWorkspaceMember(fx, other, users.foreign?.id ?? "", "owner");
}, 60_000);
afterAll(() => fx.close());

const as = (name: string): User => {
  const found = users[name];
  if (!found) throw new Error(`no user ${name}`);
  return found;
};

describe("GET /api/v1/workspaces/{workspace_id}/notifications", () => {
  it("each reader sees only their own notices of this workspace, and no other workspace's", async () => {
    const mine = [
      await notice(ws, as("admin"), "token_expiry", "7d", { name: "Shop page", days: 7 }),
      await notice(ws, as("admin"), "needs_human", "escalation_0", { name: "Shop page" }),
    ];
    const theirs = await notice(ws, as("owner"), "token_expiry", "14d");
    const abroad = await notice(other, as("foreign"), "token_expiry", "1d");
    const adminSees = await pageOf(await list(ws, as("admin")));
    expect(adminSees.data.map((row) => row.subject_id)).toEqual([mine[1], mine[0]]);
    expect(adminSees.data.map((row) => [row.kind, row.level])).toEqual([
      ["needs_human", "escalation_0"],
      ["token_expiry", "7d"],
    ]);
    const ownerSees = await pageOf(await list(ws, as("owner")));
    expect(ownerSees.data.map((row) => row.subject_id)).toEqual([theirs]);
    expect((await pageOf(await list(ws, as("editor")))).data).toEqual([]);
    expect((await pageOf(await list(other, as("foreign")))).data.map((row) => row.subject_id)).toEqual([
      abroad,
    ]);
  });

  it("answers the allowlisted fields only, with the stored variables and a null read time", async () => {
    const subject = await notice(ws, as("viewer"), "held_media", "held", {
      name: "Shop page",
      access_token: "list-token-1",
    });
    const [row] = (await pageOf(await list(ws, as("viewer")))).data;
    expect(Object.keys(row ?? {}).sort()).toEqual(
      ["created_at", "id", "kind", "level", "read_at", "subject_id", "vars"].sort(),
    );
    expect(row).toMatchObject({ subject_id: subject, kind: "held_media", level: "held", read_at: null });
    expect(row?.vars).toEqual({ name: "Shop page" });
    expect(JSON.stringify(row)).not.toContain("list-token-1");
  });
});

describe("the pages of the notices list and who may ask for them", () => {
  it("pages newest first by cursor, with no row twice and none lost", async () => {
    const reader = as("editor");
    const made: string[] = [];
    for (let i = 0; i < 5; i++) made.push(await notice(ws, reader, "token_expiry", `l${i}`));
    const seen: string[] = [];
    let cursor: string | null = null;
    for (let page = 0; page < 3; page++) {
      const answer = await pageOf(await list(ws, reader, `?limit=2${cursor ? `&cursor=${cursor}` : ""}`));
      seen.push(...answer.data.map((row) => String(row.subject_id)));
      cursor = answer.meta.next_cursor;
    }
    expect(seen).toEqual([...made].reverse());
    expect(cursor).toBeNull();
  });

  it("a cursor that names another reader's notice gives an empty page", async () => {
    const [foreign] = (await pageOf(await list(other, as("foreign")))).data;
    const answer = await pageOf(await list(ws, as("owner"), `?cursor=${foreign?.id}`));
    expect(answer.data).toEqual([]);
  });

  it.each(["limit=0", "limit=101", "limit=abc", "cursor=not-a-uuid", "extra=1"])(
    "refuses the query %s with 400",
    async (query) => {
      expect((await list(ws, as("owner"), `?${query}`)).status).toBe(400);
    },
  );

  it("refuses no session with 401, and a non-member or another workspace's member with the 404 of a missing workspace", async () => {
    expect((await list(ws, undefined)).status).toBe(401);
    const shape = async (answer: Response) => {
      const { error } = (await answer.json()) as { error: { code: string; message: string } };
      return [answer.status, error.code, error.message];
    };
    const missing = await shape(await list(MISSING, as("outsider")));
    expect(missing[0]).toBe(404);
    for (const who of [as("outsider"), as("foreign")]) {
      expect(await shape(await list(ws, who))).toEqual(missing);
    }
  });
});

const FOREVER = "2100-01-01T00:00:00.000Z";
const call = (method: "GET" | "POST", path: string, who: User | undefined, body?: object, workspace = ws) =>
  fx.request(`/api/v1/workspaces/${workspace}/notifications${path}`, {
    method,
    headers: who === undefined ? {} : { cookie: who.cookie },
    ...(body === undefined ? {} : { body }),
  });
const markAll = (who: User | undefined, up_to: string = FOREVER) => call("POST", "/read", who, { up_to });
const unreadOf = async (who: User) =>
  ((await (await call("GET", "/count", who)).json()) as { data: { unread: number } }).data.unread;
const changedBy = async (answer: Response) => {
  expect(answer.status).toBe(200);
  return ((await answer.json()) as { data: { changed: number } }).data.changed;
};

describe("one item for each thing a person is told about, counted once", () => {
  it("shows the newest level of a channel's token expiry only, and the count and the list agree", async () => {
    const reader = await signedUser(fx, "ntc-levels");
    await addWorkspaceMember(fx, ws, reader.id, "editor");
    const subject = randomUUID();
    for (const level of ["g1:14d", "g1:7d", "g1:1d"]) {
      await withSystem(fx.db.pool("worker"), "ledger", (tx) =>
        tx.query("SELECT app.notice_create($1, $2, 'token_expiry', $3, $4, '{}'::jsonb)", [
          ws,
          reader.id,
          subject,
          level,
        ]),
      );
    }
    await notice(ws, reader, "token_expiry", "g1:7d");
    const items = (await pageOf(await list(ws, reader))).data;
    expect(items.filter((row) => row.subject_id === subject).map((row) => row.level)).toEqual(["g1:1d"]);
    expect(items).toHaveLength(2);
    expect(await unreadOf(reader)).toBe(2);
  });
});

describe("the unread count and the read state", () => {
  it("marks an item read with its older levels once, answers 0 the second time, and the count follows", async () => {
    const reader = await signedUser(fx, "ntc-read");
    await addWorkspaceMember(fx, ws, reader.id, "editor");
    const subject = await notice(ws, reader, "token_expiry", "g1:14d");
    await withSystem(fx.db.pool("worker"), "ledger", (tx) =>
      tx.query("SELECT app.notice_create($1, $2, 'token_expiry', $3, 'g1:7d', '{}'::jsonb)", [
        ws,
        reader.id,
        subject,
      ]),
    );
    await notice(ws, reader, "held_media", "held");
    expect(await unreadOf(reader)).toBe(2);
    const [item] = (await pageOf(await list(ws, reader))).data.filter((row) => row.subject_id === subject);
    expect(await changedBy(await call("POST", `/${item?.id}/read`, reader))).toBe(1);
    expect(await changedBy(await call("POST", `/${item?.id}/read`, reader))).toBe(0);
    expect(await unreadOf(reader)).toBe(1);
    const after = (await pageOf(await list(ws, reader))).data.find((row) => row.subject_id === subject);
    expect(after?.read_at).not.toBeNull();
  });

  it("marks everything read and says how many items it changed", async () => {
    const reader = await signedUser(fx, "ntc-all");
    await addWorkspaceMember(fx, ws, reader.id, "editor");
    for (const kind of ["token_expiry", "held_media", "needs_human"]) await notice(ws, reader, kind, "x1");
    expect(await changedBy(await markAll(reader))).toBe(3);
    expect(await changedBy(await markAll(reader))).toBe(0);
    expect(await unreadOf(reader)).toBe(0);
  });

  it("marks only what was there at the time the panel showed, and a notice that came after stays unread", async () => {
    const reader = await signedUser(fx, "ntc-upto");
    await addWorkspaceMember(fx, ws, reader.id, "editor");
    await notice(ws, reader, "token_expiry", "x1");
    const shown = (await pageOf(await list(ws, reader))).data[0]?.created_at as string;
    await new Promise((resolve) => setTimeout(resolve, 20));
    await notice(ws, reader, "held_media", "x1");
    expect(await changedBy(await markAll(reader, shown))).toBe(1);
    expect(await unreadOf(reader)).toBe(1);
  });

  it.each([
    ["no body", undefined],
    ["no time", {}],
    ["a time that is not a time", { up_to: "yesterday" }],
    ["a field that is not known", { up_to: FOREVER, extra: 1 }],
  ] as const)("refuses mark all read with %s with 400", async (_name, body) => {
    expect((await call("POST", "/read", as("editor"), body)).status).toBe(400);
  });
});

describe("who can mark, and what the marks refuse", () => {
  it("changes nothing of another reader's, answering 0 as for an id that does not exist", async () => {
    const [theirs] = (await pageOf(await list(ws, as("owner")))).data;
    const before = await unreadOf(as("owner"));
    expect(await changedBy(await call("POST", `/${theirs?.id}/read`, as("editor")))).toBe(0);
    expect(await changedBy(await call("POST", `/${MISSING}/read`, as("editor")))).toBe(0);
    expect(await unreadOf(as("owner"))).toBe(before);
  });

  it.each([
    ["no session", undefined, 401],
    ["a non-member", "outsider", 404],
    ["a member of another workspace", "foreign", 404],
  ] as const)("refuses %s, for the count and for both marks", async (_name, name, status) => {
    const who = name === undefined ? undefined : as(name);
    const answers = await Promise.all([
      call("GET", "/count", who),
      call("POST", `/${MISSING}/read`, who),
      markAll(who),
    ]);
    expect(answers.map((answer) => answer.status)).toEqual([status, status, status]);
  });

  it("refuses an id that is not a uuid with 400", async () => {
    expect((await call("POST", "/not-a-uuid/read", as("editor"))).status).toBe(400);
  });
});
