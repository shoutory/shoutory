import { SealedSecret } from "@shoutory/core/crypto";
import { manifestSchema } from "@shoutory/provider-sdk/manifest";
import { fixtureOAuthManifest } from "@shoutory/testkit/fixture-oauth/manifest";
import { createFixtureAdapter } from "@shoutory/testkit/fixture-provider/adapter";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { planting, plantSpace, plantTarget } from "../../../../packages/db/test/support/outcome-seed.js";
import { monitoringPage } from "../../src/health/monitoring.js";
import { HOUSEKEEPING_QUEUES } from "../../src/jobs/registry.js";
import { createLogger } from "../../src/logging/logger.js";
import { makeInstanceAdmin } from "../support/instance-admin.js";
import { signedUser } from "../support/tenancy.js";
import { type Fixture, PEPPER, startFixture } from "./auth/harness.js";

type User = Awaited<ReturnType<typeof signedUser>>;

const PAGE = "/api/v1/admin/monitoring";
const ATTENTION = "/api/v1/admin/monitoring/attention";
const STATUS_TOKEN = "status-token-of-the-page-tests-0123456789";

let fx: Fixture;
let admin: User;
let member: User;
// Ids, names and texts of two workspaces, none of which an operator's figures may carry.
const secret: string[] = [];

// One published target and one channel to reconnect in a workspace of its own.
async function plantWorkspace(name: string) {
  await fx.admin((client) =>
    planting(client, async () => {
      const space = await plantSpace(client, name, { connection: "needs_reconnect" });
      const { post, variant, operations } = await plantTarget(client, space, {
        text: `${name}-text`,
        operations: [{ more: { idempotency_marker: `${name}-marker` } }],
      });
      secret.push(space.org, space.workspace, space.channel, space.author, post, variant, ...operations);
      secret.push(
        ...["organization", "workspace", "account", "channel", "text", "marker"].map(
          (what) => `${name}-${what}`,
        ),
      );
    }),
  );
}

beforeAll(async () => {
  fx = await startFixture();
  admin = await signedUser(fx, "monitoring-admin");
  await fx.admin((client) => makeInstanceAdmin(client, admin.id));
  member = await signedUser(fx, "monitoring-member");
  await plantWorkspace("hidden-first");
  await plantWorkspace("hidden-second");
});
afterAll(() => fx.close());

const get = (path: string, cookie: string) => fx.request(path, { headers: { cookie } });

describe("the monitoring routes", () => {
  it.each([PAGE, ATTENTION])("%s is for an instance admin only", async (path) => {
    expect((await get(path, admin.cookie)).status).toBe(200);
    expect((await get(path, "")).status).toBe(401);
    const refused = await get(path, member.cookie);
    expect([refused.status, ((await refused.json()) as { error: { code: string } }).error.code]).toEqual([
      404,
      "not_found",
    ]);
  });

  it("answer totals over two workspaces, and no workspace, channel, post or person", async () => {
    const answers = await Promise.all([PAGE, ATTENTION].map((path) => get(path, admin.cookie)));
    expect(answers.map((answer) => answer.status)).toEqual([200, 200]);
    const [page, attention] = await Promise.all(answers.map((answer) => answer.text()));
    const { data } = JSON.parse(page ?? "") as { data: { publishing: { day: object[] } } };
    expect(data.publishing.day).toEqual([expect.objectContaining({ provider_id: "fixture", published: 2 })]);
    for (const value of secret) expect(`${page}${attention}`).not.toContain(value);
  });
});

interface Block {
  readonly as_of: string | null;
  readonly age_seconds: number | null;
}
interface Page {
  readonly causes: Block & { readonly list: { cause: string }[] };
  readonly copies: Block & {
    readonly list: { id: string; state: string; requests_hour: object | null }[];
    readonly total: object;
    readonly versions: string[];
  };
  readonly publishing: Block & { readonly paused: object[]; readonly api_versions: object[] };
  readonly queue: Block & { readonly jobs_waiting: number; readonly overdue_oldest_seconds: number };
  readonly work: Block & {
    readonly mail_set_up: boolean;
    readonly mail: object | null;
    readonly channels_to_reconnect: object[] | null;
  };
  readonly databases: Block & { readonly list: object[] };
  readonly grow: {
    readonly compose: boolean;
    readonly connections: { readonly needed: number; readonly free: number | null };
    readonly steps: { readonly step: string; readonly env: string[] | null }[];
  };
}

