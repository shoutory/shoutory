import { createHash } from "node:crypto";
import { permissionsOfScopes } from "@shoutory/core/authz/scopes";
import { SealedSecret } from "@shoutory/core/crypto";
import { withUser } from "@shoutory/db/context/scope";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { generateApiKey, keyDigest } from "../../../src/auth/api-key.js";
import { requestLogSettled } from "../../../src/routes/define-route.js";
import { leaks as canaryLeaks } from "../../support/canary.js";
import {
  behaviour,
  IDEM,
  LEAK,
  registerIdempotentRoutes,
  TABLE_SQL,
} from "../../support/idempotent-fixture-routes.js";
import { addWorkspaceMember, seedOrganization, seedWorkspace, signedUser } from "../../support/tenancy.js";
import { type Fixture, PEPPER, startFixture } from "../auth/harness.js";

const pepper = new SealedSecret(PEPPER);
type User = { id: string; cookie: string };
let fx: Fixture;
let org: string;
let ws: string;
let other: string;
let owner: User;
let foreign: User;
let viewer: User;

beforeAll(async () => {
  fx = await startFixture({ routes: registerIdempotentRoutes });
  await fx.admin((a) => a.query(TABLE_SQL));
  [owner, foreign, viewer] = (await Promise.all(
    ["idem-owner", "idem-foreign", "idem-viewer"].map((n) => signedUser(fx, n)),
  )) as [User, User, User];
  org = await seedOrganization(fx, owner.id);
  ws = await seedWorkspace(fx, org);
  other = await seedWorkspace(fx, await seedOrganization(fx, foreign.id));
  await addWorkspaceMember(fx, ws, owner.id, "owner");
  await addWorkspaceMember(fx, ws, viewer.id, "viewer");
  await addWorkspaceMember(fx, other, foreign.id, "owner");
}, 90_000);
afterAll(() => fx.close());

let host = 0;
const peer = (): string => `192.0.2.${++host}`;
const url = (workspace: string, rest: string): string => IDEM.replace("{workspace_id}", workspace) + rest;
const post = (path: string, headers: Record<string, string>, key: string | undefined, title = "first") =>
  fx.request(path, {
    method: "POST",
    peer: peer(),
    headers: { ...headers, ...(key ? { "idempotency-key": key } : {}) },
    body: { title },
  });
const asUser = (who: User) => ({ cookie: who.cookie });
const effects = (title: string) =>
  fx.admin(
    async (a) =>
      (await a.query("SELECT count(*)::int AS n FROM public.idem_effects WHERE title = $1", [title])).rows[0]
        .n as number,
  );
const keyRows = (key: string) =>
  fx.admin(
    async (a) =>
      (
        await a.query(
          "SELECT workspace_id, principal_kind, principal_id, state, response_body FROM app.idempotency_keys WHERE key = $1 ORDER BY principal_kind, workspace_id",
          [key],
        )
      ).rows,
  );
const reasonOf = async (answer: Response) =>
  ((await answer.clone().json()) as { error?: { details?: { reason?: string } } }).error?.details?.reason;

async function mintKey(): Promise<{ id: string; key: string }> {
  const made = generateApiKey();
  const found = await withUser(fx.db.pool("app"), owner.id, (tx) =>
    tx.query(
      `SELECT app.create_api_key(organization_id => $1, name => 'idempotency test', scopes => $2, permissions => $3,
         workspace_ids => $4, expires_at => NULL, never_expires_reason => NULL, public_id => $5, secret_hmac => $6,
         request_id => 'req-idem-test', ip_hmac => decode(repeat('01', 32), 'hex')) AS id`,
      [
        org,
        ["posts:create"],
        permissionsOfScopes(["posts:create"]),
        [ws],
        made.publicId,
        keyDigest(pepper, made.secret),
      ],
    ),
  );
  return { id: found.rows[0]?.id as string, key: made.key };
}
const bearer = (key: string) => ({ authorization: `Bearer ${key}` });

