import { createHash } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer, type Server, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type EgressRequest, egressFetch } from "@shoutory/provider-sdk/egress";
import { createOperatorPolicy } from "@shoutory/provider-sdk/egress/policy";
import { listenLoopback } from "@shoutory/provider-sdk/loopback";
import sharp from "sharp";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type * as SharpRun from "../../src/jobs/media/sharp-run.js";
import { runFitChild } from "../../src/jobs/media/sharp-run.js";
import { createFsDriver } from "../../src/storage/fs-driver.js";
import { png } from "../support/images.js";
import { addWorkspaceMember, seedOrganization, seedWorkspace, signedUser } from "../support/tenancy.js";
import { type Fixture, startFixture } from "./auth/harness.js";

// The card of a link: who may ask for it, what an address the guard refuses gives, and the picture it stores.
vi.mock("../../src/jobs/media/sharp-run.js", async (original) => {
  const real = await original<typeof SharpRun>();
  return { ...real, runFitChild: vi.fn(real.runFitChild) };
});
type User = { id: string; cookie: string };
let fx: Fixture;
let dir: string;
let ws: string;
let server: Server;
let port = 0;
const users: Record<string, User> = {};
const user = (name: string): User => users[name] as User;
const routes = new Map<string, (res: ServerResponse) => void>();
const asked: string[] = [];
const fetchOf = (request: EgressRequest) =>
  egressFetch(request, {
    request: { kind: "user_url" },
    operator: createOperatorPolicy({
      allowCidrs: ["127.0.0.0/8"],
      schemes: ["http:"],
      ports: [port],
      lookup: async () => [{ address: "127.0.0.1", family: 4 }],
    }),
  });

beforeAll(async () => {
  server = createServer((req, res) => {
    asked.push(req.url ?? "");
    const answer = routes.get(req.url ?? "");
    if (answer) return answer(res);
    res.writeHead(404);
    res.end();
  });
  port = await listenLoopback(server);
  dir = await mkdtemp(join(tmpdir(), "shoutory-card-"));
  fx = await startFixture({ storage: createFsDriver(dir), mediaImportFetch: fetchOf });
  const founder = await signedUser(fx, "card-org");
  ws = await seedWorkspace(fx, await seedOrganization(fx, founder.id));
  for (const name of ["editor", "viewer", "foreign"]) users[name] = await signedUser(fx, `card-${name}`);
  for (const seat of ["editor", "viewer"]) await addWorkspaceMember(fx, ws, user(seat).id, seat);
});
afterAll(async () => {
  await fx.close();
  await new Promise<void>((done) => server.close(() => done()));
  await rm(dir, { recursive: true, force: true });
});
afterEach(() => {
  routes.clear();
  asked.length = 0;
});

const at = (path: string) => `http://127.0.0.1:${port}${path}`;
const ask = (who: User, url: string) =>
  fx.request(`/api/v1/workspaces/${ws}/link-card`, {
    method: "POST",
    headers: { cookie: who.cookie, "idempotency-key": crypto.randomUUID() },
    body: { url },
  });
const cardOf = async (answer: Response) =>
  ((await answer.json()) as { data: { card: Record<string, unknown> | null } }).data.card;
const serve = (path: string, type: string, body: Buffer | string) =>
  routes.set(path, (res) => {
    res.writeHead(200, { "content-type": type });
    res.end(body);
  });
const page = (image: string) =>
  `<html><head><title>A page</title><meta property="og:image" content="${image}"></head></html>`;
const asset = (id: string) =>
  fx.admin(
    async (client) =>
      (
        await client.query(
          "SELECT byte_size::int AS size, encode(sha256, 'hex') AS sha256 FROM app.media_assets WHERE id = $1",
          [id],
        )
      ).rows[0] as { size: number; sha256: string },
  );

