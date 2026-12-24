import { tmpdir } from "node:os";
import { join } from "node:path";
import { SealedSecret } from "@shoutory/core/crypto";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { type StartedWorker, startWorker, type WorkerOptions } from "../../src/jobs/worker.js";
import { createLogger } from "../../src/logging/logger.js";
import { createFsDriver } from "../../src/storage/fs-driver.js";
import { leaks } from "../support/canary.js";
import { bodyOf, chatEgress, type Kind, ok } from "../support/chat-targets.js";
import { addWorkspaceMember, seedOrganization, seedWorkspace, signedUser } from "../support/tenancy.js";
import { type Fixture, keys, PEPPER, startFixture, WEB } from "./auth/harness.js";

// The delivery of a team-chat event to a target, run by a real worker against a recording egress client: a 5xx and a 429
// are retried, a 4xx fails at once, a target is failing after five deliveries that used all their attempts, the Admins
// are told once for each episode, a failing target is still tried, a claim that lapsed after its request started is
// never sent again, and one slow target never delays a good one.
const egress = chatEgress();
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const lines: string[] = [];
let fx: Fixture;
let worker: StartedWorker;
let ws: string;
let admin: { id: string; cookie: string };
const TARGETS = () => `/api/v1/workspaces/${ws}/notification-targets`;

async function create(kind: Kind, secret: string): Promise<string> {
  const answer = await fx.app.request(
    TARGETS(),
    {
      method: "POST",
      headers: { ...WEB, cookie: admin.cookie, "content-type": "application/json" },
      body: JSON.stringify(bodyOf(kind, secret, { event_groups: ["post_failed"] })),
    },
    { incoming: { socket: { remoteAddress: "192.0.2.77" } } },
  );
  expect(answer.status, await answer.clone().text()).toBe(201);
  return ((await answer.json()) as { data: { id: string } }).data.id;
}

let sequence = 0;
// One pending delivery of an event that failed a post, due now.
const plantDelivery = async (target: string) => {
  const id = `00000000-0000-7000-8000-${String(++sequence).padStart(12, "0")}`;
  await fx.admin((client) =>
    client.query(
      `INSERT INTO app.notification_deliveries (workspace_id, target_id, source_outbox_id, kind, subject_id, level, state,
         attempts, next_attempt_at)
       VALUES ($1, $2, gen_random_uuid(), 'operation_failed', $3, 'failed', 'pending', 0, now())`,
      [ws, target, id],
    ),
  );
  return id;
};
const deliveryOf = async (subject: string) =>
  (
    await fx.admin((client) =>
      client.query(
        "SELECT state, attempts, waits, last_error_code FROM app.notification_deliveries WHERE subject_id = $1",
        [subject],
      ),
    )
  ).rows[0] as { state: string; attempts: number; waits: number; last_error_code: string | null };
const targetOf = async (id: string) =>
  (
    await fx.admin((client) =>
      client.query("SELECT consecutive_failures, failing_since FROM app.notification_targets WHERE id = $1", [
        id,
      ]),
    )
  ).rows[0] as { consecutive_failures: number; failing_since: Date | null };
const episodes = async (target: string) =>
  (
    await fx.admin((client) =>
      client.query(
        "SELECT level, count(*)::int AS told FROM app.notifications WHERE kind = 'target_failing' AND subject_id = $1 GROUP BY level ORDER BY level",
        [target],
      ),
    )
  ).rows as { level: string; told: number }[];

// Lets the retry schedule pass and waits, a bounded number of rounds, until the check holds.
async function until(check: () => Promise<boolean>, soon = true): Promise<void> {
  for (let round = 0; round < 200; round++) {
    if (soon)
      await fx.admin((client) =>
        client.query(
          "UPDATE app.notification_deliveries SET next_attempt_at = now() WHERE state = 'pending'",
        ),
      );
    if (await check()) return;
    await sleep(50);
  }
  throw new Error("the delivery did not reach the state the test waits for");
}
const ended = (subject: string) => async () => ["sent", "failed"].includes((await deliveryOf(subject)).state);
const failTimes = async (target: string, count: number) => {
  egress.answer(() => ok(500));
  for (let made = 0; made < count; made++) {
    const subject = await plantDelivery(target);
    await until(ended(subject));
  }
};

