import { randomUUID } from "node:crypto";
import { SealedSecret } from "@shoutory/core/crypto";
import { resolveLocal } from "@shoutory/core/time";
import { withSystem } from "@shoutory/db/context/system";
import { manifestSchema } from "@shoutory/provider-sdk/manifest";
import { createFixtureAdapter } from "@shoutory/testkit/fixture-provider/adapter";
import { fixtureManifest } from "@shoutory/testkit/fixture-provider/manifest";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { seedFrozenVersion } from "../support/ledger-seed.js";
import {
  addWorkspaceMember,
  seedChannel,
  seedOrganization,
  seedWorkspace,
  signedUser,
  unique,
} from "../support/tenancy.js";
import { type Fixture, PEPPER, startFixture } from "./auth/harness.js";

// Route A (`.../resolutions/confirmed`) has the step-up policy and the kinds attest_published, attest_not_executed,
// supersede and confirm_removed; route B (`.../resolutions`) has the session policy and publish_late, reschedule, drop
// and dismiss.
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
const SEATS: [string, string][] = [
  ["owner", "owner"],
  ["admin", "admin"],
  ["author", "editor"],
  ["writer", "editor"],
  ["editor", "editor"],
  ["approver", "approver"],
  ["viewer", "viewer"],
];

beforeAll(async () => {
  fx = await startFixture({
    channels: {
      providers: {
        fixture: {
          adapter: createFixtureAdapter({ baseUrl: "http://127.0.0.1:1" }),
          manifest: manifestSchema.parse(fixtureManifest),
        },
      },
      fetch,
      pepper: new SealedSecret(PEPPER),
    },
  });
  const founder = await signedUser(fx, "res-org");
  ws = await seedWorkspace(fx, await seedOrganization(fx, founder.id));
  for (const [name, role] of SEATS) {
    users[name] = await signedUser(fx, `res-${name}`);
    await addWorkspaceMember(fx, ws, user(name).id, role);
  }
  users.foreign = await signedUser(fx, "res-foreign");
  other = await seedWorkspace(fx, await seedOrganization(fx, user("foreign").id));
  await addWorkspaceMember(fx, other, user("foreign").id, "owner");
});
afterAll(() => fx.close());

const routeA = (workspace: string, op: string) =>
  `/api/v1/workspaces/${workspace}/operations/${op}/resolutions/confirmed`;
const routeB = (workspace: string, op: string) =>
  `/api/v1/workspaces/${workspace}/operations/${op}/resolutions`;
// A reschedule is the one kind that carries a key.
let keys = 0;
const post = (who: User, path: string, body: Record<string, unknown>) =>
  fx.request(path, {
    method: "POST",
    headers: {
      cookie: who.cookie,
      ...(body.kind === "reschedule" ? { "idempotency-key": `resolve-${++keys}` } : {}),
    },
    body,
  });
const answer = async (response: Response) => {
  const found = (await response.json()) as {
    data?: Record<string, unknown>;
    error?: { code: string; details?: { reason?: string } };
  };
  return { status: response.status, ...found };
};

interface Plant {
  author: string;
  workspace?: string;
  state?: string;
  effect?: string;
  kind?: string;
  channel?: string;
  /** An existing channel to plant on, instead of one of its own. */
  on?: string;
  /** Why a held operation waits: by default what the ledger records for a send that never started. */
  reason?: string | null;
}
async function plantOp(o: Plant): Promise<string> {
  const home = o.workspace ?? ws;
  const state = o.state ?? "needs_human";
  const effect = o.effect ?? "possible";
  const unsentAndHeld = state === "needs_human" && effect === "none";
  const reason = o.reason !== undefined ? o.reason : unsentAndHeld ? "past_due_after_reconnect" : null;
  const channel =
    o.on ?? (await seedChannel(fx, home, o.channel ?? "connected", unique("res-channel"), "fixture"));
  return fx.admin(async (client) => {
    const made = await client.query(
      "INSERT INTO app.posts (workspace_id, author_kind, author_id, status) VALUES ($1, 'user', $2, 'scheduled') RETURNING id",
      [home, o.author],
    );
    const variant = await client.query(
      "INSERT INTO app.post_variants (workspace_id, post_id, channel_id, schedule_state) VALUES ($1, $2, $3, $4) RETURNING id",
      [home, made.rows[0].id, channel, state === "missed" ? "settled" : "in_progress"],
    );
    const frozen = await seedFrozenVersion(client, home, made.rows[0].id, channel);
    await client.query("BEGIN");
    await client.query("SET LOCAL session_replication_role = replica");
    const op = await client.query(
      `INSERT INTO app.operations (workspace_id, variant_id, channel_id, provider_id, queue, kind, state, effect,
         reason_code, last_actor, due_at, next_attempt_at, lateness_deadline, idempotency_marker, frozen_version_id,
         frozen_snapshot_hash, requested_by, lease_seconds, fencing_token)
       VALUES ($1, $2, $3, 'fixture', 'publish.fixture', $4, $5, $6, $10, 'S', now() - interval '2 minutes',
         now() - interval '1 minute', now() + interval '2 hours', $7, $8, decode(repeat('ab', 32), 'hex'), $9, 60, 1)
       RETURNING id`,
      [
        home,
        variant.rows[0].id,
        channel,
        o.kind ?? "publish",
        state,
        effect,
        `res-${randomUUID()}`,
        frozen,
        o.author,
        reason,
      ],
    );
    await client.query("COMMIT");
    return op.rows[0].id as string;
  });
}
const count = async (sql: string, op: string): Promise<number> =>
  (await fx.admin((client) => client.query(sql, [op]))).rows[0].n;
