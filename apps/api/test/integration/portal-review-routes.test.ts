import { createHash, randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SealedSecret } from "@shoutory/core/crypto";
import { manifestSchema } from "@shoutory/provider-sdk/manifest";
import { fixtureOAuthManifest } from "@shoutory/testkit/fixture-oauth/manifest";
import { createFixtureAdapter } from "@shoutory/testkit/fixture-provider/adapter";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createFsDriver } from "../../src/storage/fs-driver.js";
import { leaks } from "../support/canary.js";
import { seedFrozenVersion } from "../support/ledger-seed.js";
import { bucketTokens, DEVICE_COOKIE, type PortalWorld, plantPortal } from "../support/portal.js";
import {
  addWorkspaceMember,
  seedChannel,
  seedOrganization,
  seedWorkspace,
  signedUser,
  unique,
} from "../support/tenancy.js";
import { type Fixture, freshPeer, PEPPER, startFixture } from "./auth/harness.js";

// The floor of the portal review routes: every route refuses a caller that is not a live review session, every answer
// stays inside its allow-list, a decision keeps its audit, and the limits hold.
const manifest = manifestSchema.parse({
  ...fixtureOAuthManifest,
  providerDefault: { max_length: 280, sensitive: false, tag: "x" },
  actionWindows: { edit: 3600, delete: 3600 },
  warningSetting: "tag",
  sensitiveSetting: "sensitive",
});

let fx: Fixture;
let org: string;
let owner: string;
let ownerCookie: string;
let storageDir: string;
// What the comment challenge answers once a client is past the limit; a test sets it, and no challenge means no.
let letThrough: ((who: { grantId: string; clientAddress: string }) => boolean) | undefined;
beforeAll(async () => {
  storageDir = await mkdtemp(join(tmpdir(), "shoutory-portal-review-"));
  fx = await startFixture({
    commentChallenge: async (who) => letThrough?.(who) ?? false,
    storage: createFsDriver(storageDir),
    channels: {
      providers: {
        fixture_oauth: {
          adapter: createFixtureAdapter({ baseUrl: "http://127.0.0.1:1", clientId: "c" }),
          manifest,
        },
      },
      fetch,
      pepper: new SealedSecret(PEPPER),
    },
  });
  const founder = await signedUser(fx, "portal-review");
  owner = founder.id;
  ownerCookie = founder.cookie;
  org = await seedOrganization(fx, founder.id);
}, 60_000);
afterAll(async () => {
  await fx.close();
  await rm(storageDir, { recursive: true, force: true });
});

const CANARY = {
  setting: "canary-setting-value-m06",
  teamComment: "canary team only note m06",
};

interface Reviewer {
  world: PortalWorld;
  post: string;
  version: string;
  variant: string;
  channel: string;
  request: string;
  cookie: string;
}

type Db = Parameters<Parameters<Fixture["admin"]>[0]>[0];

async function plantRequest(
  client: Db,
  w: { ws: string; contact: string; grant: string },
  kind = "publish",
  sentText?: string,
) {
  const channel = await seedChannel(fx, w.ws, "connected", unique("channel-m06"), "fixture_oauth");
  const post = (
    await client.query(
      "INSERT INTO app.posts (workspace_id, author_kind, author_id, status) VALUES ($1, 'user', $2, 'in_review') RETURNING id",
      [w.ws, owner],
    )
  ).rows[0].id as string;
  const version = await seedFrozenVersion(client, w.ws, post, channel);
  await client.query(
    `UPDATE app.post_versions SET snapshot = jsonb_set(snapshot, '{resolved,variants,0,settings}', $2::jsonb) WHERE id = $1`,
    [version, JSON.stringify({ canary: CANARY.setting })],
  );
  if (sentText !== undefined) {
    await client.query(
      `UPDATE app.post_versions SET snapshot = jsonb_set(snapshot, '{resolved,variants,0,text}', to_jsonb($2::text))
       WHERE id = $1`,
      [version, sentText],
    );
  }
  const variant = (
    await client.query(
      `INSERT INTO app.post_variants (workspace_id, post_id, channel_id, schedule_state, due_at, local_due, due_tz,
         frozen_version_id)
       VALUES ($1, $2, $3, 'needs_approval', now() + interval '1 day', '2099-06-01 09:00', 'UTC', $4) RETURNING id`,
      [w.ws, post, channel, version],
    )
  ).rows[0].id as string;
  const policy = (
    await client.query("SELECT id FROM app.approval_policies WHERE workspace_id = $1 AND active", [w.ws])
  ).rows[0].id as string;
  const fingerprint = (
    await client.query("SELECT app.approval_fingerprint_for($1, $2, $3, NULL) AS fp", [w.ws, variant, kind])
  ).rows[0].fp as string;
  const plan = [{ step_no: 1, kind: "portal", min_approvals: 1, contacts: [w.contact] }];
  const request = (
    await client.query(
      `INSERT INTO app.approval_requests (workspace_id, post_id, version_id, kind, policy_id, policy_version, step_plan,
         state, variant_fingerprints, requested_by)
       VALUES ($1, $2, $3, $4, $5, 1, $6::jsonb, 'open', $7::jsonb, $8) RETURNING id`,
      [
        w.ws,
        post,
        version,
        kind,
        policy,
        JSON.stringify(plan),
        JSON.stringify({ [variant]: fingerprint }),
        owner,
      ],
    )
  ).rows[0].id as string;
  await client.query(
    `INSERT INTO app.client_review_items (workspace_id, grant_id, post_id, version_id, expires_at)
     SELECT $1, g.id, $2, $3, g.expires_at FROM app.portal_grants g WHERE g.id = $4`,
    [w.ws, post, version, w.grant],
  );
  return { post, version, variant, channel, request };
}

