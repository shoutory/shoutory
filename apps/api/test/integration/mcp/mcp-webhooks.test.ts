import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { leaks } from "../../support/canary.js";
import {
  call,
  idemKey,
  keyFor,
  type McpWorld,
  startMcpWorld,
  tokenFor,
  whileLocked,
} from "../../support/mcp-world.js";
import { fakeReceiver, makeEndpoint, publicLookup } from "../../support/webhook-world.js";

// The security floor of the four webhook tools: who may call them, what an address may be, and that no answer, log or
// audit row holds the signing secret or what a receiver wrote.
const WEBHOOK_TOOLS = ["list_webhooks", "save_webhook", "delete_webhook", "test_webhook"] as const;
type WebhookTool = (typeof WEBHOOK_TOOLS)[number];
const receiver = fakeReceiver();
const ECHO = "receiver-answer-canary-1";
let w: McpWorld;

beforeAll(async () => {
  w = await startMcpWorld({ webhooks: { fetch: receiver.fetch, lookup: publicLookup } });
}, 120_000);
afterAll(() => w.fx.close());
beforeEach(async () => {
  await w.fx.admin((a) => a.query("DELETE FROM app.webhook_endpoints"));
  receiver.reset();
});

const argsFor = (tool: WebhookTool, workspace: string, webhook: string): Record<string, unknown> => {
  const ws = { workspace_id: workspace };
  const key = { idempotency_key: idemKey(tool) };
  const table: Record<WebhookTool, Record<string, unknown>> = {
    list_webhooks: ws,
    save_webhook: { ...ws, ...key, url: "https://hooks.example.test/new", event_types: ["post.created"] },
    delete_webhook: { ...ws, ...key, webhook_id: webhook, version: 1 },
    test_webhook: { ...ws, webhook_id: webhook },
  };
  return table[tool];
};
const stored = () =>
  w.fx.admin(
    async (a) =>
      (await a.query("SELECT id, url, event_types, version, status FROM app.webhook_endpoints ORDER BY id"))
        .rows,
  );
const HOP = "redirect-canary-1.example.test";
const managing = async (o: Parameters<typeof keyFor>[2] = {}) =>
  (await keyFor(w, ["webhooks:manage"], o)).key;

// What each refused caller presents, and the code of the refusal.
const REFUSED: [string, () => Promise<string>, string][] = [
  ["a key without the webhooks scope", async () => (await keyFor(w, ["posts:read"])).key, "forbidden"],
  [
    "a key whose creator holds no developers code",
    async () => {
      const key = await managing({ creator: w.admin });
      await role("viewer");
      return key;
    },
    "forbidden",
  ],
  ["a key bound to another workspace", () => managing({ workspaces: [w.wsB] }), "not_found"],
  ["an app connected through OAuth", () => tokenFor(w, w.owner, [w.ws], ["webhooks:manage"]), "forbidden"],
];
const role = (key: string) =>
  w.fx.admin((a) =>
    a.query(
      `UPDATE app.workspace_members SET role_id = (SELECT id FROM app.roles WHERE workspace_id IS NULL AND key = '${key}')
        WHERE workspace_id = $1 AND user_id = $2`,
      [w.ws, w.admin.id],
    ),
  );

describe.each(WEBHOOK_TOOLS)("%s", (tool) => {
  it.each(REFUSED)("gives %s nothing and changes nothing", async (_name, credential, code) => {
    const made = await makeEndpoint(w);
    const auth = await credential();
    try {
      const before = await stored();
      const answer = await call(w, auth, tool, argsFor(tool, w.ws, made.id));
      expect(answer.error?.code).toBe(code);
      expect(leaks(answer.body, [made.id, made.secret])).toEqual([]);
      expect(await stored()).toEqual(before);
    } finally {
      await role("admin");
    }
  });

  it("refuses the id or the workspace of another organization", async () => {
    const theirs = await makeEndpoint(w, { workspace: w.other });
    const auth = await managing();
    const answers = [await call(w, auth, tool, argsFor(tool, w.other, theirs.id))];
    if (tool === "delete_webhook" || tool === "test_webhook")
      answers.push(await call(w, auth, tool, argsFor(tool, w.ws, theirs.id)));
    expect(answers.map((answer) => answer.error?.code)).toEqual(answers.map(() => "not_found"));
    expect((await stored()).map((row) => row.id)).toEqual([theirs.id]);
  });
});

