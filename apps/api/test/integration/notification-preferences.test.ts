import { randomUUID } from "node:crypto";
import { withSystem } from "@shoutory/db/context/system";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { addWorkspaceMember, seedOrganization, seedWorkspace, signedUser } from "../support/tenancy.js";
import { type Fixture, startFixture, WEB } from "./auth/harness.js";

// What a member's preferences do: the screen reads the matrix of event groups by channel with its defaults, a switch is
// stored as an override, and a switch that is off stops exactly its own route: the bell, or the mail.
type User = { id: string; cookie: string };
let fx: Fixture;
let ws: string;
let reader: User;
let email: string;
const PREFS = () => `/api/v1/workspaces/${ws}/notification-preferences`;
const NOTICES = () => `/api/v1/workspaces/${ws}/notifications`;

let counter = 0;
const send = (method: string, path: string, who: User, body?: unknown) =>
  fx.app.request(
    path,
    {
      method,
      headers: { ...WEB, cookie: who.cookie, "content-type": "application/json" },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    },
    { incoming: { socket: { remoteAddress: `192.0.2.${(++counter % 250) + 1}` } } },
  );
const dataOf = async (answer: Response) => ((await answer.json()) as { data: Record<string, unknown> }).data;
const turn = async (group: string, channel: "in_app" | "email" | "digest", enabled: boolean) => {
  const answer = await send("PUT", PREFS(), reader, { event_group: group, channel, enabled });
  expect(answer.status, await answer.clone().text()).toBe(200);
};

beforeAll(async () => {
  fx = await startFixture();
  const founder = await signedUser(fx, "npf-org");
  ws = await seedWorkspace(fx, await seedOrganization(fx, founder.id));
  reader = await signedUser(fx, "npf-reader");
  await addWorkspaceMember(fx, ws, reader.id, "editor");
  email = (
    await fx.admin((client) => client.query('SELECT email FROM auth."user" WHERE id = $1', [reader.id]))
  ).rows[0].email;
});
afterAll(() => fx.close());
afterEach(() =>
  fx.admin(async (client) => {
    await client.query("DELETE FROM app.notification_preferences");
    await client.query("DELETE FROM app.notifications");
    await client.query("DELETE FROM app.email_outbox WHERE template = 'held_media'");
  }),
);

const notice = () =>
  withSystem(fx.db.pool("worker"), "ledger", (tx) =>
    tx.query("SELECT app.notice_create($1, $2, 'held_media', $3, 'held', '{}'::jsonb)", [
      ws,
      reader.id,
      randomUUID(),
    ]),
  );
const mails = async () =>
  Number(
    (
      await fx.admin((client) =>
        client.query(
          "SELECT count(*) AS n FROM app.email_outbox WHERE recipient = $1 AND template = 'held_media'",
          [email],
        ),
      )
    ).rows[0].n,
  );
const unread = async () =>
  ((await dataOf(await send("GET", `${NOTICES()}/count`, reader))) as { unread: number }).unread;
const listed = async () =>
  ((await (await send("GET", NOTICES(), reader)).json()) as { data: unknown[] }).data.length;

const GROUPS = [
  "approval_requests",
  "approval_results",
  "published",
  "post_failed",
  "post_missed",
  "post_held",
  "needs_check",
  "channel_access",
  "feed_stopped",
  "webhooks",
  "ai_key",
];

// Bell, mail and digest as a member who chose nothing gets them.
const defaultsOf = (group: string) => [
  group,
  group !== "published",
  group !== "published" && group !== "feed_stopped",
  false,
];