beforeAll(async () => {
  fx = await startFixture({ targetFetch: egress.forKind, secrets: ["episode-secret"] });
  admin = await signedUser(fx, "nde-admin");
  ws = await seedWorkspace(fx, await seedOrganization(fx, admin.id));
  await addWorkspaceMember(fx, ws, admin.id, "admin");
  const options = {
    connectionString: fx.db.url("worker"),
    pool: fx.db.pool("worker"),
    authPool: fx.db.pool("auth"),
    logger: createLogger({ secrets: [], stream: { write: (line) => void lines.push(line) } }),
    role: "worker" as const,
    ledger: createFsDriver(join(tmpdir(), "shoutory-episode-unused")),
    media: {
      storage: createFsDriver(join(tmpdir(), "shoutory-episode-unused")),
      scratchDir: join(tmpdir(), "shoutory-episode-scratch"),
    },
    mail: {
      keys,
      pepper: new SealedSecret(PEPPER),
      smtpUrl: new SealedSecret("smtp://127.0.0.1:9"),
      from: "noreply@mail.example.test",
    },
    ledgerIntervalMs: 50,
  } satisfies WorkerOptions;
  // The target egress and the interval of the delivery job, which the worker takes the way it takes the feed egress.
  const delivery = { targetFetch: egress.forKind, targetDeliveryIntervalMs: 50 };
  worker = await startWorker({ ...options, ...delivery });
}, 60_000);
afterAll(async () => {
  await worker?.close();
  await fx.close();
});
afterEach(async () => {
  egress.reset();
  await fx.admin(async (client) => {
    await client.query("DELETE FROM app.notification_deliveries");
    // Every test makes its own targets, and a workspace holds at most ten.
    await client.query("DELETE FROM app.notification_targets");
    await client.query("DELETE FROM app.notifications WHERE kind = 'target_failing'");
  });
});

describe("how a delivery is tried again", () => {
  it.each([
    ["a 500 is tried three times", () => ok(500), 3, "upstream_error"],
    ["a 404 fails at once", () => ok(404), 1, "upstream_rejected"],
  ] as const)("%s", async (_name, reply, attempts, code) => {
    const target = await create("slack", "episode-secret-retry");
    egress.answer(reply);
    const subject = await plantDelivery(target);
    await until(ended(subject));
    expect(await deliveryOf(subject)).toMatchObject({ state: "failed", attempts, last_error_code: code });
  });

  it("a 429 waits as long as its Retry-After says, up to ten minutes, and uses no attempt", async () => {
    const target = await create("slack", "episode-secret-wait");
    egress.answer(() => ok(429, { "retry-after": "86400" }));
    const subject = await plantDelivery(target);
    // The request is recorded before its answer is marked: until the 429 is marked the delivery is still being sent.
    await until(async () => (await deliveryOf(subject)).waits >= 1, false);
    const waiting = await fx.admin((client) =>
      client.query(
        `SELECT state, attempts, extract(epoch FROM next_attempt_at - now())::int AS seconds
         FROM app.notification_deliveries WHERE subject_id = $1`,
        [subject],
      ),
    );
    expect(waiting.rows[0]).toMatchObject({ state: "pending", attempts: 0 });
    expect(waiting.rows[0].seconds).toBeGreaterThan(500);
    expect(waiting.rows[0].seconds).toBeLessThanOrEqual(600);
  });
});