describe("who may ask for the card of a link (floor)", () => {
  it.each([
    ["a viewer of the workspace", "viewer", 403],
    ["someone of another workspace", "foreign", 404],
  ])("%s is refused and no page is asked for", async (_who, name, status) => {
    serve("/page", "text/html", page("/a.png"));
    expect((await ask(user(name), at("/page"))).status).toBe(status);
    expect(asked).toEqual([]);
  });
});

async function holding(codes: string[]): Promise<User> {
  const made = await signedUser(fx, `card-${codes.join("-").replaceAll(".", "-")}`);
  await fx.admin(async (client) => {
    const role = await client.query(
      "INSERT INTO app.roles (workspace_id, key, name, permissions) VALUES ($1, $2, $3, $4) RETURNING id",
      [ws, `custom_${crypto.randomUUID().replaceAll("-", "").slice(-25)}`, codes.join(" "), codes],
    );
    await client.query(
      "INSERT INTO app.workspace_members (workspace_id, user_id, role_id) VALUES ($1, $2, $3)",
      [ws, made.id, role.rows[0].id],
    );
  });
  return made;
}

describe("the card of a link is part of writing a post (floor)", () => {
  it.each([
    ["library.edit alone", ["posts.view", "library.view", "library.edit"], 403],
    ["posts.edit without the library", ["posts.view", "posts.edit"], 200],
  ])("a role with %s", async (_what, codes, status) => {
    serve("/page", "text/html", page("/a.png"));
    serve("/a.png", "image/png", await png());
    const answer = await ask(await holding(codes), at("/page"));
    expect(answer.status).toBe(status);
    if (status === 200) expect(await cardOf(answer)).toMatchObject({ image: { sha256: expect.any(String) } });
  });
});

describe("a card in a workspace with no room for its picture", () => {
  it("answers the words without the picture", async () => {
    const full = await startFixture({
      storage: createFsDriver(dir),
      mediaImportFetch: fetchOf,
      mediaWorkspaceMaxBytes: 1,
    });
    try {
      const writer = await signedUser(full, "card-full");
      const home = await seedWorkspace(full, await seedOrganization(full, writer.id));
      await addWorkspaceMember(full, home, writer.id, "owner");
      serve("/page", "text/html", page("/a.png"));
      serve("/a.png", "image/png", await png());
      const answer = await full.request(`/api/v1/workspaces/${home}/link-card`, {
        method: "POST",
        headers: { cookie: writer.cookie, "idempotency-key": crypto.randomUUID() },
        body: { url: at("/page") },
      });
      expect([answer.status, await cardOf(answer)]).toEqual([
        200,
        { uri: at("/page"), title: "A page", description: "" },
      ]);
    } finally {
      await full.close();
    }
  }, 60_000);
});

describe("a card in a workspace with a hundred unfinished uploads", () => {
  const pending = (sql: string, params: unknown[]) => fx.admin((client) => client.query(sql, params));

  it("answers the words without the picture", async () => {
    await pending(
      `INSERT INTO app.media_assets (workspace_id, object_key, file_name, source, created_by, state)
       SELECT $1::uuid, 'ws/' || $1::text || '/' || gen_random_uuid()::text || '/1/original', 'gone.png', 'upload',
         $2::uuid, 'pending_upload' FROM generate_series(1, 100)`,
      [ws, user("editor").id],
    );
    serve("/page", "text/html", page("/a.png"));
    serve("/a.png", "image/png", await png());
    const answer = await ask(user("editor"), at("/page"));
    await pending("DELETE FROM app.media_assets WHERE workspace_id = $1 AND state = 'pending_upload'", [ws]);
    expect([answer.status, await cardOf(answer)]).toEqual([
      200,
      { uri: at("/page"), title: "A page", description: "" },
    ]);
  });
});

