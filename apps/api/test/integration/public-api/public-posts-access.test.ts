import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Scope } from "@shoutory/core/authz/scopes";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createFsDriver } from "../../../src/storage/fs-driver.js";
import {
  bearer,
  errorOf,
  idem,
  mintKey,
  type Planted,
  plantPost,
  postsPath,
  send,
  startWorld,
  variantOf,
  type World,
} from "../../support/public-posts-world.js";
import { recordStatements } from "../../support/statements.js";

// Who may call the public post, channel and media routes: the scope of every route is checked before any definer runs,
// a key is held to its scope although its creator holds the permission, the two credentials never mix, and another
// workspace's rows are never reachable.
let w: World;
let dir: string;
beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), "shoutory-public-access-"));
  const mediaImportFetch = () => Promise.reject(new Error("no address is fetched here"));
  w = await startWorld({ storage: createFsDriver(dir), mediaImportFetch });
}, 120_000);
afterAll(async () => {
  await w.fx.close();
  await rm(dir, { recursive: true, force: true });
});

const ANY = randomUUID();
const channels = (ws: string, rest = "") => `/api/v1/workspaces/${ws}/channels${rest}`;
const media = (ws: string, rest = "") => `/api/v1/workspaces/${ws}/media${rest}`;
const draft = (channel: string) => ({ draft: { variants: [variantOf(channel)] } });
const none = () => ({});

// Each route with the scope it needs; the key that lacks it holds one the creator's permission would otherwise cover.
type Path = (ws: string) => string;
type Body = ((channel: string) => unknown) | null;
type Row = [name: string, method: string, path: Path, body: Body, lacking: Scope];
function post(rest: string): Path {
  return (ws) => postsPath(ws, rest);
}
const ROUTES: Row[] = [
  ["list channels", "GET", (ws) => channels(ws), null, "posts:read"],
  ["get channel", "GET", (ws) => channels(ws, `/${ANY}`), null, "posts:read"],
  ["rename channel", "PATCH", (ws) => channels(ws, `/${ANY}`), () => ({ nickname: "x" }), "channels:read"],
  ["list posts", "GET", post(""), null, "drafts:create"],
  ["get post", "GET", post(`/${ANY}`), null, "drafts:create"],
  ["validate post", "POST", post("/validate"), draft, "drafts:create"],
  ["create draft", "POST", post(""), draft, "posts:read"],
  [
    "schedule post",
    "POST",
    post(`/${ANY}/schedule`),
    () => ({ local_due: "2099-01-05T09:00" }),
    "drafts:create",
  ],
  ["unschedule post", "POST", post(`/${ANY}/unschedule`), none, "drafts:create"],
  ["publish post", "POST", post(`/${ANY}/publish`), none, "drafts:create"],
  ["edit published post", "POST", post(`/${ANY}/edit`), draft, "drafts:create"],
  ["resume post", "POST", post(`/${ANY}/resume`), (channel) => ({ channel_id: channel }), "drafts:create"],
  ["delete post", "DELETE", post(`/${ANY}`), null, "posts:schedule"],
  [
    "register media",
    "POST",
    (ws) => media(ws),
    () => ({ file_name: "a.png", mime: "image/png", byte_size: 4, sha256: "ab".repeat(32) }),
    "posts:read",
  ],
  ["complete media", "POST", (ws) => media(ws, `/${ANY}/complete`), none, "posts:read"],
  [
    "import media",
    "POST",
    (ws) => media(ws, "/import"),
    () => ({ url: "https://example.test/a.png" }),
    "posts:read",
  ],
];
const DATABASE_WORK = /app\.(post|media|channel|operation|approval|resume)\w*/i;

describe("the scope of every public route", () => {
  it.each(ROUTES)("%s answers 403 for a key without its scope before any definer", async (...row) => {
    const [, method, path, body, lacking] = row;
    const { key } = await mintKey(w, [lacking]);
    const seen = recordStatements([w.fx.db.pool("app")]);
    let answer: Response;
    try {
      answer = await send(w, method, path(w.ws), {
        headers: { ...bearer(key), ...idem(), "if-match": `"${randomUUID()}"` },
        ...(body ? { body: body(w.channel) } : {}),
      });
    } finally {
      seen.stop();
    }
    expect(answer.status).toBe(403);
    expect(seen.texts.filter((sql) => DATABASE_WORK.test(sql))).toEqual([]);
  });

  it("refuses a key without the scope although its creator holds the permission, and the creator's own session is let in", async () => {
    const { key } = await mintKey(w, ["posts:read"]);
    const asKey = await send(w, "POST", postsPath(w.ws), {
      headers: { ...bearer(key), ...idem() },
      body: draft(w.channel),
    });
    const asSession = await send(w, "POST", postsPath(w.ws), {
      headers: { cookie: w.owner.cookie, ...idem() },
      body: draft(w.channel),
    });
    expect([asKey.status, asSession.status]).toEqual([403, 201]);
  });
});

