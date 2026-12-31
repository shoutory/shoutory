import { randomUUID } from "node:crypto";
import { withSystem } from "@shoutory/db/context/system";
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
import { type Fixture, startFixture } from "./auth/harness.js";

// The calendar's move: POST .../posts/{post_id}/reschedule moves one target of a post to a new local time. It needs
// posts.edit and an Idempotency-Key, answers a stale time with 409, refuses what the ledger state forbids, and writes one
// audit row that holds ids only.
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
  ["author", "editor"],
  ["writer", "editor"],
  ["viewer", "viewer"],
];

beforeAll(async () => {
  fx = await startFixture();
  const founder = await signedUser(fx, "mv-org");
  ws = await seedWorkspace(fx, await seedOrganization(fx, founder.id));
  for (const [name, role] of SEATS) {
    users[name] = await signedUser(fx, `mv-${name}`);
    await addWorkspaceMember(fx, ws, user(name).id, role);
  }
  users.foreign = await signedUser(fx, "mv-foreign");
  other = await seedWorkspace(fx, await seedOrganization(fx, user("foreign").id));
  await addWorkspaceMember(fx, other, user("foreign").id, "owner");
});
afterAll(() => fx.close());

let keyNo = 0;
const key = () => `mv-key-${++keyNo}`;
const path = (workspace: string, post: string) => `/api/v1/workspaces/${workspace}/posts/${post}/reschedule`;
const answer = async (response: Response) => {
  const found = (await response.json()) as {
    data?: Record<string, unknown>;
    error?: { code: string; details?: { reason?: string } };
  };
  return { status: response.status, ...found };
};
const move = (
  who: User,
  planted: Planted,
  body: Record<string, unknown> = {},
  headers: Record<string, string> = {},
) =>
  fx
    .request(path(planted.workspace, planted.post), {
      method: "POST",
      headers: { cookie: who.cookie, "idempotency-key": key(), ...headers },
      body: {
        variant_id: planted.variant,
        local_due: "2099-07-01T10:00",
        due_tz: "UTC",
        expected_due_at: planted.dueAt,
        ...body,
      },
    })
    .then(answer);

interface Planted {
  workspace: string;
  post: string;
  variant: string;
  op: string | null;
  dueAt: string;
}
interface Plant {
  author?: string;
  workspace?: string;
  scheduleState?: string;
  op?: { state: string; effect?: string; reason?: string | null };
  dueInSeconds?: number;
}
async function plant(o: Plant = {}): Promise<Planted> {
  const home = o.workspace ?? ws;
  const author = o.author ?? user("author").id;
  const channel = await seedChannel(fx, home, "connected", unique("mv-channel"), "fixture");
  return fx.admin(async (client) => {
    const post = (
      await client.query(
        "INSERT INTO app.posts (workspace_id, author_kind, author_id, status) VALUES ($1, 'user', $2, 'scheduled') RETURNING id",
        [home, author],
      )
    ).rows[0].id as string;
    const frozen = await seedFrozenVersion(client, home, post, channel);
    const variant = (
      await client.query(
        `INSERT INTO app.post_variants (workspace_id, post_id, channel_id, schedule_state, due_at, local_due, due_tz, frozen_version_id)
         VALUES ($1, $2, $3, $4, now() + make_interval(secs => $5::float8), '2099-06-01 09:00', 'UTC', $6)
         RETURNING id, due_at`,
        [home, post, channel, o.scheduleState ?? "scheduled", o.dueInSeconds ?? 86_400, frozen],
      )
    ).rows[0];
    let op: string | null = null;
    if (o.op !== undefined) {
      await client.query("BEGIN");
      await client.query("SET LOCAL session_replication_role = replica");
      op = (
        await client.query(
          `INSERT INTO app.operations (workspace_id, variant_id, channel_id, provider_id, queue, kind, state, effect, reason_code,
             last_actor, due_at, next_attempt_at, lateness_deadline, idempotency_marker, frozen_version_id, frozen_snapshot_hash,
             requested_by, lease_seconds, fencing_token)
           VALUES ($1, $2, $3, 'fixture', 'publish.fixture', 'publish', $4, $5, $6, 'S', now(), now(),
             now() + interval '2 hours', $7, $8, decode(repeat('ab', 32), 'hex'), $9, 60, 1) RETURNING id`,
          [
            home,
            variant.id,
            channel,
            o.op.state,
            o.op.effect ?? "none",
            o.op.reason ?? null,
            `mv-${randomUUID()}`,
            frozen,
            author,
          ],
        )
      ).rows[0].id as string;
      await client.query("COMMIT");
    }
    return {
      workspace: home,
      post,
      variant: variant.id as string,
      op,
      dueAt: (variant.due_at as Date).toISOString(),
    };
  });
}
const variantRow = async (id: string) =>
  (
    await fx.admin((client) =>
      client.query(
        `SELECT schedule_state, to_char(due_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI') AS due, due_disambiguation
         FROM app.post_variants WHERE id = $1`,
        [id],
      ),
    )
  ).rows[0] as { schedule_state: string; due: string; due_disambiguation: string | null };