describe("the matrix of preferences", () => {
  it("lists the event groups in order with the defaults: published off, the rest on but the mail of a stopped feed, digest off, and no digest schedule", async () => {
    const read = await dataOf(await send("GET", PREFS(), reader));
    const groups = read.groups as { event_group: string; in_app: boolean; email: boolean; digest: boolean }[];
    expect(groups.map((row) => row.event_group)).toEqual(GROUPS);
    expect(groups.map((row) => [row.event_group, row.in_app, row.email, row.digest])).toEqual(
      GROUPS.map(defaultsOf),
    );
    expect(read.digest).toMatchObject({ frequency: null, local_time: null, zone: null, last_state: null });
    expect(read.target_kinds).toEqual([
      { kind: "slack", name: "Slack" },
      { kind: "discord", name: "Discord" },
      { kind: "telegram", name: "Telegram" },
    ]);
  });

  it("stores a switch as the member's own override, and a schedule with the zone of the workspace until one is chosen", async () => {
    await turn("post_held", "email", false);
    await turn("post_held", "digest", true);
    const answer = await send("PUT", `${PREFS()}/digest-schedule`, reader, {
      frequency: "weekly",
      local_time: "07:30",
      zone: "Europe/Berlin",
    });
    expect(answer.status, await answer.clone().text()).toBe(200);
    const read = await dataOf(await send("GET", PREFS(), reader));
    const held = (read.groups as { event_group: string; email: boolean; digest: boolean }[]).find(
      (row) => row.event_group === "post_held",
    );
    expect([held?.email, held?.digest]).toEqual([false, true]);
    expect(read.digest).toMatchObject({ frequency: "weekly", local_time: "07:30", zone: "Europe/Berlin" });
  });

  it.each([
    ["a group that is not one", { event_group: "all", channel: "email", enabled: true }],
    ["a channel that is not one", { event_group: "post_held", channel: "slack", enabled: true }],
    ["a switch that is not a boolean", { event_group: "post_held", channel: "email", enabled: "yes" }],
    ["a field that is not known", { event_group: "post_held", channel: "email", enabled: true, extra: 1 }],
  ])("refuses %s with 400 and stores nothing", async (_name, body) => {
    expect((await send("PUT", PREFS(), reader, body)).status).toBe(400);
    const rows = await fx.admin((client) => client.query("SELECT 1 FROM app.notification_preferences"));
    expect(rows.rows).toHaveLength(0);
  });

  it.each([
    ["a zone that does not exist", { frequency: "daily", local_time: "08:00", zone: "Mars/Base" }, 422],
    ["a frequency that is not one", { frequency: "hourly", local_time: "08:00", zone: null }, 400],
    ["a time that is not a time", { frequency: "daily", local_time: "25:00", zone: null }, 400],
  ])("refuses a schedule with %s", async (_name, body, status) => {
    expect((await send("PUT", `${PREFS()}/digest-schedule`, reader, body)).status).toBe(status);
  });
});

describe("the defaults of the matrix", () => {
  it("gives each group's default beside the member's own value, so a switched-off route still names what it was", async () => {
    await turn("post_held", "email", false);
    const read = await dataOf(await send("GET", PREFS(), reader));
    const rows = read.groups as Record<string, string | boolean>[];
    expect(
      rows.map((row) => [row.event_group, row.default_in_app, row.default_email, row.default_digest]),
    ).toEqual(GROUPS.map(defaultsOf));
    expect(rows.find((row) => row.event_group === "post_held")).toMatchObject({
      email: false,
      default_email: true,
    });
  });
});

describe("a switch that is off stops its own route and no other", () => {
  it("with everything on a notice gives a bell item and a mail", async () => {
    await notice();
    expect([await listed(), await unread(), await mails()]).toEqual([1, 1, 1]);
  });

  it("in app off: the item is kept but not listed, counted or marked, and the mail still goes", async () => {
    await turn("post_held", "in_app", false);
    await notice();
    expect([await listed(), await unread(), await mails()]).toEqual([0, 0, 1]);
    const marked = await send("POST", `${NOTICES()}/read`, reader, {
      up_to: "2100-01-01T00:00:00.000Z",
      snapshot: "3:3:",
    });
    expect(((await dataOf(marked)) as { changed: number }).changed).toBe(0);
    const kept = await fx.admin((client) => client.query("SELECT in_app, read_at FROM app.notifications"));
    expect(kept.rows).toEqual([{ in_app: false, read_at: null }]);
  });

  it("mail off: the bell item is listed and counted and no mail is queued", async () => {
    await turn("post_held", "email", false);
    await notice();
    expect([await listed(), await unread(), await mails()]).toEqual([1, 1, 0]);
  });

  it("another group's switch changes nothing for this one", async () => {
    await turn("post_failed", "email", false);
    await turn("post_failed", "in_app", false);
    await notice();
    expect([await listed(), await unread(), await mails()]).toEqual([1, 1, 1]);
  });
});
