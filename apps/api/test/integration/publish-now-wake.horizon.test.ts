import { tmpdir } from "node:os";
import { join } from "node:path";
import { SealedSecret } from "@shoutory/core/crypto";
import { manifestSchema } from "@shoutory/provider-sdk/manifest";
import { createRegistry } from "@shoutory/provider-sdk/registry";
import { fixtureOAuthManifest } from "@shoutory/testkit/fixture-oauth/manifest";
import { createFixtureAdapter } from "@shoutory/testkit/fixture-provider/adapter";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { type StartedWorker, startWorker } from "../../src/jobs/worker.js";
import { createLogger } from "../../src/logging/logger.js";
import { createFsDriver } from "../../src/storage/fs-driver.js";
import {
  addWorkspaceMember,
  seedChannel,
  seedOrganization,
  seedWorkspace,
  signedUser,
} from "../support/tenancy.js";
import { type Fixture, keys, PEPPER, startFixture } from "./auth/harness.js";

// "Publish now" on a running worker whose 30-second tick has just passed: what takes the post when its Undo ends is
// the wake-up written with the press, so the send starts then and not at the next tick.
const manifest = manifestSchema.parse(fixtureOAuthManifest);
const adapter = createFixtureAdapter({ baseUrl: "http://127.0.0.1:1", clientId: "c" });
const storage = createFsDriver(join(tmpdir(), "shoutory-publish-wake-unused"));
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

let fx: Fixture;
let worker: StartedWorker;
let ws: string;
let channel: string;
let cookie: string;

beforeAll(async () => {
  fx = await startFixture({
    channels: {
      providers: { fixture_oauth: { adapter, manifest } },
      fetch,
      pepper: new SealedSecret(PEPPER),
    },
  });
  const founder = await signedUser(fx, "wake-founder");
  ws = await seedWorkspace(fx, await seedOrganization(fx, founder.id));
  await addWorkspaceMember(fx, ws, founder.id, "owner");
  cookie = founder.cookie;
  channel = await seedChannel(fx, ws, "connected", "wake-channel", "fixture_oauth");
  worker = await startWorker({
    connectionString: fx.db.url("worker"),
    pool: fx.db.pool("worker"),
    logger: createLogger({ secrets: [], stream: { write: () => undefined } }),
    ledger: storage,
    media: { storage, scratchDir: join(tmpdir(), "shoutory-publish-wake-scratch") },
    mail: {
      keys,
      pepper: new SealedSecret(PEPPER),
      smtpUrl: new SealedSecret("smtp://127.0.0.1:9"),
      from: "noreply@mail.example.test",
    },
    registry: createRegistry([manifest]),
    // Longer than the test: only the tick of the start runs.
    ledgerIntervalMs: 60_000,
  });
}, 60_000);
afterAll(async () => {
  await worker.close();
  await fx.close();
});

let keyNo = 0;
const send = (path: string, body: object) =>
  fx.request(`/api/v1/workspaces/${ws}/posts${path}`, {
    method: "POST",
    headers: { cookie, "idempotency-key": `wake-key-${++keyNo}` },
    body,
  });
const now = async () =>
  (await fx.admin((client) => client.query("SELECT clock_timestamp() AS at"))).rows[0].at as Date;

async function publishNow(): Promise<{ post: string; pressed: Date }> {
  const draft = { channel_id: channel, locale: null, post_type: "text", parts: [], settings: {}, media: [] };
  const made = await send("", { draft: { variants: [{ ...draft, text: "hello" }] } });
  const post = ((await made.json()) as { data: { id: string } }).data.id;
  const pressed = await now();
  expect((await send(`/${post}/publish`, {})).status).toBe(200);
  return { post, pressed };
}
const operationsOf = async (post: string) =>
  (
    await fx.admin((client) =>
      client.query(
        `SELECT o.created_at FROM app.operations AS o JOIN app.post_variants AS v ON v.id = o.variant_id
           WHERE v.post_id = $1`,
        [post],
      ),
    )
  ).rows as { created_at: Date }[];

describe("publish now on a running worker", () => {
  it("is admitted once its six seconds end, long before the next tick", async () => {
    const { post, pressed } = await publishNow();
    for (let tries = 0; tries < 150 && (await operationsOf(post)).length === 0; tries++) await sleep(100);
    const [made, ...more] = await operationsOf(post);
    expect(more).toEqual([]);
    if (made === undefined) throw new Error("no send was made before the test gave up");
    const seconds = (made.created_at.getTime() - pressed.getTime()) / 1000;
    expect(seconds).toBeGreaterThanOrEqual(6);
    expect(seconds).toBeLessThan(12);
  }, 30_000);

  it("sends nothing after an Undo made within the six seconds", async () => {
    const { post } = await publishNow();
    expect((await send(`/${post}/unschedule`, {})).status).toBe(200);
    await sleep(9_000);
    expect(await operationsOf(post)).toEqual([]);
  }, 30_000);
});