async function reviewer(sentText?: string): Promise<Reviewer> {
  const ws = await seedWorkspace(fx, org);
  const world = await plantPortal(fx, org, owner, { workspace: ws, state: "consumed" });
  const planted = await fx.admin(async (client) => {
    const policy = (
      await client.query("INSERT INTO app.approval_policies (workspace_id) VALUES ($1) RETURNING id", [ws])
    ).rows[0].id as string;
    const step = (
      await client.query(
        `INSERT INTO app.approval_policy_steps (workspace_id, policy_id, step_no, kind, min_approvals)
         VALUES ($1, $2, 1, 'portal', 1) RETURNING id`,
        [ws, policy],
      )
    ).rows[0].id as string;
    await client.query(
      "INSERT INTO app.approval_step_portal_contacts (workspace_id, step_id, portal_contact_id) VALUES ($1, $2, $3)",
      [ws, step, world.contact],
    );
    await client.query("UPDATE app.portal_grants SET scope = 'workspace_review_scope' WHERE id = $1", [
      world.grant,
    ]);
    return plantRequest(client, { ws, contact: world.contact, grant: world.grant }, "publish", sentText);
  });
  return { world, ...planted, cookie: `${DEVICE_COOKIE}=${world.device}` };
}

const NAME = { name: "A Client", email: "client@example.test" };
const call = (r: { cookie?: string }, method: string, path: string, body?: unknown, peer?: string) =>
  fx.request(path, {
    method,
    ...(r.cookie === undefined ? {} : { headers: { cookie: r.cookie } }),
    ...(body === undefined ? {} : { body }),
    ...(peer === undefined ? {} : { peer }),
  });
// The request id differs on every call, so it is left out of what two answers are compared on.
const body = async (response: Response) => {
  const answer = (await response.json()) as {
    data?: Record<string, unknown>;
    error?: { code: string; requestId?: string; details?: { reason?: string } };
  };
  if (answer.error) delete answer.error.requestId;
  return answer;
};
const decisions = (request: string) =>
  fx.admin(
    async (client) =>
      (await client.query("SELECT decision FROM app.approval_decisions WHERE request_id = $1", [request]))
        .rows,
  );

interface RouteSpec {
  name: string;
  method: "GET" | "POST";
  path: (r: Reviewer) => string;
  body?: (r: Reviewer) => unknown;
}
const ROUTES: RouteSpec[] = [
  { name: "shell", method: "GET", path: () => "/api/portal/shell" },
  { name: "waiting list", method: "GET", path: () => "/api/portal/review" },
  { name: "history", method: "GET", path: () => "/api/portal/review?decided=true" },
  { name: "post view", method: "GET", path: (r) => `/api/portal/review/${r.request}` },
  {
    name: "decide",
    method: "POST",
    path: (r) => `/api/portal/review/${r.request}/decide`,
    body: () => ({ decision: "approve", ...NAME }),
  },
  {
    name: "bulk approve",
    method: "POST",
    path: () => "/api/portal/review/bulk-approve",
    body: (r) => ({ request_ids: [r.request], ...NAME }),
  },
  { name: "undo", method: "POST", path: (r) => `/api/portal/review/${r.request}/undo`, body: () => ({}) },
  {
    name: "hold",
    method: "POST",
    path: (r) => `/api/portal/review/${r.request}/hold`,
    body: () => ({ note: "please wait" }),
  },
  { name: "comments list", method: "GET", path: (r) => `/api/portal/review/${r.request}/comments` },
  {
    name: "comment",
    method: "POST",
    path: (r) => `/api/portal/review/${r.request}/comments`,
    body: () => ({ body: "a client comment" }),
  },
  { name: "media", method: "GET", path: () => `/api/portal/media/${randomUUID()}/thumb` },
];

describe("every portal review route refuses a caller that is not a live review session", () => {
  it.each(ROUTES)(
    "$name: no cookie, a revoked grant and a cookie of another grant change nothing",
    async (spec) => {
      const mine = await reviewer();
      const theirs = await reviewer();
      const revoked = await reviewer();
      await fx.admin((client) =>
        client.query("UPDATE app.portal_grants SET revoked_at = now() WHERE id = $1", [revoked.world.grant]),
      );
      const noCookie = await call({}, spec.method, spec.path(mine), spec.body?.(mine));
      const dead = await call(revoked, spec.method, spec.path(revoked), spec.body?.(revoked));
      expect([noCookie.status, dead.status]).toEqual([401, 401]);
      expect([(await body(noCookie)).error?.code, (await body(dead)).error?.code]).toEqual([
        "unauthenticated",
        "unauthenticated",
      ]);
      if (spec.name === "shell" || spec.name === "waiting list" || spec.name === "history") return;
      const other = await call(theirs, spec.method, spec.path(mine), spec.body?.(mine));
      const unknown = await call(
        theirs,
        spec.method,
        spec.path(mine).replace(mine.request, randomUUID()),
        spec.body?.(mine),
      );
      expect(other.status).toBe(unknown.status);
      expect(other.status).toBeGreaterThanOrEqual(400);
      expect(await body(other)).toEqual(await body(unknown));
      expect([await decisions(mine.request), await decisions(theirs.request)]).toEqual([[], []]);
    },
  );
});

