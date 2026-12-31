import { createHash, randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SealedSecret } from "@shoutory/core/crypto";
import { manifestSchema } from "@shoutory/provider-sdk/manifest";
import { fixtureOAuthManifest } from "@shoutory/testkit/fixture-oauth/manifest";
import { createFixtureAdapter } from "@shoutory/testkit/fixture-provider/adapter";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { createFsDriver } from "../../src/storage/fs-driver.js";
import { leaks } from "../support/canary.js";
import { bucketTokens, cookieNamed, DEVICE_COOKIE, newToken, plantPortal } from "../support/portal.js";
import {
  CANARY,
  drainBucket,
  plantShare,
  plantShared,
  postShareOpen,
  SHARE_CALENDAR,
  SHARE_COMMENT,
  SHARE_MEDIA,
  SHARE_PREVIEW,
  type ShareKind,
  type ShareWorld,
  shareCall,
} from "../support/share.js";
import { recordStatements } from "../support/statements.js";
import {
  addWorkspaceMember,
  seedChannel,
  seedOrganization,
  seedWorkspace,
  signedUser,
  unique,
} from "../support/tenancy.js";
import { type Fixture, freshPeer, PEPPER, startFixture } from "./auth/harness.js";

let fx: Fixture;
let org: string;
let owner: string;
let storageDir: string;
let store: ReturnType<typeof createFsDriver>;
let letThrough: ((who: { grantId: string; clientAddress: string }) => boolean) | undefined;
beforeAll(async () => {
  storageDir = await mkdtemp(join(tmpdir(), "shoutory-share-"));
  store = createFsDriver(storageDir);
  fx = await startFixture({
    commentChallenge: async (who) => letThrough?.(who) ?? false,
    storage: store,
    channels: {
      providers: {
        fixture_oauth: {
          adapter: createFixtureAdapter({ baseUrl: "http://127.0.0.1:1", clientId: "c" }),
          manifest: manifestSchema.parse({
            ...fixtureOAuthManifest,
            providerDefault: { max_length: 280, sensitive: false, tag: "x" },
            warningSetting: "tag",
            sensitiveSetting: "sensitive",
          }),
        },
      },
      fetch,
      pepper: new SealedSecret(PEPPER),
    },
  });
  const founder = await signedUser(fx, "share-routes");
  owner = founder.id;
  org = await seedOrganization(fx, founder.id);
}, 60_000);
afterAll(async () => {
  await fx.close();
  await rm(storageDir, { recursive: true, force: true });
});

const RANGE = () => {
  const from = new Date(Date.now() - 86_400_000).toISOString();
  const to = new Date(Date.now() + 5 * 86_400_000).toISOString();
  return `${SHARE_CALENDAR}?from=${encodeURIComponent(from)}&to=${encodeURIComponent(to)}`;
};

// A client that has opened its link: the device cookie the open answer set.
async function opened(w: ShareWorld, peer = freshPeer()): Promise<string> {
  const { response } = await postShareOpen(fx, w.token, w.kind, { peer });
  const device = cookieNamed(response, DEVICE_COOKIE)?.value;
  if (!device) throw new Error(`the ${w.kind} link did not open`);
  return `${DEVICE_COOKIE}=${device}`;
}
const shown = async (kind: ShareKind, extra: { opState?: string } = {}) => {
  const ws = await seedWorkspace(fx, org);
  const content = await plantShared(fx, org, owner, { workspace: ws, ...extra });
  const share = await plantShare(fx, ws, owner, kind, {
    ...(kind === "preview" ? { item: { post: content.post, version: content.version } } : {}),
  });
  return { content, share };
};

