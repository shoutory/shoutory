import { setTimeout as sleep } from "node:timers/promises";
import { withTenant } from "@shoutory/db/context";
import { createAppPool } from "@shoutory/db/pool";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { evaluateCauses, statusReport } from "../../src/health/status.js";
import { createLogger } from "../../src/logging/logger.js";
import { copyName, createCopyReporter } from "../../src/telemetry/copy.js";
import { makeInstanceAdmin } from "../support/instance-admin.js";
import { signedUser } from "../support/tenancy.js";
import { type Fixture, startFixture } from "./auth/harness.js";

type User = Awaited<ReturnType<typeof signedUser>>;

let fx: Fixture;
let admin: User;
let member: User;
beforeAll(async () => {
  fx = await startFixture();
  admin = await signedUser(fx, "copies-admin");
  await fx.admin((client) => makeInstanceAdmin(client, admin.id));
  member = await signedUser(fx, "copies-member");
});
afterAll(() => fx.close());

const q = <T>(sql: string, params: unknown[] = []) =>
  fx.admin(async (client) => (await client.query(sql, params)).rows as T[]);
beforeEach(() => q("DELETE FROM app.worker_heartbeats"));

// A copy last heard of `age` ago: 90 seconds of silence make it vanished.
const plant = (id: string, role: string, age = "0 seconds") =>
  q("INSERT INTO app.worker_heartbeats (worker_id, role, seen_at) VALUES ($1, $2, now() - $3::interval)", [
    id,
    role,
    age,
  ]);
const dismiss = (who: User, id: string) =>
  fx.request(`/api/v1/admin/copies/${id}/dismiss`, { method: "POST", headers: { cookie: who.cookie } });
const dismissed = async (id: string) =>
  (
    await q<{ gone: boolean }>(
      "SELECT dismissed_at IS NOT NULL AS gone FROM app.worker_heartbeats WHERE worker_id = $1",
      [id],
    )
  )[0]?.gone;
const audited = (id: string) =>
  q("SELECT actor_ref FROM app.audit_logs WHERE action = 'instance.copy_dismissed' AND resource_id = $1", [
    id,
  ]);

describe("dismissing a copy that vanished", () => {
  it("is for an instance admin only, and writes an audit row", async () => {
    await plant("copy-vanished-1", "worker", "1 hour");
    const refused = await dismiss(member, "copy-vanished-1");
    expect([refused.status, await audited("copy-vanished-1")]).toEqual([404, []]);
    const done = await dismiss(admin, "copy-vanished-1");
    expect(done.status).toBe(200);
    expect([await dismissed("copy-vanished-1"), await audited("copy-vanished-1")]).toEqual([
      true,
      [{ actor_ref: admin.id }],
    ]);
  });

  it("is refused by the database too, to a person who is no instance admin", async () => {
    await plant("copy-vanished-2", "worker", "1 hour");
    const pool = createAppPool(fx.db.url("app"), () => undefined);
    try {
      const straight = withTenant(pool, { principalKind: "user", principalId: member.id }, (tx) =>
        tx.query("SELECT app.copy_dismiss('copy-vanished-2', 'req-straight', NULL)"),
      );
      await expect(straight).rejects.toMatchObject({ code: "42501" });
    } finally {
      await pool.end();
    }
    expect(await dismissed("copy-vanished-2")).toBe(false);
  });

  it("answers 404 for no such copy, and a second dismissal writes nothing more", async () => {
    await plant("copy-vanished-3", "api", "1 hour");
    expect((await dismiss(admin, "copy-never-heard-of")).status).toBe(404);
    const statuses = [
      (await dismiss(admin, "copy-vanished-3")).status,
      (await dismiss(admin, "copy-vanished-3")).status,
    ];
    expect([statuses, await audited("copy-vanished-3")]).toEqual([[200, 200], [{ actor_ref: admin.id }]]);
  });

  it("lists a dismissed copy again once it reports", async () => {
    await plant("copy-back-1", "worker", "1 hour");
    expect((await dismiss(admin, "copy-back-1")).status).toBe(200);
    await q("SELECT app.copy_report('copy-back-1', 'worker', 'back', NULL, false, NULL, NULL)");
    expect(await dismissed("copy-back-1")).toBe(false);
  });

  it("refuses a copy that is still reporting", async () => {
    await plant("copy-live-1", "worker");
    const answer = await dismiss(admin, "copy-live-1");
    expect(answer.status).toBe(409);
    expect([await dismissed("copy-live-1"), await audited("copy-live-1")]).toEqual([false, []]);
  });
});