describe("the scope that holds another", () => {
  it("lets a key with posts:create make a draft, which asks for drafts:create", async () => {
    const { key } = await mintKey(w, ["posts:create"]);
    const made = await send(w, "POST", postsPath(w.ws), {
      headers: { ...bearer(key), ...idem() },
      body: draft(w.channel),
    });
    expect(made.status).toBe(201);
  });
});

describe("the either policy", () => {
  const cross = { origin: "https://evil.example.test", "sec-fetch-site": "cross-site" };
  const create = (headers: Record<string, string>) =>
    send(w, "POST", postsPath(w.ws), { headers, body: draft(w.channel) });

  it("treats an Authorization header as the key alone: no CSRF check, and a cookie never stands in for a bad key", async () => {
    const { key } = await mintKey(w, ["drafts:create"]);
    const own = await create({ ...bearer(key), ...cross, ...idem() });
    const badKey = await create({ authorization: "Bearer shy_not-a-key", cookie: w.owner.cookie, ...idem() });
    expect([own.status, badKey.status]).toEqual([201, 401]);
  });

  it("with no header uses the session and its CSRF check", async () => {
    const crossSite = await create({ cookie: w.owner.cookie, ...cross, ...idem() });
    const sameSite = await create({ cookie: w.owner.cookie, ...idem() });
    expect([crossSite.status, sameSite.status]).toEqual([403, 201]);
  });

  it("answers carry no-store and Vary: Authorization, and a web write needs an Idempotency-Key", async () => {
    const { key } = await mintKey(w, ["drafts:create"]);
    const answers = [
      await create({ ...bearer(key), ...idem() }),
      await create({ cookie: w.owner.cookie, ...idem() }),
      await send(w, "GET", postsPath(w.ws), { headers: { authorization: "Bearer shy_not-a-key" } }),
    ];
    for (const answer of answers) {
      expect(answer.headers.get("cache-control")).toBe("no-store");
      expect(answer.headers.get("vary")?.toLowerCase()).toContain("authorization");
    }
    const bare = await create({ cookie: w.owner.cookie });
    expect([bare.status, (await errorOf(bare))?.details?.reason]).toEqual([400, "idempotency_key_required"]);
  });
});

describe("tenant isolation", () => {
  let foreignPost: Planted;
  beforeAll(async () => {
    foreignPost = await plantPost(w, "draft", { workspace: w.other });
  });

  it("answers a foreign post and an unknown post with the same 404 on every resource route", async () => {
    const { key } = await mintKey(w, ["posts:read", "posts:schedule", "posts:delete"]);
    const calls: [string, (id: string) => string, unknown][] = [
      ["GET", (id) => postsPath(w.ws, `/${id}`), undefined],
      ["DELETE", (id) => postsPath(w.ws, `/${id}`), undefined],
      ["POST", (id) => postsPath(w.ws, `/${id}/schedule`), { local_due: "2099-01-05T09:00" }],
    ];
    for (const [method, path, body] of calls) {
      const headers = { ...bearer(key), ...idem(), "if-match": `"${foreignPost.version}"` };
      const opts = { headers, ...(body === undefined ? {} : { body }) };
      const foreign = await send(w, method, path(foreignPost.post), opts);
      const unknown = await send(w, method, path(randomUUID()), opts);
      expect([method, foreign.status]).toEqual([method, 404]);
      expect(await errorOf(foreign)).toEqual(await errorOf(unknown));
    }
  });

  it("refuses a key on a workspace it does not list and answers a foreign channel in a validate body with 404", async () => {
    const { key } = await mintKey(w, ["posts:read"]);
    const elsewhere = await send(w, "GET", postsPath(w.other), { headers: bearer(key) });
    expect(elsewhere.status).toBe(404);
    const validate = await send(w, "POST", postsPath(w.ws, "/validate"), {
      headers: { ...bearer(key), ...idem() },
      body: draft(w.otherChannel),
    });
    expect(validate.status).toBe(404);
  });
});