describe("a stored answer is replayed", () => {
  it("sends the same JSON body with Idempotent-Replayed, runs the effect once, and marks only the replay", async () => {
    const title = "replay-1";
    const first = await post(url(ws, "/items"), asUser(owner), "idem-replay-1", title);
    const second = await post(url(ws, "/items"), asUser(owner), "idem-replay-1", title);
    expect([first.status, second.status]).toEqual([201, 201]);
    expect(first.headers.get("idempotent-replayed")).toBeNull();
    expect(second.headers.get("idempotent-replayed")).toBe("true");
    expect(await second.json()).toEqual(await first.json());
    expect(await effects(title)).toBe(1);
  });

  it("hashes and replays a body that holds a fraction, and tells it from another number", async () => {
    const title = "replay-fraction-1";
    const send = (weight: number) =>
      fx.request(url(ws, "/items"), {
        method: "POST",
        peer: peer(),
        headers: { ...asUser(owner), "idempotency-key": "idem-fraction-1" },
        body: { title, weight },
      });
    const first = await send(1.5);
    const second = await send(1.5);
    expect([first.status, second.status]).toEqual([201, 201]);
    expect(second.headers.get("idempotent-replayed")).toBe("true");
    expect(await effects(title)).toBe(1);
    expect((await send(2.5)).status).toBe(422);
  });
});

describe("only a commit is stored", () => {
  it("rolls back a refused handler's effect and frees the key, so a retry with the same key runs fresh", async () => {
    const title = "rollback-1";
    behaviour.refuse = true;
    const refused = await post(url(ws, "/items"), asUser(owner), "idem-rollback-1", title);
    behaviour.refuse = false;
    expect(refused.status).toBe(409);
    expect(await effects(title)).toBe(0);
    expect(await keyRows("idem-rollback-1")).toEqual([]);

    const retry = await post(url(ws, "/items"), asUser(owner), "idem-rollback-1", title);
    expect([retry.status, retry.headers.get("idempotent-replayed")]).toEqual([201, null]);
    expect(await effects(title)).toBe(1);

    const replay = await post(url(ws, "/items"), asUser(owner), "idem-rollback-1", title);
    expect([replay.status, replay.headers.get("idempotent-replayed")]).toEqual([201, "true"]);
    expect(await effects(title)).toBe(1);
  });
});

describe("a holder that lost its lease", () => {
  it("answers 409 with Retry-After, rolls its effect back, and leaves the one resource of the holder that took over", async () => {
    const title = "fence-1";
    let release: () => void = () => undefined;
    behaviour.hold = new Promise<void>((resolve) => {
      release = resolve;
    });
    const reached = new Promise<void>((resolve) => {
      behaviour.held = resolve;
    });
    const slow = post(url(ws, "/items"), asUser(owner), "idem-fence-1", title);
    await reached;
    await fx.admin((a) =>
      a.query(
        "UPDATE app.idempotency_keys SET in_flight_until = clock_timestamp() - interval '1 second' WHERE key = 'idem-fence-1'",
      ),
    );
    const taker = await post(url(ws, "/items"), asUser(owner), "idem-fence-1", title);
    release();
    const stale = await slow;
    behaviour.held = undefined;

    expect(taker.status).toBe(201);
    expect([stale.status, stale.headers.get("retry-after")]).toEqual([409, expect.stringMatching(/^\d+$/)]);
    expect(await effects(title)).toBe(1);
    const replay = await post(url(ws, "/items"), asUser(owner), "idem-fence-1", title);
    expect([replay.status, replay.headers.get("idempotent-replayed")]).toEqual([201, "true"]);
    expect(await replay.json()).toEqual(await taker.json());
  });
});

describe("keys are kept apart by tenant and by principal", () => {
  it("runs the same key once for each workspace, each user, and each API key, under the principal of the context", async () => {
    const key = "idem-isolation-1";
    const first = await mintKey();
    const second = await mintKey();
    const answers = await Promise.all([
      post(url(ws, "/items"), asUser(owner), key, "isolation-1"),
      post(url(other, "/items"), asUser(foreign), key, "isolation-1"),
      post(url(ws, "/keyed-items"), bearer(first.key), key, "isolation-1"),
      post(url(ws, "/keyed-items"), bearer(second.key), key, "isolation-1"),
    ]);
    expect(answers.map((a) => [a.status, a.headers.get("idempotent-replayed")])).toEqual(
      Array(4).fill([201, null]),
    );
    expect(await effects("isolation-1")).toBe(4);
    const rows = await keyRows(key);
    expect(rows.map((r) => [r.principal_kind, r.principal_id, r.workspace_id]).sort()).toEqual(
      [
        ["user", owner.id, ws],
        ["user", foreign.id, other],
        ["service", first.id, ws],
        ["service", second.id, ws],
      ].sort(),
    );
  });
});