describe("what a share answer carries", () => {
  it.each(["calendar", "preview"] as const)(
    "canary fields planted on post, channel, settings, org, a hold reason, an author id, an operation state, an unapproved newer version, a team comment, a label and a campaign id never appear in a %s answer",
    async (kind) => {
      const { content, share } = await shown(kind, { opState: "needs_human" });
      const cookie = await opened(share);
      const answer = await shareCall(fx, cookie, "GET", kind === "calendar" ? RANGE() : SHARE_PREVIEW);
      expect(answer.status).toBe(200);
      const text = await answer.text();
      expect(text).toContain("hello dispatch");
      expect(Object.values(CANARY).filter((value) => text.includes(value))).toEqual([]);
      const ids = [
        content.ws,
        content.post,
        content.version,
        content.variant,
        content.channel,
        content.author,
        share.link,
        org,
      ];
      expect(ids.filter((id) => text.includes(id))).toEqual([]);
      expect(
        ["needs_human", "held_queue_paused", "held_media"].filter((word) => text.includes(word)),
      ).toEqual([]);
    },
  );

  it("share URL and every answer carry no row id", async () => {
    const { content } = await shown("preview");
    const admin = await signedUser(fx, "share-url");
    await addWorkspaceMember(fx, content.ws, admin.id, "admin");
    const made = await shareCall(fx, admin.cookie, "POST", `/api/v1/workspaces/${content.ws}/share-links`, {
      kind: "preview",
      post_id: content.post,
      expires_in_days: 14,
    });
    expect(made.status).toBe(201);
    const text = await made.text();
    const url = String((JSON.parse(text) as { data: { url: string } }).data.url);
    expect([content.ws, content.post, content.version].filter((id) => url.includes(id))).toEqual([]);
    expect(new URL(url, "https://app.example.test").hash).toMatch(/^#token=[A-Za-z0-9_-]{43}$/);
  });
});

describe("what a share answer says of AI", () => {
  it.each(["calendar", "preview"] as const)("a %s answer does not carry the AI mark", async (kind) => {
    const { content, share } = await shown(kind);
    const mark = { level: "full", generation_ids: [randomUUID()] };
    await fx.admin(async (client) => {
      await client.query(
        `UPDATE app.post_versions SET snapshot = jsonb_set(snapshot, '{draft,variants,0,ai_assisted}', $2::jsonb)
         WHERE id = $1`,
        [content.version, JSON.stringify(mark)],
      );
      await client.query("UPDATE app.post_variants SET ai_assisted = $2::jsonb WHERE id = $1", [
        content.variant,
        JSON.stringify(mark),
      ]);
    });
    // A member sees the mark, so the answer below has it to leave out.
    const member = await signedUser(fx, "share-mark-reader");
    await addWorkspaceMember(fx, content.ws, member.id, "admin");
    const seen = await fx.request(`/api/v1/workspaces/${content.ws}/posts/${content.post}`, {
      headers: { cookie: member.cookie },
    });
    expect(await seen.json()).toMatchObject({ data: { variants: [{ ai_assisted: mark }] } });
    const cookie = await opened(share);
    const answer = await shareCall(fx, cookie, "GET", kind === "calendar" ? RANGE() : SHARE_PREVIEW);
    expect(answer.status).toBe(200);
    const text = await answer.text();
    expect(text).toContain("hello dispatch");
    expect(text).not.toContain("ai_assisted");
    expect(text).not.toContain(mark.generation_ids[0]);
  });
});

describe("a post that changed after it was shared", () => {
  it("a preview still answers after a channel was added to the post, and shows only the pinned channel", async () => {
    const { content, share } = await shown("preview");
    const cookie = await opened(share);
    const added = await seedChannel(fx, content.ws, "connected", unique("share-added"), "fixture_oauth");
    await fx.admin((client) =>
      client.query(
        "INSERT INTO app.post_variants (workspace_id, post_id, channel_id, schedule_state) VALUES ($1, $2, $3, 'draft')",
        [content.ws, content.post, added],
      ),
    );
    const answer = await shareCall(fx, cookie, "GET", SHARE_PREVIEW);
    expect(answer.status).toBe(200);
    const body = (await answer.json()) as { data: { variants: unknown[] } };
    expect(body.data.variants).toHaveLength(1);
  });
});

describe("a token that is not in the fragment", () => {
  it("a token in a query or path is refused, not consumed and logged redacted", async () => {
    const { share } = await shown("preview");
    const asked = [
      await fx.request(`${SHARE_PREVIEW}?token=${share.token}`),
      await fx.request(`${SHARE_PREVIEW}/${share.token}`),
      await fx.request(`/api/share/open?token=${share.token}`, {
        body: { token: share.token, kind: "preview", nonce: "x", remember: false },
      }),
    ];
    expect(asked.map((answer) => answer.status >= 400)).toEqual([true, true, true]);
    const stored = await fx.admin((c) =>
      c.query("SELECT consumed_at FROM app.share_links WHERE id = $1", [share.link]),
    );
    expect(stored.rows[0]?.consumed_at).toBeNull();
    expect(fx.logged.some((line) => line.includes("/api/share/"))).toBe(true);
    expect(leaks(fx.logged.join("\n"), [share.token])).toEqual([]);
  });

  it.each([
    ["no nonce in the body", { nonce: null }],
    ["a wrong nonce", { nonce: "not-the-nonce" }],
    ["no nonce cookie", { cookieNonce: false }],
  ] as const)("a POST with %s does not consume the link", async (_title, how) => {
    const { share } = await shown("preview");
    const { response } = await postShareOpen(fx, share.token, "preview", how);
    expect(response.status).toBeGreaterThanOrEqual(400);
    const stored = await fx.admin((c) =>
      c.query("SELECT consumed_at FROM app.share_links WHERE id = $1", [share.link]),
    );
    expect(stored.rows[0]?.consumed_at).toBeNull();
  });
});

describe("cross-kind sessions", () => {
  it("a calendar session gets 401 on every portal review route and on preview routes; a preview session on calendar and review routes; a review session on share routes", async () => {
    const calendar = await shown("calendar");
    const preview = await shown("preview");
    const calendarCookie = await opened(calendar.share);
    const previewCookie = await opened(preview.share);
    const review = await plantPortal(fx, org, owner, { state: "consumed" });
    const reviewCookie = `${DEVICE_COOKIE}=${review.device}`;
    const reviewRoutes = [
      ["GET", "/api/portal/shell"],
      ["GET", "/api/portal/review"],
      ["GET", `/api/portal/review/${randomUUID()}`],
      ["POST", `/api/portal/review/${randomUUID()}/decide`],
      ["GET", `/api/portal/review/${randomUUID()}/comments`],
      ["POST", `/api/portal/review/${randomUUID()}/comments`],
      ["GET", `/api/portal/media/${randomUUID()}/thumb`],
    ] as const;
    const previewRoutes = [
      ["GET", SHARE_PREVIEW],
      ["POST", SHARE_COMMENT],
      ["GET", `${SHARE_MEDIA}/${randomUUID()}/thumb`],
    ] as const;
    const bodyOf = (path: string) =>
      path.endsWith("/decide")
        ? { decision: "approve", name: "A Client", email: "client@example.test" }
        : path.endsWith("/comments") || path === SHARE_COMMENT
          ? { body: "a note", ...(path === SHARE_COMMENT ? { name: "A Visitor" } : {}) }
          : undefined;
    const statuses = async (cookie: string, routes: readonly (readonly [string, string])[]) =>
      Promise.all(
        routes.map(
          async ([method, path]) =>
            (await shareCall(fx, cookie, method, path, method === "POST" ? bodyOf(path) : undefined)).status,
        ),
      );
    expect(await statuses(calendarCookie, [...reviewRoutes, ...previewRoutes])).toEqual(
      Array(reviewRoutes.length + previewRoutes.length).fill(401),
    );
    expect(await statuses(previewCookie, [...reviewRoutes, ["GET", RANGE()]])).toEqual(
      Array(reviewRoutes.length + 1).fill(401),
    );
    expect(await statuses(reviewCookie, [["GET", RANGE()], ...previewRoutes])).toEqual(
      Array(previewRoutes.length + 1).fill(401),
    );
    for (const cookie of [calendarCookie, previewCookie]) {
      const probe = await shareCall(fx, cookie, "GET", "/api/portal/session");
      expect(((await probe.json()) as { data: { state: string } }).data.state).toBe("none");
    }
    const own = await shareCall(fx, reviewCookie, "GET", "/api/portal/session");
    expect(((await own.json()) as { data: { state: string } }).data.state).toBe("ready");
  });
});

describe("calendar devices", () => {
  it("a second calendar device replaces the first, whose cookie then gets 401", async () => {
    const { share } = await shown("calendar");
    const first = await opened(share);
    const second = await opened(share);
    expect((await shareCall(fx, second, "GET", RANGE())).status).toBe(200);
    expect((await shareCall(fx, first, "GET", RANGE())).status).toBe(401);
  });

  it.each([
    ["more than 62 days", 0, 63],
    ["an end before the start", 5, 1],
  ])("a range of %s answers 400, and a good one says it is not cut", async (_name, fromDays, toDays) => {
    const { share } = await shown("calendar");
    const cookie = await opened(share);
    const at = (days: number) => encodeURIComponent(new Date(Date.now() + days * 86_400_000).toISOString());
    const bad = await shareCall(fx, cookie, "GET", `${SHARE_CALENDAR}?from=${at(fromDays)}&to=${at(toDays)}`);
    expect(bad.status).toBe(400);
    const good = (await (await shareCall(fx, cookie, "GET", RANGE())).json()) as {
      data: { truncated: boolean };
    };
    expect(good.data.truncated).toBe(false);
  });
});

describe("dead links answer alike", () => {
  it("unknown, revoked, expired and wrong-kind tokens answer identically in status, body and statement count", async () => {
    const live = await shown("preview");
    const revoked = await plantShare(fx, live.content.ws, owner, "preview", {
      state: "revoked",
      item: { post: live.content.post, version: live.content.version },
    });
    const expired = await plantShare(fx, live.content.ws, owner, "preview", {
      state: "expired",
      item: { post: live.content.post, version: live.content.version },
    });
    const asked: [string, ShareKind][] = [
      [newToken(), "preview"],
      [revoked.token, "preview"],
      [expired.token, "preview"],
      [live.share.token, "calendar"],
    ];
    const seen = [];
    for (const [token, kind] of asked) {
      const recorder = recordStatements([fx.db.pool("app")]);
      const { response, body } = await postShareOpen(fx, token, kind);
      recorder.stop();
      seen.push({
        status: response.status,
        body,
        statements: recorder.texts.map((text) => text.replaceAll(/\s+/g, " ")),
      });
    }
    expect(seen[0]?.body.data?.state).toBe("dead");
    expect(new Set(seen.map((one) => JSON.stringify(one))).size).toBe(1);
  });

  it("a valid link of an archived workspace answers unavailable, apart from dead", async () => {
    const { content, share } = await shown("preview");
    await fx.admin((c) =>
      c.query("UPDATE app.workspaces SET archived_at = now() WHERE id = $1", [content.ws]),
    );
    const { body } = await postShareOpen(fx, share.token, "preview");
    expect(body.data?.state).toBe("unavailable");
    const stored = await fx.admin((c) =>
      c.query("SELECT consumed_at FROM app.share_links WHERE id = $1", [share.link]),
    );
    expect(stored.rows[0]?.consumed_at).toBeNull();
  });
});

describe("the open throttle", () => {
  it("a successful open refunds its tokens, and a consumed preview reopened with its own cookie charges nothing", async () => {
    const { share } = await shown("preview");
    const peer = freshPeer();
    const first = await postShareOpen(fx, share.token, "preview", { peer });
    expect(first.body.data?.state).toBe("opened");
    expect(await bucketTokens(fx, "share_link", share.token)).toBe(5);
    const device = cookieNamed(first.response, DEVICE_COOKIE)?.value ?? "";
    const again = await postShareOpen(fx, share.token, "preview", { peer, device });
    expect(again.body.data?.state).toBe("opened");
    expect(await bucketTokens(fx, "share_link", share.token)).toBe(5);
  });

  it("share_ip and share_link trip on failures, and the drained take audits share.link_locked", async () => {
    const { share } = await shown("preview");
    await fx.admin((c) =>
      c.query("UPDATE app.share_links SET revoked_at = now() WHERE id = $1", [share.link]),
    );
    const answers: number[] = [];
    for (let at = 0; at < 6; at += 1)
      answers.push((await postShareOpen(fx, share.token, "preview", { peer: freshPeer() })).response.status);
    expect(answers).toEqual([200, 200, 200, 200, 200, 429]);
    const locked = await fx.admin((c) =>
      c.query("SELECT 1 FROM app.audit_logs WHERE action = 'share.link_locked' AND resource_id = $1", [
        share.link,
      ]),
    );
    expect(locked.rowCount).toBe(1);
    const guesser = freshPeer();
    const statuses: number[] = [];
    for (let at = 0; at < 11; at += 1)
      statuses.push((await postShareOpen(fx, newToken(), "calendar", { peer: guesser })).response.status);
    expect(statuses.slice(0, 10)).toEqual(Array(10).fill(200));
    expect(statuses[10]).toBe(429);
  });
});

describe("preview comments", () => {
  it("are limited per IP and per link; a challenge hook yes lets in and no answers 429", async () => {
    const send = async (_w: ShareWorld, cookie: string, peer: string) =>
      (await shareCall(fx, cookie, "POST", SHARE_COMMENT, { body: "a preview note", name: "Sam" }, peer))
        .status;
    const peerA = freshPeer();
    const a = (await shown("preview")).share;
    const cookieA = await opened(a, peerA);
    expect(await send(a, cookieA, peerA)).toBe(201);
    await drainBucket(fx, "share_comment", a.link);
    letThrough = undefined;
    expect(await send(a, cookieA, freshPeer())).toBe(429);
    letThrough = () => true;
    expect(await send(a, cookieA, freshPeer())).not.toBe(429);
    const b = (await shown("preview")).share;
    const peerB = freshPeer();
    const cookieB = await opened(b, peerB);
    expect(await send(b, cookieB, peerB)).toBe(201);
    await drainBucket(fx, "share_comment", peerB);
    letThrough = undefined;
    const c = (await shown("preview")).share;
    const cookieC = await opened(c, peerB);
    expect(await send(c, cookieC, peerB)).toBe(429);
    letThrough = () => false;
    expect(await send(c, cookieC, peerB)).toBe(429);
    letThrough = undefined;
  });

  it("stores a second comment on a link, and the member list marks them as from a share link", async () => {
    const { content, share } = await shown("preview");
    const cookie = await opened(share);
    for (const body of ["first", "second"]) {
      const sent = await shareCall(fx, cookie, "POST", SHARE_COMMENT, { body, name: "Sam" }, freshPeer());
      expect(sent.status).toBe(201);
    }
    const member = await signedUser(fx, "share-comment-member");
    await addWorkspaceMember(fx, content.ws, member.id, "editor");
    const listed = await shareCall(
      fx,
      member.cookie,
      "GET",
      `/api/v1/workspaces/${content.ws}/posts/${content.post}/comments`,
    );
    const rows = ((await listed.json()) as { data: { author_kind: string; author_id?: string }[] }).data;
    expect(rows.filter((row) => row.author_kind === "share")).toHaveLength(2);
    expect(rows.some((row) => "author_id" in row)).toBe(false);
  });
});

describe("the name a preview visitor types", () => {
  const send = (cookie: string, body: unknown) =>
    shareCall(fx, cookie, "POST", SHARE_COMMENT, body, freshPeer());
  const codeOf = async (answer: Response) =>
    ((await answer.json()) as { error?: { code: string } }).error?.code;
  const listed = async (workspace: string, post: string) => {
    const member = await signedUser(fx, "share-name-member");
    await addWorkspaceMember(fx, workspace, member.id, "editor");
    const path = `/api/v1/workspaces/${workspace}/posts/${post}/comments`;
    const answer = await shareCall(fx, member.cookie, "GET", path);
    const { data } = (await answer.json()) as {
      data: { author_kind: string; author_name: string | null; body: string }[];
    };
    return data.filter((row) => row.author_kind === "share");
  };

  it("with markup in it is stored and listed as the text that was typed", async () => {
    const { content, share } = await shown("preview");
    const name = '<img src=x onerror="a()">';
    const answer = await send(await opened(share), { body: "a note", name });
    expect(answer.status).toBe(201);
    expect((await listed(content.ws, content.post)).map((row) => [row.author_name, row.body])).toEqual([
      [name, "a note"],
    ]);
  });

  it.each([
    ["no name", {}],
    ["a blank name", { name: "   " }],
    ["a name over 80 characters", { name: "n".repeat(81) }],
  ])("a comment with %s is refused and nothing is stored", async (_title, extra) => {
    const { content, share } = await shown("preview");
    const answer = await send(await opened(share), { body: "a note", ...extra });
    expect(await codeOf(answer)).toBe("validation_failed");
    expect(await listed(content.ws, content.post)).toEqual([]);
  });

  it("a team-only comment and its name never come back through the link", async () => {
    const { content, share } = await shown("preview");
    const cookie = await opened(share);
    const answer = await send(cookie, { body: "canary-note-1", name: "canary-name-1" });
    expect(answer.status).toBe(201);
    expect(await listed(content.ws, content.post)).toHaveLength(1);
    const view = await (await shareCall(fx, cookie, "GET", SHARE_PREVIEW)).text();
    expect(leaks(view, ["canary-note-1", "canary-name-1"])).toEqual([]);
  });
});

const BYTES = Buffer.from("not a real picture, only bytes");
async function plantThumb(w: { ws: string; post: string; version: string }, recorded: number) {
  const media = randomUUID();
  const key = `ws/${w.ws}/${media}/thumb`;
  await createFsDriver(storageDir).put(key, new Blob([new Uint8Array(BYTES)]).stream(), 1_000_000);
  await fx.admin(async (client) => {
    await client.query(
      `INSERT INTO app.media_assets (id, workspace_id, object_key, file_name, mime, byte_size, sha256, state, source, created_by)
       VALUES ($1, $2, $3, 'a.png', 'image/png', 10, $4, 'ready', 'upload', $5)`,
      [media, w.ws, `ws/${w.ws}/${media}`, createHash("sha256").update(media).digest(), owner],
    );
    await client.query(
      `INSERT INTO app.media_derivatives (workspace_id, media_id, profile, object_key, state, sha256, byte_size)
       VALUES ($1, $2, 'thumb', $3, 'ready', $4, $5)`,
      [w.ws, media, key, createHash("sha256").update(BYTES).digest(), recorded],
    );
    await client.query(
      `UPDATE app.post_versions SET snapshot = jsonb_set(snapshot, '{draft,variants,0,media}', $2::jsonb)
       WHERE id = $1`,
      [w.version, JSON.stringify([{ media_id: media, alt_text: null, crop: null }])],
    );
  });
  return media;
}

// Makes the planted medium a video, with a playable copy that holds the same bytes.
async function plantVideo(ws: string, media: string): Promise<void> {
  const key = `ws/${ws}/${media}/stripped`;
  await createFsDriver(storageDir).put(key, new Blob([new Uint8Array(BYTES)]).stream(), 1_000_000);
  await fx.admin(async (client) => {
    await client.query("UPDATE app.media_assets SET mime = 'video/mp4' WHERE id = $1", [media]);
    await client.query(
      `INSERT INTO app.media_derivatives (workspace_id, media_id, profile, object_key, state, sha256, byte_size)
       VALUES ($1, $2, 'stripped', $3, 'ready', $4, $5)`,
      [ws, media, key, createHash("sha256").update(BYTES).digest(), BYTES.length],
    );
  });
}

// The copy `fit-9-9`, which the shared version is made to name, and `fit-8-8`, which it does not.
async function plantFitted(w: { ws: string; version: string }, media: string): Promise<void> {
  await fx.admin(async (client) => {
    for (const profile of ["fit-9-9", "fit-8-8"])
      await client.query(
        `INSERT INTO app.media_derivatives (workspace_id, media_id, profile, object_key, state, sha256, byte_size)
         VALUES ($1::uuid, $2::uuid, $3::text, 'ws/' || $1::text || '/' || $2::text || '/1/' || $3::text, 'ready', $4, $5)`,
        [w.ws, media, profile, createHash("sha256").update(BYTES).digest(), BYTES.length],
      );
    await client.query(
      `UPDATE app.post_versions SET snapshot = jsonb_set(snapshot, '{resolved,variants,0,fit}', $2::jsonb) WHERE id = $1`,
      [w.version, JSON.stringify({ [media]: "fit-9-9" })],
    );
  });
  const bytes = new Blob([new Uint8Array(BYTES)]).stream();
  await createFsDriver(storageDir).put(`ws/${w.ws}/${media}/1/fit-9-9`, bytes, 1_000_000);
}

describe("share media a browser already holds", () => {
  it("answers 304 to its own ETag, and a revoked link gets none", async () => {
    const { content, share } = await shown("preview");
    const cookie = await opened(share);
    const media = await plantThumb(content, BYTES.length);
    const ask = (etag: string) =>
      fx.request(`${SHARE_MEDIA}/${media}/thumb`, { headers: { cookie, "if-none-match": etag } });
    const first = await ask('"other"');
    const etag = first.headers.get("etag") ?? "";
    expect(first.status).toBe(200);
    const again = await ask(etag);
    expect([again.status, await again.text(), again.headers.get("etag")]).toEqual([304, "", etag]);
    await fx.admin((client) =>
      client.query("UPDATE app.share_links SET revoked_at = now() WHERE id = $1", [share.link]),
    );
    expect((await ask(etag)).status).toBe(401);
  });
});

describe("share media asked for in parts", () => {
  const part = (cookie: string, media: string, range: string) =>
    fx.request(`${SHARE_MEDIA}/${media}/thumb`, { headers: { cookie, range } });

  it("answers a byte range with that part alone, as a video player asks for it", async () => {
    const { content, share } = await shown("preview");
    const media = await plantThumb(content, BYTES.length);
    const answer = await part(await opened(share), media, "bytes=4-8");
    expect(
      ["content-range", "content-length", "x-content-type-options", "cache-control"].map((name) =>
        answer.headers.get(name),
      ),
    ).toEqual([`bytes 4-8/${BYTES.length}`, "5", "nosniff", "private, no-cache"]);
    expect(answer.status).toBe(206);
    expect(Buffer.from(await answer.arrayBuffer()).equals(BYTES.subarray(4, 9))).toBe(true);
  });

  it("answers a part of a video's playable copy as that video type", async () => {
    const { content, share } = await shown("preview");
    const media = await plantThumb(content, BYTES.length);
    await plantVideo(content.ws, media);
    const answer = await fx.request(`${SHARE_MEDIA}/${media}/stripped`, {
      headers: { cookie: await opened(share), range: "bytes=4-8" },
    });
    expect([answer.status, answer.headers.get("content-type")]).toEqual([206, "video/mp4"]);
    expect(Buffer.from(await answer.arrayBuffer()).equals(BYTES.subarray(4, 9))).toBe(true);
  });

  it("opens the stored object only for the part asked, never from its start to check it", async () => {
    const { content, share } = await shown("preview");
    const media = await plantThumb(content, BYTES.length);
    const cookie = await opened(share);
    const read = [vi.spyOn(store, "get"), vi.spyOn(store, "head")] as const;
    expect((await part(cookie, media, "bytes=4-8")).status).toBe(206);
    const [get, head] = read;
    expect([get.mock.calls.map((call) => call[1]), head.mock.calls]).toEqual([[{ start: 4, end: 8 }], []]);
    for (const spy of read) spy.mockRestore();
  });

  it("answers a HEAD of an object shorter than its record as missing", async () => {
    const { content, share } = await shown("preview");
    const media = await plantThumb(content, BYTES.length + 1);
    const answer = await fx.request(`${SHARE_MEDIA}/${media}/thumb`, {
      method: "HEAD",
      headers: { cookie: await opened(share) },
    });
    expect(answer.status).toBe(404);
  });

  it("refuses a medium the link does not show when a range is asked of it", async () => {
    const mine = await shown("preview");
    const theirs = await plantThumb((await shown("preview")).content, BYTES.length);
    const answer = await part(await opened(mine.share), theirs, "bytes=0-3");
    expect(answer.status).toBe(404);
  });
});

describe("share media of a smaller copy", () => {
  it("serves the one the shared version names, and no other", async () => {
    const { content, share } = await shown("preview");
    const cookie = await opened(share);
    const media = await plantThumb(content, BYTES.length);
    await plantFitted(content, media);
    const named = await shareCall(fx, cookie, "GET", `${SHARE_MEDIA}/${media}/fit-9-9`);
    expect([named.status, named.headers.get("content-type")]).toEqual([200, "image/png"]);
    expect((await shareCall(fx, cookie, "GET", `${SHARE_MEDIA}/${media}/fit-8-8`)).status).toBe(404);
    const copy = async () => {
      const answer = await shareCall(fx, cookie, "GET", "/api/share/preview");
      const body = (await answer.json()) as { data: { variants: { media: { copy?: object }[] }[] } };
      return body.data.variants[0]?.media[0]?.copy;
    };
    expect(await copy()).toEqual({ profile: "fit-9-9", ready: true });
    await fx.admin((client) =>
      client.query(
        "UPDATE app.media_derivatives SET state = 'pending' WHERE media_id = $1 AND profile = 'fit-9-9'",
        [media],
      ),
    );
    expect(await copy()).toEqual({ profile: "fit-9-9", ready: false });
  });
});

describe("share media of a link card", () => {
  it("serves the picture the shared version holds, and no other version's link does", async () => {
    const { content, share } = await shown("preview");
    const cookie = await opened(share);
    const media = await plantThumb(content, BYTES.length);
    const card = {
      uri: "https://a.example/x",
      title: "A page",
      description: "",
      image: { media_id: media, sha256: "ab".repeat(32) },
    };
    await fx.admin((client) =>
      client.query(
        `UPDATE app.post_versions SET snapshot = jsonb_set(jsonb_set(snapshot, '{draft,variants,0,media}', '[]'),
           '{draft,variants,0,card}', $2::jsonb) WHERE id = $1`,
        [content.version, JSON.stringify(card)],
      ),
    );
    expect((await shareCall(fx, cookie, "GET", `${SHARE_MEDIA}/${media}/thumb`)).status).toBe(200);
    expect(await (await shareCall(fx, cookie, "GET", "/api/share/preview")).text()).toContain(media);
    const other = await opened((await shown("preview")).share);
    expect((await shareCall(fx, other, "GET", `${SHARE_MEDIA}/${media}/thumb`)).status).toBe(404);
  });

  it("shows the warning, the sensitive mark and the card, and no other setting or digest", async () => {
    const { content, share } = await shown("preview");
    const cookie = await opened(share);
    const card = { uri: "https://a.example/x", title: "A page", description: "Its words" };
    const settings = { tag: "Plot ahead", sensitive: true, visibility: "private-canary" };
    await fx.admin((client) =>
      client.query(
        `UPDATE app.post_versions SET snapshot = jsonb_set(jsonb_set(snapshot, '{draft,variants,0,settings}',
           $2::jsonb), '{draft,variants,0,card}', $3::jsonb) WHERE id = $1`,
        [content.version, JSON.stringify(settings), JSON.stringify(card)],
      ),
    );
    const text = await (await shareCall(fx, cookie, "GET", "/api/share/preview")).text();
    const [variant] = (JSON.parse(text) as { data: { variants: Record<string, unknown>[] } }).data.variants;
    expect(variant).toMatchObject({ warning: "Plot ahead", sensitive: true, card });
    expect(text).not.toContain("private-canary");
    expect(text).not.toContain("visibility");
  });
});

describe("share media", () => {
  it("share media carries sandbox headers, nosniff, refuses an oversize body and a wrong kind", async () => {
    const { content, share } = await shown("preview");
    const cookie = await opened(share);
    const media = await plantThumb(content, BYTES.length);
    const ok = await shareCall(fx, cookie, "GET", `${SHARE_MEDIA}/${media}/thumb`);
    expect(ok.status).toBe(200);
    expect(
      ["content-type", "x-content-type-options", "content-security-policy"].map((name) =>
        ok.headers.get(name),
      ),
    ).toEqual(["image/webp", "nosniff", "sandbox"]);
    expect(Buffer.from(await ok.arrayBuffer()).equals(BYTES)).toBe(true);
    const other = await shown("preview");
    const otherCookie = await opened(other.share);
    const oversize = await plantThumb(other.content, BYTES.length - 5);
    expect((await shareCall(fx, otherCookie, "GET", `${SHARE_MEDIA}/${oversize}/thumb`)).status).toBe(404);
    expect((await shareCall(fx, otherCookie, "GET", `${SHARE_MEDIA}/${media}/thumb`)).status).toBe(404);
    expect(
      (await shareCall(fx, otherCookie, "GET", `${SHARE_MEDIA}/${media}/original`)).status,
    ).toBeGreaterThanOrEqual(400);
    const calendar = await shown("calendar");
    const calendarCookie = await opened(calendar.share);
    expect((await shareCall(fx, calendarCookie, "GET", `${SHARE_MEDIA}/${media}/thumb`)).status).toBe(401);
  });
});

describe("creating and revoking links", () => {
  it("the creation answer carries Cache-Control no-store, and the token canary is absent from logs, the list and the stored rows", async () => {
    const { content } = await shown("preview");
    const admin = await signedUser(fx, "share-create");
    await addWorkspaceMember(fx, content.ws, admin.id, "admin");
    const base = `/api/v1/workspaces/${content.ws}/share-links`;
    const made = await shareCall(fx, admin.cookie, "POST", base, {
      kind: "preview",
      post_id: content.post,
      expires_in_days: 14,
    });
    expect(made.status).toBe(201);
    expect(made.headers.get("cache-control")).toContain("no-store");
    const token = new URL(
      String(((await made.json()) as { data: { url: string } }).data.url),
      "https://app.example.test",
    ).hash.replace("#token=", "");
    const listed = await (await shareCall(fx, admin.cookie, "GET", base)).text();
    const stored = await fx.admin(async (client) =>
      JSON.stringify((await client.query("SELECT to_jsonb(l) AS row FROM app.share_links AS l")).rows),
    );
    const forms = [token, Buffer.from(token, "base64url").toString("hex")];
    expect(leaks(fx.logged.join("\n"), forms)).toEqual([]);
    expect(leaks(listed, forms)).toEqual([]);
    expect(leaks(stored, forms)).toEqual([]);
  });
});

describe("the key of a link", () => {
  it("a link created twice under one key is one link: the repeat is 409 idempotency_key_consumed, and no token is stored with the key", async () => {
    const { content } = await shown("preview");
    const admin = await signedUser(fx, "share-key");
    await addWorkspaceMember(fx, content.ws, admin.id, "admin");
    const path = `/api/v1/workspaces/${content.ws}/share-links`;
    const send = (headers: Record<string, string>) =>
      fx.request(path, {
        method: "POST",
        headers: { cookie: admin.cookie, ...headers },
        body: { kind: "preview", post_id: content.post, expires_in_days: 14 },
      });
    const count = () =>
      fx.admin(
        async (client) =>
          (
            await client.query("SELECT count(*)::int AS n FROM app.share_links WHERE workspace_id = $1", [
              content.ws,
            ])
          ).rows[0].n as number,
      );
    const before = await count();
    const headers = { "idempotency-key": "share-link-key-1" };
    const first = await send(headers);
    const token = new URL(
      String(((await first.json()) as { data: { url: string } }).data.url),
      "https://app.example.test",
    ).hash.replace("#token=", "");
    const repeat = await send(headers);
    const error = (await repeat.json()) as { error: { code: string; details: { reason: string } } };
    expect([first.status, repeat.status, error.error.code, error.error.details.reason]).toEqual([
      201,
      409,
      "conflict",
      "idempotency_key_consumed",
    ]);
    expect((await count()) - before).toBe(1);
    const keyed = await fx.admin(async (client) =>
      JSON.stringify((await client.query("SELECT to_jsonb(k) AS row FROM app.idempotency_keys AS k")).rows),
    );
    expect(leaks(keyed, [token, Buffer.from(token, "base64url").toString("hex")])).toEqual([]);
    const missing = await send({});
    expect([
      missing.status,
      ((await missing.json()) as { error: { details: { reason: string } } }).error.details.reason,
    ]).toEqual([400, "idempotency_key_required"]);
    expect((await count()) - before).toBe(1);
  });
});

describe("who may create a link", () => {
  it.each([
    ["owner", 201],
    ["admin", 201],
    ["editor", 403],
    ["approver", 403],
    ["viewer", 403],
  ] as const)("a %s creating a calendar link gets %i", async (role, status) => {
    const ws = await seedWorkspace(fx, org);
    const who = await signedUser(fx, `share-${role}`);
    await addWorkspaceMember(fx, ws, who.id, role);
    const answer = await shareCall(fx, who.cookie, "POST", `/api/v1/workspaces/${ws}/share-links`, {
      kind: "calendar",
      expires_in_days: 14,
    });
    expect(answer.status).toBe(status);
  });
});

const DAY = 86_400_000;
const windowOf = (fromDays?: number, toDays?: number) => {
  const query = new URLSearchParams();
  if (fromDays !== undefined) query.set("from", new Date(Date.now() + fromDays * DAY).toISOString());
  if (toDays !== undefined) query.set("to", new Date(Date.now() + toDays * DAY).toISOString());
  return `?${query}`;
};
const LISTED = () => windowOf(-1, 5);

const calendarPicture = (cookie: string, media: string, window = LISTED()) =>
  fx.request(`${SHARE_CALENDAR}/media/${media}${window}`, { headers: { cookie } });

// A calendar link, opened, whose one listed post holds a picture.
async function pictured() {
  const { content, share } = await shown("calendar");
  const media = await plantThumb(content, BYTES.length);
  return { content, share, media, cookie: await opened(share) };
}

// The frozen version's files, set to the ones named, in order.
const attach = (version: string, media: readonly string[]) =>
  fx.admin((client) =>
    client.query(
      `UPDATE app.post_versions SET snapshot = jsonb_set(snapshot, '{draft,variants,0,media}', $2::jsonb)
       WHERE id = $1`,
      [version, JSON.stringify(media.map((id) => ({ media_id: id, alt_text: null, crop: null })))],
    ),
  );

describe("the pictures of a calendar link", () => {
  it("a calendar link gets its post's picture, and never one of another workspace", async () => {
    const mine = await pictured();
    const theirs = await pictured();
    const listed = await (await shareCall(fx, mine.cookie, "GET", RANGE())).json();
    expect((listed as { data: { items: unknown[] } }).data.items).toMatchObject([{ media_id: mine.media }]);
    const served = await calendarPicture(mine.cookie, mine.media);
    expect([served.status, await served.text()]).toEqual([200, BYTES.toString()]);
    // The other link serves its own, so the file refused below is one that can be served.
    expect((await calendarPicture(theirs.cookie, theirs.media)).status).toBe(200);
    const foreign = await calendarPicture(mine.cookie, theirs.media);
    const unknown = await calendarPicture(mine.cookie, randomUUID());
    expect([foreign.status, unknown.status]).toEqual([404, 404]);
    const asOriginal = [
      await fx.request(`${SHARE_CALENDAR}/media/${mine.media}/original${LISTED()}`, {
        headers: { cookie: mine.cookie },
      }),
      await calendarPicture(mine.cookie, mine.media, `${LISTED()}&profile=original`),
    ];
    expect(asOriginal.map((answer) => answer.status)).toEqual([404, 400]);
  });
});

// Another post of the same workspace with its own picture, changed so that the calendar does not list its file.
async function unlistedBeside(ws: string, o: { opState?: string; change?: string }): Promise<string> {
  // The names the first post planted are unique in a workspace.
  await fx.admin(async (client) => {
    for (const table of ["app.queues", "app.labels", "app.campaigns"]) {
      await client.query(`UPDATE ${table} SET name = name || '-first' WHERE workspace_id = $1`, [ws]);
    }
  });
  const content = await plantShared(fx, org, owner, {
    workspace: ws,
    ...(o.opState ? { opState: o.opState } : {}),
  });
  const media = await plantThumb(content, BYTES.length);
  if (o.change) {
    await fx.admin((client) =>
      client.query(`UPDATE app.post_variants SET ${o.change} WHERE id = $1`, [content.variant]),
    );
  }
  return media;
}

describe("which posts the pictures of a calendar link come from", () => {
  it.each([
    ["outside the window", { change: "due_at = now() + interval '10 days'" }],
    ["a draft", { change: "schedule_state = 'draft'" }],
    ["a failed one", { opState: "failed" }],
    ["an unfrozen one", { change: "frozen_version_id = NULL" }],
  ])("nor of a post it does not list in the window asked for: %s", async (_title, how) => {
    const mine = await pictured();
    const unlisted = await unlistedBeside(mine.content.ws, how);
    expect((await calendarPicture(mine.cookie, mine.media)).status).toBe(200);
    expect((await calendarPicture(mine.cookie, unlisted)).status).toBe(404);
  });

  it("nor of a post it does not list in the window asked for: a deleted post's file", async () => {
    const mine = await pictured();
    const unlisted = await unlistedBeside(mine.content.ws, {});
    // Served while its post stands, so the refusal below is for the deletion.
    expect((await calendarPicture(mine.cookie, unlisted)).status).toBe(200);
    await fx.admin((client) =>
      client.query(
        `UPDATE app.posts SET deleted_at = now()
         WHERE id = (SELECT v.post_id FROM app.post_versions AS v
                     WHERE v.snapshot #>> '{draft,variants,0,media,0,media_id}' = $1)`,
        [unlisted],
      ),
    );
    expect((await calendarPicture(mine.cookie, unlisted)).status).toBe(404);
    expect((await calendarPicture(mine.cookie, mine.media)).status).toBe(200);
  });

  it("nor of a post it does not list in the window asked for: a newer unfrozen edit's file", async () => {
    const mine = await pictured();
    const newer = await fx.admin(
      async (client) =>
        (
          await client.query("SELECT current_version_id AS id FROM app.posts WHERE id = $1", [
            mine.content.post,
          ])
        ).rows[0].id as string,
    );
    const edited = await plantThumb({ ...mine.content, version: newer }, BYTES.length);
    expect((await calendarPicture(mine.cookie, mine.media)).status).toBe(200);
    expect((await calendarPicture(mine.cookie, edited)).status).toBe(404);
  });
});

describe("when the picture of a calendar link is refused", () => {
  it.each([
    ["more than 62 days", windowOf(0, 63)],
    ["an end before the start", windowOf(5, 1)],
    ["no start", windowOf(undefined, 5)],
  ])(
    "a window with %s is refused for a picture as the calendar itself refuses it",
    async (_title, window) => {
      const mine = await pictured();
      expect((await calendarPicture(mine.cookie, mine.media)).status).toBe(200);
      const refusalOf = async (answer: Response) => [
        answer.status,
        ((await answer.json()) as { error?: { code: string } }).error?.code,
      ];
      const calendar = await refusalOf(await shareCall(fx, mine.cookie, "GET", `${SHARE_CALENDAR}${window}`));
      expect(calendar).toEqual([400, "validation_failed"]);
      expect(await refusalOf(await calendarPicture(mine.cookie, mine.media, window))).toEqual(calendar);
    },
  );

  it.each([
    ["revoke", "UPDATE app.share_links SET revoked_at = now() WHERE id = $1"],
    ["expiry", "UPDATE app.share_links SET expires_at = now() - interval '1 second' WHERE id = $1"],
    [
      "archive",
      "UPDATE app.workspaces SET archived_at = now() WHERE id = (SELECT workspace_id FROM app.share_links WHERE id = $1)",
    ],
  ])("the picture is served while the link lives and never after %s", async (_title, end) => {
    const mine = await pictured();
    const served = await calendarPicture(mine.cookie, mine.media);
    expect([served.status, served.headers.get("cache-control")]).toEqual([200, "no-store"]);
    await fx.admin((client) => client.query(end, [mine.share.link]));
    expect((await shareCall(fx, mine.cookie, "GET", RANGE())).status).toBe(401);
    expect((await calendarPicture(mine.cookie, mine.media)).status).toBe(401);
  });
});

describe("who gets the picture of a calendar link, and of which file", () => {
  it("a preview or review session gets no calendar picture", async () => {
    const mine = await pictured();
    const preview = await plantShare(fx, mine.content.ws, owner, "preview", {
      item: { post: mine.content.post, version: mine.content.version },
    });
    const review = await plantPortal(fx, org, owner, { workspace: mine.content.ws, state: "consumed" });
    expect((await calendarPicture(mine.cookie, mine.media)).status).toBe(200);
    const others = [await opened(preview), `${DEVICE_COOKIE}=${review.device}`];
    for (const cookie of others) {
      expect((await calendarPicture(cookie, mine.media)).status).toBe(401);
    }
  });

  it.each([
    ["deleted", "UPDATE app.media_assets SET state = 'deleted', deleted_at = now() WHERE id = $1"],
    ["refused", "UPDATE app.media_assets SET state = 'rejected' WHERE id = $1"],
    [
      "left without a ready thumb",
      "UPDATE app.media_derivatives SET state = 'pending' WHERE media_id = $1 AND profile = 'thumb'",
    ],
  ])(
    "a file %s after freezing is not served to the client calendar, and a ready one beside it is",
    async (_title, change) => {
      const mine = await pictured();
      const beside = await plantThumb(mine.content, BYTES.length);
      await attach(mine.content.version, [mine.media, beside]);
      expect((await calendarPicture(mine.cookie, mine.media)).status).toBe(200);
      await fx.admin((client) => client.query(change, [mine.media]));
      expect((await calendarPicture(mine.cookie, beside)).status).toBe(200);
      expect((await calendarPicture(mine.cookie, mine.media)).status).toBe(404);
    },
  );
});

describe("what a client page is told of a post's form", () => {
  it("a client page's answer carries look, name, handle and picture and no provider name, author, post, channel or variant id, network address or token", async () => {
    const { content, share } = await shown("preview");
    const address = "https://pictures.network.example/avatar-canary.png";
    const name = await fx.admin(
      async (client) =>
        (
          await client.query("UPDATE app.channels SET avatar = $2 WHERE id = $1 RETURNING display_name", [
            content.channel,
            address,
          ])
        ).rows[0].display_name as string,
    );
    const answer = await shareCall(fx, await opened(share), "GET", SHARE_PREVIEW);
    expect(answer.status).toBe(200);
    const text = await answer.text();
    const [variant] = (JSON.parse(text) as { data: { variants: Record<string, unknown>[] } }).data.variants;
    expect(variant).toMatchObject({
      channel_name: name,
      handle: CANARY.channelHandle,
      picture: null,
      look: expect.any(Object),
    });
    const hidden = [
      "fixture_oauth",
      fixtureOAuthManifest.displayName,
      content.author,
      content.post,
      content.channel,
      content.variant,
      address,
      share.token,
    ];
    expect(leaks(text, hidden)).toEqual([]);
  });
});

describe("revoking links", () => {
  it("revoking a link ends an open session at once, and the list shows kind, post title and expiry without a token", async () => {
    const { content, share } = await shown("calendar");
    const admin = await signedUser(fx, "share-revoke");
    await addWorkspaceMember(fx, content.ws, admin.id, "admin");
    const cookie = await opened(share);
    expect((await shareCall(fx, cookie, "GET", RANGE())).status).toBe(200);
    const base = `/api/v1/workspaces/${content.ws}/share-links`;
    expect((await shareCall(fx, admin.cookie, "POST", `${base}/${share.link}/revoke`)).status).toBe(200);
    expect((await shareCall(fx, cookie, "GET", RANGE())).status).toBe(401);
    const listed = (await (await shareCall(fx, admin.cookie, "GET", `${base}?kind=calendar`)).json()) as {
      data: Record<string, unknown>[];
    };
    expect(listed.data.length).toBeGreaterThan(0);
    expect(Object.keys(listed.data[0] ?? {}).sort()).toEqual([
      "consumed_at",
      "created_at",
      "expires_at",
      "id",
      "instance_host",
      "kind",
      "post_title",
      "provider_id",
      "revoked_at",
    ]);
  });
});
