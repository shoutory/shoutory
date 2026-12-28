import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { upsertCliClient } from "../../../src/auth/oauth-provider/cli-client.js";
import {
  act,
  approveCode,
  CLI,
  CLI_SCOPES,
  DEVICE_GRANT,
  fromAddress,
  lookup,
  poll,
  requestCode,
  rewind,
  seedCli,
  startCode,
} from "../../support/device-world.js";
import {
  API,
  authorize,
  MCP,
  type OAuthWorld,
  raw,
  seedClient,
  startOAuthWorld,
} from "../../support/oauth-world.js";
import { ORIGIN } from "../auth/harness.js";

let w: OAuthWorld;
let impostor: string;
beforeAll(async () => {
  w = await startOAuthWorld();
  await seedCli(w);
  // A self-registered client that took the command line's name.
  impostor = await seedClient(w, { grantTypes: [DEVICE_GRANT, "refresh_token"], scopes: CLI_SCOPES });
  await w.fx.admin((a) =>
    a.query(
      "UPDATE auth.oauth_client SET name = 'Shoutory CLI', registration_kind = 'dcr' WHERE client_id = $1",
      [impostor],
    ),
  );
}, 120_000);
afterAll(() => w?.fx.close());

const codeRows = () =>
  w.fx.admin(
    async (a) => (await a.query("SELECT count(*)::int AS n FROM auth.device_code")).rows[0].n as number,
  );

describe("the code request", () => {
  it.each<[string, () => Record<string, string | undefined>, number[], string | undefined]>([
    ["no resource", () => ({ resource: undefined }), [400], undefined],
    ["another resource", () => ({ resource: "https://other.example.test/api" }), [400], undefined],
    ["the MCP resource", () => ({ resource: MCP }), [400], undefined],
    [
      "a self-registered client named like the command line",
      () => ({ client_id: impostor }),
      [400, 401],
      undefined,
    ],
    ["a client_secret", () => ({ client_secret: "device-secret-sample-1" }), [400], "invalid_request"],
    ["approvals:decide", () => ({ scope: "posts:read approvals:decide" }), [400], "invalid_scope"],
    ["channels:manage", () => ({ scope: "posts:read channels:manage" }), [400], "invalid_scope"],
    ["an empty scope", () => ({ scope: "" }), [400], "invalid_scope"],
    ["no scope", () => ({ scope: undefined }), [400], "invalid_scope"],
  ])("refuses %s and keeps no code", async (_name, over, statuses, error) => {
    const answer = await requestCode(w, over());
    expect(statuses).toContain(answer.status);
    if (error) expect(answer.body.error).toBe(error);
    expect(await codeRows()).toBe(0);
  });

  it("drops a user_id the caller sends", async () => {
    const answer = await requestCode(w, { user_id: w.owner.id });
    expect(answer.status).toBe(200);
    const rows = await w.fx.admin(
      async (a) => (await a.query("SELECT user_id, client_id FROM auth.device_code")).rows,
    );
    expect(rows).toEqual([{ user_id: null, client_id: CLI }]);
  });

  it("ignores a field it does not know", async () => {
    const answer = await requestCode(w, { extra: "1" });
    expect(answer.status).toBe(200);
  });

  it("allows 10 requests per address in ten minutes, then answers 429 to that address only", async () => {
    const mine = fromAddress("192.0.2.31");
    for (let at = 0; at < 10; at++) expect((await requestCode(w, {}, mine)).status).toBe(200);
    const refused = await requestCode(w, {}, mine);
    expect(refused.status).toBe(429);
    expect(Number(refused.retryAfter)).toBeGreaterThan(0);
    expect((await requestCode(w, {}, fromAddress("192.0.2.32"))).status).toBe(200);
  });
});

describe("a code's life", () => {
  const pending = async () => {
    const code = await startCode(w);
    expect((await lookup(w, w.owner, code.userCode)).status).toBe(200);
    return code;
  };
  const approved = async () => {
    const code = await pending();
    expect((await approveCode(w, w.owner, code.userCode, [w.wsA])).status).toBe(200);
    return code;
  };

  it("answers slow_down to a poll faster than the interval, per device code", async () => {
    const first = await startCode(w);
    const second = await startCode(w);
    expect((await poll(w, first.deviceCode)).body.error).toBe("authorization_pending");
    expect((await poll(w, first.deviceCode)).body.error).toBe("slow_down");
    expect((await poll(w, second.deviceCode)).body.error).toBe("authorization_pending");
  });

  it("an expired code can be neither approved nor redeemed", async () => {
    const code = await pending();
    await w.fx.admin((a) =>
      a.query("UPDATE auth.device_code SET expires_at = clock_timestamp() - interval '1 second'"),
    );
    expect((await approveCode(w, w.owner, code.userCode, [w.wsA])).status).toBe(404);
    const redeemed = await poll(w, code.deviceCode);
    expect([redeemed.status, redeemed.body.error]).toEqual([400, "expired_token"]);
  });

  it("a redeemed code cannot be redeemed again", async () => {
    const code = await approved();
    expect((await poll(w, code.deviceCode)).status).toBe(200);
    await rewind(w);
    const again = await poll(w, code.deviceCode);
    expect([again.status, again.body.error]).toEqual([400, "invalid_grant"]);
  });

  it("two parallel polls give one token set", async () => {
    const code = await approved();
    const both = await Promise.all([poll(w, code.deviceCode), poll(w, code.deviceCode)]);
    expect(both.filter((answer) => answer.status === 200)).toHaveLength(1);
  });

  it("a denied code gives access_denied", async () => {
    const code = await pending();
    expect((await act(w, "deny", w.owner, { user_code: code.userCode })).status).toBe(200);
    const redeemed = await poll(w, code.deviceCode);
    expect([redeemed.status, redeemed.body.error]).toEqual([400, "access_denied"]);
  });
});