const resolutions = (op: string) =>
  count("SELECT count(*)::int AS n FROM app.operation_resolutions WHERE operation_id = $1", op);
const audits = (op: string) =>
  count(
    "SELECT count(*)::int AS n FROM app.audit_logs WHERE action = 'operation.resolved' AND resource_id = $1",
    op,
  );
const stateOf = async (op: string): Promise<string> =>
  (await fx.admin((client) => client.query("SELECT state FROM app.operations WHERE id = $1", [op]))).rows[0]
    .state;
const untouched = async (op: string, state = "needs_human") => {
  expect([await stateOf(op), await resolutions(op), await audits(op)]).toEqual([state, 0, 0]);
};

// [role, route, kind, status, state after a 200]
const WHO: [string, "A" | "B", string, number, string][] = ["A", "B"].flatMap((route) =>
  (
    [
      ["owner", 200],
      ["admin", 200],
      ["author", 200],
      ["editor", 404],
      ["approver", 403],
      ["viewer", 403],
    ] as const
  ).map(
    ([role, status]) =>
      [
        role,
        route,
        route === "A" ? "attest_published" : "dismiss",
        status,
        route === "A" ? "published" : "unverified",
      ] as [string, "A" | "B", string, number, string],
  ),
);
describe("who may resolve an operation", () => {
  it.each(WHO)("%s on route %s with %s answers %i", async (role, route, kind, status, after) => {
    const op = await plantOp({ author: role === "author" ? user("author").id : user("writer").id });
    const path = (route === "A" ? routeA : routeB)(ws, op);
    const answered = await answer(await post(user(role), path, { kind }));
    expect(answered.status).toBe(status);
    if (status !== 200) {
      await untouched(op);
      // The route exists and the operation was valid: the Owner settles the same one, so the refusal was the role's.
      expect((await post(user("owner"), path, { kind })).status).toBe(200);
      return;
    }
    expect(answered.data).toEqual({
      operation_id: op,
      kind,
      new_operation_id: null,
      awaiting_approval: false,
    });
    expect([await stateOf(op), await resolutions(op), await audits(op)]).toEqual([after, 1, 1]);
  });
});

describe("another workspace's operation", () => {
  it("answers 404 like a missing one, and nothing changes in either workspace", async () => {
    const foreignOp = await plantOp({ author: user("foreign").id, workspace: other });
    const mine = await plantOp({ author: user("writer").id });
    const missing = await answer(await post(user("admin"), routeB(ws, randomUUID()), { kind: "dismiss" }));
    const through = await answer(await post(user("admin"), routeB(ws, foreignOp), { kind: "dismiss" }));
    const reverse = await answer(await post(user("foreign"), routeB(other, mine), { kind: "dismiss" }));
    // The request id differs per request; everything else of the answer is the same.
    const shape = (found: typeof missing) => [found.status, found.error?.code, found.error?.details];
    expect([shape(through), shape(reverse)]).toEqual([shape(missing), shape(missing)]);
    expect(shape(missing)[0]).toBe(404);
    await untouched(foreignOp);
    await untouched(mine);
  });
});