describe("a dismissal whose causes cannot be stored", () => {
  it("is done, says so, and logs one line", async () => {
    await plant("copy-vanished-4", "worker", "1 hour");
    const lines = () => fx.logged.filter((line) => line.includes("after a dismissal")).length;
    const store = "ON FUNCTION app.causes_store(timestamptz, jsonb)";
    await q(`REVOKE EXECUTE ${store} FROM shoutory_app`);
    try {
      expect((await dismiss(admin, "copy-vanished-4")).status).toBe(200);
    } finally {
      await q(`GRANT EXECUTE ${store} TO shoutory_app`);
    }
    expect([await dismissed("copy-vanished-4"), lines()]).toEqual([true, 1]);
  });
});

describe("the copies heard of", () => {
  const logger = createLogger({ secrets: [], stream: { write: () => undefined } });

  it("is one line a copy: a clean stop signs off, a killed copy falls silent, a new one is just listed", async () => {
    const pool = createAppPool(fx.db.url("app"), () => undefined);
    const copy = (id: string) =>
      createCopyReporter({ pool, logger, manifests: [], id, name: "one name for all", version: "1.2.3" });
    try {
      const [clean, killed] = [copy("copy-a"), copy("copy-b")];
      await clean.report("api");
      await clean.report("all");
      await killed.report("worker");
      killed.pause();
      await clean.signOff();
      await q("UPDATE app.worker_heartbeats SET seen_at = now() - interval '91 seconds'");
      const later = copy("copy-c");
      await later.report("api");
      later.pause();
      const heard = await pool.query(
        `SELECT copy_id, role, name, stopped_at IS NOT NULL AS stopped,
                seen_at < now() - interval '90 seconds' AS silent
           FROM app.copy_status() ORDER BY copy_id`,
      );
      expect(heard.rows.map((row) => Object.values(row))).toEqual([
        ["copy-a", "all", "one name for all", true, true],
        ["copy-b", "worker", "one name for all", false, true],
        ["copy-c", "api", "one name for all", false, false],
      ]);
    } finally {
      await pool.end();
    }
  });

  it("never takes a sign-off back", async () => {
    const report = (stopped: boolean) =>
      q("SELECT app.copy_report('copy-late', 'worker', 'late', NULL, $1, NULL, NULL)", [stopped]);
    await report(true);
    await report(false);
    const rows = await q("SELECT stopped_at IS NOT NULL AS stopped FROM app.worker_heartbeats");
    expect(rows).toEqual([{ stopped: true }]);
  });
});

describe("a copy whose figures cannot be read or kept", () => {
  const logger = createLogger({ secrets: [], stream: { write: () => undefined } });

  it("signs off even where the database refuses a minute of its figures", async () => {
    const pool = createAppPool(fx.db.url("app"), () => undefined);
    await q(
      "ALTER TABLE app.copy_minutes ADD CONSTRAINT refused_minute CHECK (copy_id <> 'copy-refused') NOT VALID",
    );
    try {
      const copy = createCopyReporter({
        pool,
        logger,
        manifests: [],
        id: "copy-refused",
        name: "refused",
        version: null,
      });
      await expect(copy.report("api")).rejects.toMatchObject({ code: "23514" });
      await copy.signOff();
      const rows = await q("SELECT stopped_at IS NOT NULL AS stopped FROM app.worker_heartbeats");
      expect(rows).toEqual([{ stopped: true }]);
    } finally {
      await q("ALTER TABLE app.copy_minutes DROP CONSTRAINT refused_minute");
      await pool.end();
    }
  });

  it("reports on where the storage does not answer, without its figure and without asking again", async () => {
    const pool = createAppPool(fx.db.url("app"), () => undefined);
    let asked = 0;
    const copy = createCopyReporter({
      pool,
      logger,
      manifests: [],
      id: "copy-hung",
      name: "hung",
      version: null,
    });
    copy.measures({
      storage: {
        check: () => {
          asked += 1;
          return new Promise<never>(() => undefined);
        },
      },
    });
    try {
      await copy.report("api");
      await copy.report("api");
      copy.pause();
      const rows = await q(
        "SELECT storage_free, storage_total FROM app.copy_minutes WHERE copy_id = 'copy-hung'",
      );
      expect(rows.length).toBeGreaterThan(0);
      // Asked and not answered: no free space beside a total of nothing.
      expect(rows).toEqual(rows.map(() => ({ storage_free: null, storage_total: "0" })));
      expect(asked).toBe(1);
    } finally {
      copy.pause();
      await pool.end();
    }
  });
});