const opStateOf = async (id: string) =>
  (await fx.admin((client) => client.query("SELECT state, effect FROM app.operations WHERE id = $1", [id])))
    .rows[0];

describe("who may move and what is needed", () => {
  it("answers a Viewer 403 and changes nothing", async () => {
    const planted = await plant();
    const answered = await move(user("viewer"), planted);
    expect(answered.status).toBe(403);
    expect((await variantRow(planted.variant)).due).not.toBe("2099-07-01T10:00");
  });

  it("answers a request with no Idempotency-Key 400 and changes nothing", async () => {
    const planted = await plant();
    const response = await fx.request(path(ws, planted.post), {
      method: "POST",
      headers: { cookie: user("author").cookie },
      body: {
        variant_id: planted.variant,
        local_due: "2099-07-01T10:00",
        due_tz: "UTC",
        expected_due_at: planted.dueAt,
      },
    });
    const answered = await answer(response);
    expect([answered.status, answered.error?.details?.reason]).toEqual([400, "idempotency_key_required"]);
    expect((await variantRow(planted.variant)).due).not.toBe("2099-07-01T10:00");
  });

  it("answers a member of another workspace, and a variant of another workspace, 404", async () => {
    const planted = await plant();
    const own = await plant();
    expect((await move(user("author"), own)).status).toBe(200);
    expect((await move(user("foreign"), planted)).status).toBe(404);
    expect((await variantRow(planted.variant)).due).not.toBe("2099-07-01T10:00");
    const theirs = await plant({ workspace: other, author: user("foreign").id });
    const crossed = await move(user("author"), { ...planted, variant: theirs.variant });
    expect(crossed.status).toBe(404);
    expect((await variantRow(theirs.variant)).due).not.toBe("2099-07-01T10:00");
  });

  it("answers a variant of another post of the same workspace 404 and changes nothing", async () => {
    const planted = await plant();
    const other = await plant();
    const answered = await move(user("author"), planted, { variant_id: other.variant });
    expect(answered.status).toBe(404);
    expect((await variantRow(other.variant)).due).not.toBe("2099-07-01T10:00");
  });

  it("answers an Editor who is not the author 404 for an admitted target, and moves it before admission", async () => {
    const admitted = await plant({ scheduleState: "in_progress", op: { state: "pending" } });
    expect((await move(user("writer"), admitted)).status).toBe(404);
    expect(await opStateOf(admitted.op as string)).toEqual({ state: "pending", effect: "none" });
    const early = await plant();
    expect((await move(user("writer"), early)).status).toBe(200);
  });
});

// The clocks of Europe/Berlin change on the last Sunday of March and October: 02:30 then does not exist, or happens twice.
const lastSundayOf = (month: number): string => {
  const lastDay = new Date(Date.UTC(2099, month, 0));
  return new Date(Date.UTC(2099, month - 1, lastDay.getUTCDate() - lastDay.getUTCDay()))
    .toISOString()
    .slice(0, 10);
};

