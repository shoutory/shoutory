import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { leaks } from "../../support/canary.js";
import {
  type ActOptions,
  act,
  approveCode,
  CLI,
  CLI_SCOPES,
  errorOf,
  fromAddress,
  login,
  lookup,
  poll,
  requestCode,
  rewind,
  seedCli,
  startCode,
} from "../../support/device-world.js";
import { bearer, form, type OAuthWorld, raw, startOAuthWorld, type User } from "../../support/oauth-world.js";
import { sendAsSessionsEnd } from "../../support/session-ends.js";
import { recordStatements } from "../../support/statements.js";
import { addWorkspaceMember, signedUser } from "../../support/tenancy.js";

let w: OAuthWorld;
beforeAll(async () => {
  w = await startOAuthWorld();
  await seedCli(w);
}, 120_000);
afterAll(() => w?.fx.close());

// A person of their own for each case: the guess limits and the grants are per person.
let people = 0;
async function person(role = "editor", workspaces: string[] = [w.wsA]): Promise<User> {
  const user = await signedUser(w.fx, `device-${++people}`);
  for (const ws of workspaces) await addWorkspaceMember(w.fx, ws, user.id, role);
  return user;
}

const grantsOf = (who: User) =>
  w.fx.admin(
    async (a) =>
      (
        await a.query(
          `SELECT workspace_id, scopes FROM app.oauth_workspace_grants
            WHERE user_id = $1 AND client_id = $2 AND revoked_at IS NULL ORDER BY workspace_id`,
          [who.id, CLI],
        )
      ).rows as { workspace_id: string; scopes: string[] }[],
  );
const policiesOf = (who: User) =>
  w.fx.admin(
    async (a) =>
      (
        await a.query(
          `SELECT p.mode, p.daily_post_cap, p.allowed_kinds FROM app.agent_policies AS p
             JOIN app.oauth_workspace_grants AS g ON g.id = p.oauth_grant_id WHERE g.user_id = $1`,
          [who.id],
        )
      ).rows as unknown[],
  );

const WRONG = "BCDFGHJK";
const ACTIONS = ["lookup", "approve", "deny"] as const;
const guess = (who: User, action: (typeof ACTIONS)[number], userCode: string, o: ActOptions = {}) =>
  act(
    w,
    action,
    who,
    { user_code: userCode, ...(action === "approve" ? { workspace_ids: [w.wsA] } : {}) },
    o,
  );

describe("the user code", () => {
  it("is 8 characters of the set, and no two are alike", async () => {
    const codes: string[] = [];
    for (let at = 0; at < 12; at++) codes.push((await startCode(w)).userCode);
    for (const code of codes) expect(code).toMatch(/^[BCDFGHJKLMNPQRSTVWXZ]{8}$/);
    expect(new Set(codes).size).toBe(12);
  });

  it("answers 429 to a person after five wrong guesses over lookup, approve and deny", async () => {
    const who = await person();
    const code = await startCode(w);
    for (const action of ["lookup", "lookup", "approve", "approve", "deny"] as const)
      expect((await guess(who, action, WRONG)).status, action).toBe(404);
    for (const action of ACTIONS) {
      const refused = await guess(who, action, code.userCode);
      expect([refused.status, errorOf(refused).code], action).toEqual([429, "too_many_requests"]);
    }
    expect((await lookup(w, await person(), code.userCode)).status).toBe(200);
  });

  it("answers 429 to an address after twenty wrong guesses by any people", async () => {
    const address = { peer: fromAddress("192.0.2.41") };
    for (let at = 0; at < 4; at++) {
      const who = await person();
      for (let each = 0; each < 5; each++)
        expect((await guess(who, "lookup", WRONG, address)).status).toBe(404);
    }
    const next = await person();
    const code = await startCode(w);
    expect((await guess(next, "lookup", code.userCode, address)).status).toBe(429);
    expect((await lookup(w, next, code.userCode, { peer: fromAddress("192.0.2.42") })).status).toBe(200);
  });
});