describe("a client's page of a post that has no time any more", () => {
  it("opens after the post was unscheduled, with no schedule", async () => {
    const r = await reviewer();
    await addWorkspaceMember(fx, r.world.ws, owner, "owner");
    await fx.admin((client) =>
      client.query("UPDATE app.posts SET current_version_id = $2 WHERE id = $1", [r.post, r.version]),
    );
    const unscheduled = await fx.request(`/api/v1/workspaces/${r.world.ws}/posts/${r.post}/unschedule`, {
      method: "POST",
      headers: { cookie: ownerCookie, "idempotency-key": unique("portal-unschedule") },
      body: {},
    });
    expect(unscheduled.status).toBe(200);
    const answer = await call(r, "GET", `/api/portal/review/${r.request}`);
    expect(answer.status).toBe(200);
    const data = (await body(answer)).data as { state: string; variants: { schedule: unknown }[] };
    expect(data.variants.map((one) => one.schedule)).toEqual([null]);
    expect(data.state).not.toBe("open");
  });
});

describe("a portal answer holds only what the allow-list names", () => {
  it("a canary planted on the post settings, a team comment, the channel and the ids never appears in any answer", async () => {
    const r = await reviewer();
    await fx.admin(async (client) => {
      await client.query(
        `INSERT INTO app.content_comments (workspace_id, post_id, version_id, visibility, author_kind, author_id, body)
         VALUES ($1, $2, $3, 'team', 'member', $4, $5), ($1, $2, $3, 'client', 'member', $4, 'a reply to the client')`,
        [r.world.ws, r.post, r.version, owner, CANARY.teamComment],
      );
    });
    expect(
      (await call(r, "POST", `/api/portal/review/${r.request}/comments`, { body: "a client comment" }))
        .status,
    ).toBe(200);
    expect(
      (await call(r, "POST", `/api/portal/review/${r.request}/decide`, { decision: "approve", ...NAME }))
        .status,
    ).toBe(200);
    const answers = await Promise.all(
      [
        "/api/portal/shell",
        "/api/portal/review",
        "/api/portal/review?decided=true",
        "/api/portal/review?unsent=true",
        `/api/portal/review/${r.request}`,
        `/api/portal/review/${r.request}/comments`,
      ].map(async (path) => ({
        path,
        status: (await call(r, "GET", path)).status,
        text: await (await call(r, "GET", path)).text(),
      })),
    );
    expect(answers.map((a) => a.status)).toEqual([200, 200, 200, 200, 200, 200]);
    const secrets = [
      CANARY.setting,
      CANARY.teamComment,
      r.channel,
      r.variant,
      r.world.ws,
      r.world.grant,
      r.world.contact,
      org,
      owner,
    ];
    for (const answer of answers)
      expect([answer.path, leaks(answer.text, secrets)]).toEqual([answer.path, []]);
    const all = answers.map((a) => a.text).join("");
    for (const allowed of [r.request, r.post, r.version]) expect(all).toContain(allowed);
    expect(all).not.toMatch(/channel_id|variant_id|author_id|organization_id|"settings"/);
  });
});

describe("what a client's page is told of a post's form", () => {
  it("a client page's answer carries look, name, handle and picture and no provider name, author, post, channel or variant id, network address or token", async () => {
    const r = await reviewer();
    const address = "https://pictures.network.example/avatar-canary.png";
    const name = await fx.admin(
      async (client) =>
        (
          await client.query(
            "UPDATE app.channels SET avatar = $2, handle = '@portal-handle' WHERE id = $1 RETURNING display_name",
            [r.channel, address],
          )
        ).rows[0].display_name as string,
    );
    const answer = await call(r, "GET", `/api/portal/review/${r.request}`);
    expect(answer.status).toBe(200);
    const text = await answer.text();
    const [variant] = (JSON.parse(text) as { data: { variants: Record<string, unknown>[] } }).data.variants;
    expect(variant).toMatchObject({
      channel: { display_name: name, handle: "@portal-handle" },
      picture: null,
      look: expect.any(Object),
    });
    const hidden = [
      "fixture_oauth",
      fixtureOAuthManifest.displayName,
      owner,
      r.channel,
      r.variant,
      address,
      r.world.token,
      r.world.device,
    ];
    expect(leaks(text, hidden)).toEqual([]);
  });
});

describe("a portal answer says nothing of AI", () => {
  it("does not carry the AI mark of a version that has one", async () => {
    const r = await reviewer();
    const mark = { level: "full", generation_ids: [randomUUID()] };
    await fx.admin(async (client) => {
      for (const path of ["{draft,variants,0,ai_assisted}", "{resolved,variants,0,ai_assisted}"]) {
        await client.query(
          "UPDATE app.post_versions SET snapshot = jsonb_set(snapshot, $2::text[], $3::jsonb) WHERE id = $1",
          [r.version, path, JSON.stringify(mark)],
        );
      }
      await client.query("UPDATE app.post_variants SET ai_assisted = $2::jsonb WHERE id = $1", [
        r.variant,
        JSON.stringify(mark),
      ]);
    });
    // A member sees the mark, so the answers below have it to leave out.
    const member = await signedUser(fx, "portal-mark-reader");
    await addWorkspaceMember(fx, r.world.ws, member.id, "admin");
    const seen = await call(member, "GET", `/api/v1/workspaces/${r.world.ws}/approval-requests/${r.request}`);
    expect(await seen.json()).toMatchObject({ data: { variants: [{ ai_assisted: "full" }] } });
    const answers = await Promise.all(
      ["/api/portal/review", `/api/portal/review/${r.request}`].map(async (path) => {
        const answer = await call(r, "GET", path);
        return { status: answer.status, text: await answer.text() };
      }),
    );
    expect(answers.map((answer) => answer.status)).toEqual([200, 200]);
    const all = answers.map((answer) => answer.text).join("");
    expect(all).toContain(r.request);
    expect(all).not.toContain("ai_assisted");
    expect(all).not.toContain(mark.generation_ids[0]);
  });
});

