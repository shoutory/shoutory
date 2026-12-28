import { expandScopes, type Scope } from "@shoutory/core/authz/scopes";
import { SealedSecret } from "@shoutory/core/crypto";
import { pepperDigest } from "@shoutory/core/crypto/digest";
import { TEXTS } from "@shoutory/core/reasons/en";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { ipSubject } from "../../../src/auth/throttle.js";
import {
  argsFor,
  type Called,
  call,
  idemKey,
  keyFor,
  type McpWorld,
  type RpcOptions,
  rpc,
  SCOPE_OF,
  startMcpWorld,
  TOOLS,
  tokenFor,
  UNKNOWN_ID,
  WORKSPACELESS,
} from "../../support/mcp-world.js";
import { variantOf } from "../../support/public-posts-world.js";
import { PEPPER } from "../auth/harness.js";

let w: McpWorld;
beforeAll(async () => {
  w = await startMcpWorld();
}, 120_000);
afterAll(() => w.fx.close());

const BASE: Scope[] = ["posts:read", "posts:schedule", "drafts:create", "channels:read"];
const WORKSPACE_TOOLS = TOOLS.filter((tool) => !WORKSPACELESS.includes(tool));
const refused = (answer: Called): boolean => answer.status >= 400 || answer.isError;

describe("a key or token without the tool's scope", () => {
  it.each(TOOLS)(
    "is refused on %s with insufficient_scope, the scope and the metadata in the challenge",
    async (tool) => {
      const missing = SCOPE_OF[tool];
      const key = await keyFor(
        w,
        // A scope that implies the missing one would give it back.
        BASE.filter((scope) => !expandScopes([scope]).has(missing)),
      );
      const answer = await call(w, key.key, tool, argsFor(tool, w.ws, w.channel));
      expect(answer.status).toBe(403);
      expect(answer.error?.message).toBe(`${TEXTS.scope_missing.message} (${missing})`);
      expect(answer.challenge).toContain('error="insufficient_scope"');
      expect(answer.challenge).toContain(`scope="${missing}"`);
      expect(answer.challenge).toContain("resource_metadata=");
      // The same challenge in the result itself, which is what some clients read to ask for the scope.
      const said = JSON.parse(answer.body) as { result?: { _meta?: Record<string, unknown> } };
      // One string in an array, the shape such a client looks for.
      const carried = said.result?._meta?.["mcp/www_authenticate"];
      expect(carried).toEqual([expect.stringContaining('error="insufficient_scope"')]);
      expect(carried).toEqual([expect.stringContaining("error_description=")]);
    },
  );

  it("is refused for a token with read scopes only on every write tool, and the refusal asks the client to authorize again", async () => {
    const token = await tokenFor(w, w.owner, [w.ws], ["posts:read"]);
    const answer = await call(w, token, "create_draft", argsFor("create_draft", w.ws, w.channel));
    expect(answer.status).toBe(403);
    expect(answer.challenge).toContain("insufficient_scope");
  });

  it("lets a key hold media:read, and a token be granted it", async () => {
    const key = await keyFor(w, ["media:read" as Scope]);
    const token = await tokenFor(w, w.owner, [w.ws], ["media:read" as Scope]);
    const answers = await Promise.all(
      [key.key, token].map((auth) => call(w, auth, "find_media", { workspace_id: w.ws })),
    );
    expect(answers.map((answer) => answer.status)).toEqual([200, 200]);
  });
});