// [kind, the plant, the body]
const STEPPED: [string, Partial<Plant>, Record<string, unknown>][] = [
  ["attest_published", {}, {}],
  ["attest_not_executed", {}, { ack_text: "I checked the network" }],
  ["supersede", {}, { ack_text: "send it again" }],
  ["confirm_removed", { kind: "delete" }, {}],
];
const FREE: [string, Partial<Plant>, Record<string, unknown>][] = [
  ["publish_late", { effect: "none" }, {}],
  ["reschedule", { effect: "none" }, { local_due: "2099-01-01T09:00" }],
  ["drop", { effect: "none" }, {}],
  ["dismiss", {}, {}],
];
const stale = async (interval: string | null): Promise<User> => {
  const who = await signedUser(fx, "res-stale");
  await addWorkspaceMember(fx, ws, who.id, "admin");
  await fx.admin((client) =>
    interval === null
      ? client.query("DELETE FROM app.session_step_ups WHERE user_id = $1", [who.id])
      : client.query(
          "UPDATE app.session_step_ups SET at = clock_timestamp() - $2::interval WHERE user_id = $1",
          [who.id, interval],
        ),
  );
  return who;
};
describe("step-up on the resolve routes", () => {
  it.each(
    STEPPED.flatMap(
      (row) =>
        [
          ["11 minutes", ...row],
          [null, ...row],
        ] as const,
    ),
  )(
    "a stale step-up (%s) refuses %s with 403 step_up_required and writes nothing",
    async (interval, kind, planted, body) => {
      const [who, op] = [await stale(interval), await plantOp({ author: user("writer").id, ...planted })];
      const refused = await answer(await post(who, routeA(ws, op), { kind, ...body }));
      expect([refused.status, refused.error?.code]).toEqual([403, "step_up_required"]);
      await untouched(op);
    },
  );

  it.each(FREE)("%s needs no step-up", async (kind, planted, body) => {
    const [who, op] = [await stale("11 minutes"), await plantOp({ author: user("writer").id, ...planted })];
    expect((await post(who, routeB(ws, op), { kind, ...body })).status).toBe(200);
  });
});

// The post is on the channel already: publishing it late would be a second post.
describe("a delete or an edit that was not tried in time", () => {
  it.each(["delete", "edit"].flatMap((kind) => ["missed", "needs_human"].map((state) => [kind, state])))(
    "a %s left %s is never published late",
    async (kind, state) => {
      const op = await plantOp({ author: user("writer").id, kind, state, effect: "none" });
      const refused = await answer(await post(user("admin"), routeB(ws, op), { kind: "publish_late" }));
      expect(refused.status).toBe(409);
      await untouched(op, state);
    },
  );
});

describe("the body of a resolution", () => {
  // [what is posted, to which route, the plant]
  const BAD: [string, "A" | "B", Record<string, unknown>][] = [
    ["a step-up kind on the session route", "B", { kind: "attest_published" }],
    ["a session kind on the step-up route", "A", { kind: "dismiss" }],
    ["attest_not_executed with no ack_text", "A", { kind: "attest_not_executed" }],
    ["supersede with no ack_text", "A", { kind: "supersede" }],
    ["an absence_evidence_id that is not a uuid", "B", { kind: "drop", absence_evidence_id: "not-a-uuid" }],
    ["an unknown absence_evidence_id on a drop", "B", { kind: "drop", absence_evidence_id: randomUUID() }],
    ["a permalink that cannot be parsed", "A", { kind: "attest_published", permalink: "https://[bad" }],
    ["a NUL in the note", "B", { kind: "dismiss", note: "a\u0000b" }],
    ["a NUL in the permalink", "A", { kind: "attest_published", permalink: "https://example.test/a\u0000b" }],
    ["a lone surrogate in the ack_text", "A", { kind: "supersede", ack_text: "ab\ud800" }],
    ["a key the route does not know", "B", { kind: "dismiss", token: "x" }],
    ["a permalink that is not a URL", "A", { kind: "attest_published", permalink: "javascript:alert(1)" }],
    ["an id of the caller's own", "A", { kind: "attest_published", external_id: "someone-elses" }],
  ];
  it.each(BAD)("%s is a 400 and writes nothing", async (_name, route, body) => {
    const op = await plantOp({ author: user("writer").id, effect: "none" });
    const refused = await answer(await post(user("admin"), (route === "A" ? routeA : routeB)(ws, op), body));
    expect([refused.status, refused.error?.code]).toEqual([400, "validation_failed"]);
    await untouched(op);
  });
});

