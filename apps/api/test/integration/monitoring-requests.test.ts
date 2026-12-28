import { createAppPool } from "@shoutory/db/pool";
import { streamSSE } from "hono/streaming";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { RouteRegister } from "../../src/http/define-route.js";
import { createLogger } from "../../src/logging/logger.js";
import { createCopyReporter } from "../../src/telemetry/copy.js";
import { createRequestMinutes, p95, type RequestMinutes } from "../../src/telemetry/requests.js";
import { type Fixture, startFixture } from "./auth/harness.js";

const MINUTE = 60_000;
const logger = createLogger({ secrets: [], stream: { write: () => undefined } });
const counted = createRequestMinutes();

function routes({ defineRoute: register }: RouteRegister): void {
  const route = { method: "get", policy: "public", access: "none" } as const;
  register({ ...route, path: "/api/v1/fixture/good", handler: () => ({ ok: true }) });
  register({
    ...route,
    path: "/api/v1/fixture/broken",
    handler: () => {
      throw new Error("broken");
    },
  });
  register({
    ...route,
    path: "/api/v1/fixture/stream",
    handler: ({ c }) => streamSSE(c, (stream) => stream.writeSSE({ data: "open" })),
  });
}

let fx: Fixture;
let pool: ReturnType<typeof createAppPool>;
beforeAll(async () => {
  fx = await startFixture({ routes, requests: counted });
  pool = createAppPool(fx.db.url("app"), () => undefined);
}, 90_000);
afterAll(async () => {
  await pool.end();
  await fx.close();
});

const q = <T>(sql: string, params: unknown[] = []) =>
  fx.admin(async (client) => (await client.query(sql, params)).rows as T[]);
beforeEach(() => q("DELETE FROM app.copy_minutes"));

const reporterOf = (id: string, requests: RequestMinutes) =>
  createCopyReporter({ pool, logger, manifests: [], id, name: id, version: null, requests });
// One report and no more: the timer would report again while a test reads.
const report = async (reporter: ReturnType<typeof reporterOf>) => {
  await reporter.report("api").finally(reporter.pause);
};
const minutesOf = (id: string) =>
  q<{ minute: Date; total: number; failed: number; refused: number; bands: number[] }>(
    "SELECT minute, total, failed, refused, bands FROM app.copy_minutes WHERE copy_id = $1 ORDER BY minute",
    [id],
  );
const sum = (values: readonly number[]) => values.reduce((all, value) => all + value, 0);
// A run may cross a minute edge: what is checked is the sum over a copy's minutes.
const summed = async (id: string) => {
  const rows = await minutesOf(id);
  const of = (key: "total" | "failed" | "refused") => sum(rows.map((row) => row[key]));
  return {
    total: of("total"),
    failed: of("failed"),
    refused: of("refused"),
    bands: (rows[0]?.bands ?? []).map((_, band) => sum(rows.map((row) => row.bands[band] ?? 0))),
  };
};

describe("the requests of two copies", () => {
  it("are counted as good, refused or failed, without probes and files, a stream once and untimed", async () => {
    const other = createRequestMinutes();
    const second = fx.appOn(undefined, { requests: other });
    const call = async (path: string, app = fx.app) => (await fx.request(path, {}, app)).text();
    for (const name of ["good", "good", "broken", "stream"]) await call(`/api/v1/fixture/${name}`);
    for (const path of ["/api/v1/nothing", "/mcp", "/healthz", "/readyz", "/", "/assets/app.js"]) {
      await call(path);
    }
    for (const name of ["good", "broken"]) await call(`/api/v1/fixture/${name}`, second);
    await report(reporterOf("copy-first", counted));
    await report(reporterOf("copy-second", other));

    const [first, twin] = [await summed("copy-first"), await summed("copy-second")];
    expect(first).toMatchObject({ total: 6, failed: 1, refused: 2 });
    expect(sum(first.bands)).toBe(5);
    expect(twin).toMatchObject({ total: 2, failed: 1, refused: 0 });
    // The fleet's p95 is read from the bands of both copies together.
    const bands = first.bands.map((count, band) => count + (twin.bands[band] ?? 0));
    expect(sum(bands)).toBe(7);
    expect(p95(bands)).toBeLessThanOrEqual(10_000);
  });
});

