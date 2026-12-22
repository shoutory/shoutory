import { createHmac, randomUUID } from "node:crypto";
import { SUBSCRIBABLE_EVENTS } from "@shoutory/core/events/catalog";
import { webhookTestEnvelopeSchema } from "@shoutory/core/events/payloads";
import { EgressError } from "@shoutory/provider-sdk/egress/errors";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { leaks } from "../../support/canary.js";
import { bearer, mintKey, type World } from "../../support/public-posts-world.js";
import { addWorkspaceMember, seedOrganization, seedWorkspace, signedUser } from "../../support/tenancy.js";
import { type Fixture, startFixture } from "../auth/harness.js";

// The security floor of the webhook endpoints, by real calls: isolation between workspaces, the closed event list,
// step-up, the address checks, the one-time secret and the test event's limit.
type User = { id: string; cookie: string };
interface Sent {
  readonly url: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly body: string;
}

const sent: Sent[] = [];
let answerWith: () => Promise<{ status: number; headers: Record<string, string>; body: Uint8Array }>;
const fakeFetch = async (request: {
  url: string;
  headers?: Record<string, string>;
  body?: string | Uint8Array;
}) => {
  sent.push({ url: request.url, headers: request.headers ?? {}, body: String(request.body ?? "") });
  return answerWith();
};
const ok = async () => ({ status: 200, headers: {}, body: new Uint8Array() });

// Names the test resolves, as the host's resolver would answer them.
const DNS: Readonly<Record<string, readonly string[]>> = {
  "hooks.example.test": ["93.184.216.34"],
  "rebinding.example.test": ["10.0.0.7"],
  "metadata.example.test": ["169.254.169.254"],
  "nat64.example.test": ["64:ff9b::a00:1"],
  "sixtofour.example.test": ["2002:a00:1::"],
  "mapped.example.test": ["::ffff:7f00:1"],
  "mixed.example.test": ["93.184.216.34", "192.168.1.5"],
};
let onLookup: (() => Promise<void>) | undefined;
const lookup = async (host: string) => {
  await onLookup?.();
  const found = DNS[host];
  if (found === undefined) throw Object.assign(new Error("not found"), { code: "ENOTFOUND" });
  return found.map((address) => ({ address, family: address.includes(":") ? (6 as const) : (4 as const) }));
};

let fx: Fixture;
let world: World;
let org: string;
let ws: string;
let other: string;
let owner: User;
let foreign: User;

const BASE = (workspace = ws) => `/api/v1/workspaces/${workspace}/webhook-endpoints`;
const call = (
  path: string,
  who: User | undefined,
  method: string,
  body?: unknown,
  headers: Record<string, string> = {},
) => fx.request(path, { method, headers: { ...(who ? { cookie: who.cookie } : {}), ...headers }, body });
const json = async <T = Record<string, unknown>>(answer: Response): Promise<T> => (await answer.json()) as T;
const codeOf = async (answer: Response): Promise<string> =>
  (await json<{ error: { code: string } }>(answer)).error.code;

interface Made {
  id: string;
  secret: string;
  version: number;
}
async function create(
  who: User = owner,
  url = "https://hooks.example.test/in",
  events = ["operation.published"],
) {
  const answer = await call(BASE(), who, "POST", { url, event_types: events });
  expect(answer.status).toBe(201);
  return (await json<{ data: Made }>(answer)).data;
}
const stale = () =>
  fx.admin((a) => a.query("UPDATE app.session_step_ups SET at = at - interval '11 minutes'"));
const fresh = () => fx.admin((a) => a.query("UPDATE app.session_step_ups SET at = now()"));
const rows = async (sql: string, params: unknown[] = []) =>
  fx.admin(async (a) => (await a.query(sql, params)).rows as Record<string, unknown>[]);
const audited = async () =>
  (await rows("SELECT count(*)::int AS n FROM app.audit_logs WHERE action LIKE 'webhook_endpoint.%'"))[0]
    ?.n as number;
const stored = async (id: string) =>
  (await rows("SELECT url, version, generation FROM app.webhook_endpoints WHERE id = $1", [id]))[0];