describe("a resolution the state or the channel refuses", () => {
  // [route, kind, body]: every kind that would send needs a connected channel
  const SENDS: ["A" | "B", string, Record<string, unknown>][] = [
    ["A", "attest_not_executed", { ack_text: "not sent" }],
    ["A", "supersede", { ack_text: "again" }],
    ["B", "publish_late", {}],
  ];
  it.each(SENDS)(
    "%s %s on a channel that is not connected is a 409 channel_not_connected",
    async (route, kind, body) => {
      const op = await plantOp({
        author: user("writer").id,
        effect: route === "A" ? "possible" : "none",
        channel: "needs_reconnect",
      });
      const refused = await answer(
        await post(user("admin"), (route === "A" ? routeA : routeB)(ws, op), { kind, ...body }),
      );
      expect([refused.status, refused.error?.code, refused.error?.details?.reason]).toEqual([
        409,
        "conflict",
        "channel_not_connected",
      ]);
      await untouched(op);
    },
  );

  it("a second call of the same kind is a 409, leaves one resolution row and writes no second audit row", async () => {
    const op = await plantOp({ author: user("writer").id });
    const first = await post(user("admin"), routeB(ws, op), { kind: "dismiss" });
    const second = await answer(await post(user("admin"), routeB(ws, op), { kind: "dismiss" }));
    expect([first.status, second.status, second.error?.code]).toEqual([200, 409, "conflict"]);
    expect(second.error).toHaveProperty("requestId");
    expect([await stateOf(op), await resolutions(op), await audits(op)]).toEqual(["unverified", 1, 1]);
  });
});

describe("the route offers only the resolutions of the operation's table (floor)", () => {
  it("refuses a drop of an operation whose table has none, with a 409 and no change", async () => {
    // Not past due and nothing sent: the table lists the checks of an unclear send, not drop.
    const op = await plantOp({
      author: user("writer").id,
      state: "needs_human",
      effect: "none",
      reason: null,
    });
    const refused = await answer(await post(user("admin"), routeB(ws, op), { kind: "drop" }));
    expect([refused.status, refused.error?.code]).toEqual([409, "conflict"]);
    await untouched(op);
  });

  it("lets the definer decide a drop that carries a fresh absence check", async () => {
    const op = await plantOp({ author: user("writer").id, state: "needs_human", effect: "possible" });
    const [evidence] = await fx.admin(async (client) => {
      await client.query(
        `INSERT INTO app.operation_attempts (workspace_id, operation_id, attempt_no, step, fencing_token, started_at,
           effect_started_at, finished_at, effect)
         SELECT workspace_id, id, 1, 'commit', 1, now() - interval '10 minutes', now() - interval '10 minutes',
           now() - interval '9 minutes', 'possible' FROM app.operations WHERE id = $1`,
        [op],
      );
      return (
        await client.query(
          `INSERT INTO app.operation_evidence (workspace_id, operation_id, kind, level, source, observed_at)
           SELECT workspace_id, id, 'absent', 'read_back', 'fixture', now() - interval '1 minute'
           FROM app.operations WHERE id = $1 RETURNING id`,
          [op],
        )
      ).rows;
    });
    const done = await answer(
      await post(user("admin"), routeB(ws, op), { kind: "drop", absence_evidence_id: evidence.id }),
    );
    expect(done.status).toBe(200);
    expect(await stateOf(op)).toBe("cancelled");
  });

  it("answers 404 for an operation id that does not exist", async () => {
    const missing = await answer(await post(user("admin"), routeB(ws, randomUUID()), { kind: "dismiss" }));
    expect(missing.status).toBe(404);
  });

  it("refuses to attest a delete as a post, with a 409 and no change", async () => {
    const op = await plantOp({ author: user("writer").id, kind: "delete" });
    const refused = await answer(await post(user("admin"), routeA(ws, op), { kind: "attest_published" }));
    expect([refused.status, refused.error?.code]).toEqual([409, "conflict"]);
    await untouched(op);
  });
});

describe("a resolution and its audit row", () => {
  it("supersede returns the new operation, links both ways and writes one audit row of ids only", async () => {
    const op = await plantOp({ author: user("writer").id });
    const done = await answer(
      await post(user("owner"), routeA(ws, op), {
        kind: "supersede",
        ack_text: "canary-ack-text",
        note: "canary-note",
      }),
    );
    const made = done.data?.new_operation_id as string;
    expect(done.data).toEqual({
      operation_id: op,
      kind: "supersede",
      new_operation_id: made,
      awaiting_approval: false,
    });
    const links = await fx.admin((client) =>
      client.query(
        `SELECT (SELECT superseded_by_operation_id FROM app.operations WHERE id = $1) AS forward,
           (SELECT supersedes_operation_id FROM app.operations WHERE id = $2) AS back`,
        [op, made],
      ),
    );
    expect(links.rows[0]).toEqual({ forward: made, back: op });
    const rows = await fx.admin((client) =>
      client.query(
        "SELECT resource_kind, actor_ref, metadata FROM app.audit_logs WHERE action = 'operation.resolved' AND resource_id = $1",
        [op],
      ),
    );
    expect(rows.rows).toEqual([
      {
        resource_kind: "operation",
        actor_ref: user("owner").id,
        metadata: { kind: "supersede", new_operation_id: made },
      },
    ]);
  });
});