type Read = (r: Reviewer) => Promise<unknown>;
function pageOfAHold(
  approved: () => Promise<Reviewer>,
  hold: (r: Reviewer, note: unknown) => Promise<Response>,
  seen: Read,
  unsent: Read,
): void {
  it("the page offers the hold, answers per channel by its number, then says it is on hold", async () => {
    const r = await approved();
    expect(await seen(r)).toMatchObject({ can_hold: true, held: false, variants: [{ send: "waiting" }] });
    expect(await unsent(r)).toMatchObject([{ request_id: r.request, held: false }]);
    const answer = await hold(r, "please wait");
    expect((await body(answer)).data).toEqual({
      request_id: r.request,
      channels: [{ ref: 0, answer: "held" }],
    });
    expect(await seen(r)).toMatchObject({ can_hold: false, held: true, variants: [{ send: "on_hold" }] });
    expect(await unsent(r)).toMatchObject([{ request_id: r.request, held: true }]);
  });

  it("before the approval the page offers no hold and lists nothing as not sent", async () => {
    const r = await reviewer();
    expect(await seen(r)).toMatchObject({ can_hold: false, held: false, variants: [{ send: null }] });
    expect(await unsent(r)).toEqual([]);
  });
}

describe("putting an approved post on hold", () => {
  const hold = (r: Reviewer, note: unknown) =>
    call(r, "POST", `/api/portal/review/${r.request}/hold`, { note });
  const heldBy = (r: Reviewer) =>
    fx.admin(
      async (client) =>
        (
          await client.query(
            "SELECT to_jsonb(v) ->> 'held_by_contact' AS by FROM app.post_variants v WHERE v.id = $1",
            [r.variant],
          )
        ).rows[0].by as string | null,
    );
  const approved = async () => {
    const r = await reviewer();
    const decided = await call(r, "POST", `/api/portal/review/${r.request}/decide`, {
      decision: "approve",
      ...NAME,
    });
    expect(decided.status).toBe(200);
    return r;
  };

  it("the client who approved holds it", async () => {
    const r = await approved();
    expect((await hold(r, "please wait")).status).toBe(200);
    expect(await heldBy(r)).toBe(r.world.contact);
  });

  const seen = async (r: Reviewer) =>
    (await body(await call(r, "GET", `/api/portal/review/${r.request}`))).data;
  const unsent = async (r: Reviewer) =>
    (await body(await call(r, "GET", "/api/portal/review?unsent=true"))).data;
  pageOfAHold(approved, hold, seen, unsent);

  it.each([
    ["no note", undefined],
    ["a blank note", "   "],
  ])("with %s is refused", async (_title, note) => {
    const r = await approved();
    const answer = await hold(r, note);
    expect((await body(answer)).error?.code).toBe("validation_failed");
    expect(await heldBy(r)).toBeNull();
  });
});

describe("a team-only comment from a preview link", () => {
  it("never reaches the portal, its typed name included", async () => {
    const r = await reviewer();
    await fx.admin(async (client) => {
      await client.query(
        `INSERT INTO app.content_comments (workspace_id, post_id, version_id, visibility, author_kind, author_id,
           body, author_name)
         VALUES ($1, $2, $3, 'team', 'share', $4, 'canary-note-2', 'canary-name-2')`,
        [r.world.ws, r.post, r.version, randomUUID()],
      );
    });
    const texts = await Promise.all(
      [`/api/portal/review/${r.request}`, `/api/portal/review/${r.request}/comments`].map(async (path) =>
        (await call(r, "GET", path)).text(),
      ),
    );
    expect(leaks(texts.join("\n"), ["canary-note-2", "canary-name-2"])).toEqual([]);
  });
});

describe("what the portal says about a post besides its text", () => {
  it("shows the warning and the sensitive mark of the settings the provider names", async () => {
    const r = await reviewer();
    await fx.admin((client) =>
      client.query(
        `UPDATE app.post_versions SET snapshot = jsonb_set(snapshot, '{resolved,variants,0,settings}', $2::jsonb)
         WHERE id = $1`,
        [r.version, JSON.stringify({ tag: "Plot ahead", sensitive: true })],
      ),
    );
    const answer = await call(r, "GET", `/api/portal/review/${r.request}`);
    const { data } = (await answer.json()) as { data: { variants: Record<string, unknown>[] } };
    expect(data.variants[0]).toMatchObject({ warning: "Plot ahead", sensitive: true });
  });
});

describe("the portal never offers reject", () => {
  it("a reject is refused with 422 and writes nothing", async () => {
    const r = await reviewer();
    const answer = await call(r, "POST", `/api/portal/review/${r.request}/decide`, {
      decision: "reject",
      note: "no",
      ...NAME,
    });
    expect([answer.status, (await body(answer)).error?.code]).toEqual([422, "unprocessable_content"]);
    expect(await decisions(r.request)).toEqual([]);
  });
});