beforeAll(async () => {
  fx = await startFixture({ webhooks: { fetch: fakeFetch, lookup } } as never);
  [owner, foreign] = (await Promise.all(
    ["wh-owner", "wh-foreign"].map((label) => signedUser(fx, label)),
  )) as [User, User];
  org = await seedOrganization(fx, owner.id);
  ws = await seedWorkspace(fx, org);
  other = await seedWorkspace(fx, await seedOrganization(fx, foreign.id));
  await addWorkspaceMember(fx, ws, owner.id, "owner");
  await addWorkspaceMember(fx, other, foreign.id, "owner");
  world = { fx, org, ws, other, owner, foreign } as unknown as World;
}, 90_000);
afterAll(() => fx.close());

describe("endpoints of another workspace", () => {
  it.each([
    ["GET", "", undefined, {}],
    ["PATCH", "", { url: "https://hooks.example.test/other" }, { "if-match": '"1"' }],
    ["DELETE", "", undefined, { "if-match": '"1"' }],
    ["POST", "/rotate-secret", {}, {}],
    ["POST", "/test", {}, {}],
  ])(
    "%s %s names an id of another workspace: the 404 of a missing id, and nothing changes",
    async (method, tail, body, headers) => {
      const foreignId = await madeIn(other);
      const before = await stored(foreignId);
      const cross = await call(`${BASE()}/${foreignId}${tail}`, owner, method, body, headers);
      const missing = await call(`${BASE()}/${randomUUID()}${tail}`, owner, method, body, headers);
      expect([cross.status, await codeOf(cross)]).toEqual([missing.status, await codeOf(missing)]);
      expect(cross.status).toBe(404);
      expect(await stored(foreignId)).toEqual(before);
    },
  );
});

// An endpoint planted in the other workspace, so the cross-workspace rows do not depend on a route that is under test.
async function madeIn(workspace: string): Promise<string> {
  const answer = await call(BASE(workspace), foreign, "POST", {
    url: "https://hooks.example.test/theirs",
    event_types: ["operation.published"],
  });
  return (await json<{ data: Made }>(answer)).data.id;
}

describe("the closed event list", () => {
  it.each([
    ["a wildcard", ["*"]],
    ["an empty list", []],
    ["a name outside the catalogue", ["operation.published", "made.up"]],
    ["an event that is computed and never sent", ["queue.day_empty"]],
  ])("refuses %s and stores nothing", async (_name, events) => {
    const before = (await rows("SELECT count(*)::int AS n FROM app.webhook_endpoints"))[0]?.n;
    const answer = await call(BASE(), owner, "POST", {
      url: "https://hooks.example.test/in",
      event_types: events,
    });
    expect([400, 422]).toContain(answer.status);
    expect((await rows("SELECT count(*)::int AS n FROM app.webhook_endpoints"))[0]?.n).toBe(before);
  });

  it("refuses a wildcard on change as well", async () => {
    const made = await create();
    const answer = await call(
      `${BASE()}/${made.id}`,
      owner,
      "PATCH",
      { event_types: ["*"] },
      { "if-match": `"${made.version}"` },
    );
    expect([400, 422]).toContain(answer.status);
    expect((await stored(made.id))?.version).toBe(made.version);
  });
});

describe("the list of events a webhook can choose", () => {
  it.each([undefined, 5])("can be read to its end, page by page (limit %s)", async (limit) => {
    const names: string[] = [];
    let cursor: string | null = null;
    do {
      const query = new URLSearchParams({
        ...(limit === undefined ? {} : { limit: String(limit) }),
        ...(cursor === null ? {} : { cursor }),
      });
      const answer = await call(`/api/v1/workspaces/${ws}/webhook-event-types?${query}`, owner, "GET");
      expect(answer.status).toBe(200);
      const page = await json<{ data: { name: string }[]; meta: { next_cursor: string | null } }>(answer);
      names.push(...page.data.map((entry) => entry.name));
      cursor = page.meta.next_cursor;
    } while (cursor !== null && names.length <= SUBSCRIBABLE_EVENTS.length);
    expect(names).toEqual(SUBSCRIBABLE_EVENTS);
  });
});