// A new key holds a policy with every kind; these leave it with no policy, or with one that allows nothing.
const AGENTS: [string, string, string][] = [
  ["no policy", "DELETE FROM app.agent_policies WHERE api_key_id = $1", "agent_policy_required"],
  [
    "a policy that allows nothing",
    "UPDATE app.agent_policies SET allowed_kinds = '{}' WHERE api_key_id = $1",
    "agent_kind_not_allowed",
  ],
];

describe.each(AGENTS)("an agent key with %s", (_name, strip, code) => {
  const stripped = async () => {
    const minted = await keyFor(w, ["webhooks:manage"]);
    await w.fx.admin((a) => a.query(strip, [minted.id]));
    return minted.key;
  };

  it.each(["save_webhook", "delete_webhook", "test_webhook"] as const)("may not %s", async (tool) => {
    const made = await makeEndpoint(w);
    const auth = await stripped();
    const before = await stored();

    const answer = await call(w, auth, tool, argsFor(tool, w.ws, made.id));

    expect(answer.error?.code).toBe(code);
    expect(await stored()).toEqual(before);
    expect(receiver.sent).toHaveLength(0);
  });

  it("still lists the webhooks", async () => {
    const made = await makeEndpoint(w);
    const answer = await call(w, await stripped(), "list_webhooks", argsFor("list_webhooks", w.ws, made.id));
    expect([answer.isError, answer.body.includes(made.id)]).toEqual([false, true]);
  });
});

describe("save_webhook", () => {
  it.each([
    ["a private address", "https://10.0.0.5/in"],
    ["the metadata address", "https://169.254.169.254/latest"],
    ["plain http", "http://hooks.example.test/in"],
  ])("refuses %s and stores nothing", async (_name, url) => {
    const auth = await managing();
    const answer = await call(w, auth, "save_webhook", {
      ...argsFor("save_webhook", w.ws, ""),
      url,
    });
    expect(answer.error?.code).toBe("validation_failed");
    expect(await stored()).toEqual([]);
  });

  it("refuses a change of address, which would replace the secret unseen", async () => {
    const made = await makeEndpoint(w);
    const auth = await managing();
    const before = await stored();
    const answer = await call(w, auth, "save_webhook", {
      workspace_id: w.ws,
      idempotency_key: idemKey("move"),
      webhook_id: made.id,
      version: made.version,
      url: "https://hooks.example.test/moved",
    });
    expect(answer.isError).toBe(true);
    expect(answer.error?.code).toBe("validation_failed");
    expect(await stored()).toEqual(before);
  });

  it("refuses to make a webhook that is switched off, which it could only make switched on", async () => {
    const auth = await managing();
    const answer = await call(w, auth, "save_webhook", {
      ...argsFor("save_webhook", w.ws, ""),
      enabled: false,
    });
    expect(answer.error?.code).toBe("validation_failed");
    expect(await stored()).toEqual([]);
  });
});

describe("a change of an existing webhook", () => {
  it.each([
    ["the events", "active", { event_types: ["post.deleted"] }, ["post.deleted"], "active"],
    ["enabled false", "active", { enabled: false }, ["post.created"], "disabled_by_user"],
    ["enabled true", "disabled", { enabled: true }, ["post.created"], "active"],
  ])("changes %s and answers the new version", async (_name, from, change, events, status) => {
    const made = await makeEndpoint(w, { events: ["post.created"] });
    const auth = await managing();
    const save = (version: number, sent: object) =>
      call(w, auth, "save_webhook", {
        workspace_id: w.ws,
        idempotency_key: idemKey("change"),
        webhook_id: made.id,
        version,
        ...sent,
      });
    if (from === "disabled") await save(made.version, { enabled: false });
    const [{ version }] = await stored();
    const answer = await save(version, change);
    expect([answer.isError, answer.error]).toEqual([false, undefined]);
    expect(await stored()).toMatchObject([{ event_types: events, status, version: version + 1 }]);
    expect(answer.body).toContain(`"version":${version + 1}`);
  });

  it.each(["save_webhook", "delete_webhook"] as const)(
    "%s refuses a stale version and says where the current one is read",
    async (tool) => {
      const made = await makeEndpoint(w);
      const auth = await managing();
      const before = await stored();
      const answer = await call(w, auth, tool, {
        workspace_id: w.ws,
        idempotency_key: idemKey("stale"),
        webhook_id: made.id,
        version: made.version + 1,
        ...(tool === "save_webhook" ? { enabled: false } : {}),
      });
      expect(answer.error?.code).toBe("stale_version");
      expect(answer.body).toContain("Call list_webhooks and use the current version.");
      expect(await stored()).toEqual(before);
    },
  );
});