const sql = (text: string) => w.fx.admin((a) => a.query(text));
// What one person, new to the code, is told on each of the three calls.
const seen = async (userCode: string) => {
  const who = await person();
  const answers = [];
  for (const action of ACTIONS) {
    const answer = await guess(who, action, userCode);
    answers.push([answer.status, errorOf(answer).code, errorOf(answer).message]);
  }
  return answers;
};

describe("a code that cannot be used", () => {
  it.each<[string, () => Promise<string>]>([
    [
      "expired",
      async () => {
        const code = await startCode(w);
        await sql("UPDATE auth.device_code SET expires_at = clock_timestamp() - interval '1 second'");
        return code.userCode;
      },
    ],
    [
      "used",
      async () => {
        const code = await startCode(w);
        const first = await person();
        await lookup(w, first, code.userCode);
        await approveCode(w, first, code.userCode, [w.wsA]);
        return code.userCode;
      },
    ],
    [
      "denied",
      async () => {
        const code = await startCode(w);
        const first = await person();
        await lookup(w, first, code.userCode);
        await act(w, "deny", first, { user_code: code.userCode });
        return code.userCode;
      },
    ],
    [
      "claimed by another person",
      async () => {
        const code = await startCode(w);
        await lookup(w, await person(), code.userCode);
        return code.userCode;
      },
    ],
  ])("answers a code that is %s as an unknown code", async (_name, make) => {
    const unknown = await seen(WRONG);
    expect(unknown.map((answer) => answer[0])).toEqual([404, 404, 404]);
    expect(await seen(await make())).toEqual(unknown);
  });
});

describe("lookup, approve and deny are a signed-in person's own page", () => {
  interface Case {
    readonly action: (typeof ACTIONS)[number];
    readonly statuses: number[];
    readonly body?: () => Record<string, unknown>;
    readonly options?: ActOptions;
    readonly signedOut?: true;
    readonly unclaimed?: true;
    readonly stranger?: true;
  }
  const FOREIGN = { headers: { origin: "https://evil.example.test", "sec-fetch-site": "cross-site" } };
  const NO_HEADER = { without: "x-shoutory-client" } as const;
  it.each<[string, Case]>([
    ["lookup with no session", { action: "lookup", statuses: [401], signedOut: true }],
    ["lookup without the CSRF header", { action: "lookup", statuses: [403], options: NO_HEADER }],
    ["deny with no session", { action: "deny", statuses: [401], signedOut: true }],
    ["deny without the CSRF header", { action: "deny", statuses: [403], options: NO_HEADER }],
    ["approve with no session", { action: "approve", statuses: [401], signedOut: true }],
    ["approve from a foreign origin", { action: "approve", statuses: [403], options: FOREIGN }],
    ["approve without the CSRF header", { action: "approve", statuses: [403], options: NO_HEADER }],
    ["approve of a code another person claimed", { action: "approve", statuses: [404], stranger: true }],
    [
      "approve for a workspace the person is not in",
      { action: "approve", statuses: [403, 404], body: () => ({ workspace_ids: [w.other] }) },
    ],
    [
      "approve with scopes in the body",
      { action: "approve", statuses: [400], body: () => ({ scope: "posts:delete" }) },
    ],
    [
      "approve with a user id in the body",
      { action: "approve", statuses: [400], body: () => ({ user_id: w.owner.id }) },
    ],
    ["approve with no lookup before it", { action: "approve", statuses: [404], unclaimed: true }],
  ])("refuses %s and writes nothing", async (_name, c) => {
    const who = await person();
    const asked = c.stranger ? await person() : who;
    const code = await startCode(w);
    if (!c.unclaimed) expect((await lookup(w, who, code.userCode)).status).toBe(200);
    const answer = await act(
      w,
      c.action,
      c.signedOut ? undefined : asked,
      {
        user_code: code.userCode,
        ...(c.action === "approve" ? { workspace_ids: [w.wsA] } : {}),
        ...c.body?.(),
      },
      c.options,
    );
    expect(c.statuses).toContain(answer.status);
    expect([...(await grantsOf(who)), ...(await grantsOf(asked))]).toEqual([]);
    await rewind(w);
    expect((await poll(w, code.deviceCode)).body.error).toBe("authorization_pending");
    // A stranger's attempt takes nothing from the person who claimed the code.
    if (c.stranger) expect((await approveCode(w, who, code.userCode, [w.wsA])).status).toBe(200);
  });
});