describe("a resolution of a part that is already out", () => {
  it("supersede of a part whose earlier send is proven makes nothing and says the post was already out", async () => {
    const op = await plantOp({ author: user("writer").id });
    await fx.admin(async (client) => {
      await client.query("BEGIN");
      await client.query("SET LOCAL session_replication_role = replica");
      const earlier = await client.query(
        `INSERT INTO app.operations (workspace_id, variant_id, channel_id, provider_id, queue, kind, state, effect,
           last_actor, due_at, lateness_deadline, idempotency_marker, requested_by)
         SELECT workspace_id, variant_id, channel_id, provider_id, queue, kind, 'superseded_after_unknown_outcome',
           'possible', 'U', due_at, lateness_deadline, $2, requested_by FROM app.operations WHERE id = $1
         RETURNING id, workspace_id`,
        [op, `res-${randomUUID()}`],
      );
      await client.query(
        `INSERT INTO app.operation_evidence (workspace_id, operation_id, part_index, kind, level, outcome_kind,
           external_id, source) VALUES ($1, $2, 0, 'accepted', 'receipt', 'post', 'ext-late', 'fixture')`,
        [earlier.rows[0].workspace_id, earlier.rows[0].id],
      );
      await client.query("COMMIT");
    });

    const done = await answer(
      await post(user("owner"), routeA(ws, op), { kind: "supersede", ack_text: "send it again" }),
    );

    expect(done.data).toEqual({
      operation_id: op,
      kind: "supersede",
      new_operation_id: null,
      awaiting_approval: false,
      already_published: true,
    });
  });
});

describe("a resolution and what it writes down", () => {
  it("no text of the person is in any log line or audit row", async () => {
    const op = await plantOp({ author: user("writer").id });
    const text = `canary-${randomUUID()}`;
    const body = {
      kind: "attest_published",
      ack_text: `${text}-ack`,
      note: `${text}-note`,
      permalink: `https://example.test/${text}`,
    };
    const lines = fx.logged.length;
    expect((await post(user("admin"), routeA(ws, op), body)).status).toBe(200);
    const audit = await fx.admin((client) =>
      client.query("SELECT metadata::text AS m FROM app.audit_logs WHERE resource_id = $1", [op]),
    );
    // The request was logged (so the absence below is a finding about logged lines), and none of them holds the text.
    expect(fx.logged.length).toBeGreaterThan(lines);
    expect(fx.logged.join("\n")).not.toContain(text);
    expect(JSON.stringify(audit.rows)).not.toContain(text);
  });
});

// [route, kind, the plant, the body, the state after]
const KINDS: ["A" | "B", string, Partial<Plant>, Record<string, unknown>, string][] = [
  ["A", "attest_published", {}, {}, "published"],
  ["A", "attest_not_executed", {}, { ack_text: "not sent" }, "retry_wait"],
  ["A", "supersede", {}, { ack_text: "again" }, "superseded_after_unknown_outcome"],
  ["A", "confirm_removed", { kind: "delete" }, {}, "published"],
  ["B", "publish_late", { effect: "none" }, {}, "retry_wait"],
  ["B", "reschedule", { effect: "none" }, { local_due: "2099-01-01T09:00" }, "cancelled"],
  ["B", "drop", { effect: "none" }, {}, "cancelled"],
  ["B", "dismiss", {}, {}, "unverified"],
];
describe("each kind of resolution", () => {
  it.each(KINDS)(
    "%s %s answers 200 and leaves the operation %s",
    async (route, kind, planted, body, after) => {
      const op = await plantOp({ author: user("writer").id, ...planted });
      const path = (route === "A" ? routeA : routeB)(ws, op);
      const done = await answer(await post(user("admin"), path, { kind, ...body }));
      expect([done.status, await stateOf(op)]).toEqual([200, after]);
      expect(done.data?.new_operation_id === null).toBe(kind !== "supersede");
    },
  );
});

