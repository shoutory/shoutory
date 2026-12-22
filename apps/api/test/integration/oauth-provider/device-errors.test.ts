import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { leaks } from "../../support/canary.js";
import {
  approveCode,
  fromAddress,
  lookup,
  poll,
  requestCode,
  seedCli,
  startCode,
} from "../../support/device-world.js";
import { type OAuthWorld, startOAuthWorld } from "../../support/oauth-world.js";

// A failed statement carries its parameters in the error. None of the device code's values may reach a log line.
let w: OAuthWorld;
beforeAll(async () => {
  w = await startOAuthWorld();
  await seedCli(w);
}, 120_000);
afterAll(() => w?.fx.close());

const ADDRESS = "192.0.2.77";
const USER_CODE = /(?<![A-Z])[BCDFGHJKLMNPQRSTVWXZ]{8}(?![A-Z])/;

async function failing<T>(event: "INSERT" | "UPDATE" | "DELETE", run: () => Promise<T>) {
  await w.fx.admin((a) =>
    a.query(
      `CREATE OR REPLACE FUNCTION public.fail_code() RETURNS trigger LANGUAGE plpgsql AS
         $$ BEGIN RAISE EXCEPTION 'failed for a test'; END $$;
       CREATE TRIGGER fail_code BEFORE ${event} ON auth.device_code FOR EACH ROW EXECUTE FUNCTION public.fail_code();`,
    ),
  );
  const before = w.fx.logged.length;
  const answer = await run();
  await w.fx.admin((a) => a.query("DROP TRIGGER fail_code ON auth.device_code"));
  return { answer, log: w.fx.logged.slice(before).join("\n") };
}

const digests = () =>
  w.fx.admin(async (a) =>
    (await a.query("SELECT device_code FROM auth.device_code")).rows.map((row) => String(row.device_code)),
  );

const expectClean = (log: string, secrets: string[]) => {
  expect(log, "the database's own words are logged").toContain("failed for a test");
  expect(leaks(log, [ADDRESS, ...secrets])).toEqual([]);
  expect(log).not.toMatch(USER_CODE);
  expect(log).not.toContain("params:");
};

describe("a database error on a device code logs none of its values", () => {
  it("on the insert of a code request", async () => {
    const failed = await failing("INSERT", () => requestCode(w, {}, fromAddress(ADDRESS)));
    expect(failed.answer.status).toBeGreaterThanOrEqual(500);
    expectClean(failed.log, []);
  });

  it("on the update that claims a code", async () => {
    const code = await startCode(w);
    const stored = await digests();
    const failed = await failing("UPDATE", () => lookup(w, w.owner, code.userCode));
    expect(failed.answer.status).toBeGreaterThanOrEqual(500);
    expectClean(failed.log, [code.userCode, code.deviceCode, ...stored]);
  });

  it("on the consume of an approved code", async () => {
    const code = await startCode(w);
    await lookup(w, w.owner, code.userCode);
    await approveCode(w, w.owner, code.userCode, [w.wsA]);
    const stored = await digests();
    const failed = await failing("DELETE", () => poll(w, code.deviceCode));
    expect(failed.answer.status).toBeGreaterThanOrEqual(500);
    expectClean(failed.log, [code.userCode, code.deviceCode, ...stored]);
  });
});
