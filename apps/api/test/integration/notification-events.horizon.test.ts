import { randomUUID } from "node:crypto";
import { withSystem } from "@shoutory/db/context/system";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { type Frame, openStream, type Stream } from "../support/sse.js";
import { addWorkspaceMember, seedOrganization, seedWorkspace, signedUser } from "../support/tenancy.js";
import { type Fixture, startFixture } from "./auth/harness.js";

// A notification reaches the stream of the person it is for, in the workspace it belongs to, as its id and its kind
// and nothing else. It is written the way the notice job writes one, so the stream has to carry what that producer
// leaves.
type User = { id: string; cookie: string };
let fx: Fixture;
let ws: string;
let other: string;
const users: Record<string, User> = {};
const user = (name: string): User => {
  const found = users[name];
  if (!found) throw new Error(`no user ${name}`);
  return found;
};
const open: Stream[] = [];
const events = (workspace: string) => `/api/v1/workspaces/${workspace}/events`;
const connect = async (who: User, workspace = ws): Promise<Stream> => {
  const stream = await openStream(fx, events(workspace), { cookie: who.cookie });
  open.push(stream);
  return stream;
};
const isNotification = (frame: { event?: string | undefined }) => frame.event === "notification.created";
const SECRET = "Secret channel name";

beforeAll(async () => {
  fx = await startFixture({ events: { tickMs: 150, safetyReadMs: 150 } });
  const founder = await signedUser(fx, "notification-org");
  const organization = await seedOrganization(fx, founder.id);
  ws = await seedWorkspace(fx, organization);
  other = await seedWorkspace(fx, organization);
  for (const name of ["recipient", "bystander", "leaver"] as const) {
    users[name] = await signedUser(fx, `notification-${name}`);
    await addWorkspaceMember(fx, ws, user(name).id, name === "recipient" ? "editor" : "viewer");
  }
  await addWorkspaceMember(fx, other, user("recipient").id, "editor");
});
afterAll(() => fx.close());
afterEach(() => {
  for (const stream of open.splice(0)) stream.close();
});

const notify = (workspace: string, who: User, kind = "token_expiry") =>
  withSystem(fx.db.pool("worker"), "ledger", (tx) =>
    tx.query("SELECT app.notice_create($1, $2, $3, $4, $5, $6::jsonb) AS made", [
      workspace,
      who.id,
      kind,
      randomUUID(),
      "g1:7d",
      JSON.stringify({ name: SECRET, days: 7 }),
    ]),
  );
const kindOf = (frame: Frame) => (JSON.parse(frame.data ?? "{}") as { kind?: string }).kind;
const ofKind = (kind: string) => (frame: Frame) => isNotification(frame) && kindOf(frame) === kind;
const kinds = (stream: Stream) => stream.frames().filter(isNotification).map(kindOf);

describe("a notification event reaches only its recipient's stream", () => {
  it("not another member's stream, not the same person's stream of another workspace, not a removed member's", async () => {
    const recipient = await connect(user("recipient"));
    const bystander = await connect(user("bystander"));
    const elsewhere = await connect(user("recipient"), other);
    const leaver = await connect(user("leaver"));
    await fx.admin((client) =>
      client.query("DELETE FROM app.workspace_members WHERE workspace_id = $1 AND user_id = $2", [
        ws,
        user("leaver").id,
      ]),
    );
    expect(await leaver.ended(3_000)).toBe(true);
    const made = await notify(ws, user("recipient"));
    expect(made.rows[0]).toEqual({ made: true });
    expect(await recipient.waitFor(isNotification, 3_000)).toBe(true);
    // A later notice of each open stream's own: one of the first, being older, would be written before it.
    await notify(ws, user("bystander"), "held_media");
    await notify(other, user("recipient"), "held_media");
    for (const stream of [bystander, elsewhere])
      expect(await stream.waitFor(ofKind("held_media"), 3_000)).toBe(true);
    expect([bystander, elsewhere, leaver].map(kinds)).toEqual([["held_media"], ["held_media"], []]);
  });

  it("carries the notification id and its kind, never its variables or a name", async () => {
    const stream = await connect(user("recipient"));
    await notify(ws, user("recipient"), "held_media");
    expect(await stream.waitFor(isNotification, 3_000)).toBe(true);
    const frames = stream.frames().filter(isNotification);
    expect(frames).toHaveLength(1);
    const [frame] = frames;
    expect(Object.keys(JSON.parse(frame?.data ?? "{}")).sort()).toEqual(["id", "kind"]);
    expect(JSON.parse(frame?.data ?? "{}").kind).toBe("held_media");
    expect(frame?.id).toMatch(/^\d{1,20}:[0-9a-f-]{36}$/);
    expect(stream.text()).not.toContain(SECRET);
  });
});

describe("a member whose role cannot see the workspace's posts", () => {
  it("is refused the stream with 403 and still reads the list and the count and marks them read, without live updates", async () => {
    const limited = await signedUser(fx, "notification-limited");
    // The guard on roles refuses a list without posts.view, so no role can be made like this any more: the row is
    // planted with triggers off to keep the route's own check of the code tested.
    await fx.admin(async (client) => {
      await client.query("BEGIN");
      await client.query("SET LOCAL session_replication_role = replica");
      const role = await client.query(
        "INSERT INTO app.roles (workspace_id, key, name, permissions) VALUES ($1, 'nobody', 'Nobody', '{}') RETURNING id",
        [ws],
      );
      await client.query(
        "INSERT INTO app.workspace_members (workspace_id, user_id, role_id) VALUES ($1, $2, $3)",
        [ws, limited.id, role.rows[0].id],
      );
      await client.query("COMMIT");
    });
    const stream = await connect(limited);
    expect(stream.status).toBe(403);
    await notify(ws, limited);
    const read = (path: string) =>
      fx.request(`/api/v1/workspaces/${ws}/notifications${path}`, { headers: { cookie: limited.cookie } });
    expect([(await read("")).status, (await read("/count")).status]).toEqual([200, 200]);
    const mark = async (path: string) => {
      const answer = await fx.request(`/api/v1/workspaces/${ws}/notifications${path}`, {
        method: "POST",
        headers: { cookie: limited.cookie },
        body: { up_to: "2100-01-01T00:00:00.000Z", snapshot: "3:2000000000:" },
      });
      return [answer.status, ((await answer.json()) as { data?: { changed: number } }).data?.changed];
    };
    expect(await mark("/read")).toEqual([200, 1]);
    expect(await read("/count").then((answer) => answer.json())).toEqual({ data: { unread: 0 } });
  });
});

describe("a notification the member switched off in the app", () => {
  it("is never streamed, and the stream carries the next one once the switch is on again", async () => {
    const person = user("recipient");
    await fx.admin((client) =>
      client.query(
        `INSERT INTO app.notification_preferences (workspace_id, member_id, event_type, channel, enabled)
         VALUES ($1, (SELECT m.id FROM app.workspace_members m WHERE m.workspace_id = $1 AND m.user_id = $2),
           'channel_access', 'in_app', false)`,
        [ws, person.id],
      ),
    );
    const stream = await connect(person);
    await notify(ws, person);
    // A later notice of a group still switched on: the one switched off, being older, would be written before it.
    await notify(ws, person, "held_media");
    expect(await stream.waitFor(ofKind("held_media"), 3_000)).toBe(true);
    expect(kinds(stream)).toEqual(["held_media"]);
    await fx.admin((client) => client.query("DELETE FROM app.notification_preferences"));
    await notify(ws, person);
    expect(await stream.waitFor(ofKind("token_expiry"), 3_000)).toBe(true);
  });
});