// [route, kind, the plant, the body, which operation sends again: the resolved one or the one it made]
const SENDS_FIRST: ["A" | "B", string, Partial<Plant>, Record<string, unknown>, "same" | "new"][] = [
  ["A", "attest_not_executed", {}, { ack_text: "not sent" }, "same"],
  ["B", "publish_late", { effect: "none" }, {}, "same"],
  ["A", "supersede", {}, { ack_text: "again" }, "new"],
  ["B", "publish_late", { state: "missed", effect: "none" }, {}, "new"],
];
describe("a resolution that sends again is claimed before the backlog", () => {
  it.each(SENDS_FIRST)(
    "%s %s sets the priority of the %s operation",
    async (route, kind, planted, body, which) => {
      const op = await plantOp({ author: user("writer").id, ...planted });
      const path = (route === "A" ? routeA : routeB)(ws, op);
      const done = await answer(await post(user("admin"), path, { kind, ...body }));
      expect(done.status).toBe(200);
      const sending = which === "same" ? op : (done.data?.new_operation_id as string);
      const [row] = (
        await fx.admin((client) =>
          client.query("SELECT priority FROM app.operations WHERE id = $1", [sending]),
        )
      ).rows;
      expect(row.priority).toBe(true);
    },
  );

  it("a resolution that does not send leaves the priority off", async () => {
    const op = await plantOp({ author: user("writer").id });
    await post(user("admin"), routeA(ws, op), { kind: "attest_published" });
    const [row] = (
      await fx.admin((client) => client.query("SELECT priority FROM app.operations WHERE id = $1", [op]))
    ).rows;
    expect(row.priority).toBe(false);
  });
});

describe("the answers of a refused resolution", () => {
  it("a 400 and a 404 carry the error envelope with a code and a request id (the 409 is the repeat row's)", async () => {
    const op = await plantOp({ author: user("writer").id });
    const answers = [
      await post(user("admin"), routeB(ws, op), { kind: "nonsense" }),
      await post(user("admin"), routeB(ws, randomUUID()), { kind: "dismiss" }),
    ];
    const shapes = await Promise.all(
      answers.map(async (r) => [r.status, Object.keys(((await r.json()) as { error: object }).error).sort()]),
    );
    expect(shapes.map(([status]) => status)).toEqual([400, 404]);
    for (const [, keys] of shapes) expect(keys).toEqual(expect.arrayContaining(["code", "requestId"]));
  });

  it.each([
    ["a note over 2000 characters", { kind: "dismiss", note: "n".repeat(2001) }],
    [
      "a permalink over 2048 characters",
      { kind: "attest_published", permalink: `https://example.test/${"p".repeat(2040)}` },
    ],
  ])("%s is a 400", async (_name, body) => {
    const op = await plantOp({ author: user("writer").id });
    const path = body.kind === "dismiss" ? routeB(ws, op) : routeA(ws, op);
    expect((await post(user("admin"), path, body)).status).toBe(400);
    await untouched(op);
  });
});

const zoneOf = async (): Promise<string> =>
  (await fx.admin((client) => client.query("SELECT default_tz FROM app.workspaces WHERE id = $1", [ws])))
    .rows[0].default_tz;
// The wall time in the workspace zone `ms` from now, to the minute.
const localIn = (zone: string, ms: number): string =>
  new Date(Date.now() + ms).toLocaleString("sv-SE", { timeZone: zone }).replace(" ", "T").slice(0, 16);
const variantOf = async (op: string) =>
  (
    await fx.admin((client) =>
      client.query(
        `SELECT v.schedule_state, v.due_tz, v.due_at, to_char(v.local_due, 'YYYY-MM-DD"T"HH24:MI') AS local_due
           FROM app.post_variants v JOIN app.operations o ON o.variant_id = v.id WHERE o.id = $1`,
        [op],
      ),
    )
  ).rows[0];
async function pastDue(op: string): Promise<void> {
  await fx.admin((client) =>
    client.query(
      `UPDATE app.post_variants SET due_at = now() - interval '3 hours'
         WHERE id = (SELECT variant_id FROM app.operations WHERE id = $1)`,
      [op],
    ),
  );
}
const admitNow = () =>
  withSystem(fx.db.pool("worker"), "ledger", (tx) =>
    tx.query("SELECT * FROM app.admit_due_targets(100, $1::jsonb)", [
      JSON.stringify({
        fixture: { margin_seconds: 300, lease_seconds: { publish: 60, edit: 60, delete: 60 } },
      }),
    ]),
  );
const operationsOfVariant = async (op: string) =>
  (
    await fx.admin((client) =>
      client.query(
        `SELECT state FROM app.operations WHERE variant_id = (SELECT variant_id FROM app.operations WHERE id = $1)
           ORDER BY created_at`,
        [op],
      ),
    )
  ).rows.map((row) => row.state as string);