describe("an answer with no body", () => {
  it("is stored and replayed as an empty answer with its status", async () => {
    const title = "empty-1";
    const first = await post(url(ws, "/empty"), asUser(owner), "idem-empty-1", title);
    const second = await post(url(ws, "/empty"), asUser(owner), "idem-empty-1", title);
    expect([first.status, second.status, second.headers.get("idempotent-replayed")]).toEqual([
      204,
      204,
      "true",
    ]);
    expect(await second.text()).toBe("");
    expect(await effects(title)).toBe(1);
  });
});

// A route that reaches the database in several calls commits each one. Once one has committed, a retry would run it
// twice, so the key stays until its lease ends; before that, nothing is kept and the retry runs fresh.
describe("a route in several calls", () => {
  const split = (key: string, title: string) => post(url(ws, "/split"), asUser(owner), key, title);
  const stateOf = async (key: string) => (await keyRows(key)).map((row) => row.state);

  it.each([
    ["its first call refuses", "first", 409],
    ["its marked call fails with nothing committed before it", "deadlock", 500],
  ] as const)("frees the key when %s, and a retry runs fresh", async (_name, mode, status) => {
    const key = `idem-split-${mode}`;
    const title = `split-${mode}`;
    behaviour.split = mode;
    const failed = await split(key, title);
    behaviour.split = "none";
    expect(failed.status).toBe(status);
    expect(await stateOf(key)).toEqual([]);
    const retry = await split(key, title);
    expect([retry.status, retry.headers.get("idempotent-replayed")]).toEqual([201, null]);
  });

  it("keeps the key when a call refuses after an earlier one committed, so the committed call never runs twice", async () => {
    const key = "idem-split-second";
    const title = "split-second";
    behaviour.split = "second";
    const failed = await split(key, title);
    behaviour.split = "none";
    expect(failed.status).toBe(409);
    expect(await effects(title)).toBe(1);
    expect(await stateOf(key)).toEqual(["in_flight"]);
    const retry = await split(key, title);
    expect([retry.status, await reasonOf(retry)]).toEqual([409, "idempotency_key_in_flight"]);
    expect(await effects(title)).toBe(1);
  });
});

describe("a repeat is told from another request", () => {
  it("answers 422 idempotency_key_reused to the same key with another body, and runs nothing", async () => {
    await post(url(ws, "/items"), asUser(owner), "idem-reuse-1", "reuse-1");
    const other = await post(url(ws, "/items"), asUser(owner), "idem-reuse-1", "reuse-1-changed");
    expect([other.status, await reasonOf(other)]).toEqual([422, "idempotency_key_reused"]);
    expect([await effects("reuse-1"), await effects("reuse-1-changed")]).toEqual([1, 0]);
  });

  it("answers 422 to the same key and body sent to another path id, which touches nothing", async () => {
    const [one, two] = ["019a0000-0000-7000-8000-0000000000a1", "019a0000-0000-7000-8000-0000000000a2"];
    const first = await post(url(ws, `/items/${one}/touch`), asUser(owner), "idem-path-1", "path-1");
    const second = await post(url(ws, `/items/${two}/touch`), asUser(owner), "idem-path-1", "path-1");
    expect([first.status, second.status, await reasonOf(second)]).toEqual([
      201,
      422,
      "idempotency_key_reused",
    ]);
    expect(await effects("path-1")).toBe(1);
  });

  it("answers 409 idempotency_key_in_flight with Retry-After 2 while the first request is held, then lets it finish", async () => {
    let release: () => void = () => undefined;
    behaviour.hold = new Promise<void>((resolve) => {
      release = resolve;
    });
    const reached = new Promise<void>((resolve) => {
      behaviour.held = resolve;
    });
    const slow = post(url(ws, "/items"), asUser(owner), "idem-flight-1", "flight-1");
    await reached;
    const repeat = await post(url(ws, "/items"), asUser(owner), "idem-flight-1", "flight-1");
    release();
    behaviour.held = undefined;
    expect([repeat.status, await reasonOf(repeat), repeat.headers.get("retry-after")]).toEqual([
      409,
      "idempotency_key_in_flight",
      "2",
    ]);
    expect((await slow).status).toBe(201);
    expect(await effects("flight-1")).toBe(1);
  });
});

