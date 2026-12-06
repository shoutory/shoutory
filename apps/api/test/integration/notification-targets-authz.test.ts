import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { bodyOf, chatEgress } from "../support/chat-targets.js";
import { addWorkspaceMember, seedOrganization, seedWorkspace, signedUser } from "../support/tenancy.js";
import { type Fixture, startFixture, WEB } from "./auth/harness.js";

// One authorization table over the preference and target routes: who may call each, that a save and a rotate need a
// recent step-up while a delete and a test need only the session, that CSRF is checked, that a member reads and writes
// only their own preferences, that another workspace's member reaches nothing, and that targets are capped.
type User = { id: string; cookie: string };
const SEATS = ["owner", "admin", "editor", "approver", "viewer"] as const;
const MANAGE = { owner: true, admin: true, editor: false, approver: false, viewer: false };
const EVERYONE = { owner: true, admin: true, editor: true, approver: true, viewer: true };
// The most targets one workspace holds (the plan states the cap without a number; the lead sets it).
const CAP = 10;

const egress = chatEgress();
let fx: Fixture;
let ws: string;
let other: string;
const users: Record<string, User> = {};
const user = (name: string): User => {
  const found = users[name];
  if (!found) throw new Error(`no user ${name}`);
  return found;
};
const PREFS = (workspace: string) => `/api/v1/workspaces/${workspace}/notification-preferences`;
const TARGETS = (workspace: string) => `/api/v1/workspaces/${workspace}/notification-targets`;