describe("the address is checked when it is saved", () => {
  it.each([
    ["plain http", "http://hooks.example.test/in"],
    ["userinfo", "https://user:pass@hooks.example.test/in"],
    ["port 8443", "https://hooks.example.test:8443/in"],
    ["localhost", "https://localhost/in"],
    ["a loopback address", "https://127.0.0.1/in"],
    ["a private address", "https://10.0.0.5/in"],
    ["a link-local address", "https://169.254.1.1/in"],
    ["the metadata address", "https://169.254.169.254/latest"],
    ["an IPv4-mapped loopback", "https://[::ffff:7f00:1]/in"],
    ["a name that resolves to a private address", "https://rebinding.example.test/in"],
    ["a name that resolves to the metadata address", "https://metadata.example.test/in"],
    ["a name that resolves to a NAT64 private address", "https://nat64.example.test/in"],
    ["a name that resolves to a 6to4 private address", "https://sixtofour.example.test/in"],
    ["a name that resolves to a mapped loopback", "https://mapped.example.test/in"],
    ["a name with one public and one private answer", "https://mixed.example.test/in"],
  ])("refuses %s as an address that is not allowed and stores nothing", async (_name, url) => {
    const before = (await rows("SELECT count(*)::int AS n FROM app.webhook_endpoints"))[0]?.n;
    const answer = await call(BASE(), owner, "POST", { url, event_types: ["operation.published"] });
    expect(answer.status).toBe(400);
    expect((await json<{ error: { details: { reason: string } } }>(answer)).error.details.reason).toBe(
      "address_not_allowed",
    );
    expect((await rows("SELECT count(*)::int AS n FROM app.webhook_endpoints"))[0]?.n).toBe(before);
  });

  it("saves a name that does not resolve yet, with a visible note", async () => {
    const answer = await call(BASE(), owner, "POST", {
      url: "https://not-yet.example.test/in",
      event_types: ["operation.published"],
    });
    expect(answer.status).toBe(201);
    expect((await json<{ data: { notes: string[] } }>(answer)).data.notes).toContain(
      "could_not_be_resolved_yet",
    );
  });
});

describe("saving an address while its name is resolved", () => {
  it.each(["creating", "changing the address"])(
    "holds no transaction open while the name is resolved, when %s",
    async (what) => {
      const made = await create();
      const open: unknown[] = [];
      onLookup = async () => {
        const found = await rows(
          "SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname = current_database() AND state LIKE 'idle in transaction%'",
        );
        open.push(found[0]?.n);
      };
      try {
        if (what === "creating") await create();
        else
          await call(
            `${BASE()}/${made.id}`,
            owner,
            "PATCH",
            { url: "https://hooks.example.test/new" },
            { "if-match": `"${made.version}"` },
          );
      } finally {
        onLookup = undefined;
      }
      expect(open).toEqual([0]);
      // The workspace holds a bounded number of endpoints, so the ones made here do not stay.
      await fx.admin((a) => a.query("DELETE FROM app.webhook_endpoints WHERE workspace_id = $1", [ws]));
    },
  );

  it("answers a failed save with no audit row", async () => {
    const before = await audited();
    await call(BASE(), owner, "POST", { url: "https://10.0.0.5/in", event_types: ["operation.published"] });
    expect(await audited()).toBe(before);
  });
});

describe("rotation and a change of address need a recent step-up from a session", () => {
  it.each([
    ["rotate", (id: string) => [`${BASE()}/${id}/rotate-secret`, "POST", {}, {}] as const],
    [
      "change the URL",
      (id: string, version: number) =>
        [
          `${BASE()}/${id}`,
          "PATCH",
          { url: "https://hooks.example.test/moved" },
          { "if-match": `"${version}"` },
        ] as const,
    ],
  ])("to %s: a stale step-up answers 403 step_up_required and nothing changes", async (_name, make) => {
    const made = await create();
    const [path, method, body, headers] = make(made.id, made.version);
    const before = [await stored(made.id), await audited()];
    await stale();
    const answer = await call(path, owner, method, body, headers);
    await fresh();
    expect([answer.status, await codeOf(answer)]).toEqual([403, "step_up_required"]);
    expect([await stored(made.id), await audited()]).toEqual(before);
  });
});