const page = async (on = fx.app) => {
  const answer = await fx.request(PAGE, { headers: { cookie: admin.cookie } }, on);
  expect(answer.status).toBe(200);
  return ((await answer.json()) as { data: Page }).data;
};

describe("the work the page counts", () => {
  it("waiting jobs, and none of the upkeep", async () => {
    const owner = fx.db.pool("owner");
    const before = (await page()).queue.jobs_waiting;
    for (const queue of ["page-work", HOUSEKEEPING_QUEUES[0]]) {
      await owner.query('SELECT pgboss.create_queue($1, \'{"policy":"standard"}\')', [queue]);
      await owner.query(
        "INSERT INTO pgboss.job (name, start_after) VALUES ($1, now() - interval '1 minute')",
        [queue],
      );
    }
    expect((await page()).queue.jobs_waiting - before).toBe(1);
  });

  it("whether this installation can send mail at all", async () => {
    expect((await page()).work.mail_set_up).toBe(true);
    const { work } = await monitoringPage({
      pool: fx.db.pool("app"),
      logger: createLogger({ secrets: [], stream: { write: () => undefined } }),
      now: new Date(),
      providers: {},
      compose: false,
      mailSetUp: false,
    });
    expect(work.mail_set_up).toBe(false);
  });

  it("paused publishing by network and reason", async () => {
    await fx.admin((client) =>
      planting(client, async () => {
        const space = await plantSpace(client, "paused", { provider: "page-paused" });
        const operations = [{ state: "paused", settled: null, more: { reason_code: "provider_cooldown" } }];
        await plantTarget(client, space, { schedule: "in_progress", operations });
      }),
    );
    expect((await page()).publishing.paused).toEqual([
      { provider_id: "page-paused", reason: "provider_cooldown", total: 1 },
    ]);
  });

  it("when each network's API version ends, the earlier of its own day and the network's", async () => {
    const manifest = manifestSchema.parse(fixtureOAuthManifest);
    const [version] = manifest.apiVersions;
    const adapter = createFixtureAdapter({ baseUrl: "http://127.0.0.1:1", clientId: "c" });
    const network = (id: string, sunset?: string, retired?: string) => ({
      adapter,
      manifest: {
        ...manifest,
        id,
        ...(retired ? { sunset: retired } : {}),
        apiVersions: version ? [{ ...version, ...(sunset ? { sunset } : {}) }] : [],
      },
    });
    const providers = {
      dated: network("dated", "2099-01-01"),
      retiring: network("retiring", "2099-01-01", "2098-01-01"),
      silent: network("silent"),
    };
    const channels = { providers, fetch, pepper: new SealedSecret(PEPPER) };
    expect((await page(fx.appOn(undefined, { channels }))).publishing.api_versions).toEqual([
      { provider_id: "dated", expires_on: "2099-01-01" },
      { provider_id: "retiring", expires_on: "2098-01-01" },
      { provider_id: "silent", expires_on: null },
    ]);
  });
});

const report = (copy: string, version: string, total: number | null) => {
  const figures =
    total === null ? null : { total, failed: 0, refused: 1, bands: [total, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0] };
  return fx.db.pool("worker").query(
    `SELECT app.copy_report($1, 'api', $1, $2, false,
       CASE WHEN $3::jsonb IS NULL THEN NULL ELSE date_trunc('minute', clock_timestamp(), 'UTC') END, $3::jsonb)`,
    [copy, version, figures && JSON.stringify(figures)],
  );
};

describe("the servers", () => {
  it("lists what runs and what vanished, and totals the running ones alone", async () => {
    for (const [copy, version] of [
      ["copy-a", "1.0.0"],
      ["copy-b", "1.1.0"],
      ["copy-gone", "0.9.0"],
    ] as const) {
      await report(copy, version, null);
      await report(copy, version, 5);
    }
    await fx.admin((client) =>
      client.query(
        "UPDATE app.worker_heartbeats SET seen_at = clock_timestamp() - interval '5 minutes' WHERE worker_id = 'copy-gone'",
      ),
    );
    const { copies } = await page();
    expect(copies.list.map(({ id, state }) => [id, state])).toEqual([
      ["copy-a", "running"],
      ["copy-b", "running"],
      ["copy-gone", "vanished"],
    ]);
    expect(copies.list[0]?.requests_hour).toEqual({ total: 5, failed: 0, refused: 1 });
    expect(copies.versions).toEqual(["1.0.0", "1.1.0"]);
    // No copy has said its memory, so no total is made of it.
    expect(copies.total).toEqual({
      cpu_used: null,
      memory_peak: null,
      memory_limit: null,
      requests_hour: { total: 10, failed: 0, refused: 2 },
    });
  });

  it("gives the same causes to the page, the dot and /statusz", async () => {
    const monitored = fx.appOn(undefined, { statusToken: STATUS_TOKEN });
    const status = await fx.request(
      "/statusz",
      { headers: { authorization: `Bearer ${STATUS_TOKEN}` } },
      monitored,
    );
    const { causes } = ((await status.json()) as { data: { causes: { cause: string }[] } }).data;
    const dot = await get(ATTENTION, admin.cookie);
    const { list } = ((await dot.json()) as { data: { list: { cause: string }[] } }).data;
    expect(causes.length).toBeGreaterThan(0);
    expect(list).toEqual(causes);
    expect((await page()).causes.list).toEqual(causes);
  });
});