describe("a webhook answer that is late or long", () => {
  it("says a test may have been sent and names list_webhooks when the store does not answer", async () => {
    const slow = await startMcpWorld({
      mcpDeadlineMs: 1000,
      webhooks: { fetch: receiver.fetch, lookup: publicLookup },
    });
    try {
      const made = await makeEndpoint(slow);
      const auth = (await keyFor(slow, ["webhooks:manage"])).key;
      const answer = await whileLocked(slow, "webhook_endpoints", () =>
        call(slow, auth, "test_webhook", { workspace_id: slow.ws, webhook_id: made.id }),
      );
      expect(answer === "no answer" ? answer : [answer.isError, answer.text]).toEqual([
        true,
        expect.stringContaining("list_webhooks"),
      ]);
    } finally {
      await slow.fx.close();
    }
  }, 120_000);

  it("lists 10 webhooks a page and gives a cursor to the rest", async () => {
    const made: string[] = [];
    for (let n = 0; n < 12; n++) made.push((await makeEndpoint(w)).id);
    const auth = await managing();
    const first = await call(w, auth, "list_webhooks", { workspace_id: w.ws });
    type Page = { webhooks: { webhook_id: string }[]; next_cursor?: string };
    const page = JSON.parse(first.text ?? "{}") as Page;
    expect(page.webhooks).toHaveLength(10);
    const rest = await call(w, auth, "list_webhooks", { workspace_id: w.ws, cursor: page.next_cursor });
    const last = JSON.parse(rest.text ?? "{}") as Page;
    expect([...page.webhooks, ...last.webhooks].map((hook) => hook.webhook_id).sort()).toEqual(made.sort());
    expect(last.next_cursor).toBeUndefined();
  });
});

describe("what the four tools answer and leave behind", () => {
  it.each([
    ["an answer body", { status: 400, body: ECHO }],
    ["a redirect", { status: 302, location: `https://${HOP}/steal` }],
  ])("holds no signing secret and nothing of %s", async (_name, received) => {
    const auth = await managing();
    receiver.answer(received);
    const made = await call(w, auth, "save_webhook", argsFor("save_webhook", w.ws, ""));
    expect([made.isError, made.error]).toEqual([false, undefined]);
    const [endpoint] = await stored();
    const answers = [made];
    for (const tool of ["list_webhooks", "test_webhook", "delete_webhook"] as const)
      answers.push(await call(w, auth, tool, argsFor(tool, w.ws, endpoint.id)));
    expect(answers.map((answer) => [answer.isError, answer.error])).toEqual(
      answers.map(() => [false, undefined]),
    );
    expect(receiver.sent).toHaveLength(1);
    const signed = receiver.sent[0]?.headers["shoutory-signature"] ?? "";
    const logs = await w.fx.admin(
      async (a) =>
        (
          await a.query(
            "SELECT metadata::text AS t FROM app.audit_logs UNION ALL SELECT row_to_json(l)::text FROM app.api_request_log l",
          )
        ).rows as { t: string }[],
    );
    const haystack = [
      ...answers.map((answer) => answer.body),
      ...logs.map((row) => row.t),
      ...w.fx.logged,
    ].join("\n");
    expect(leaks(haystack, [ECHO, HOP, signed])).toEqual([]);
    expect(haystack).not.toContain("whsec_");
  });
});