describe("the move", () => {
  it("moves a target before admission, answers the stored time and writes one audit row with ids only", async () => {
    const planted = await plant();
    const answered = await move(user("author"), planted);
    expect(answered.status).toBe(200);
    expect(answered.data).toMatchObject({
      post_id: planted.post,
      variant_id: planted.variant,
      due_tz: "UTC",
    });
    expect((await variantRow(planted.variant)).due).toBe("2099-07-01T10:00");
    const audits = (
      await fx.admin((client) =>
        client.query(
          "SELECT metadata FROM app.audit_logs WHERE action = 'post.rescheduled' AND resource_id = $1",
          [planted.post],
        ),
      )
    ).rows;
    expect(audits).toHaveLength(1);
    expect(Object.keys(audits[0].metadata).sort()).toEqual(["outcome", "variant_id"]);
  });

  it("moves an admitted pending operation: it is cancelled and the target is scheduled at the new time", async () => {
    const planted = await plant({ scheduleState: "in_progress", op: { state: "pending" } });
    expect((await move(user("author"), planted)).status).toBe(200);
    expect(await opStateOf(planted.op as string)).toEqual({ state: "cancelled", effect: "none" });
    expect((await variantRow(planted.variant)).schedule_state).toBe("scheduled");
  });
});

describe("what a move refuses", () => {
  it("answers a stale expected_due_at 409 version_changed and changes nothing", async () => {
    const planted = await plant();
    const answered = await move(user("author"), planted, { expected_due_at: "2030-01-01T00:00:00.000Z" });
    expect([answered.status, answered.error?.details?.reason]).toEqual([409, "version_changed"]);
    expect((await variantRow(planted.variant)).due).not.toBe("2099-07-01T10:00");
  });

  it("answers a time that is not ahead 422 in_the_past", async () => {
    const planted = await plant();
    const answered = await move(user("author"), planted, { local_due: "2001-01-01T10:00" });
    expect([answered.status, answered.error?.details?.reason]).toEqual([422, "in_the_past"]);
  });

  it.each([
    ["a time that does not exist", "03", "local_time_nonexistent"],
    ["a time that happens twice", "10", "local_time_ambiguous"],
  ])("answers %s 422 %s, and a chosen fold is stored", async (_what, month, reason) => {
    const local = `${lastSundayOf(Number(month))}T02:30`;
    const planted = await plant();
    const refused = await move(user("author"), planted, { local_due: local, due_tz: "Europe/Berlin" });
    expect([refused.status, refused.error?.details?.reason]).toEqual([422, reason]);
    expect((await variantRow(planted.variant)).due).not.toBe(local);
    if (reason === "local_time_ambiguous") {
      const chosen = await move(user("author"), planted, {
        local_due: local,
        due_tz: "Europe/Berlin",
        fold: "later",
      });
      expect(chosen.status).toBe(200);
      expect((await variantRow(planted.variant)).due_disambiguation).toBe("later");
    }
  });

  it("answers a needs_human operation with effect possible 409 post_in_flight and changes nothing", async () => {
    const planted = await plant({ scheduleState: "held", op: { state: "needs_human", effect: "possible" } });
    const answered = await move(user("owner"), planted);
    expect([answered.status, answered.error?.details?.reason]).toEqual([409, "post_in_flight"]);
    expect(await opStateOf(planted.op as string)).toEqual({ state: "needs_human", effect: "possible" });
  });
});