describe("a request that is refused leaves no key", () => {
  it.each([
    ["a caller without a session", () => ({}), 401],
    ["a member who may not edit", () => asUser(viewer), 403],
  ])("%s: no row, and the key is free for the corrected request", async (name, who, status) => {
    const key = `idem-refused-${status}`;
    const refused = await post(url(ws, "/items"), who(), key, "refused-1");
    expect(refused.status).toBe(status);
    expect(await keyRows(key)).toEqual([]);
    expect(await effects("refused-1")).toBe(0);
    const fixed = await post(url(ws, "/items"), asUser(owner), key, `refused-ok-${name}`);
    expect([fixed.status, fixed.headers.get("idempotent-replayed")]).toEqual([201, null]);
  });

  it("runs the schema 422 before the key is taken, so a retry with a valid body runs fresh", async () => {
    const bad = await post(url(ws, "/items"), asUser(owner), "idem-schema-1", "");
    expect(bad.status).toBeGreaterThanOrEqual(400);
    expect(bad.status).toBeLessThan(500);
    expect(await keyRows("idem-schema-1")).toEqual([]);
    const retry = await post(url(ws, "/items"), asUser(owner), "idem-schema-1", "schema-1");
    expect([retry.status, retry.headers.get("idempotent-replayed")]).toEqual([201, null]);
    expect(await effects("schema-1")).toBe(1);
  });

  it("answers 400 idempotency_key_required to a request with no key, and runs nothing", async () => {
    const missing = await post(url(ws, "/items"), asUser(owner), undefined, "no-key-1");
    expect([missing.status, await reasonOf(missing)]).toEqual([400, "idempotency_key_required"]);
    expect(await effects("no-key-1")).toBe(0);
  });
});

describe("the request log", () => {
  it("files a request under the digest of its key, and never the key", async () => {
    const key = "idem-log-key-1";
    await post(url(ws, "/items"), asUser(owner), key, "log-1");
    await requestLogSettled(fx.app);
    const rows = await fx.admin(
      async (a) =>
        (
          await a.query(
            "SELECT encode(idempotency_key_sha256, 'hex') AS digest, row_to_json(l)::text AS line FROM app.api_request_log AS l WHERE workspace_id = $1 AND idempotency_key_sha256 IS NOT NULL",
            [ws],
          )
        ).rows,
    );
    const wanted = createHash("sha256").update(key).digest("hex");
    expect(rows.filter((r) => r.digest === wanted)).toHaveLength(1);
    expect(canaryLeaks(JSON.stringify(rows), [key])).toEqual([]);
  });
});

describe("what is stored is the parsed public answer", () => {
  it("drops a field the handler left in, from the first answer, the stored row and the replay", async () => {
    const key = "idem-allowlist-1";
    const first = await post(url(ws, "/items"), asUser(owner), key, "allowlist-1");
    const replay = await post(url(ws, "/items"), asUser(owner), key, "allowlist-1");
    for (const answer of [first, replay]) {
      expect(Object.keys(((await answer.json()) as { data: object }).data).sort()).toEqual(["id", "title"]);
    }
    expect(canaryLeaks(JSON.stringify(await keyRows(key)), [LEAK])).toEqual([]);
  });

  it("answers 500 internal_error to an answer over 64 KiB, rolls its effect back and frees the key", async () => {
    behaviour.big = true;
    const big = await post(url(ws, "/items"), asUser(owner), "idem-big-1", "big-1");
    behaviour.big = false;
    expect([big.status, ((await big.json()) as { error: { code: string } }).error.code]).toEqual([
      500,
      "internal_error",
    ]);
    expect(await effects("big-1")).toBe(0);
    expect(await keyRows("idem-big-1")).toEqual([]);
    expect((await post(url(ws, "/items"), asUser(owner), "idem-big-1", "big-1")).status).toBe(201);
  });
});
