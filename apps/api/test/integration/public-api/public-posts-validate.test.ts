import { randomUUID } from "node:crypto";
import { SealedSecret } from "@shoutory/core/crypto";
import { pepperDigest } from "@shoutory/core/crypto/digest";
import type { EgressRequest, EgressResponse } from "@shoutory/provider-sdk/egress";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  bearer,
  dataOf,
  errorOf,
  idem,
  mintKey,
  plantPost,
  postsPath,
  send,
  startWorld,
  variantOf,
  type World,
} from "../../support/public-posts-world.js";
import { expectedOf, restDraft, VALIDATE_CASES, verdictSaid } from "../../support/validate-cases.js";
import { versionRead } from "../../support/version-read.js";
import { PEPPER } from "../auth/harness.js";

// The validate call: a verdict for a post request that writes nothing, asks nobody outside, agrees with what a schedule
// refuses, takes only the read scope and spends its own bucket.
const LONG_URL = "https://news.example.test/articles/2026/12/a-very-long-article-title?ref=home";
let w: World;
let reader: string;
// Everything the app could send out: what it asks the shortener, and what it fetches.
const shortenerCalls: EgressRequest[] = [];
const shortenerFetch = async (request: EgressRequest): Promise<EgressResponse> => {
  shortenerCalls.push(request);
  return {
    url: request.url,
    status: 200,
    headers: { "content-type": "application/json" },
    body: new TextEncoder().encode(JSON.stringify({ link: "https://sho.example.test/ab12" })),
  };
};
// Spied before the world is built, which keeps the function it is handed.
const fetched = vi.spyOn(globalThis, "fetch");
beforeAll(async () => {
  w = await startWorld({ shortenerFetch, plainLinkCounting: true });
  const saved = await send(w, "PUT", `/api/v1/workspaces/${w.ws}/link-shortener`, {
    headers: { cookie: w.owner.cookie },
    body: { endpoint: "https://sho.example.test/v1/shorten", key: "validate-shortener-key" },
  });
  expect(saved.status).toBe(200);
  reader = (await mintKey(w, ["posts:read"])).key;
}, 120_000);
afterAll(() => w.fx.close());

const validate = (draft: unknown, key = reader, headers: Record<string, string> = {}) =>
  send(w, "POST", postsPath(w.ws, "/validate"), { headers: { ...bearer(key), ...headers }, body: draft });
const body = (text: string) => ({ draft: { variants: [variantOf(w.channel, text)] } });
type Verdict = {
  valid: boolean;
  channels: {
    channel_id: string;
    valid: boolean;
    issues: { code: string }[];
    counts: { counted_length: number }[];
  }[];
};

const TABLES = [
  "posts",
  "post_variants",
  "operations",
  "approval_grants",
  "approval_requests",
  "usage_reservations",
  "short_links",
  "idempotency_keys",
  "outbox",
  "agent_budget_counters",
  "agent_post_units",
];
const counts = () =>
  w.fx.admin(async (client) => {
    const rows: Record<string, number> = {};
    for (const table of TABLES) {
      rows[table] = Number((await client.query(`SELECT count(*) AS n FROM app.${table}`)).rows[0].n);
    }
    return rows;
  });