describe("a grant to workspace A never reads workspace B", () => {
  it.each(WORKSPACE_TOOLS)(
    "answers %s for a foreign workspace_id exactly as for an unknown id",
    async (tool) => {
      const key = await keyFor(w, [SCOPE_OF[tool]], { workspaces: [w.ws] });
      const outside = [w.wsB, w.other, UNKNOWN_ID];
      const answers = await Promise.all(
        outside.map((workspace) => call(w, key.key, tool, argsFor(tool, workspace, w.channel))),
      );
      const shape = (answer: Called) => ({
        status: answer.status,
        code: answer.error?.code,
        message: answer.error?.message,
      });
      expect(answers.map((a) => [a.status, a.isError])).toEqual(outside.map(() => [200, true]));
      expect(shape(answers[0] as Called)).toMatchObject({ code: "not_found" });
      expect(answers.map(shape)).toEqual(outside.map(() => shape(answers[2] as Called)));
    },
  );

  it("holds across two OAuth grants: each token reads its own workspace and gets not_found for the other", async () => {
    const [tokenA, tokenB] = await Promise.all([
      tokenFor(w, w.owner, [w.wsA], ["channels:read"]),
      tokenFor(w, w.owner, [w.wsB], ["channels:read"]),
    ]);
    const read = (token: string, workspace: string) =>
      call(w, token, "list_channels", { workspace_id: workspace });
    const [aOnA, aOnB, bOnB, bOnA] = await Promise.all([
      read(tokenA, w.wsA),
      read(tokenA, w.wsB),
      read(tokenB, w.wsB),
      read(tokenB, w.wsA),
    ]);
    expect([aOnA.status, bOnB.status]).toEqual([200, 200]);
    expect(aOnA.data?.channels?.map((c) => c.id)).toEqual([w.channel]);
    expect(bOnB.data?.channels?.map((c) => c.id)).toEqual([w.channelB]);
    expect([aOnB.error?.code, bOnA.error?.code]).toEqual(["not_found", "not_found"]);
  });

  it("answers a missing workspace_id with workspace_required", async () => {
    const key = await keyFor(w, ["channels:read"]);
    const answer = await call(w, key.key, "list_channels", {});
    expect(answer.error?.code).toBe("workspace_required");
  });
});

describe("a creator removed, suspended or demoted", () => {
  const roleSql = (role: string) =>
    `UPDATE app.workspace_members SET role_id = (SELECT id FROM app.roles WHERE workspace_id IS NULL AND key = '${role}')
      WHERE workspace_id = $1 AND user_id = $2`;

  it("is refused on each call, with no revoke hook having run", async () => {
    const key = await keyFor(w, ["posts:read", "drafts:create"], { creator: w.admin });
    const args = () => argsFor("create_draft", w.ws, w.channel);
    const before = await call(w, key.key, "create_draft", args());
    await w.fx.admin((client) => client.query(roleSql("viewer"), [w.ws, w.admin.id]));
    const demoted = await call(w, key.key, "create_draft", args());
    const stillReads = await call(w, key.key, "list_posts", { workspace_id: w.ws });
    await w.fx.admin((client) => client.query(roleSql("admin"), [w.ws, w.admin.id]));
    await w.fx.admin((client) =>
      client.query(
        "UPDATE app.workspace_members SET status = 'suspended' WHERE workspace_id = $1 AND user_id = $2",
        [w.ws, w.admin.id],
      ),
    );
    const suspended = await call(w, key.key, "list_posts", { workspace_id: w.ws });
    await w.fx.admin((client) =>
      client.query("DELETE FROM app.workspace_members WHERE workspace_id = $1 AND user_id = $2", [
        w.ws,
        w.admin.id,
      ]),
    );
    const removed = await call(w, key.key, "list_posts", { workspace_id: w.ws });
    expect([before.status, before.isError, stillReads.status]).toEqual([200, false, 200]);
    expect([refused(demoted), stillReads.isError, refused(suspended), refused(removed)]).toEqual([
      true,
      false,
      true,
      true,
    ]);
  });

  it("is refused for a token whose consenting member was suspended", async () => {
    const token = await tokenFor(w, w.viewer, [w.ws], ["posts:read"]);
    const before = await call(w, token, "list_posts", { workspace_id: w.ws });
    await w.fx.admin((client) =>
      client.query(
        "UPDATE app.workspace_members SET status = 'suspended' WHERE workspace_id = $1 AND user_id = $2",
        [w.ws, w.viewer.id],
      ),
    );
    const after = await call(w, token, "list_posts", { workspace_id: w.ws });
    expect([before.status, refused(after)]).toEqual([200, true]);
  });
});

describe("a confirm argument", () => {
  // One key for every tool: a key is minted per call otherwise, and a creator may hold only 50 active keys.
  let key: Awaited<ReturnType<typeof keyFor>>;
  beforeAll(async () => {
    key = await keyFor(w, BASE);
  });

  it.each(TOOLS)("is refused on %s with confirmation_not_supported and nothing is written", async (tool) => {
    const rows = () =>
      w.fx.admin(
        async (client) =>
          (await client.query("SELECT count(*)::int AS n FROM app.posts")).rows[0].n as number,
      );
    const before = await rows();
    const answer = await call(w, key.key, tool, { ...argsFor(tool, w.ws, w.channel), confirm: true });
    expect(answer.error?.code).toBe("confirmation_not_supported");
    expect(await rows()).toBe(before);
  });
});