describe("a key and a change of address", () => {
  it("lets a key with the scope rotate with no step-up, and the audit row names the key", async () => {
    const made = await create();
    const key = await mintKey(world, ["webhooks:manage"], { creator: owner as never });
    await stale();
    try {
      const rotated = await call(
        `${BASE()}/${made.id}/rotate-secret`,
        undefined,
        "POST",
        {},
        bearer(key.key),
      );
      expect(rotated.status).toBe(200);
    } finally {
      await fresh();
    }
    const row = (
      await rows(
        "SELECT actor_kind, actor_ref FROM app.audit_logs WHERE action = 'webhook_endpoint.secret_rotated' ORDER BY at DESC LIMIT 1",
      )
    )[0];
    expect(row?.actor_kind).toBe("api_key");
    expect(row?.actor_ref).toBe(key.id);
  });

  it("a URL change issues a new secret with no overlap", async () => {
    const made = await create();
    const moved = await call(
      `${BASE()}/${made.id}`,
      owner,
      "PATCH",
      { url: "https://hooks.example.test/moved" },
      { "if-match": `"${made.version}"` },
    );
    const data = (await json<{ data: Made }>(moved)).data;
    expect([moved.status, data.secret === made.secret, data.secret.length > 0]).toEqual([200, false, true]);
    const row = (
      await rows(
        "SELECT overlap_until, previous_secret_ciphertext FROM app.webhook_endpoints WHERE id = $1",
        [made.id],
      )
    )[0];
    expect([row?.overlap_until, row?.previous_secret_ciphertext]).toEqual([null, null]);
  });
});

describe("the overlap a rotation leaves", () => {
  const shownOverlap = async (id: string) =>
    (await json<{ data: { overlap_until: string | null } }>(await call(`${BASE()}/${id}`, owner, "GET"))).data
      .overlap_until;
  const rotate = (id: string) =>
    call(`${BASE()}/${id}/rotate-secret`, owner, "POST", {}, { "idempotency-key": randomUUID() });

  it("lasts 24 hours", async () => {
    const made = await create();
    const before = Date.now();
    expect((await rotate(made.id)).status).toBe(200);
    const hours = (Date.parse((await shownOverlap(made.id)) as string) - before) / 3_600_000;
    expect(hours).toBeGreaterThan(23.9);
    expect(hours).toBeLessThan(24.1);
  });

  it("is no longer answered once it has ended", async () => {
    const made = await create();
    await rotate(made.id);
    await fx.admin((a) =>
      a.query("UPDATE app.webhook_endpoints SET overlap_until = now() - interval '1 minute' WHERE id = $1", [
        made.id,
      ]),
    );
    expect(await shownOverlap(made.id)).toBeNull();
  });
});

describe("the secret is shown once", () => {
  it("is in the answer of create only: no later answer, log, audit row, idempotency row or replay holds it in any form", async () => {
    const url = "https://hooks.example.test/in?token=webhook-url-canary-1";
    const key = `webhook-create-${randomUUID()}`;
    const first = await call(
      BASE(),
      owner,
      "POST",
      { url, event_types: ["operation.published"] },
      { "idempotency-key": key },
    );
    const made = (await json<{ data: Made }>(first)).data;
    expect(first.status).toBe(201);
    expect(made.secret.length).toBeGreaterThanOrEqual(32);
    const replay = await call(
      BASE(),
      owner,
      "POST",
      { url, event_types: ["operation.published"] },
      { "idempotency-key": key },
    );
    const replayed = await replay.text();
    expect([replay.status, replayed.includes("idempotency_key_consumed")]).toEqual([409, true]);
    const later = [
      await (await call(BASE(), owner, "GET")).text(),
      await (await call(`${BASE()}/${made.id}`, owner, "GET")).text(),
      replayed,
    ];
    const stores = [
      ...(await rows("SELECT metadata::text AS t FROM app.audit_logs")).map((row) => row.t as string),
      ...(await rows("SELECT row_to_json(i)::text AS t FROM app.idempotency_keys i")).map(
        (row) => row.t as string,
      ),
    ];
    const haystack = [...later, ...stores, fx.logged.join("\n")].join("\n");
    expect(leaks(haystack, [made.secret, "webhook-url-canary-1"])).toEqual([]);
  });
});

describe("a repeat of a request that answered a secret", () => {
  it.each([
    ["rotate", "POST", "/rotate-secret", {}],
    ["a change of address", "PATCH", "", { url: "https://hooks.example.test/elsewhere" }],
  ])(
    "a repeat of %s under one key answers that the secret was shown, with no secret in it, and runs once",
    async (_name, method, tail, body) => {
      const made = await create();
      const headers = { "idempotency-key": randomUUID(), "if-match": `"${made.version}"` };
      const send = () => call(`${BASE()}/${made.id}${tail}`, owner, method, body, headers);
      const secret = (await json<{ data: Made }>(await send())).data.secret;
      const after = await stored(made.id);
      const replay = await send();
      const text = await replay.text();
      expect([
        replay.status,
        text.includes("idempotency_key_consumed"),
        leaks(text, [secret, made.secret]),
      ]).toEqual([409, true, []]);
      expect(await stored(made.id)).toEqual(after);
    },
  );
});