// With the id the post can be edited and deleted later, so only a link that names the channel gives one.
describe("a link given when a person confirms a post", () => {
  it.each([
    ["this channel", undefined, false, "posted-1"],
    ["another account", "someone-else", false, null],
    ["this channel, for an id another post of it holds", undefined, true, null],
  ])("naming %s gives the post the id it holds, or none", async (_name, another, held, id) => {
    const op = await plantOp({ author: user("writer").id });
    const planted = await fx.admin((client) =>
      client.query(
        `SELECT c.id AS channel, c.provider_account_id AS account, v.post_id FROM app.operations AS o
           JOIN app.channels AS c ON c.id = o.channel_id JOIN app.post_variants AS v ON v.id = o.variant_id
           WHERE o.id = $1`,
        [op],
      ),
    );
    const { channel, account, post_id: postId } = planted.rows[0];
    // The post page reads the post's current version, which a planted post does not name.
    await fx.admin((client) =>
      client.query(
        `UPDATE app.posts SET current_version_id =
           (SELECT id FROM app.post_versions WHERE post_id = $1 LIMIT 1) WHERE id = $1`,
        [postId],
      ),
    );
    const permalink = `https://fixture.example/${another ?? account}/posted-1`;
    if (held) {
      const other = await plantOp({ author: user("writer").id, on: channel });
      await post(user("admin"), routeA(ws, other), { kind: "attest_published", permalink });
    }
    const done = await post(user("admin"), routeA(ws, op), { kind: "attest_published", permalink });
    expect(done.status).toBe(200);
    const kept = await fx.admin((client) =>
      client.query(
        `SELECT o.external_id AS op, v.external_id AS variant, e.external_id AS evidence, e.permalink
           FROM app.operations AS o JOIN app.post_variants AS v ON v.id = o.variant_id
           JOIN app.operation_evidence AS e ON e.operation_id = o.id AND e.kind = 'human_confirmed'
           WHERE o.id = $1`,
        [op],
      ),
    );
    expect(kept.rows).toEqual([{ op: id, variant: id, evidence: id, permalink }]);
    const detail = await fx.request(`/api/v1/workspaces/${ws}/posts/${postId}`, {
      headers: { cookie: user("admin").cookie },
    });
    const [target] = ((await detail.json()) as { data: { targets: { actions: string[] }[] } }).data.targets;
    const offered = target?.actions.filter((action) => action === "edit" || action === "delete");
    expect(offered).toEqual(id === null ? [] : ["edit", "delete"]);
  });
});

describe("a send left unconfirmed", () => {
  // It blocks only its own post on that channel, which is what the screen says.
  it("lets another post to the same channel be admitted", async () => {
    const left = await plantOp({ author: user("writer").id });
    expect((await post(user("admin"), routeB(ws, left), { kind: "dismiss" })).status).toBe(200);
    expect(await stateOf(left)).toBe("unverified");
    const found = await fx.admin((client) =>
      client.query("SELECT channel_id FROM app.operations WHERE id = $1", [left]),
    );
    const other = await plantOp({
      author: user("writer").id,
      state: "missed",
      effect: "none",
      on: found.rows[0].channel_id as string,
    });
    await pastDue(other);
    const local = localIn(await zoneOf(), 120_000);
    const again = await post(user("owner"), routeB(ws, other), { kind: "reschedule", local_due: local });
    expect(again.status).toBe(200);
    await admitNow();
    expect(await operationsOfVariant(other)).toContain("pending");
  }, 30_000);
});

describe("reschedule takes a new time", () => {
  it.each([
    ["missed", "missed"],
    ["needs_human", "cancelled"],
  ])(
    "reschedule of a %s target writes local_due, due_tz, due_at; the next admission inserts pending, not missed",
    async (from, after) => {
      const op = await plantOp({ author: user("writer").id, state: from, effect: "none" });
      await pastDue(op);
      const zone = await zoneOf();
      const local = localIn(zone, 120_000);
      const done = await answer(
        await post(user("owner"), routeB(ws, op), { kind: "reschedule", local_due: local }),
      );
      expect([done.status, await stateOf(op)]).toEqual([200, after]);
      const resolved = resolveLocal(local, zone, { user: null });
      const written = await variantOf(op);
      expect(written).toMatchObject({ schedule_state: "scheduled", due_tz: zone, local_due: local });
      expect(resolved.ok && new Date(written.due_at).toISOString()).toBe(
        resolved.ok && new Date(resolved.instant).toISOString(),
      );
      await admitNow();
      const states = await operationsOfVariant(op);
      expect(states).toContain("pending");
      expect(states.filter((state) => state === "missed")).toEqual(from === "missed" ? ["missed"] : []);
    },
    30_000,
  );
});

const setZone = (zone: string) =>
  fx.admin((client) => client.query("UPDATE app.workspaces SET default_tz = $2 WHERE id = $1", [ws, zone]));