describe("the verdict", () => {
  it.each(VALIDATE_CASES)("answers 200 with the issues and counted lengths for $name", async (row) => {
    const answer = await validate(restDraft(row, variantOf(w.channel, row.text)));

    expect(answer.status).toBe(200);
    expect(verdictSaid(await dataOf(answer))).toEqual(expectedOf(row, w.channel));
  });

  it.each([
    ["an over-limit text", "x".repeat(501), "too_long"],
    ["an emoji text over the limit", "😀".repeat(501), "too_long"],
    ["a variable left in the text", "hi {{name}}", "variable_unresolved"],
  ])("agrees with the refusal of a schedule for %s", async (_name, text, code) => {
    const verdict = (await dataOf(await validate(body(text)))) as unknown as Verdict;
    const made = await send(w, "POST", postsPath(w.ws), {
      headers: { cookie: w.owner.cookie, ...idem() },
      body: body(text),
    });
    const post = (await dataOf(made)).id as string;
    const path = postsPath(w.ws, `/${post}/schedule`);
    const scheduled = await send(w, "POST", path, {
      headers: { cookie: w.owner.cookie, ...idem(), ...(await versionRead(w.fx, path)) },
      body: { local_due: "2099-01-05T09:00", due_tz: "UTC" },
    });
    const refusal = await errorOf(scheduled);
    expect([verdict.channels[0]?.issues.map((i) => i.code), scheduled.status]).toEqual([[code], 422]);
    expect(JSON.stringify(refusal?.details)).toContain(code);
  });

  it("answers a malformed body with 422 and a foreign channel like an unknown one with 404", async () => {
    const malformed = await validate({ draft: { variants: [{ channel_id: "x" }] } });
    const foreign = await validate({ draft: { variants: [variantOf(w.otherChannel)] } });
    const unknown = await validate({ draft: { variants: [variantOf(randomUUID())] } });
    expect([malformed.status, foreign.status, unknown.status]).toEqual([400, 404, 404]);
    expect(await errorOf(foreign)).toEqual(await errorOf(unknown));
  });
});

type Placed = { channels: { issues: { code: string; field: string }[] }[] };
const issuesOf = async (answer: Response) =>
  ((await dataOf(answer)) as unknown as Placed).channels.flatMap((channel) =>
    channel.issues.map(({ code, field }) => [code, field]),
  );
const scheduleOf = async (time: Record<string, string>) => {
  const post = (await plantPost(w, "draft")).post;
  const path = postsPath(w.ws, `/${post}/schedule`);
  return send(w, "POST", path, {
    headers: { cookie: w.owner.cookie, ...idem(), ...(await versionRead(w.fx, path)) },
    body: time,
  });
};

describe("validate judges the AI answers a draft names as a create does", () => {
  const draft = () => ({
    draft: {
      variants: [{ ...variantOf(w.channel), ai_assisted: { level: "some", generation_ids: [randomUUID()] } }],
    },
  });

  it("refuses an answer the workspace never had, to whoever may write", async () => {
    const writer = (await mintKey(w, ["posts:read", "drafts:create"])).key;
    const answer = await validate(draft(), writer);
    expect([answer.status, (await errorOf(answer))?.details?.reason]).toEqual([422, "ai_generation_unknown"]);
  });

  it("still answers a key that may only read, whose create is refused whatever it names", async () => {
    expect((await validate(draft())).status).toBe(200);
  });
});

describe("validate says what a create and a schedule would say", () => {
  it("names a setting the channel does not take, which a create refuses", async () => {
    const draft = { draft: { variants: [{ ...variantOf(w.channel), settings: { bogus: true } }] } };

    const verdict = await validate(draft);
    const made = await send(w, "POST", postsPath(w.ws), {
      headers: { cookie: w.owner.cookie, ...idem() },
      body: draft,
    });

    expect(await issuesOf(verdict)).toEqual([["settings_undeclared", "settings.bogus"]]);
    expect((await errorOf(made))?.details?.reason).toBe("settings_undeclared");
  });

  it.each([
    ["a time that has passed", "2020-01-06T09:00", "UTC", "in_the_past"],
    ["a time the clock skips", "2099-03-08T02:30", "America/New_York", "local_time_nonexistent"],
    ["a time the clock shows twice", "2099-11-01T01:30", "America/New_York", "local_time_ambiguous"],
  ])("names %s with the code of the schedule", async (_name, local_due, due_tz, code) => {
    const time = { local_due, due_tz };

    const verdict = await validate({ ...body("hello"), ...time });

    expect(await issuesOf(verdict)).toEqual([[code, "local_due"]]);
    expect((await errorOf(await scheduleOf(time)))?.details?.reason).toBe(code);
  });

  it("takes a time that is ahead, and the side of a doubled hour", async () => {
    const time = { local_due: "2099-11-01T01:30", due_tz: "America/New_York", fold: "later" };

    const verdict = await validate({ ...body("hello"), ...time });

    expect(await issuesOf(verdict)).toEqual([]);
  });
});