describe("a target that fails", () => {
  it("is failing after five deliveries that used all their attempts, still tried, and the Admins hear once", async () => {
    const target = await create("slack", "episode-secret-fail");
    await failTimes(target, 4);
    expect(await targetOf(target)).toMatchObject({ consecutive_failures: 4, failing_since: null });
    await failTimes(target, 1);
    expect((await targetOf(target)).consecutive_failures).toBe(5);
    expect((await targetOf(target)).failing_since).not.toBeNull();
    const before = egress.calls.length;
    await failTimes(target, 1);
    expect(egress.calls.length).toBeGreaterThan(before);
    const told = await episodes(target);
    expect(told).toHaveLength(1);
    expect(told[0]?.told).toBe(1);
  });

  it("fail, recover, fail again tells the Admins twice, one bell item for each episode", async () => {
    const target = await create("slack", "episode-secret-twice");
    await failTimes(target, 5);
    egress.answer(() => ok(200));
    const good = await plantDelivery(target);
    await until(ended(good));
    expect(await targetOf(target)).toMatchObject({ consecutive_failures: 0, failing_since: null });
    await failTimes(target, 5);
    const told = await episodes(target);
    expect(told.map((one) => one.told)).toEqual([1, 1]);
    expect(new Set(told.map((one) => one.level)).size).toBe(2);
  });

  it("does not count a 429 towards the five", async () => {
    const target = await create("slack", "episode-secret-429");
    await failTimes(target, 4);
    egress.answer(() => ok(429, { "retry-after": "1" }));
    const waiting = await plantDelivery(target);
    // The request is recorded before its answer is marked, so the wait is for the marked 429: the delivery is held once
    // and, with the retry schedule left alone, not claimed again for the second the target asked for.
    await until(async () => (await deliveryOf(waiting)).waits >= 1, false);
    expect(await deliveryOf(waiting)).toMatchObject({ state: "pending", attempts: 0 });
    expect((await targetOf(target)).consecutive_failures).toBe(4);
  });
});

describe("a claim that lapsed and a slow target", () => {
  it("a delivery claimed before its request started and not finished ends failed and is never sent again", async () => {
    const target = await create("slack", "episode-secret-lapse");
    // Inserted already claimed, so the running worker can never take it as a fresh delivery in between.
    const subject = `00000000-0000-7000-8000-${String(++sequence).padStart(12, "0")}`;
    await fx.admin((client) =>
      client.query(
        `INSERT INTO app.notification_deliveries (workspace_id, target_id, source_outbox_id, kind, subject_id, level, state,
           attempts, claimed_until)
         VALUES ($1, $2, gen_random_uuid(), 'operation_failed', $3, 'failed', 'sending', 1, now() - interval '1 minute')`,
        [ws, target, subject],
      ),
    );
    await until(ended(subject), false);
    expect(await deliveryOf(subject)).toMatchObject({ state: "failed", last_error_code: "claim_lapsed" });
    expect(egress.calls.filter((call) => call.url.includes("episode-secret-lapse"))).toEqual([]);
  });

  it("one slow target never delays a good one", async () => {
    const slow = await create("discord", "episode-secret-slow");
    const good = await create("slack", "episode-secret-good");
    let release: () => void = () => undefined;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    egress.answer(async (request) => {
      if (request.kind === "discord") await held;
      return ok(200);
    });
    await plantDelivery(slow);
    const fast = await plantDelivery(good);
    await until(ended(fast));
    expect((await deliveryOf(fast)).state).toBe("sent");
    release();
  });
});

describe("the worker's log", () => {
  it("holds no part of the address after a delivery failed, by an answer and by a defect", async () => {
    const secret = "episode-secret-log";
    const target = await create("slack", secret);
    egress.answer(() => ok(500));
    await until(ended(await plantDelivery(target)));
    // A client library that puts the whole address into its error text, the way a careless one does.
    egress.answer((request) => {
      throw new Error(`request to ${request.url} failed with ${String(request.body)}`);
    });
    await plantDelivery(target);
    await until(async () => lines.some((line) => line.includes("failed unexpectedly")));
    expect(lines.some((line) => line.includes("a team chat delivery failed"))).toBe(true);
    expect(leaks(lines.join("\n"), [secret, `123456789:${secret}`])).toEqual([]);
  });
});

describe("the chat message", () => {
  it("carries no link when the worker has no https public origin, never an http or relative one", async () => {
    const target = await create("slack", "episode-secret-link");
    egress.answer(() => ok(200));
    const subject = await plantDelivery(target);
    await until(ended(subject));
    const [sent] = egress.calls;
    const body = typeof sent?.body === "string" ? sent.body : new TextDecoder().decode(sent?.body);
    expect(body).not.toBe("");
    expect(body).not.toMatch(/https?:\/\//i);
    expect(body).not.toContain("/w/");
  });
});