describe("a minute on its way to the database", () => {
  it("is named once by the database's clock and counted once across a minute edge", async () => {
    const requests = createRequestMinutes();
    requests.heard(new Date(Date.now() - 2 * MINUTE));
    const reporter = reporterOf("copy-edge", requests);
    requests.count(200, 1);
    await report(reporter);
    await report(reporter);
    await report(reporter);
    expect((await summed("copy-edge")).total).toBe(1);
  });

  it("is replaced when more arrived, and not when less did", async () => {
    let at = 0;
    const requests = createRequestMinutes(() => at);
    const reporter = reporterOf("copy-grows", requests);
    await report(reporter);
    at += 1;
    requests.count(200, 1);
    await report(reporter);
    requests.count(500, 1);
    await report(reporter);
    expect(await summed("copy-grows")).toMatchObject({ total: 2, failed: 1 });

    const [row] = (await minutesOf("copy-grows")).filter((minute) => minute.total > 0);
    await q(
      `SELECT app.copy_report('copy-grows', 'api', 'copy-grows', NULL, false, $1,
         '{"total":0,"failed":0,"refused":0,"bands":[0,0,0,0,0,0,0,0,0,0,0]}')`,
      [row?.minute],
    );
    expect(await summed("copy-grows")).toMatchObject({ total: 2, failed: 1 });
  });

  it("keeps the minutes of a 20 minute outage, each under its own label", async () => {
    let at = 0;
    const requests = createRequestMinutes(() => at);
    requests.heard(new Date(Date.now() - 21 * MINUTE));
    const reporter = reporterOf("copy-outage", requests);
    const signature = "app.copy_report(text, text, text, text, boolean, timestamptz, jsonb)";
    await q(`REVOKE EXECUTE ON FUNCTION ${signature} FROM shoutory_app`);
    for (let minute = 0; minute < 20; minute += 1) {
      requests.count(200, 1);
      await expect(report(reporter)).rejects.toThrow(/permission denied/);
      at += MINUTE;
    }
    await q(`GRANT EXECUTE ON FUNCTION ${signature} TO shoutory_app`);
    await report(reporter);

    const minutes = (await minutesOf("copy-outage")).filter((row) => row.total > 0);
    expect(minutes.map((row) => row.total)).toEqual(Array<number>(20).fill(1));
    const labels = minutes.map((row) => row.minute.getTime());
    expect(labels.map((label) => label - (labels[0] ?? 0))).toEqual(labels.map((_, i) => i * MINUTE));
  });
});

describe("the figures of a copy in a minute", () => {
  it("reach the minute's row, with the machine's memory, the storage's size and the ffmpeg version", async () => {
    const reporter = reporterOf("copy-measured", createRequestMinutes());
    reporter.measures({ storage: { check: async () => ({ freeBytes: 7, totalBytes: 9 }) } });
    reporter.measures({ ffmpeg: "7.1.1" });
    await report(reporter);
    const rows = await q<Record<string, string>>(
      `SELECT storage_free, storage_total, ffmpeg, mem_machine > 0 AS has_machine
         FROM app.copy_minutes WHERE copy_id = 'copy-measured'`,
    );
    expect(rows).toEqual([{ storage_free: "7", storage_total: "9", ffmpeg: "7.1.1", has_machine: true }]);
  });

  it("keep the highest memory and every kill of several samples", () => {
    const requests = createRequestMinutes(() => 0);
    const sample = { cpu_allowed: 2, mem_limit: null, mem_machine: 8, storage_free: 1, storage_total: 2 };
    const rest = { ...sample, ffmpeg: null };
    requests.measured({ ...rest, cpu_used: 0.5, mem_peak: 7, new_kills: 1 });
    requests.measured({ ...rest, cpu_used: null, mem_peak: 3, new_kills: 2 });
    expect(requests.unsent()[0]?.totals).toMatchObject({ cpu_used: 0.5, mem_peak: 7, new_kills: 3 });
  });
});

it.each([
  ["nothing timed", [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0], null],
  ["all in the first band", [7, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0], 10],
  ["95 of 100 within a band", [90, 5, 5, 0, 0, 0, 0, 0, 0, 0, 0], 25],
  ["one more than 5 percent slower", [94, 0, 6, 0, 0, 0, 0, 0, 0, 0, 0], 50],
  ["past the last bound", [1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 9], Number.POSITIVE_INFINITY],
])("reads p95 from summed bands: %s", (_name, bands, expected) => {
  expect(p95(bands)).toBe(expected);
});