// [case, the body, the zone the workspace has, the kind, the answer]
const TIMES: [string, Record<string, unknown>, string | null, string, number][] = [
  ["a time in the past", { local_due: "2020-01-01T09:00" }, null, "reschedule", 422],
  [
    "a wall time that does not exist in the zone",
    { local_due: "2031-03-30T02:30" },
    "Europe/Berlin",
    "reschedule",
    422,
  ],
  [
    "a wall time that happens twice and no choice",
    { local_due: "2031-10-26T02:30" },
    "Europe/Berlin",
    "reschedule",
    422,
  ],
  [
    "a wall time that happens twice and a choice",
    { local_due: "2031-10-26T02:30", fold: "later" },
    "Europe/Berlin",
    "reschedule",
    200,
  ],
  ["no time at all", {}, null, "reschedule", 422],
  ["a time on another kind", { local_due: "2031-01-01T09:00" }, null, "drop", 422],
];
describe("the time of a reschedule", () => {
  it.each(TIMES)(
    "a reschedule with %s answers %i and writes the time only on 200",
    async (_name, body, zone, kind, status) => {
      const op = await plantOp({ author: user("writer").id, state: "needs_human", effect: "none" });
      await pastDue(op);
      const before = await variantOf(op);
      const home = await zoneOf();
      if (zone !== null) await setZone(zone);
      try {
        expect((await answer(await post(user("owner"), routeB(ws, op), { kind, ...body }))).status).toBe(
          status,
        );
      } finally {
        await setZone(home);
      }
      if (status === 200) {
        expect(await variantOf(op)).toMatchObject({ local_due: body.local_due, due_tz: zone });
        return;
      }
      await untouched(op);
      expect(await variantOf(op)).toEqual(before);
    },
  );

  // [who, the answer]
  const NOT_ALLOWED: [string, number][] = [
    ["viewer", 403],
    ["editor", 404],
    ["foreign", 404],
  ];
  it.each(NOT_ALLOWED)("a reschedule by the %s answers %i and changes nothing", async (who, status) => {
    const op = await plantOp({ author: user("writer").id, state: "needs_human", effect: "none" });
    await pastDue(op);
    const before = await variantOf(op);
    const body = { kind: "reschedule", local_due: localIn(await zoneOf(), 120_000) };
    expect((await answer(await post(user(who), routeB(ws, op), body))).status).toBe(status);
    await untouched(op);
    expect(await variantOf(op)).toEqual(before);
  });
});

// The post was sent for approval by its author, and a policy of the workspace now holds it.
const coveredOp = async (o: Partial<Plant>) => {
  const op = await plantOp({ author: user("writer").id, ...o });
  await fx.admin(async (client) => {
    await client.query(
      `WITH policy AS (INSERT INTO app.approval_policies (workspace_id) SELECT $1::uuid
           WHERE NOT EXISTS (SELECT 1 FROM app.approval_policies WHERE workspace_id = $1 AND active) RETURNING id),
         step AS (INSERT INTO app.approval_policy_steps (workspace_id, policy_id, step_no, kind, min_approvals)
           SELECT $1::uuid, id, 1, 'members', 1 FROM policy RETURNING id)
       INSERT INTO app.approval_step_approvers (workspace_id, step_id, user_id) SELECT $1::uuid, id, $2 FROM step`,
      [ws, user("approver").id],
    );
    await client.query(
      `UPDATE app.post_variants v SET frozen_version_id = o.frozen_version_id
         FROM app.operations o WHERE o.id = $1 AND v.id = o.variant_id`,
      [op],
    );
    await client.query(
      `UPDATE app.posts p SET approval_asked_by = p.author_id, current_version_id = v.frozen_version_id
         FROM app.operations o JOIN app.post_variants v ON v.id = o.variant_id
         WHERE o.id = $1 AND p.id = v.post_id`,
      [op],
    );
  });
  return op;
};

describe("a resolution of a covered post", () => {
  it.each<[string, typeof routeA, Partial<Plant>, Record<string, unknown>]>([
    ["publish_late", routeB, { state: "missed", effect: "none" }, {}],
    ["supersede", routeA, {}, { ack_text: "again" }],
    ["reschedule", routeB, { state: "missed", effect: "none" }, { local_due: "2099-01-01T09:00" }],
  ])("%s asks before it sends the post to approval", async (kind, route, planted, body) => {
    const op = await coveredOp(planted);
    const send = (more: Record<string, unknown>) =>
      post(user("admin"), route(ws, op), { kind, ...body, ...more }).then(answer);
    const asked = await send({});
    expect([asked.status, asked.error?.details?.reason]).toEqual([409, "approval_reset_needs_confirm"]);
    const confirmed = await send({ confirm_approval_reset: true });
    expect([confirmed.status, confirmed.data?.new_operation_id]).toEqual([200, null]);
    expect(confirmed.data?.awaiting_approval).toBe(true);
    expect((await variantOf(op))?.schedule_state).toBe("needs_approval");
  });
});