describe("a report and the causes worked out after it", () => {
  it("name a dismissed copy no more, without waiting for the stored answer to age", async () => {
    await plant("copy-dismissed-cause", "api", "5 minutes");
    const pool = createAppPool(fx.db.url("app"), () => undefined);
    const logger = createLogger({ secrets: [], stream: { write: () => undefined } });
    const causes = async () => {
      const answer = await fx.request("/api/v1/admin/monitoring/attention", {
        headers: { cookie: admin.cookie },
      });
      const { data } = (await answer.json()) as { data: { list: { cause: string }[] } };
      return data.list.map(({ cause }) => cause);
    };
    try {
      await q("UPDATE app.status_causes SET claimed_at = NULL, evaluated_at = NULL");
      await evaluateCauses({ pool, logger, manifests: [] });
      expect(await causes()).toContain("copy_vanished");
      expect((await dismiss(admin, "copy-dismissed-cause")).status).toBe(200);
      expect(await causes()).not.toContain("copy_vanished");
    } finally {
      await pool.end();
    }
  });

  it("reports on where the causes cannot be worked out, and works none out once it stops", async () => {
    const lines: string[] = [];
    const said = createLogger({ secrets: [], stream: { write: (line) => void lines.push(line) } });
    const pool = createAppPool(fx.db.url("app"), () => undefined);
    const claim = (verb: "GRANT" | "REVOKE") =>
      q(
        `${verb} EXECUTE ON FUNCTION app.causes_claim(timestamptz) ${verb === "GRANT" ? "TO" : "FROM"} shoutory_app`,
      );
    const copy = createCopyReporter({
      pool,
      logger: said,
      manifests: [],
      id: "copy-causes",
      name: "causes",
      version: null,
      intervalMs: 20,
    });
    const seenAt = async () =>
      (await q<{ seen_at: Date }>("SELECT seen_at FROM app.worker_heartbeats"))[0]?.seen_at.getTime() ?? 0;
    const failures = () => lines.filter((line) => line.includes("causes could not be worked out")).length;
    try {
      await claim("REVOKE");
      await copy.report("api");
      const first = await seenAt();
      await expect.poll(failures).toBeGreaterThan(1);
      expect(await seenAt()).toBeGreaterThan(first);
      expect(lines.join()).not.toContain("this copy's report failed");
      copy.pause();
      const stopped = failures();
      await sleep(100);
      expect(failures()).toBeLessThanOrEqual(stopped + 1);
    } finally {
      copy.pause();
      await claim("GRANT");
      await pool.end();
    }
  });
});

it.each([
  [undefined, "host-1", "host-1"],
  ["  api\u0007 one\n ", "host-1", "api one"],
  ["\u0000", "host-1", "host-1"],
  ["x".repeat(200), "host-1", "x".repeat(128)],
])("names a copy %j on %s", (configured, host, name) => {
  expect(copyName(configured, host)).toBe(name);
});

describe("what counts as a worker", () => {
  it.each([
    [
      "a copy that only serves the API",
      "INSERT INTO app.worker_heartbeats (worker_id, role) VALUES ('copy-api-1', 'api')",
    ],
    [
      "a copy that signed off",
      "INSERT INTO app.worker_heartbeats (worker_id, role, stopped_at) VALUES ('copy-stopped-1', 'worker', now())",
    ],
  ])("never %s", async (_name, sql) => {
    await q(sql);
    const pool = createAppPool(fx.db.url("app"), () => undefined);
    try {
      const { causes } = await statusReport({ pool, manifests: [], now: new Date() });
      expect(causes.map((found) => found.cause)).toContain("no_worker");
    } finally {
      await pool.end();
    }
  });
});