describe("the test event", () => {
  it("spends its limit per endpoint before any call: the 11th in 300 s is a 429 with Retry-After and no request", async () => {
    const made = await create();
    sent.length = 0;
    answerWith = async () => {
      throw new EgressError({ class: "timeout", host: "hooks.example.test", effect: "possible" });
    };
    const answers: Response[] = [];
    for (let i = 0; i < 11; i += 1) answers.push(await call(`${BASE()}/${made.id}/test`, owner, "POST", {}));
    const outcomes = await Promise.all(
      answers
        .slice(0, 10)
        .map(async (answer) => [
          answer.status,
          (await json<{ data: { outcome: { class: string } } }>(answer)).data.outcome.class,
        ]),
    );
    expect(outcomes).toEqual(Array(10).fill([200, "timeout"]));
    expect(answers[10]?.status).toBe(429);
    expect(Number(answers[10]?.headers.get("retry-after"))).toBeGreaterThan(0);
    expect(sent).toHaveLength(10);
    const other = await create();
    expect((await call(`${BASE()}/${other.id}/test`, owner, "POST", {})).status).not.toBe(429);
  });

  it("keeps what the receiver answered out of the logs and the audit log, and shows at most 2 KiB of it", async () => {
    const made = await create();
    const canary = "receiver-answer-canary-1";
    answerWith = async () => ({
      status: 400,
      headers: {},
      body: new TextEncoder().encode(`${canary} ${"z".repeat(10_000)}`),
    });
    const answer = await call(`${BASE()}/${made.id}/test`, owner, "POST", {});
    const shown = JSON.stringify(await json(answer));
    expect(shown.length).toBeLessThan(4096);
    const stores = (await rows("SELECT metadata::text AS t FROM app.audit_logs")).map((row) => String(row.t));
    expect(leaks([...stores, fx.logged.join("\n")].join("\n"), [canary])).toEqual([]);
  });
});

describe("what the test event sends", () => {
  it("signs with both secrets during an overlap and with the current one only after overlap_until", async () => {
    const made = await create();
    answerWith = ok;
    const rotated = (
      await json<{ data: Made }>(await call(`${BASE()}/${made.id}/rotate-secret`, owner, "POST", {}))
    ).data;
    const verifies = (header: string, secret: string) => {
      const t = /t=(\d+)/.exec(header)?.[1];
      const body = sent.at(-1)?.body ?? "";
      return header.includes(`v1=${createHmac("sha256", secret).update(`${t}.${body}`).digest("hex")}`);
    };
    sent.length = 0;
    await call(`${BASE()}/${made.id}/test`, owner, "POST", {});
    const during = sent.at(-1)?.headers["shoutory-signature"] ?? "";
    expect([verifies(during, made.secret), verifies(during, rotated.secret)]).toEqual([true, true]);
    const sample = JSON.parse(sent.at(-1)?.body ?? "");
    expect(webhookTestEnvelopeSchema.parse(sample).data).toEqual({ endpoint_id: made.id });
    await fx.admin((a) =>
      a.query("UPDATE app.webhook_endpoints SET overlap_until = now() - interval '1 minute' WHERE id = $1", [
        made.id,
      ]),
    );
    await call(`${BASE()}/${made.id}/test`, owner, "POST", {});
    const after = sent.at(-1)?.headers["shoutory-signature"] ?? "";
    expect([verifies(after, made.secret), verifies(after, rotated.secret)]).toEqual([false, true]);
  });
});