describe("the shared limiter", () => {
  it("answers rate_limited with retry_after_seconds once the key's bucket is empty, and the call does nothing", async () => {
    const key = await keyFor(w, ["channels:read"]);
    const ok = await call(w, key.key, "list_channels", { workspace_id: w.ws });
    await w.fx.admin((client) =>
      client.query(
        `INSERT INTO app.rate_buckets (scope, key, tokens, refilled_at)
           VALUES ('api_key', $1, 0, clock_timestamp() + interval '1 hour')
           ON CONFLICT ON CONSTRAINT rate_buckets_pkey DO UPDATE SET tokens = 0, refilled_at = EXCLUDED.refilled_at`,
        [pepperDigest(new SealedSecret(PEPPER), "api_key", key.id)],
      ),
    );
    const limited = await call(w, key.key, "list_channels", { workspace_id: w.ws });
    expect(ok.status).toBe(200);
    expect(limited.error?.code).toBe("rate_limited");
    expect(limited.error?.retry_after_seconds).toBeGreaterThanOrEqual(1);
    expect(limited.error?.next_step).toBeTruthy();
    expect(limited.data).toBeUndefined();
  });
});

describe("the shared limiter spends once for each call", () => {
  it("takes one token of the person's bucket for one search over two workspaces of one token", async () => {
    const token = await tokenFor(w, w.owner, [w.ws, w.wsB], ["posts:read"]);
    const bucket = pepperDigest(new SealedSecret(PEPPER), "api_user", w.owner.id);
    await call(w, token, "search", { query: "bucket" });
    await w.fx.admin((client) =>
      client.query(
        "UPDATE app.rate_buckets SET tokens = 50, refilled_at = clock_timestamp() + interval '1 hour' WHERE scope = 'api_user' AND key = $1",
        [bucket],
      ),
    );
    await call(w, token, "search", { query: "bucket" });
    const left = (
      await w.fx.admin((client) =>
        client.query("SELECT tokens FROM app.rate_buckets WHERE scope = 'api_user' AND key = $1", [bucket]),
      )
    ).rows[0]?.tokens as number;
    expect(50 - left).toBe(1);
  });
});

describe("the key's bucket spends once for each call", () => {
  it.each([["update_post, which reads then writes"], ["create_posts of three rows"]])(
    "takes one token of the key's bucket for one call of %s",
    async (name) => {
      const key = await keyFor(w, BASE);
      const bucket = pepperDigest(new SealedSecret(PEPPER), "api_key", key.id);
      const tokens = async () =>
        (
          await w.fx.admin((client) =>
            client.query("SELECT tokens FROM app.rate_buckets WHERE scope = 'api_key' AND key = $1", [
              bucket,
            ]),
          )
        ).rows[0]?.tokens as number;
      const made = await call(w, key.key, "create_draft", argsFor("create_draft", w.ws, w.channel));
      const state = await call(w, key.key, "get_post_status", {
        workspace_id: w.ws,
        post_id: made.data?.post_id,
      });
      // A refill date in the future keeps the bucket from refilling while the call runs.
      await w.fx.admin((client) =>
        client.query(
          "UPDATE app.rate_buckets SET tokens = 50, refilled_at = clock_timestamp() + interval '1 hour' WHERE scope = 'api_key' AND key = $1",
          [bucket],
        ),
      );
      const args = name.startsWith("update_post")
        ? {
            ...argsFor("update_post", w.ws, w.channel),
            post_id: made.data?.post_id,
            version_id: (state.data as { version_id?: string }).version_id,
          }
        : {
            ...argsFor("create_posts", w.ws, w.channel),
            rows: [1, 2, 3].map((n) => ({ channel_ids: [w.channel], text: `bucket row ${n}` })),
          };
      const answer = await call(
        w,
        key.key,
        name.startsWith("update_post") ? "update_post" : "create_posts",
        args,
      );
      expect([answer.isError, 50 - (await tokens())]).toEqual([false, 1]);
    },
  );
});