describe("a portal decision", () => {
  it.each([
    ["approve", { decision: "approve", ...NAME }, "approved"],
    [
      "request_changes",
      { decision: "request_changes", note: "please shorten it", ...NAME },
      "changes_requested",
    ],
  ])(
    "%s maps to its outcome, and a second decision on the same step is refused as already_decided",
    async (_title, payload, outcome) => {
      const r = await reviewer();
      const done = await call(r, "POST", `/api/portal/review/${r.request}/decide`, payload);
      expect([done.status, (await body(done)).data]).toEqual([200, expect.objectContaining({ outcome })]);
      const again = await call(r, "POST", `/api/portal/review/${r.request}/decide`, payload);
      expect([again.status, (await body(again)).error?.details?.reason]).toEqual([409, "already_decided"]);
      expect(await decisions(r.request)).toHaveLength(1);
    },
  );

  it.each([
    ["no name", { decision: "approve", email: NAME.email }],
    ["no email", { decision: "approve", name: NAME.name }],
    ["an email without an address shape", { decision: "approve", name: NAME.name, email: "not-an-email" }],
    ["a control character in the name", { decision: "approve", name: "A\u0007 Client", email: NAME.email }],
    ["request_changes without a note", { decision: "request_changes", ...NAME }],
  ])("%s is refused before the database is called", async (_title, payload) => {
    const r = await reviewer();
    const answer = await call(r, "POST", `/api/portal/review/${r.request}/decide`, payload);
    expect([answer.status, (await body(answer)).error?.code]).toEqual([400, "validation_failed"]);
    expect(await decisions(r.request)).toEqual([]);
  });

  it("passes the IP digest the audit trail uses, auth.ipHmac of the caller's address", async () => {
    const r = await reviewer();
    const peer = freshPeer();
    const done = await call(
      r,
      "POST",
      `/api/portal/review/${r.request}/decide`,
      { decision: "approve", ...NAME },
      peer,
    );
    expect(done.status).toBe(200);
    const audit = await fx.admin(
      async (client) =>
        (
          await client.query(
            "SELECT ip_hmac FROM app.audit_logs WHERE action = 'approval.decided' AND resource_id = $1",
            [r.request],
          )
        ).rows,
    );
    expect(audit.map((row) => Buffer.from(row.ip_hmac).equals(fx.auth.ipHmac(peer)))).toEqual([true]);
  });
});

describe("portal bulk approve", () => {
  it("decides only the requests to publish, per item, and names every item in the answer", async () => {
    const r = await reviewer();
    const edit = await fx.admin((client) =>
      plantRequest(client, { ws: r.world.ws, contact: r.world.contact, grant: r.world.grant }, "edit"),
    );
    const done = await call(r, "POST", "/api/portal/review/bulk-approve", {
      request_ids: [r.request, edit.request],
      ...NAME,
    });
    const results = (await body(done)).data?.results as {
      request_id: string;
      outcome: string;
      reason?: string;
    }[];
    expect(results.map((item) => [item.request_id, item.outcome, item.reason])).toEqual([
      [r.request, "approved", undefined],
      [edit.request, "refused", "not_publish"],
    ]);
    expect(await decisions(r.request)).toHaveLength(1);
    expect(await decisions(edit.request)).toEqual([]);
  });

  it("leaves a request with an open client comment undecided, names it in the answer, and decides the others", async () => {
    const r = await reviewer();
    const other = await fx.admin((client) =>
      plantRequest(client, { ws: r.world.ws, contact: r.world.contact, grant: r.world.grant }),
    );
    await fx.admin((client) =>
      client.query(
        `INSERT INTO app.content_comments (workspace_id, post_id, version_id, visibility, author_kind, author_id, body)
         VALUES ($1, $2, $3, 'client', 'member', $4, 'please check the date')`,
        [r.world.ws, r.post, r.version, owner],
      ),
    );
    const done = await call(r, "POST", "/api/portal/review/bulk-approve", {
      request_ids: [r.request, other.request],
      ...NAME,
    });
    const results = (await body(done)).data?.results as {
      request_id: string;
      outcome: string;
      reason?: string;
    }[];
    expect(results.map((item) => [item.request_id, item.outcome, item.reason])).toEqual([
      [r.request, "refused", "has_open_comment"],
      [other.request, "approved", undefined],
    ]);
    expect(await decisions(r.request)).toEqual([]);
  });
});

describe("the portal comment list", () => {
  it("answers pages of 50 with the id of the last comment as the cursor, and the last page has none", async () => {
    const r = await reviewer();
    await fx.admin((client) =>
      client.query(
        `INSERT INTO app.content_comments (workspace_id, post_id, version_id, visibility, author_kind, author_id, body)
         SELECT $1, $2, $3, 'client', 'member', $4, 'thread ' || g FROM generate_series(1, 55) AS g`,
        [r.world.ws, r.post, r.version, owner],
      ),
    );
    const path = `/api/portal/review/${r.request}/comments`;
    type Page = { data: { id: string }[]; meta: { next_cursor: string | null } };
    const first = (await (await call(r, "GET", path)).json()) as Page;
    const second = (await (await call(r, "GET", `${path}?cursor=${first.meta.next_cursor}`)).json()) as Page;
    expect([first.data.length, first.meta.next_cursor, second.data.length, second.meta.next_cursor]).toEqual([
      50,
      first.data.at(-1)?.id,
      5,
      null,
    ]);
  });
});

