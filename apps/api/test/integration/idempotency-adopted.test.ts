import { SealedSecret } from "@shoutory/core/crypto";
import { manifestSchema } from "@shoutory/provider-sdk/manifest";
import { fixtureOAuthManifest } from "@shoutory/testkit/fixture-oauth/manifest";
import { createFixtureAdapter } from "@shoutory/testkit/fixture-provider/adapter";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { type HeadStore, headStore } from "../support/audit-seed.js";
import { leaks } from "../support/canary.js";
import {
  addWorkspaceMember,
  seedChannel,
  seedOrganization,
  seedWorkspace,
  signedUser,
} from "../support/tenancy.js";
import { type Fixture, PEPPER, startFixture } from "./auth/harness.js";

// The routes that keep their request key: a repeat of a committed request is answered from the key, and the key row
// holds nothing of the request but its hash.
const manifest = manifestSchema.parse({
  ...fixtureOAuthManifest,
  providerDefault: { max_length: 280, sensitive: false, tag: "x" },
});
type User = { id: string; cookie: string };
let fx: Fixture;
let ws: string;
let channel: string;
let owner: User;
let store: HeadStore;

beforeAll(async () => {
  store = await headStore();
  fx = await startFixture({
    storage: store.storage,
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
  owner = await signedUser(fx, "idem-adopted-owner");
  ws = await seedWorkspace(fx, await seedOrganization(fx, owner.id));
  await addWorkspaceMember(fx, ws, owner.id, "owner");
  channel = await seedChannel(fx, ws, "connected", "idem-adopted-c1", "fixture_oauth");
}, 90_000);
afterAll(async () => {
  await fx.close();
  await store.drop();
});

const EVERY_DAY = [1, 2, 3, 4, 5, 6, 7].map((weekday) => ({ weekday, local_time: "09:00" }));
const queueBody = (name: string) => ({ name, tz: "Europe/Berlin", slots: EVERY_DAY, channel_ids: [channel] });
const send = (path: string, key: string | undefined, body?: unknown, who: User = owner) =>
  fx.request(path, {
    method: "POST",
    headers: { cookie: who.cookie, ...(key ? { "idempotency-key": key } : {}) },
    ...(body === undefined ? {} : { body }),
  });
const queues = `/api/v1/workspaces/`;
const count = (sql: string, values: unknown[]) =>
  fx.admin(async (a) => (await a.query(sql, values)).rows[0].n as number);
const queuesNamed = (name: string) =>
  count("SELECT count(*)::int AS n FROM app.queues WHERE name = $1", [name]);
const keyRows = () =>
  fx.admin(async (a) => (await a.query("SELECT t::text AS row FROM app.idempotency_keys AS t")).rows);

describe("a created queue is kept under its key", () => {
  it("replays the answer of a committed create with Idempotent-Replayed, runs it once, and stores no credential", async () => {
    const name = "adopted-queue-1";
    const first = await send(`${queues}${ws}/queues`, "adopted-key-1", queueBody(name));
    const second = await send(`${queues}${ws}/queues`, "adopted-key-1", queueBody(name));
    expect([first.status, second.status]).toEqual([201, 201]);
    expect([first.headers.get("idempotent-replayed"), second.headers.get("idempotent-replayed")]).toEqual([
      null,
      "true",
    ]);
    expect(await second.json()).toEqual(await first.json());
    expect(await queuesNamed(name)).toBe(1);
    const secret = owner.cookie.split("=").slice(1).join("=");
    expect(leaks(JSON.stringify(await keyRows()), [secret])).toEqual([]);
  });

  it("answers 400 to a create with no key, and creates nothing", async () => {
    const missing = await send(`${queues}${ws}/queues`, undefined, queueBody("adopted-queue-2"));
    expect(missing.status).toBe(400);
    expect(await queuesNamed("adopted-queue-2")).toBe(0);
  });

  it("writes its audit row before its key is finished, so concurrent repeats and other audit writers never deadlock and create one queue", async () => {
    const same = Array.from({ length: 5 }, () =>
      send(`${queues}${ws}/queues`, "adopted-key-3", queueBody("adopted-queue-3")),
    );
    const others = Array.from({ length: 5 }, (_, n) =>
      send(`${queues}${ws}/queues`, `adopted-key-3-other-${n}`, queueBody(`adopted-queue-3-other-${n}`)),
    );
    const answers = await Promise.all([...same, ...others]);
    expect(answers.map((a) => a.status).filter((status) => status >= 500)).toEqual([]);
    expect(
      answers.slice(0, 5).filter((a) => a.status === 201 && a.headers.get("idempotent-replayed") === null),
    ).toHaveLength(1);
    expect(await queuesNamed("adopted-queue-3")).toBe(1);
    expect(
      await count("SELECT count(*)::int AS n FROM app.audit_logs WHERE action = 'queue.created'", []),
    ).toBeGreaterThanOrEqual(6);
  });
});

describe("a requested export is kept under its key", () => {
  it("replays the answer of a committed request on a split route, and starts one export", async () => {
    const path = `${queues}${ws}/data-exports`;
    const first = await send(path, "adopted-export-1");
    const second = await send(path, "adopted-export-1");
    expect([first.status, second.status, second.headers.get("idempotent-replayed")]).toEqual([
      201,
      201,
      "true",
    ]);
    expect(await second.json()).toEqual(await first.json());
    expect(
      await count("SELECT count(*)::int AS n FROM app.data_export_jobs WHERE workspace_id = $1", [ws]),
    ).toBe(1);
    const secret = owner.cookie.split("=").slice(1).join("=");
    expect(leaks(JSON.stringify(await keyRows()), [secret])).toEqual([]);
  });
});