describe("the card of a link", () => {
  it("answers the page's words and stores its picture as a file of the workspace", async () => {
    const bytes = await png();
    serve("/page", "text/html", page("/a.png"));
    serve("/a.png", "image/png", bytes);
    const answer = await ask(user("editor"), at("/page"));
    const card = await cardOf(answer);
    const sha256 = createHash("sha256").update(bytes).digest("hex");
    expect(card).toEqual({
      uri: at("/page"),
      title: "A page",
      description: "",
      image: { media_id: expect.any(String), sha256 },
    });
    const image = card?.image as { media_id: string };
    expect(await asset(image.media_id)).toEqual({ size: bytes.length, sha256 });
  });

  it("stores a picture over the size a card takes as a smaller one", async () => {
    const noise = Buffer.alloc(900 * 900 * 3);
    for (let i = 0; i < noise.length; i += 1) noise[i] = (i * 7919 + (i >> 11) * 104_729) & 255;
    const big = await sharp(noise, { raw: { width: 900, height: 900, channels: 3 } })
      .png({ compressionLevel: 0 })
      .toBuffer();
    serve("/page", "text/html", page("/big.png"));
    serve("/big.png", "image/png", big);
    const card = await cardOf(await ask(user("editor"), at("/page")));
    const image = card?.image as { media_id: string; sha256: string };
    const stored = await asset(image.media_id);
    expect(big.length).toBeGreaterThan(1_000_000);
    expect(stored.size).toBeLessThanOrEqual(1_000_000);
    expect(image.sha256).toBe(stored.sha256);
  });

  it("gives the words without a picture where the picture cannot be read", async () => {
    serve("/page", "text/html", page("/a.png"));
    serve("/a.png", "image/png", "not a picture");
    expect(await cardOf(await ask(user("editor"), at("/page")))).toEqual({
      uri: at("/page"),
      title: "A page",
      description: "",
    });
  });

  it.each(["file:///etc/hosts", "http://127.0.0.1:1/page"])(
    "gives no card for the refused address %s",
    async (url) => {
      const answer = await ask(user("editor"), url);
      expect([answer.status, await cardOf(answer)]).toEqual([200, null]);
      expect(asked).toEqual([]);
    },
  );
});

const spent = () =>
  fx.admin(
    async (client) =>
      (await client.query("SELECT tokens FROM app.rate_buckets WHERE scope = 'link_card'")).rows[0]
        ?.tokens as number,
  );

describe("what one card read may hold (floor)", () => {
  it("one workspace reads one card at a time, and the one turned away spends nothing", async () => {
    let finish: () => void = () => undefined;
    routes.set("/slow", (res) => {
      finish = () => res.writeHead(404).end();
    });
    const first = ask(user("editor"), at("/slow"));
    await expect.poll(() => asked).toContain("/slow");
    const before = await spent();
    const second = await ask(user("editor"), at("/none"));
    expect([second.status, second.headers.get("retry-after")]).toEqual([429, "5"]);
    expect(await spent()).toBe(before);
    finish();
    expect((await first).status).toBe(200);
  });

  it("a picture that runs out of time costs the card only its picture", async () => {
    const run = vi.mocked(runFitChild);
    const real = await vi.importActual<typeof SharpRun>("../../src/jobs/media/sharp-run.js");
    run.mockImplementationOnce((options) => real.runFitChild({ ...options, timeoutMs: 1 }));
    const big = Buffer.concat([await png(), Buffer.alloc(1_000_001)]);
    serve("/page", "text/html", page("/big.png"));
    serve("/big.png", "image/png", big);
    const answer = await ask(user("editor"), at("/page"));
    expect(answer.status).toBe(200);
    expect(await cardOf(answer)).toEqual({ uri: at("/page"), title: "A page", description: "" });
    const options = run.mock.calls.at(-1)?.[0];
    expect([options?.timeoutMs, options?.signal instanceof AbortSignal]).toEqual([10_000, true]);
  });
});

describe("how often a card may be asked for (floor)", () => {
  it("is limited per workspace", async () => {
    const statuses: number[] = [];
    for (let turn = 0; turn < 40 && statuses.at(-1) !== 429; turn += 1)
      statuses.push((await ask(user("editor"), at("/none"))).status);
    expect(statuses.at(-1)).toBe(429);
    expect(statuses.length).toBeGreaterThan(10);
  });
});