describe("a member's comment whose words changed", () => {
  it("is marked as edited to the client, and an untouched one is not", async () => {
    const r = await reviewer();
    await fx.admin((client) =>
      client.query(
        `INSERT INTO app.content_comments (workspace_id, post_id, version_id, visibility, author_kind, author_id,
           body, edited_at)
         VALUES ($1, $2, $3, 'client', 'member', $4, 'first', NULL),
                ($1, $2, $3, 'client', 'member', $4, 'second', now())`,
        [r.world.ws, r.post, r.version, owner],
      ),
    );
    const answer = await call(r, "GET", `/api/portal/review/${r.request}/comments`);
    const { data } = (await answer.json()) as { data: { body: { text: string }[]; edited?: boolean }[] };
    expect(data.map((one) => [one.body[0]?.text, one.edited])).toEqual([
      ["first", false],
      ["second", true],
    ]);
  });
});

describe("portal bulk approve bounds", () => {
  it("an open client comment beyond the first 50 of the thread still blocks the approval", async () => {
    const r = await reviewer();
    await fx.admin(async (client) => {
      await client.query(
        `INSERT INTO app.content_comments (workspace_id, post_id, version_id, visibility, author_kind, author_id, body, resolved_at)
         SELECT $1, $2, $3, 'client', 'member', $4, 'done ' || g, clock_timestamp() FROM generate_series(1, 60) AS g`,
        [r.world.ws, r.post, r.version, owner],
      );
      await client.query(
        `INSERT INTO app.content_comments (workspace_id, post_id, version_id, visibility, author_kind, author_id, body)
         VALUES ($1, $2, $3, 'client', 'member', $4, 'the one still open')`,
        [r.world.ws, r.post, r.version, owner],
      );
    });
    const done = await call(r, "POST", "/api/portal/review/bulk-approve", {
      request_ids: [r.request],
      ...NAME,
    });
    const results = (await body(done)).data?.results as { outcome: string; reason?: string }[];
    expect([results.map((item) => [item.outcome, item.reason]), await decisions(r.request)]).toEqual([
      [["refused", "has_open_comment"]],
      [],
    ]);
  });

  it("refuses more than 25 requests in one call", async () => {
    const r = await reviewer();
    const answer = await call(r, "POST", "/api/portal/review/bulk-approve", {
      request_ids: Array.from({ length: 26 }, () => randomUUID()),
      ...NAME,
    });
    expect([answer.status, (await body(answer)).error?.code]).toEqual([400, "validation_failed"]);
  });
});

describe("the portal history", () => {
  it("lists only the decisions made under this link, with their date", async () => {
    const r = await reviewer();
    const other = await plantPortal(fx, org, owner, { workspace: r.world.ws, state: "consumed" });
    await fx.admin((client) =>
      client.query(
        `INSERT INTO app.client_review_items (workspace_id, grant_id, post_id, version_id, expires_at)
         SELECT $1, g.id, $2, $3, g.expires_at FROM app.portal_grants g WHERE g.id = $4`,
        [r.world.ws, r.post, r.version, other.grant],
      ),
    );
    const decided = await call(r, "POST", `/api/portal/review/${r.request}/decide`, {
      decision: "approve",
      ...NAME,
    });
    expect(decided.status).toBe(200);
    const history = async (cookie: string) => {
      const answer = (await (await call({ cookie }, "GET", "/api/portal/review?decided=true")).json()) as {
        data: { request_id: string; decision: string; decided_at: string }[];
      };
      return answer.data;
    };
    const mine = await history(r.cookie);
    expect(mine.map((row) => [row.request_id, row.decision])).toEqual([[r.request, "approve"]]);
    expect(Number.isNaN(Date.parse(mine[0]?.decided_at ?? ""))).toBe(false);
    expect(await history(`${DEVICE_COOKIE}=${other.device}`)).toEqual([]);
  });
});

describe("the portal limits", () => {
  it("decide and undo share 60 a grant an hour, then answer 429 with Retry-After", async () => {
    const r = await reviewer();
    for (let n = 0; n < 60; n += 1) await call(r, "POST", `/api/portal/review/${r.request}/undo`, {});
    const over = await call(r, "POST", `/api/portal/review/${r.request}/undo`, {});
    expect([over.status, (await body(over)).error?.code]).toEqual([429, "too_many_requests"]);
    expect(Number(over.headers.get("retry-after"))).toBeGreaterThan(0);
    expect(await bucketTokens(fx, "portal_decide", r.world.grant)).toBeLessThan(1);
    const decide = await call(r, "POST", `/api/portal/review/${r.request}/decide`, {
      decision: "approve",
      ...NAME,
    });
    expect(decide.status).toBe(429);
    expect(await decisions(r.request)).toEqual([]);
  });
});

describe("a portal comment anchor is checked as a member's is", () => {
  const anchor = (start: number, end: number, quote: string) => ({ variant: 0, start, end, quote });
  it.each([
    ["a range past the text", undefined, anchor(6, 400, "dispatch")],
    ["a quote that differs from the slice", undefined, anchor(6, 14, "dispatcX")],
    ["a range that starts where it ends", undefined, anchor(6, 6, "")],
    ["a variant the answer does not hold", undefined, { ...anchor(6, 14, "dispatch"), variant: 7 }],
    ["text that is not the draft", "hello sent copy", anchor(6, 14, "dispatch")],
  ])("refuses %s with 400 and stores nothing", async (_title, sentText, range) => {
    const r = await reviewer(sentText);
    const answer = await call(r, "POST", `/api/portal/review/${r.request}/comments`, {
      body: "a note",
      anchor: range,
    });
    expect([answer.status, (await body(answer)).error?.code]).toEqual([400, "validation_failed"]);
    const stored = await fx.admin(
      async (client) =>
        (
          await client.query("SELECT count(*)::int AS n FROM app.content_comments WHERE post_id = $1", [
            r.post,
          ])
        ).rows[0].n,
    );
    expect(stored).toBe(0);
  });
});