describe("an approval", () => {
  it("writes the grant and a bounded agent policy", async () => {
    const who = await person();
    await login(w, who, [w.wsA]);
    expect((await grantsOf(who)).map((grant) => grant.workspace_id)).toEqual([w.wsA]);
    expect(await policiesOf(who)).toEqual([
      { mode: "bounded", daily_post_cap: 3, allowed_kinds: ["create_draft", "schedule"] },
    ]);
  });

  it("leaves neither grant nor policy when the session ends while it is under way", async () => {
    const who = await person();
    const code = await startCode(w);
    expect((await lookup(w, who, code.userCode)).status).toBe(200);
    const answer = await sendAsSessionsEnd(w.fx, who.id, async () => {
      const got = await approveCode(w, who, code.userCode, [w.wsA]);
      return new Response(null, { status: got.status });
    });
    expect(answer.status).toBe(401);
    expect([await grantsOf(who), await policiesOf(who)]).toEqual([[], []]);
  });

  it("leaves neither grant nor policy when the library's approval fails", async () => {
    const who = await person();
    const code = await startCode(w);
    expect((await lookup(w, who, code.userCode)).status).toBe(200);
    await w.fx.admin((a) =>
      a.query(
        `CREATE FUNCTION public.refuse_approval() RETURNS trigger LANGUAGE plpgsql AS
           $$ BEGIN RAISE EXCEPTION 'refused for a test'; END $$;
         CREATE TRIGGER refuse_approval BEFORE UPDATE ON auth.device_code FOR EACH ROW
           WHEN (NEW.status = 'approved') EXECUTE FUNCTION public.refuse_approval();`,
      ),
    );
    const answer = await approveCode(w, who, code.userCode, [w.wsA]);
    await w.fx.admin((a) => a.query("DROP TRIGGER refuse_approval ON auth.device_code"));
    expect(answer.status).toBeGreaterThanOrEqual(500);
    expect([await grantsOf(who), await policiesOf(who)]).toEqual([[], []]);
  });

  it("of workspace A then of B: me shows both, and the second lookup named A before the approval", async () => {
    const who = await person("editor", [w.wsA, w.wsB]);
    await login(w, who, [w.wsA]);
    const code = await startCode(w);
    const seen = await lookup(w, who, code.userCode);
    expect(seen.status).toBe(200);
    const { reached } = seen.body.data as { reached: { workspace_id: string }[] };
    expect(reached.map((item) => item.workspace_id)).toEqual([w.wsA]);
    expect((await approveCode(w, who, code.userCode, [w.wsB])).status).toBe(200);
    const issued = await poll(w, code.deviceCode);
    const me = await raw(w, "/api/v1/me", { headers: bearer(String(issued.body.access_token)) });
    const { workspaces } = ((await me.json()) as { data: { workspaces: { id: string }[] } }).data;
    expect(workspaces.map((item) => item.id).sort()).toEqual([w.wsA, w.wsB].sort());
  });
});

// The trigger holds the first write open long enough for the other call to have read the code as pending.
const SLOW_DECISION = `
  CREATE FUNCTION public.slow_decision() RETURNS trigger LANGUAGE plpgsql AS
    $$ BEGIN PERFORM pg_sleep(0.4); RETURN NEW; END $$;
  CREATE TRIGGER slow_decision BEFORE UPDATE ON auth.device_code FOR EACH ROW
    WHEN (NEW.status IS DISTINCT FROM OLD.status) EXECUTE FUNCTION public.slow_decision();`;