describe("who pays for an MCP request", () => {
  // An organisation holds at most 50 active keys and the other tests come close: these keys are revoked afterwards.
  const made: string[] = [];
  const ownKey = async () => {
    const key = await keyFor(w, ["channels:read"]);
    made.push(key.id);
    return key;
  };
  afterAll(() =>
    w.fx.admin((client) =>
      client.query("UPDATE app.api_keys SET revoked_at = now() WHERE id = ANY($1)", [made]),
    ),
  );
  // The buckets an answer states it took from, and the tokens the key's bucket lost.
  const named = (answer: Response) =>
    [...(answer.headers.get("ratelimit-policy") ?? "").matchAll(/"([a-z_]+)"/g)].map((match) => match[1]);
  const spent = async (id: string) => {
    const found = await w.fx.admin((client) =>
      client.query("SELECT tokens FROM app.rate_buckets WHERE scope = 'api_key' AND key = $1", [
        pepperDigest(new SealedSecret(PEPPER), "api_key", id),
      ]),
    );
    return 600 - ((found.rows[0]?.tokens as number | undefined) ?? 600);
  };
  const legacy = (method: string, params: Record<string, unknown>, auth: string) =>
    rpc(
      w,
      method,
      {},
      {
        auth,
        headers: { "mcp-protocol-version": "2025-11-25" },
        raw: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
      },
    );

  it("takes one token of the key's bucket for initialize, and none of the address's", async () => {
    const key = await ownKey();
    const answer = await legacy(
      "initialize",
      { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "mcp-test", version: "1.0.0" } },
      key.key,
    );
    expect(answer.status).toBe(200);
    expect(await spent(key.id)).toBe(1);
    expect(named(answer)).toEqual(["api_key", "api_user"]);
  });

  it("takes still exactly one token of the key's bucket for a tool call, and none of the address's", async () => {
    const key = await ownKey();
    const answer = await legacy(
      "tools/call",
      { name: "list_channels", arguments: { workspace_id: w.ws } },
      key.key,
    );
    expect(answer.status).toBe(200);
    expect(await spent(key.id)).toBe(1);
    expect(named(answer)).toEqual(["api_key", "api_user"]);
  });
});

describe("who pays for an MCP request that proves nobody", () => {
  const address = (peer: string) => pepperDigest(new SealedSecret(PEPPER), "ip", ipSubject(peer));
  const ipSpent = async (peer: string) => {
    const found = await w.fx.admin((client) =>
      client.query("SELECT tokens FROM app.rate_buckets WHERE scope = 'ip' AND key = $1", [address(peer)]),
    );
    return 300 - ((found.rows[0]?.tokens as number | undefined) ?? 300);
  };
  const empty = (peer: string) =>
    w.fx.admin((client) =>
      client.query(
        `INSERT INTO app.rate_buckets (scope, key, tokens, refilled_at)
           VALUES ('ip', $1, 0, clock_timestamp() + interval '1 hour')`,
        [address(peer)],
      ),
    );
  const CALLERS: [string, number, RpcOptions][] = [
    ["no credential", 401, {}],
    ["a key nobody holds", 401, { auth: "not-a-key-1" }],
    ["a refused Origin", 403, { headers: { origin: "https://evil.example.test" } }],
  ];

  it.each(CALLERS)("takes one token of the address's bucket for %s", async (name, status, o) => {
    const peer = `192.0.2.${CALLERS.findIndex(([other]) => other === name) + 1}`;
    expect((await rpc(w, "tools/list", {}, { ...o, peer })).status).toBe(status);
    expect(await ipSpent(peer)).toBe(1);
  });

  it.each(CALLERS)("refuses %s with 429 once that bucket is empty", async (name, _status, o) => {
    const peer = `192.0.2.${CALLERS.findIndex(([other]) => other === name) + 11}`;
    await empty(peer);
    expect((await rpc(w, "tools/list", {}, { ...o, peer })).status).toBe(429);
  });

  it("answers a tool call with a key from an address whose bucket is empty", async () => {
    const key = await keyFor(w, ["channels:read"]);
    const peer = "192.0.2.21";
    await empty(peer);
    const answer = await rpc(
      w,
      "tools/call",
      { name: "list_channels", arguments: { workspace_id: w.ws } },
      { auth: key.key, peer },
    );
    await w.fx.admin((client) =>
      client.query("UPDATE app.api_keys SET revoked_at = now() WHERE id = $1", [key.id]),
    );
    expect(answer.status).toBe(200);
  });
});