describe("the portal comment limits", () => {
  it("comments are limited to 30 an hour per grant and per IP, and the default challenge refuses past the limit", async () => {
    const one = await reviewer();
    for (let n = 0; n < 30; n += 1) {
      expect(
        (
          await call(
            one,
            "POST",
            `/api/portal/review/${one.request}/comments`,
            { body: `note ${n}` },
            freshPeer(),
          )
        ).status,
      ).toBe(200);
    }
    const byGrant = await call(
      one,
      "POST",
      `/api/portal/review/${one.request}/comments`,
      { body: "one too many" },
      freshPeer(),
    );
    expect([byGrant.status, (await body(byGrant)).error?.code]).toEqual([429, "too_many_requests"]);
    expect(Number(byGrant.headers.get("retry-after"))).toBeGreaterThan(0);

    const [a, b] = [await reviewer(), await reviewer()];
    const peer = freshPeer();
    for (let n = 0; n < 30; n += 1) {
      const who = n % 2 === 0 ? a : b;
      expect(
        (await call(who, "POST", `/api/portal/review/${who.request}/comments`, { body: `note ${n}` }, peer))
          .status,
      ).toBe(200);
    }
    const byIp = await call(
      a,
      "POST",
      `/api/portal/review/${a.request}/comments`,
      { body: "one too many" },
      peer,
    );
    expect([byIp.status, (await body(byIp)).error?.code]).toEqual([429, "too_many_requests"]);
    const stored = await fx.admin(
      async (client) =>
        (
          await client.query("SELECT count(*)::int AS n FROM app.content_comments WHERE post_id = ANY ($1)", [
            [one.post, a.post, b.post],
          ])
        ).rows[0].n,
    );
    expect(stored).toBe(60);
  });
});

describe("the comment challenge past the limit", () => {
  const useUp = async (r: Reviewer) => {
    for (let n = 0; n < 30; n += 1) {
      await call(r, "POST", `/api/portal/review/${r.request}/comments`, { body: `note ${n}` }, freshPeer());
    }
  };
  const extra = (r: Reviewer) =>
    call(r, "POST", `/api/portal/review/${r.request}/comments`, { body: "one more" }, freshPeer());

  it.each([
    ["lets the comment in when the challenge says yes", true, 200, 31],
    ["answers 429 when the challenge says no", false, 429, 30],
  ])("%s", async (_title, verdict, status, stored) => {
    const r = await reviewer();
    await useUp(r);
    const asked: string[] = [];
    letThrough = (who) => {
      asked.push(who.grantId);
      return verdict;
    };
    try {
      expect((await extra(r)).status).toBe(status);
    } finally {
      letThrough = undefined;
    }
    expect(asked).toEqual([r.world.grant]);
    const kept = await fx.admin(
      async (client) =>
        (
          await client.query("SELECT count(*)::int AS n FROM app.content_comments WHERE post_id = $1", [
            r.post,
          ])
        ).rows[0].n,
    );
    expect(kept).toBe(stored);
  });
});

describe("the portal reads", () => {
  it("a read and a media request spend neither portal_read nor a decide token", async () => {
    const r = await reviewer();
    for (const path of ["/api/portal/shell", "/api/portal/review", `/api/portal/review/${r.request}`]) {
      expect((await call(r, "GET", path, undefined, "192.0.2.250")).status).toBe(200);
    }
    expect(
      (await call(r, "GET", `/api/portal/media/${randomUUID()}/thumb`, undefined, "192.0.2.250")).status,
    ).toBeGreaterThanOrEqual(400);
    expect([
      await bucketTokens(fx, "portal_read", "192.0.2.250"),
      await bucketTokens(fx, "portal_decide", r.world.grant),
    ]).toEqual([undefined, undefined]);
  });
});

const BYTES = Buffer.from("not a real picture, only bytes");

// Plants a ready medium with a thumbnail whose stored body is `stored` and whose recorded size is `recorded`.
async function plantThumb(r: Reviewer, stored: Buffer, recorded: number) {
  const media = randomUUID();
  const key = `ws/${r.world.ws}/${media}/thumb`;
  await createFsDriver(storageDir).put(key, new Blob([new Uint8Array(stored)]).stream(), 1_000_000);
  await fx.admin(async (client) => {
    await client.query(
      `INSERT INTO app.media_assets (id, workspace_id, object_key, file_name, mime, byte_size, sha256, state, source, created_by)
         VALUES ($1, $2, $3, 'a.png', 'image/png', 10, $4, 'ready', 'upload', $5)`,
      [media, r.world.ws, `ws/${r.world.ws}/${media}`, createHash("sha256").update(media).digest(), owner],
    );
    await client.query(
      `INSERT INTO app.media_derivatives (workspace_id, media_id, profile, object_key, state, sha256, byte_size)
         VALUES ($1, $2, 'thumb', $3, 'ready', $4, $5)`,
      [r.world.ws, media, key, createHash("sha256").update(stored).digest(), recorded],
    );
    await client.query(
      `UPDATE app.post_versions SET snapshot = jsonb_set(snapshot, '{draft,variants,0,media}', $2::jsonb)
         WHERE id = $1`,
      [r.version, JSON.stringify([{ media_id: media }])],
    );
  });
  return media;
}