describe("an approval and a denial of one code at the same moment", () => {
  it("lets exactly one win, and the terminal gets what the winner said", async () => {
    const who = await person();
    const code = await startCode(w);
    expect((await lookup(w, who, code.userCode)).status).toBe(200);
    await w.fx.admin((a) => a.query(SLOW_DECISION));
    const [approved, denied] = await Promise.all([
      approveCode(w, who, code.userCode, [w.wsA]),
      act(w, "deny", who, { user_code: code.userCode }),
    ]);
    await w.fx.admin((a) => a.query("DROP TRIGGER slow_decision ON auth.device_code"));
    expect([approved.status, denied.status].sort()).toEqual([200, 404]);
    await rewind(w);
    const issued = await poll(w, code.deviceCode);
    const told = [issued.body.error ?? "token", (await grantsOf(who)).length];
    expect(told).toEqual(approved.status === 200 ? ["token", 1] : ["access_denied", 0]);
  });
});

describe("the audit trail of an approval", () => {
  it("writes one oauth.grant_created per workspace, with client_id shoutory-cli", async () => {
    const who = await person("editor", [w.wsA, w.wsB]);
    await login(w, who, [w.wsA, w.wsB]);
    const rows = await w.fx.admin(
      async (a) =>
        (
          await a.query(
            `SELECT workspace_id, metadata->>'client_id' AS client_id FROM app.audit_logs
              WHERE action = 'oauth.grant_created' AND actor_ref = $1 ORDER BY workspace_id`,
            [who.id],
          )
        ).rows,
    );
    expect(rows).toEqual([w.wsA, w.wsB].sort().map((workspace_id) => ({ workspace_id, client_id: CLI })));
  });

  it("writes nothing when the command line revokes its token, and the grant stays live", async () => {
    const who = await person();
    const { refresh } = await login(w, who, [w.wsA]);
    const count = () =>
      w.fx.admin(
        async (a) => (await a.query("SELECT count(*)::int AS n FROM app.audit_logs")).rows[0].n as number,
      );
    const before = await count();
    const revoked = await raw(
      w,
      "/api/auth/oauth2/revoke",
      form({ client_id: CLI, token: refresh, token_type_hint: "refresh_token" }),
    );
    expect(revoked.status).toBe(200);
    expect(await count()).toBe(before);
    expect((await grantsOf(who)).map((grant) => grant.workspace_id)).toEqual([w.wsA]);
  });
});

const WITH_DELETE = [...CLI_SCOPES, "posts:delete"].join(" ");
const claimed = async (who: User, scope = WITH_DELETE) => {
  const code = await startCode(w, scope);
  expect((await lookup(w, who, code.userCode)).status).toBe(200);
  return code;
};

describe("posts:delete on the command line", () => {
  const age = (by: string) =>
    w.fx.admin((a) => a.query(`UPDATE app.session_step_ups SET at = at + interval '${by}'`));

  it("is not granted when the code did not ask for it", async () => {
    const who = await person("admin");
    await login(w, who, [w.wsA]);
    expect((await grantsOf(who))[0]?.scopes).not.toContain("posts:delete");
  });

  it("is refused to an Editor before any step-up is asked", async () => {
    const who = await person("editor");
    const code = await claimed(who);
    await age("-11 minutes");
    const answer = await approveCode(w, who, code.userCode, [w.wsA]);
    await age("11 minutes");
    expect([answer.status, errorOf(answer).code]).toEqual([403, "forbidden"]);
    expect(await grantsOf(who)).toEqual([]);
  });

  it("is granted to an Admin only after a step-up", async () => {
    const who = await person("admin");
    const code = await claimed(who);
    await age("-11 minutes");
    const stale = await approveCode(w, who, code.userCode, [w.wsA]);
    await age("11 minutes");
    expect([stale.status, errorOf(stale).code]).toEqual([403, "step_up_required"]);
    expect(await grantsOf(who)).toEqual([]);
    expect((await approveCode(w, who, code.userCode, [w.wsA])).status).toBe(200);
    expect((await grantsOf(who))[0]?.scopes).toContain("posts:delete");
  });
});