describe("a change that names what is already saved", () => {
  const patch = (made: Made, body: unknown) =>
    call(`${BASE()}/${made.id}`, owner, "PATCH", body, { "if-match": `"${made.version}"` });

  it("keeps the address and the secret when the url is the form answers show", async () => {
    const made = await create(owner, "https://hooks.example.test/in?token=webhook-shown-1");
    const before = await stored(made.id);
    const answer = await patch(made, { url: "https://hooks.example.test/in" });
    expect(answer.status).toBe(200);
    expect((await json<{ data: Partial<Made> }>(answer)).data.secret).toBeUndefined();
    expect([(await stored(made.id))?.url, (await stored(made.id))?.generation]).toEqual([
      before?.url,
      before?.generation,
    ]);
  });

  it("enables an endpoint that was disabled", async () => {
    const made = await create();
    const off = (await json<{ data: Made }>(await patch(made, { enabled: false }))).data;
    const on = await patch({ ...made, version: off.version }, { enabled: true });
    expect([on.status, (await json<{ data: { status: string } }>(on)).data.status]).toEqual([200, "active"]);
  });

  it("adds no event to a stored list when the catalogue gains one", async () => {
    const made = await create(owner, "https://hooks.example.test/in", [...SUBSCRIBABLE_EVENTS]);
    await rows(
      "INSERT INTO app.webhook_event_types (code, version, description) VALUES ('later.added', 1, 'x')",
    );
    try {
      const shown = await call(`${BASE()}/${made.id}`, owner, "GET");
      expect((await json<{ data: { event_types: string[] } }>(shown)).data.event_types).toEqual(
        SUBSCRIBABLE_EVENTS,
      );
      expect(
        await rows("SELECT id FROM app.webhook_endpoints WHERE 'later.added' = ANY (event_types)"),
      ).toEqual([]);
    } finally {
      await rows("DELETE FROM app.webhook_event_types WHERE code = 'later.added'");
    }
  });
});

describe("a change and a delete name the version they were made against", () => {
  it.each([
    ["PATCH without If-Match", "PATCH", {}, 428],
    ["PATCH with a stale one", "PATCH", { "if-match": '"9"' }, 412],
    ["DELETE without If-Match", "DELETE", {}, 428],
    ["DELETE with a stale one", "DELETE", { "if-match": '"9"' }, 412],
  ] as const)("%s answers %s and changes nothing", async (_name, method, headers, status) => {
    const made = await create();
    const before = [await stored(made.id), await audited()];
    const answer = await call(
      `${BASE()}/${made.id}`,
      owner,
      method,
      method === "PATCH" ? { event_types: ["post.created"] } : undefined,
      headers,
    );
    expect(answer.status).toBe(status);
    expect([await stored(made.id), await audited()]).toEqual(before);
  });
});

// The requests have read the endpoint and wait on its row, which another connection holds and then changes.
async function raced(id: string, requests: (() => Promise<Response> | Response)[], change?: string) {
  return fx.admin(async (holder) => {
    await holder.query("BEGIN");
    await holder.query("SELECT 1 FROM app.webhook_endpoints WHERE id = $1 FOR UPDATE", [id]);
    const answers = requests.map(async (send) => send());
    await vi.waitFor(async () => {
      const found = await rows(
        "SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'",
      );
      expect(found[0]?.n).toBe(requests.length);
    });
    if (change !== undefined) await holder.query(change, [id]);
    await holder.query("COMMIT");
    return Promise.all(
      (await Promise.all(answers)).map(async (answer) => [
        answer.status,
        (await json<{ error?: { code: string } }>(answer)).error?.code,
      ]),
    );
  });
}

describe("a write that loses a race", () => {
  // The workspace holds a bounded number of endpoints, and the cases above leave many.
  beforeAll(() => rows("DELETE FROM app.webhook_endpoints WHERE workspace_id = $1", [ws]));

  it.each([
    ["a change", "PATCH", { event_types: ["post.created"] }],
    ["a delete", "DELETE", undefined],
  ])("%s answers what a stale version answers and writes nothing", async (_name, method, body) => {
    const made = await create();
    const before = await audited();
    const headers = { "if-match": `"${made.version}"` };
    const answers = await raced(
      made.id,
      [() => call(`${BASE()}/${made.id}`, owner, method, body, headers)],
      "UPDATE app.webhook_endpoints SET version = version + 1 WHERE id = $1",
    );
    expect(answers).toEqual([[412, "precondition_failed"]]);
    expect([(await stored(made.id))?.version, await audited()]).toEqual([made.version + 1, before]);
  });

  it("of two rotations, one gets the new secret and the other a conflict", async () => {
    const made = await create();
    const rotate = () => call(`${BASE()}/${made.id}/rotate-secret`, owner, "POST", {});
    const answers = await raced(made.id, [rotate, rotate]);
    expect(answers.sort(([a], [b]) => Number(a) - Number(b))).toEqual([
      [200, undefined],
      [409, "conflict"],
    ]);
    expect((await stored(made.id))?.generation).toBe(2);
  });
});