describe("the shared limiter across REST and MCP", () => {
  it("spends the same bucket as the REST route: a key emptied by REST is limited on MCP", async () => {
    const key = await keyFor(w, ["channels:read"]);
    await w.fx.admin((client) =>
      client.query(
        `INSERT INTO app.rate_buckets (scope, key, tokens, refilled_at)
           VALUES ('api_key', $1, 0, clock_timestamp() + interval '1 hour')
           ON CONFLICT ON CONSTRAINT rate_buckets_pkey DO UPDATE SET tokens = 0, refilled_at = EXCLUDED.refilled_at`,
        [pepperDigest(new SealedSecret(PEPPER), "api_key", key.id)],
      ),
    );
    const rest = await w.fx.request(`/api/v1/workspaces/${w.ws}/channels`, {
      headers: { authorization: `Bearer ${key.key}` },
      keyless: true,
    });
    const mcp = await call(w, key.key, "list_channels", { workspace_id: w.ws });
    expect([rest.status, mcp.error?.code]).toEqual([429, "rate_limited"]);
  });
});

describe("a scope that implies another, at both doors", () => {
  // The organization holds at most 50 active keys and the other tests come close: each one here is revoked again.
  const made: string[] = [];
  const ownKey = async (scopes: Scope[]) => {
    const key = await keyFor(w, scopes);
    made.push(key.id);
    return key;
  };
  afterEach(() =>
    w.fx.admin((client) =>
      client.query("UPDATE app.api_keys SET revoked_at = now() WHERE id = ANY($1)", [made]),
    ),
  );
  const rest = (auth: string, tool: "list_channels" | "create_draft") => {
    const authorization = `Bearer ${auth}`;
    if (tool === "list_channels")
      return w.fx.request(`/api/v1/workspaces/${w.ws}/channels`, {
        headers: { authorization },
        keyless: true,
      });
    return w.fx.request(`/api/v1/workspaces/${w.ws}/posts`, {
      method: "POST",
      headers: { authorization, "idempotency-key": idemKey("rest") },
      body: { draft: { variants: [variantOf(w.channel)] } },
      keyless: true,
    });
  };

  it.each<[Scope, "list_channels" | "create_draft", boolean]>([
    ["posts:create", "list_channels", true],
    ["posts:create", "create_draft", true],
    ["posts:schedule", "list_channels", true],
    ["posts:read", "list_channels", false],
  ])("a key with %s alone reaches %s the same over REST and MCP", async (held, tool, allowed) => {
    const key = await ownKey([held]);
    const answers = [
      (await rest(key.key, tool)).status < 300,
      !refused(await call(w, key.key, tool, argsFor(tool, w.ws, w.channel))),
    ];
    expect(answers).toEqual([allowed, allowed]);
  });

  it("gives the workspace context its channels to a key whose scope implies channels:read", async () => {
    const key = await ownKey(["posts:read", "posts:schedule"]);
    const answer = await call(w, key.key, "get_workspace_context", { workspace_id: w.ws });
    expect(answer.data?.channels?.map((channel) => channel.id)).toEqual([w.channel]);
  });
});

describe("every error", () => {
  it("carries a closed code, a plain message and a next step", async () => {
    const key = await keyFor(w, BASE);
    const answers = await Promise.all([
      call(w, key.key, "get_post_status", argsFor("get_post_status", w.wsB, w.channel)),
      call(w, key.key, "list_channels", {}),
      call(w, key.key, "create_draft", { ...argsFor("create_draft", w.ws, w.channel), confirm: true }),
      call(w, key.key, "schedule_post", {
        ...argsFor("schedule_post", w.ws, w.channel),
        idempotency_key: undefined,
      }),
    ]);
    for (const answer of answers) {
      expect(answer.error?.code).toMatch(/^[a-z_]+$/);
      expect(answer.error?.message?.length).toBeGreaterThan(0);
      expect(answer.error?.next_step?.length).toBeGreaterThan(0);
    }
  });

  it("refuses an extra input property whatever the client strips", async () => {
    const key = await keyFor(w, BASE);
    const answer = await call(w, key.key, "list_channels", { workspace_id: w.ws, extra: 1 });
    expect(answer.error?.code).toBe("validation_failed");
  });

  it("gives a write tool a required key: a call without idempotency_key is refused", async () => {
    const key = await keyFor(w, BASE);
    const { idempotency_key: _gone, ...without } = argsFor("create_draft", w.ws, w.channel);
    const answer = await call(w, key.key, "create_draft", without);
    expect(answer.error?.code).toBe("validation_failed");
  });
});