describe("undoing a move", () => {
  it("a move is undone by the same command, and refused once the post is being published", async () => {
    const planted = await plant();
    // A first move gives the target a time to the minute, which is the one the undo must bring back.
    expect((await move(user("author"), planted)).status).toBe(200);
    const former = { ...planted, dueAt: "2099-07-01T10:00:00.000Z" };
    expect((await move(user("author"), former, { local_due: "2099-08-01T10:00" })).status).toBe(200);
    const moved = { ...planted, dueAt: "2099-08-01T10:00:00.000Z" };
    expect((await move(user("author"), moved, { local_due: "2099-07-01T10:00" })).status).toBe(200);
    expect((await variantRow(planted.variant)).due).toBe("2099-07-01T10:00");

    const sending = await plant({
      scheduleState: "in_progress",
      op: { state: "dispatching", effect: "possible" },
    });
    const refused = await move(user("author"), sending);
    expect([refused.status, refused.error?.details?.reason]).toEqual([409, "post_in_flight"]);
    expect(await opStateOf(sending.op as string)).toEqual({ state: "dispatching", effect: "possible" });
    expect((await variantRow(sending.variant)).due).not.toBe("2099-07-01T10:00");
  });
});

describe("a drag that races the admission tick", () => {
  const admit = () =>
    withSystem(fx.db.pool("worker"), "ledger", (tx) =>
      tx.query("SELECT * FROM app.admit_due_targets(100, $1::jsonb)", [
        JSON.stringify({
          fixture: { margin_seconds: 300, lease_seconds: { publish: 60, edit: 60, delete: 60 } },
        }),
      ]),
    );

  it("leaves one winner, no deadlock, and no operation that would send at the old time", async () => {
    for (let round = 0; round < 6; round += 1) {
      const planted = await plant({ dueInSeconds: -5 });
      const [moved] = await Promise.all([move(user("author"), planted), admit()]);
      expect(moved.status).toBe(200);
      const live = (
        await fx.admin((client) =>
          client.query(
            "SELECT count(*)::int AS n FROM app.operations WHERE variant_id = $1 AND state NOT IN ('cancelled')",
            [planted.variant],
          ),
        )
      ).rows[0].n;
      expect(live).toBe(0);
      expect((await variantRow(planted.variant)).due).toBe("2099-07-01T10:00");
    }
  });
});

describe("the resolve route and the key", () => {
  const resolveBody = { kind: "reschedule", local_due: "2099-07-01T10:00" };
  const resolve = (op: string, body: Record<string, unknown>, headers: Record<string, string>) =>
    fx
      .request(`/api/v1/workspaces/${ws}/operations/${op}/resolutions`, {
        method: "POST",
        headers: { cookie: user("author").cookie, ...headers },
        body,
      })
      .then(answer);
  const held = () =>
    plant({
      scheduleState: "held",
      op: { state: "needs_human", effect: "none", reason: "past_due_after_reconnect" },
    });

  it("a reschedule with no Idempotency-Key is refused 400 and changes nothing", async () => {
    const planted = await held();
    const answered = await resolve(planted.op as string, resolveBody, {});
    expect([answered.status, answered.error?.details?.reason]).toEqual([400, "idempotency_key_required"]);
    expect(await opStateOf(planted.op as string)).toEqual({ state: "needs_human", effect: "none" });
  });

  it("a drop needs no key, as before", async () => {
    const planted = await held();
    const answered = await resolve(planted.op as string, { kind: "drop" }, {});
    expect(answered.status).toBe(200);
  });

  it("a reschedule with a key and a chosen fold moves the target and stores the choice", async () => {
    const planted = await held();
    await fx.admin((client) =>
      client.query("UPDATE app.workspaces SET default_tz = 'Europe/Berlin' WHERE id = $1", [ws]),
    );
    try {
      const answered = await resolve(
        planted.op as string,
        { ...resolveBody, local_due: `${lastSundayOf(10)}T02:30`, fold: "later" },
        { "idempotency-key": key() },
      );
      expect(answered.status).toBe(200);
      expect((await variantRow(planted.variant)).due_disambiguation).toBe("later");
    } finally {
      await fx.admin((client) =>
        client.query("UPDATE app.workspaces SET default_tz = 'UTC' WHERE id = $1", [ws]),
      );
    }
  });
});