describe("the number of endpoints a workspace holds", () => {
  it("refuses the 21st with a closed reason and writes nothing", async () => {
    await fx.admin((a) => a.query("DELETE FROM app.webhook_endpoints WHERE workspace_id = $1", [ws]));
    for (let i = 0; i < 20; i += 1) await create();
    const before = await audited();
    const refused = await call(BASE(), owner, "POST", {
      url: "https://hooks.example.test/one-more",
      event_types: ["post.created"],
    });
    const body = await json<{ error: { code: string; details?: { reason?: string } } }>(refused);
    expect([refused.status, body.error.code, body.error.details?.reason]).toEqual([
      409,
      "limit_reached",
      "endpoint_cap",
    ]);
    expect(await audited()).toBe(before);
    // The workspace has room again for the cases that follow.
    await fx.admin((a) => a.query("DELETE FROM app.webhook_endpoints WHERE workspace_id = $1", [ws]));
  });
});

describe("the audit rows of an endpoint's changes", () => {
  it("writes one row for each, by the person who made it, with no address query and no secret", async () => {
    const trail = async (id: string) =>
      rows(
        "SELECT action, actor_kind, metadata::text AS t FROM app.audit_logs WHERE resource_id = $1 ORDER BY at, id",
        [id],
      );
    const made = await create(owner, "https://hooks.example.test/in?key=webhook-query-canary-1");
    const change = async (body: unknown, version: number) => {
      const answer = await call(`${BASE()}/${made.id}`, owner, "PATCH", body, {
        "if-match": `"${version}"`,
      });
      expect(answer.status).toBe(200);
      return (await json<{ data: Made }>(answer)).data.version;
    };
    const changed = await change({ event_types: ["post.created"] }, made.version);
    const disabled = await change({ enabled: false }, changed);
    await change({ enabled: true }, disabled);
    const rotated = await call(`${BASE()}/${made.id}/rotate-secret`, owner, "POST", {});
    const secret = (await json<{ data: Made }>(rotated)).data.secret;
    const found = await trail(made.id);
    expect(found.map((row) => [row.action, row.actor_kind])).toEqual(
      ["created", "changed", "disabled", "reenabled", "secret_rotated"].map((code) => [
        `webhook_endpoint.${code}`,
        "user",
      ]),
    );
    const written = found.map((row) => String(row.t)).join("\n");
    expect(leaks(written, ["webhook-query-canary-1", made.secret, secret])).toEqual([]);
  });
});

describe("the audit row of a test event", () => {
  it("is written and the outcome answered when the endpoint is deleted while the event is being sent", async () => {
    const made = await create();
    answerWith = async () => {
      const gone = await call(`${BASE()}/${made.id}`, owner, "DELETE", undefined, {
        "if-match": `"${made.version}"`,
      });
      expect(gone.status).toBe(200);
      return ok();
    };
    const answer = await call(`${BASE()}/${made.id}/test`, owner, "POST", {});
    expect(answer.status).toBe(200);
    expect((await json<{ data: { outcome: { class: string } } }>(answer)).data.outcome.class).toBe(
      "delivered",
    );
    const found = await rows(
      "SELECT count(*)::int AS n FROM app.audit_logs WHERE action = 'webhook_endpoint.tested' AND resource_id = $1",
      [made.id],
    );
    expect(found[0]?.n).toBe(1);
  });

  it("holds the outcome class and the status code and nothing else", async () => {
    const made = await create();
    answerWith = async () => ({ status: 410, headers: {}, body: new TextEncoder().encode("gone") });
    await call(`${BASE()}/${made.id}/test`, owner, "POST", {});
    const found = await rows(
      "SELECT actor_kind, metadata FROM app.audit_logs WHERE action = 'webhook_endpoint.tested' AND resource_id = $1",
      [made.id],
    );
    expect(found).toEqual([{ actor_kind: "user", metadata: { outcome_class: "client_error", status: 410 } }]);
  });
});