let counter = 0;
const send = (
  who: User | undefined,
  method: string,
  path: string,
  body?: unknown,
  headers: Record<string, string> = WEB,
) =>
  fx.app.request(
    path,
    {
      method,
      headers: {
        ...headers,
        ...(who ? { cookie: who.cookie } : {}),
        "content-type": "application/json",
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    },
    { incoming: { socket: { remoteAddress: `192.0.2.${(++counter % 250) + 1}` } } },
  );
const errorOf = async (answer: Response) =>
  ((await answer.json()) as { error?: { code: string } }).error?.code;
const dataOf = async (answer: Response) => ((await answer.json()) as { data: Record<string, unknown> }).data;

const created = async (secret = `authz-secret-${++counter}`, who = user("owner"), workspace = ws) => {
  const answer = await send(who, "POST", TARGETS(workspace), bodyOf("slack", secret));
  expect(answer.status, await answer.clone().text()).toBe(201);
  return (await dataOf(answer)).id as string;
};
const staleStepUp = (userId: string) =>
  fx.admin((client) =>
    client.query("UPDATE app.session_step_ups SET at = at - interval '11 minutes' WHERE user_id = $1", [
      userId,
    ]),
  );
const freshStepUp = (userId: string) =>
  fx.admin((client) =>
    client.query("UPDATE app.session_step_ups SET at = clock_timestamp() WHERE user_id = $1", [userId]),
  );
const targetCount = async (workspace = ws) =>
  Number(
    (
      await fx.admin((client) =>
        client.query("SELECT count(*) AS n FROM app.notification_targets WHERE workspace_id = $1", [
          workspace,
        ]),
      )
    ).rows[0].n,
  );

beforeAll(async () => {
  fx = await startFixture({ targetFetch: egress.forKind });
  const founder = await signedUser(fx, "ntg-org");
  ws = await seedWorkspace(fx, await seedOrganization(fx, founder.id));
  for (const seatName of SEATS) {
    users[seatName] = await signedUser(fx, `ntg-${seatName}`);
    await addWorkspaceMember(fx, ws, user(seatName).id, seatName);
  }
  users.foreign = await signedUser(fx, "ntg-foreign");
  other = await seedWorkspace(fx, await seedOrganization(fx, user("foreign").id));
  await addWorkspaceMember(fx, other, user("foreign").id, "owner");
});
afterAll(() => fx.close());
afterEach(async () => {
  egress.reset();
  await fx.admin(async (client) => {
    await client.query("DELETE FROM app.notification_preferences");
    await client.query("DELETE FROM app.notification_targets");
    await client.query("DELETE FROM app.rate_buckets WHERE scope = 'target_test_message'");
  });
});

type Route = {
  name: string;
  may: Record<string, boolean>;
  call: (who: User | undefined) => Promise<Response> | Response;
};
const ROUTES: Route[] = [
  { name: "preferences read", may: EVERYONE, call: (who) => send(who, "GET", PREFS(ws)) },
  {
    name: "preference save",
    may: EVERYONE,
    call: (who) =>
      send(who, "PUT", PREFS(ws), { event_group: "post_failed", channel: "email", enabled: false }),
  },
  { name: "targets list", may: MANAGE, call: (who) => send(who, "GET", TARGETS(ws)) },
  {
    name: "target create",
    may: MANAGE,
    call: (who) => send(who, "POST", TARGETS(ws), bodyOf("slack", "authz-a1")),
  },
  {
    name: "target rotate",
    may: MANAGE,
    call: async (who) => send(who, "PUT", `${TARGETS(ws)}/${await created()}`, bodyOf("slack", "authz-b2")),
  },
  {
    name: "target delete",
    may: MANAGE,
    call: async (who) => send(who, "DELETE", `${TARGETS(ws)}/${await created()}`),
  },
  {
    name: "target test",
    may: MANAGE,
    call: async (who) => send(who, "POST", `${TARGETS(ws)}/${await created()}/test`, {}),
  },
];
const CASES = ROUTES.flatMap((route) => SEATS.map((seatName) => [route.name, seatName] as const));
const route = (name: string) => ROUTES.find((one) => one.name === name) as Route;

describe("who may call the preference and target routes", () => {
  it.each(CASES)(
    "%s: %s is allowed, or answers 403 by the permission the route needs",
    async (name, seatName) => {
      const answered = await route(name).call(user(seatName));
      if (route(name).may[seatName]) expect(answered.status, name).toBeLessThan(300);
      else expect([answered.status, await errorOf(answered)]).toEqual([403, "forbidden"]);
    },
  );

  it.each(ROUTES.map((one) => one.name))("%s: no session answers 401", async (name) => {
    expect((await route(name).call(undefined)).status).toBe(401);
  });

  it.each([
    [
      "preference save",
      "PUT",
      () => PREFS(ws),
      { event_group: "post_failed", channel: "email", enabled: false },
    ],
    ["target create", "POST", () => TARGETS(ws), bodyOf("slack", "authz-csrf")],
  ] as const)(
    "%s without the web client header answers 403 csrf_rejected and changes nothing",
    async (_name, method, path, body) => {
      const { "x-shoutory-client": _dropped, ...withoutClient } = WEB;
      const answered = await send(user("owner"), method, path(), body, withoutClient);
      expect([answered.status, await errorOf(answered)]).toEqual([403, "csrf_rejected"]);
      expect(await targetCount()).toBe(0);
    },
  );
});

describe("what needs a recent step-up and what needs only the session", () => {
  it("a save and a rotate answer 403 step_up_required after ten minutes, a delete and a test do not", async () => {
    const id = await created();
    await staleStepUp(user("owner").id);
    const refused = await Promise.all([
      send(user("owner"), "POST", TARGETS(ws), bodyOf("slack", "authz-stale-1")),
      send(user("owner"), "PUT", `${TARGETS(ws)}/${id}`, bodyOf("slack", "authz-stale-2")),
    ]);
    expect(await Promise.all(refused.map(async (answer) => [answer.status, await errorOf(answer)]))).toEqual([
      [403, "step_up_required"],
      [403, "step_up_required"],
    ]);
    expect(await targetCount()).toBe(1);
    const tested = await send(user("owner"), "POST", `${TARGETS(ws)}/${id}/test`, {});
    const removed = await send(user("owner"), "DELETE", `${TARGETS(ws)}/${id}`);
    expect([tested.status, removed.status]).toEqual([200, 200]);
    await freshStepUp(user("owner").id);
  });
});

describe("a member's own preferences, and another workspace", () => {
  it("never reads or writes another member's preference: each sees only what they saved", async () => {
    const save = (who: User, enabled: boolean) =>
      send(who, "PUT", PREFS(ws), { event_group: "post_failed", channel: "email", enabled });
    expect((await save(user("editor"), false)).status).toBe(200);
    const mine = JSON.stringify(await dataOf(await send(user("editor"), "GET", PREFS(ws))));
    const theirs = JSON.stringify(await dataOf(await send(user("viewer"), "GET", PREFS(ws))));
    expect(mine).not.toBe(theirs);
    expect((await save(user("viewer"), true)).status).toBe(200);
    expect(JSON.stringify(await dataOf(await send(user("editor"), "GET", PREFS(ws))))).toBe(mine);
    const rows = await fx.admin((client) =>
      client.query("SELECT member_id, enabled FROM app.notification_preferences ORDER BY enabled"),
    );
    expect(rows.rows.map((row) => row.enabled)).toEqual([false, true]);
  });

  it.each([
    ["preferences read", () => send(user("foreign"), "GET", PREFS(ws))],
    [
      "preference save",
      () =>
        send(user("foreign"), "PUT", PREFS(ws), {
          event_group: "post_failed",
          channel: "email",
          enabled: false,
        }),
    ],
    ["targets list", () => send(user("foreign"), "GET", TARGETS(ws))],
    ["target create", () => send(user("foreign"), "POST", TARGETS(ws), bodyOf("slack", "authz-foreign"))],
  ] as const)("%s by a member of another workspace answers 404 and changes nothing", async (_name, call) => {
    const answered = await call();
    expect([answered.status, await errorOf(answered)]).toEqual([404, "not_found"]);
    expect(await targetCount()).toBe(0);
    expect(await targetCount(other)).toBe(0);
  });

  it("a target of this workspace cannot be rotated, deleted or tested through another workspace's path", async () => {
    const id = await created();
    const answers = await Promise.all([
      send(user("foreign"), "PUT", `${TARGETS(other)}/${id}`, bodyOf("slack", "authz-cross")),
      send(user("foreign"), "DELETE", `${TARGETS(other)}/${id}`),
      send(user("foreign"), "POST", `${TARGETS(other)}/${id}/test`, {}),
    ]);
    expect(answers.map((answer) => answer.status)).toEqual([404, 404, 404]);
    expect(await targetCount()).toBe(1);
    expect(egress.calls).toEqual([]);
  });
});

describe("targets per workspace", () => {
  it("are capped: one past the cap answers limit_reached and adds nothing, and a delete frees a place", async () => {
    const ids: string[] = [];
    for (let made = 0; made < CAP; made++) ids.push(await created());
    const over = await send(user("owner"), "POST", TARGETS(ws), bodyOf("slack", "authz-over"));
    expect([over.status, await errorOf(over)]).toEqual([409, "limit_reached"]);
    expect(await targetCount()).toBe(CAP);
    expect((await send(user("owner"), "DELETE", `${TARGETS(ws)}/${ids[0]}`)).status).toBe(200);
    expect((await send(user("owner"), "POST", TARGETS(ws), bodyOf("slack", "authz-again"))).status).toBe(201);
  });

  it("two creates at one below the cap leave exactly the cap, one of them refused", async () => {
    for (let made = 0; made < CAP - 1; made++) await created();
    const both = await Promise.all([
      send(user("owner"), "POST", TARGETS(ws), bodyOf("slack", "authz-race-1")),
      send(user("owner"), "POST", TARGETS(ws), bodyOf("slack", "authz-race-2")),
    ]);
    expect(both.map((answer) => answer.status).sort()).toEqual([201, 409]);
    expect(await targetCount()).toBe(CAP);
  });
});

describe("the test message", () => {
  it("is limited to ten for a workspace in 300 seconds: the eleventh answers 429 with a Retry-After", async () => {
    const id = await created();
    for (let sent = 0; sent < 10; sent++) {
      const answer = await send(user("owner"), "POST", `${TARGETS(ws)}/${id}/test`, {});
      expect(answer.status).toBe(200);
    }
    const over = await send(user("owner"), "POST", `${TARGETS(ws)}/${id}/test`, {});
    expect([over.status, await errorOf(over)]).toEqual([429, "too_many_requests"]);
    expect(Number(over.headers.get("retry-after"))).toBeGreaterThan(0);
    expect(egress.calls).toHaveLength(10);
  });
});