describe("the databases", () => {
  it("answer Shoutory's own sessions apart from other programs'", async () => {
    const [database] = (await page()).databases.list;
    expect(database).toEqual(
      expect.objectContaining({ connections_own: expect.any(Number), connections_other: expect.any(Number) }),
    );
  });

  // The test server has no standby, so what the database says of its standbys is put into its answer.
  it.each([
    ["not told to us, so not known", null, null],
    ["none at all", [], []],
    [
      "one that caught up, one behind and one still catching up",
      [
        { delay_seconds: null, streaming: true },
        { delay_seconds: 2.5, streaming: true },
        { delay_seconds: null, streaming: false },
      ],
      [
        { caught_up: true, delay_seconds: null },
        { caught_up: false, delay_seconds: 2.5 },
        { caught_up: false, delay_seconds: null },
      ],
    ],
  ])("say of the standbys: %s", async (_title, standbys, answered) => {
    const pool = fx.db.pool("app");
    const standing = {
      connect: () => pool.connect(),
      query: async (sql: string, values?: unknown[]) => {
        const read = await pool.query(sql, values);
        if (!sql.includes("app.database_figures()") || !sql.includes("standbys")) return read;
        return { ...read, rows: read.rows.map((row) => ({ ...row, standbys })) };
      },
    } as unknown as typeof pool;
    const { databases } = await monitoringPage({
      pool: standing,
      logger: createLogger({ secrets: [], stream: { write: () => undefined } }),
      now: new Date(),
      providers: {},
      compose: false,
      mailSetUp: true,
    });
    expect(databases.list?.[0]?.standbys).toEqual(answered);
  });
});

describe("the steps that make room", () => {
  const lines = (grow: Page["grow"]) => grow.steps.flatMap(({ env }) => env?.[0] ?? []);

  it("count the copies and the sessions, and give lines only where compose runs the server", async () => {
    const elsewhere = (await page()).grow;
    expect(elsewhere.connections).toEqual({ needed: 54, free: expect.any(Number) });
    expect(elsewhere.steps.map(({ step }) => step)).toEqual([
      "worker",
      "web",
      "machine",
      "connections",
      "database",
      "s3",
    ]);
    expect([elsewhere.compose, lines(elsewhere)]).toEqual([false, []]);
    const composed = (await page(fx.appOn(undefined, { compose: true }))).grow;
    expect(composed.compose).toBe(true);
    expect(lines(composed)).toContainEqual(expect.stringMatching(/^SHOUTORY_MAX_CONNECTIONS=\d+$/));
  });
});

describe("a figure that cannot be read", () => {
  const grant = (change: string) =>
    fx.admin((client) =>
      client.query(
        `${change} EXECUTE ON FUNCTION app.work_figures(timestamptz) ${change === "GRANT" ? "TO" : "FROM"} shoutory_app`,
      ),
    );

  it("is null with no time beside it, never zero, and hides no other", async () => {
    await grant("REVOKE");
    try {
      const { work, queue, databases } = await page();
      expect(work).toEqual({
        as_of: null,
        age_seconds: null,
        mail_set_up: true,
        mail: null,
        webhooks: null,
        media: null,
        channels_to_reconnect: null,
      });
      expect(queue.as_of).not.toBeNull();
      expect(queue.overdue_oldest_seconds).toBe(0);
      expect(databases.list).toHaveLength(1);
    } finally {
      await grant("GRANT");
    }
    expect((await page()).work.mail).toEqual({ waiting: expect.any(Number), failed: 0 });
  });
});