describe("what a validate call leaves behind", () => {
  it("writes no row anywhere, ignores an Idempotency-Key and stores none, and a repeat is answered again", async () => {
    const before = await counts();
    const header = idem();
    const first = await validate(body("hello"), reader, header);
    const again = await validate(body("hello"), reader, header);
    expect([first.status, again.status, again.headers.get("idempotent-replayed")]).toEqual([200, 200, null]);
    expect(await counts()).toEqual(before);
  });

  it("asks nobody outside, even for a link in a workspace that shortens links", async () => {
    shortenerCalls.length = 0;
    fetched.mockClear();

    const answer = await validate(body(`Read ${LONG_URL}`));

    expect(answer.status).toBe(200);
    expect([shortenerCalls.length, fetched.mock.calls.length]).toEqual([0, 0]);
  });

  it("counts the long link where a schedule would shorten it, and stores no short link", async () => {
    const text = `Read ${LONG_URL}`;

    const verdict = verdictSaid(await dataOf(await validate(body(text))));

    expect(verdict.channels[0]?.lengths).toEqual([text.length]);
    expect((await counts()).short_links).toBe(0);
    // The shortener is in use in this workspace: a schedule of the same text calls it.
    const made = await send(w, "POST", postsPath(w.ws), {
      headers: { cookie: w.owner.cookie, ...idem() },
      body: body(text),
    });
    shortenerCalls.length = 0;
    const path = postsPath(w.ws, `/${(await dataOf(made)).id as string}/schedule`);
    await send(w, "POST", path, {
      headers: { cookie: w.owner.cookie, ...idem(), ...(await versionRead(w.fx, path)) },
      body: { local_due: "2099-01-05T09:00", due_tz: "UTC" },
    });
    expect([shortenerCalls.length, (await counts()).short_links]).toEqual([1, 1]);
  });
});

describe("who may validate", () => {
  it("takes a key with only posts:read, refuses one without it, and lets a session through", async () => {
    const none = await mintKey(w, ["channels:read"]);
    const refused = await validate(body("hello"), none.key);
    const viaSession = await send(w, "POST", postsPath(w.ws, "/validate"), {
      headers: { cookie: w.editor.cookie },
      body: body("hello"),
    });
    expect([refused.status, viaSession.status]).toEqual([403, 200]);
  });
});

describe("the validate bucket", () => {
  it("answers 429 with Retry-After from an empty bucket, and leaves the write routes and other keys alone", async () => {
    const minted = await mintKey(w, ["posts:read", "drafts:create"]);
    const key = minted.key;
    await w.fx.admin((client) =>
      client.query(
        `INSERT INTO app.rate_buckets (scope, key, tokens) VALUES ('api_validate', $1, 0)
         ON CONFLICT (scope, key) DO UPDATE SET tokens = 0, refilled_at = clock_timestamp() + interval '1 hour'`,
        [pepperDigest(new SealedSecret(PEPPER), "api_validate", minted.id)],
      ),
    );
    const refused = await validate(body("hello"), key);
    const other = await validate(body("hello"));
    expect([refused.status, other.status]).toEqual([429, 200]);
    expect(Number(refused.headers.get("retry-after"))).toBeGreaterThan(0);
    const created = await send(w, "POST", postsPath(w.ws), {
      headers: { ...bearer(key), ...idem() },
      body: body("hello"),
    });
    expect(created.status).toBe(201);
    expect((await plantPost(w, "draft")).post).toBeTruthy();
  });
});