describe("portal media of a covered post", () => {
  it("serves a covered thumbnail as an image that cannot run as a page", async () => {
    const r = await reviewer();
    const media = await plantThumb(r, BYTES, BYTES.length);
    const answer = await call(r, "GET", `/api/portal/media/${media}/thumb`);
    expect(answer.status).toBe(200);
    expect(
      ["content-type", "x-content-type-options", "content-security-policy"].map((name) =>
        answer.headers.get(name),
      ),
    ).toEqual(["image/webp", "nosniff", "sandbox"]);
    expect(Buffer.from(await answer.arrayBuffer()).equals(BYTES)).toBe(true);
  });

  it("answers 304 to its own ETag, and a revoked grant gets none", async () => {
    const r = await reviewer();
    const media = await plantThumb(r, BYTES, BYTES.length);
    const first = await call(r, "GET", `/api/portal/media/${media}/thumb`);
    const ask = () =>
      fx.request(`/api/portal/media/${media}/thumb`, {
        headers: { cookie: r.cookie ?? "", "if-none-match": first.headers.get("etag") ?? "" },
      });
    const again = await ask();
    expect([again.status, await again.text(), again.headers.get("cache-control")]).toEqual([
      304,
      "",
      "private, no-cache",
    ]);
    await fx.admin((client) =>
      client.query("UPDATE app.portal_grants SET revoked_at = now() WHERE id = $1", [r.world.grant]),
    );
    expect((await ask()).status).toBe(401);
  });

  it("refuses a thumbnail whose stored body is not the size on record, as it refuses a missing one", async () => {
    const r = await reviewer();
    const media = await plantThumb(r, BYTES, BYTES.length - 5);
    const answer = await call(r, "GET", `/api/portal/media/${media}/thumb`);
    expect([answer.status, (await body(answer)).error?.code]).toEqual([404, "not_found"]);
  });
});

describe("portal media asked for in parts", () => {
  it("answers a byte range with that part alone, as a video player asks for it", async () => {
    const r = await reviewer();
    const media = await plantThumb(r, BYTES, BYTES.length);
    const answer = await fx.request(`/api/portal/media/${media}/thumb`, {
      headers: { cookie: r.cookie ?? "", range: "bytes=4-8" },
    });
    expect(
      ["content-range", "content-length", "x-content-type-options", "cache-control"].map((name) =>
        answer.headers.get(name),
      ),
    ).toEqual([`bytes 4-8/${BYTES.length}`, "5", "nosniff", "private, no-cache"]);
    expect(answer.status).toBe(206);
    expect(Buffer.from(await answer.arrayBuffer()).equals(BYTES.subarray(4, 9))).toBe(true);
  });

  it("answers a part of a video's playable copy as that video type", async () => {
    const r = await reviewer();
    const media = await plantThumb(r, BYTES, BYTES.length);
    const key = `ws/${r.world.ws}/${media}/stripped`;
    await createFsDriver(storageDir).put(key, new Blob([new Uint8Array(BYTES)]).stream(), 1_000_000);
    await fx.admin(async (client) => {
      await client.query("UPDATE app.media_assets SET mime = 'video/mp4' WHERE id = $1", [media]);
      await client.query(
        `INSERT INTO app.media_derivatives (workspace_id, media_id, profile, object_key, state, sha256, byte_size)
         VALUES ($1, $2, 'stripped', $3, 'ready', $4, $5)`,
        [r.world.ws, media, key, createHash("sha256").update(BYTES).digest(), BYTES.length],
      );
    });
    const answer = await fx.request(`/api/portal/media/${media}/stripped`, {
      headers: { cookie: r.cookie ?? "", range: "bytes=4-8" },
    });
    expect([answer.status, answer.headers.get("content-type")]).toEqual([206, "video/mp4"]);
    expect(Buffer.from(await answer.arrayBuffer()).equals(BYTES.subarray(4, 9))).toBe(true);
  });

  it("refuses a medium outside the grant when a range is asked of it", async () => {
    const mine = await reviewer();
    const media = await plantThumb(await reviewer(), BYTES, BYTES.length);
    const answer = await fx.request(`/api/portal/media/${media}/thumb`, {
      headers: { cookie: mine.cookie ?? "", range: "bytes=0-3" },
    });
    expect([answer.status, (await body(answer)).error?.code]).toEqual([404, "not_found"]);
  });
});

describe("portal media", () => {
  it("serves no original and answers an id outside the grant as it answers an unknown id", async () => {
    const mine = await reviewer();
    const theirs = await reviewer();
    const outside = randomUUID();
    await fx.admin((client) =>
      client.query(
        `INSERT INTO app.media_assets (id, workspace_id, object_key, file_name, mime, byte_size, sha256, state, source, created_by)
         VALUES ($1, $2, $3, 'a.png', 'image/png', 10, $4, 'ready', 'upload', $5)`,
        [
          outside,
          theirs.world.ws,
          `ws/${theirs.world.ws}/${outside}`,
          createHash("sha256").update(outside).digest(),
          owner,
        ],
      ),
    );
    const original = await call(mine, "GET", `/api/portal/media/${outside}/original`);
    const foreign = await call(mine, "GET", `/api/portal/media/${outside}/thumb`);
    const unknown = await call(mine, "GET", `/api/portal/media/${randomUUID()}/thumb`);
    expect([original.status, (await body(original)).error?.code]).toEqual([400, "validation_failed"]);
    expect([foreign.status, await body(foreign)]).toEqual([unknown.status, await body(unknown)]);
    expect(foreign.status).toBeGreaterThanOrEqual(400);
  });
});
