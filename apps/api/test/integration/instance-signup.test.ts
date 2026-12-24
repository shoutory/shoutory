import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { type Fixture, startFixture } from "./auth/harness.js";

const PATH = "/api/v1/instance/signup";
const CACHE_MS = 5_000;

describe("GET /api/v1/instance/signup", () => {
  let fx: Fixture;
  let clock = 1_000_000;
  beforeAll(async () => {
    fx = await startFixture({ signupOpen: false, now: () => clock });
  });
  afterAll(() => fx.close());

  it("answers only whether it is open, has an admin and has mail to an anonymous caller", async () => {
    const anonymous = await fx.request(PATH);
    expect(anonymous.status).toBe(200);
    expect(await anonymous.json()).toEqual({ data: { open: false, admin: true, mail: true } });
  });

  // The client page reads it from whichever origin it is served on, to say what to do with a dead link.
  it("answers the same to a page on a client's own portal origin, with no session", async () => {
    const portal = await fx.request(PATH, {
      headers: { origin: "https://reviews.agency.example.test", "sec-fetch-site": "same-origin" },
    });
    expect(portal.status).toBe(200);
    expect(await portal.json()).toEqual({ data: { open: false, admin: true, mail: true } });
  });

  const mode = async () =>
    ((await (await fx.request(PATH)).json()) as { data?: { open: boolean } }).data?.open;

  it("counts the cache as lapsed when the clock steps back", async () => {
    clock += CACHE_MS + 1;
    expect(await mode()).toBe(false);
    await fx.admin((client) =>
      client.query("INSERT INTO app.instance_settings (key, value) VALUES ('signup_enabled', 'true'::jsonb)"),
    );
    clock -= 1;
    expect(await mode()).toBe(true);
    await fx.admin((client) => client.query("DELETE FROM app.instance_settings"));
    clock += CACHE_MS + 1;
  });

  it("is served from a cache of at most 5 s: a change shows after it lapses, not before", async () => {
    clock += CACHE_MS + 1;
    expect(await mode()).toBe(false);
    await fx.admin((client) =>
      client.query("INSERT INTO app.instance_settings (key, value) VALUES ('signup_enabled', 'true'::jsonb)"),
    );
    clock += CACHE_MS - 1;
    expect(await mode()).toBe(false);
    clock += 2;
    expect(await mode()).toBe(true);
  });
});