describe("an approval that asks for a step-up", () => {
  it("reads the step-up state before the transaction, with one app connection to spare", async () => {
    const who = await person("admin");
    const code = await claimed(who);
    const pools = [w.fx.db.pool("app"), w.fx.db.pool("auth")];
    // The test pool holds four.
    const held = await Promise.all([1, 2, 3].map(() => w.fx.db.pool("app").connect()));
    const recorded = recordStatements(pools);
    const answer = await approveCode(w, who, code.userCode, [w.wsA]);
    recorded.stop();
    for (const client of held) client.release();
    expect(answer.status).toBe(200);
    const at = (part: string) => recorded.texts.findIndex((text) => text.includes(part));
    expect(at("step_up_read")).toBeGreaterThanOrEqual(0);
    expect(at("step_up_read")).toBeLessThan(at("grant_workspace_consent"));
  });
});

describe("posts:delete over two workspaces", () => {
  it("is refused for two workspaces when the person is an Editor of the second, which the answer names", async () => {
    const who = await person("admin");
    await addWorkspaceMember(w.fx, w.wsB, who.id, "editor");
    const code = await claimed(who);
    const answer = await approveCode(w, who, code.userCode, [w.wsA, w.wsB]);
    expect([answer.status, errorOf(answer).code]).toEqual([403, "forbidden"]);
    expect((answer.body.error as { details?: unknown }).details).toEqual({ workspaces: [w.wsB] });
    expect(await grantsOf(who)).toEqual([]);
  });
});

describe("what the person's page is told", () => {
  it("a hit gives the guess back: six codes looked up and approved in a row are never refused", async () => {
    const who = await person();
    const address = { peer: fromAddress("192.0.2.62") };
    for (let at = 0; at < 6; at++) {
      const code = await startCode(w);
      expect((await lookup(w, who, code.userCode, address)).status, `lookup ${at + 1}`).toBe(200);
      expect((await approveCode(w, who, code.userCode, [w.wsA])).status, `approval ${at + 1}`).toBe(200);
    }
  });

  it("the lookup answer holds the listed keys and nothing that identifies the code or the person", async () => {
    const who = await person("editor", [w.wsA, w.wsB]);
    await login(w, who, [w.wsA]);
    const asked = await requestCode(w, {}, fromAddress("192.0.2.61"));
    const deviceCode = String(asked.body.device_code);
    const seen = await lookup(w, who, String(asked.body.user_code));
    expect(seen.status).toBe(200);
    const data = seen.body.data as Record<string, unknown>;
    expect(Object.keys(data).sort()).toEqual(["address", "app_name", "reached", "requested_at", "scopes"]);
    expect(data).toMatchObject({ address: "192.0.2.61", scopes: CLI_SCOPES });
    expect(String(data.app_name)).not.toBe("");
    expect(Date.parse(String(data.requested_at))).toBeGreaterThan(Date.now() - 60_000);
    expect(data.reached).toEqual([
      { workspace_id: w.wsA, name: expect.any(String), mode: "bounded", daily_post_cap: 3 },
    ]);
    const stored = await w.fx.admin(
      async (a) =>
        (await a.query("SELECT device_code FROM auth.device_code ORDER BY created_at DESC LIMIT 1")).rows[0]
          .device_code as string,
    );
    expect(leaks(JSON.stringify(seen.body), [deviceCode, stored, who.id])).toEqual([]);
  });
});