describe("a code as a person types it", () => {
  it.each<[string, (code: string) => string]>([
    ["in lowercase", (code) => code.toLowerCase()],
    ["with its hyphen", (code) => `${code.slice(0, 4)}-${code.slice(4)}`],
    ["with spaces around it", (code) => `  ${code}  `],
  ])("is found and approved %s", async (_name, typedAs) => {
    const code = await startCode(w);
    const typed = typedAs(code.userCode);
    expect((await lookup(w, w.owner, typed)).status).toBe(200);
    expect((await approveCode(w, w.owner, typed, [w.wsA])).status).toBe(200);
  });

  it("is asked for at /device on our own origin", async () => {
    expect((await requestCode(w)).body.verification_uri).toBe(`${ORIGIN}/device`);
  });
});

describe("the command line's client at start-up", () => {
  const upsert = (origin = ORIGIN) => upsertCliClient(w.fx.db.pool("auth"), origin);
  const links = () =>
    w.fx.admin(
      async (a) =>
        (await a.query("SELECT resource_id FROM auth.oauth_client_resource WHERE client_id = $1", [CLI]))
          .rows,
    );

  it("can be written by two instances at once, and keeps one row and one link", async () => {
    await w.fx.admin((a) => a.query("DELETE FROM auth.oauth_client WHERE client_id = $1", [CLI]));
    await Promise.all([upsert(), upsert()]);
    expect(await links()).toEqual([{ resource_id: API }]);
  });

  it("drops the link to an old origin, and leaves a client that was turned off turned off", async () => {
    const old = "https://old.example.test";
    await w.fx.admin((a) =>
      a.query("INSERT INTO auth.oauth_resource (identifier, name) VALUES ($1, $1)", [`${old}/api/v1`]),
    );
    await upsert(old);
    await w.fx.admin((a) =>
      a.query("UPDATE auth.oauth_client SET disabled = true WHERE client_id = $1", [CLI]),
    );
    await upsert();
    expect(await links()).toEqual([{ resource_id: API }]);
    const row = await w.fx.admin(
      async (a) =>
        (await a.query("SELECT disabled FROM auth.oauth_client WHERE client_id = $1", [CLI])).rows[0],
    );
    expect(row).toEqual({ disabled: true });
  });
});

describe("the command line's client in the browser flow", () => {
  const written = () =>
    w.fx.admin(
      async (a) =>
        (
          await a.query(
            `SELECT (SELECT count(*) FROM app.oauth_workspace_grants)::int AS grants,
               (SELECT count(*) FROM auth.oauth_consent)::int AS consents,
               (SELECT count(*) FROM auth.verification)::int AS codes`,
          )
        ).rows[0] as Record<string, number>,
    );

  it("is refused at /oauth2/authorize, and nothing is written", async () => {
    const before = await written();
    const answer = await authorize(w, w.owner, { clientId: CLI, scope: "posts:read" });
    expect([answer.status, answer.headers.get("location")]).toEqual([302, "/oauth/error"]);
    expect(await written()).toEqual(before);
  });
});

describe("the plugin's own device paths", () => {
  it.each<[string, string]>([
    ["GET", "/api/auth/device?user_code=BCDFGHJK"],
    ["POST", "/api/auth/device/token"],
  ])("%s %s answers 404 although the plugin is loaded", async (method, path) => {
    // Without the plugin the path would be absent anyway, so its presence is part of the claim.
    expect(Object.keys(w.fx.auth.library.api)).toContain("deviceToken");
    const answer = await raw(w, path, {
      method,
      headers: { "content-type": "application/json", cookie: w.owner.cookie },
      ...(method === "POST" ? { body: JSON.stringify({ grant_type: DEVICE_GRANT }) } : {}),
    });
    expect(answer.status).toBe(404);
  });
});
