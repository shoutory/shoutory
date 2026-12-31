import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SealedSecret } from "@shoutory/core/crypto";
import { withSystem } from "@shoutory/db/context/system";
import { builtInManifests, createBuiltInAdapters } from "@shoutory/provider-registry";
import type { ConnectAdapter, ProviderAdapter } from "@shoutory/provider-sdk/adapter";
import { manifestSchema } from "@shoutory/provider-sdk/manifest";
import type { ProviderResult } from "@shoutory/provider-sdk/result";
import { fixtureManifest } from "@shoutory/testkit/fixture-provider/manifest";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { wordDigest } from "../../src/channels/secret-connect.js";
import { createFsDriver } from "../../src/storage/fs-driver.js";
import { leaks } from "../support/canary.js";
import { png } from "../support/images.js";
import { addWorkspaceMember, seedOrganization, seedWorkspace, signedUser } from "../support/tenancy.js";
import { type Fixture, PEPPER, startFixture } from "./auth/harness.js";

// The routes of the paste step and the challenge: who may call them, what another workspace's challenge answers, and
// that a webhook address on a host the manifest does not list never leaves the server.
const BOT = "fixture_route_bot";
const HOOK = "fixture_route_hook";
const HOOK_HOST = "hooks.example.test";
const permanent: ProviderResult = { ok: false, effect: "none", errorClass: "permanent" };
const checked: string[] = [];
const manifestOf = (id: string, method: "bot_token" | "webhook_url", host: string) =>
  manifestSchema.parse({ ...fixtureManifest, id, displayName: id, auth: { method }, egressHosts: [host] });
const connect: ConnectAdapter = {
  verifySecret: async (_context, input) => {
    checked.push(input.secret.expose());
    return {
      ok: true,
      effect: "none",
      identity: { providerAccountId: "route-account", accountKind: "bot", displayName: "Route account" },
    };
  },
};
const adapter: ProviderAdapter = {
  prepare: async () => permanent,
  commit: async () => permanent,
  readBack: async () => permanent,
  delete: async () => permanent,
  inspect: async () => ({ ok: true, effect: "none" }),
  connect,
};

const TOKEN = "42:picture-bot-token-test";
type Download = "answers" | "drops" | "repeats the address";
let download: Download = "answers";
let picture: Buffer = Buffer.alloc(0);
/** The file addresses asked for; each holds the bot token, as Telegram's do. */
const downloads: string[] = [];
const ok = (result: unknown) => Response.json({ ok: true, result });
const BOT_ANSWERS: Record<string, unknown> = {
  getMe: { id: 42, is_bot: true, first_name: "Pictured bot", username: "pictured_bot" },
  getWebhookInfo: { url: "" },
  getChat: {
    id: -2000,
    type: "channel",
    title: "Pictured chat",
    photo: { small_file_id: "small-1", big_file_id: "big-1" },
  },
  getChatMember: { status: "administrator", can_post_messages: true, user: { id: 42 } },
  getFile: { file_id: "big-1", file_unique_id: "unique-1", file_path: "photos/file_1.png" },
};

// The Bot API and its file host: https://core.telegram.org/bots/api#getfile.
async function telegramFake(url: string): Promise<Response> {
  const { pathname } = new URL(url);
  if (!pathname.startsWith("/file/")) return ok(BOT_ANSWERS[pathname.split("/").at(-1) ?? ""]);
  downloads.push(url);
  if (download === "drops") throw new TypeError(`fetch failed for ${url}`);
  if (download === "repeats the address") {
    return Response.json({ ok: false, error_code: 404, description: `no file at ${url}` }, { status: 404 });
  }
  return new Response(new Uint8Array(picture), { headers: { "content-type": "image/png" } });
}
const telegram = builtInManifests
  .map((one) => manifestSchema.parse(one))
  .find((one) => one.id === "telegram");
const telegramAdapter = createBuiltInAdapters().telegram;
if (!telegram || !telegramAdapter) throw new Error("no Telegram network is built in");

let storageDir: string;
let fx: Fixture;
let workspace: string;
let other: string;
const cookies: Record<string, string> = {};
let challenge = "";
let outbound = 0;

const network: typeof fetch = (input, init) => {
  outbound += 1;
  const url = input instanceof Request ? input.url : String(input);
  return new URL(url).hostname === "api.telegram.org" ? telegramFake(url) : fetch(input, init);
};

beforeAll(async () => {
  storageDir = await mkdtemp(join(tmpdir(), "shoutory-paste-pictures-"));
  picture = await png(640, 640);
  fx = await startFixture({
    storage: createFsDriver(storageDir),
    channels: {
      providers: {
        [BOT]: { manifest: manifestOf(BOT, "bot_token", "bots.example.test"), adapter },
        [HOOK]: { manifest: manifestOf(HOOK, "webhook_url", HOOK_HOST), adapter },
        telegram: { manifest: telegram, adapter: telegramAdapter },
      },
      fetch: network,
      fetchFor: () => network,
      pepper: new SealedSecret(PEPPER),
    },
  });
  const founder = await signedUser(fx, "route-founder");
  const org = await seedOrganization(fx, founder.id);
  [workspace, other] = [await seedWorkspace(fx, org), await seedWorkspace(fx, org)];
  for (const [name, role] of [
    ["admin", "admin"],
    ["editor", "editor"],
    ["viewer", "viewer"],
  ] as const) {
    const user = await signedUser(fx, `route-${name}`);
    cookies[name] = user.cookie;
    await addWorkspaceMember(fx, workspace, user.id, role);
    if (name === "admin") await addWorkspaceMember(fx, other, user.id, role);
  }
  const made = await call("admin", workspace, "POST", `${BOT}/secret`, { secret: "route-bot-1:secret" });
  challenge = ((await made.json()) as { data: { challenge_id: string } }).data.challenge_id;
}, 90_000);
afterAll(async () => {
  await fx.close();
  await rm(storageDir, { recursive: true, force: true });
});

async function call(who: string, ws: string, method: string, path: string, body?: object) {
  await fx.admin((c) =>
    c.query("DELETE FROM app.rate_buckets WHERE scope IN ('connect_start', 'connect_callback')"),
  );
  return fx.request(`/api/v1/workspaces/${ws}/connect/${path}`, {
    method,
    headers: { cookie: cookies[who] ?? "", "idempotency-key": randomUUID() },
    ...(body === undefined ? {} : { body }),
  });
}
const errorOf = async (answer: Response) => {
  const { error } = (await answer.json()) as { error: { code: string; details?: { reason?: string } } };
  return [answer.status, error.code, error.details?.reason];
};

describe("the paste step and the challenge routes (floor)", () => {
  const routes = (id: string): [string, string, object | undefined][] => [
    ["POST", `${HOOK}/secret`, { secret: `https://${HOOK_HOST}/x` }],
    ["POST", `${BOT}/secret`, { secret: "route-bot-2:secret" }],
    ["GET", `${BOT}/challenge/${id}`, undefined],
    ["POST", `${BOT}/challenge/${id}/renew`, undefined],
    ["POST", `${BOT}/challenge/${id}/complete`, { word: "abcd234xyz" }],
  ];

  it.each(["editor", "viewer"])(
    "refuses a %s on every route and checks nothing with the provider",
    async (who) => {
      const before = checked.length;
      for (const [method, path, body] of routes(challenge)) {
        expect((await call(who, workspace, method, path, body)).status, `${method} ${path}`).toBe(403);
      }
      expect(checked).toHaveLength(before);
    },
  );

  it("answers the challenge of another workspace like one that does not exist, on status, renew and complete", async () => {
    const missing = "0190a000-0000-7000-8000-0000000000ff";
    for (const [method, path, body] of routes(challenge).slice(2)) {
      const foreign = await errorOf(await call("admin", other, method, path, body));
      const absent = await errorOf(
        await call("admin", other, method, path.replace(challenge, missing), body),
      );
      expect(foreign, `${method} ${path}`).toEqual(absent);
      expect(foreign[0]).toBe(404);
    }
  });
});

describe("what the paste step and the start route refuse", () => {
  it.each([BOT, HOOK])(
    "%s has no authorization to start: the start answers not_found and stores no flow",
    async (id) => {
      const flows = async () =>
        Number((await fx.admin((c) => c.query("SELECT count(*) AS n FROM app.oauth_flows"))).rows[0]?.n);
      const before = await flows();
      const answer = await call("admin", workspace, "POST", `${id}/start`, {});
      expect([answer.status, ((await answer.json()) as { error: { code: string } }).error.code]).toEqual([
        404,
        "not_found",
      ]);
      expect(await flows()).toBe(before);
    },
  );

  it.each([BOT, HOOK])(
    "%s has no authorization to finish: the callback is the refused redirect with no flow stored and no outbound call",
    async (id) => {
      const flows = async () =>
        Number((await fx.admin((c) => c.query("SELECT count(*) AS n FROM app.oauth_flows"))).rows[0]?.n);
      const [before, calls] = [await flows(), outbound];
      await fx.admin((c) =>
        c.query("DELETE FROM app.rate_buckets WHERE scope IN ('connect_start', 'connect_callback')"),
      );
      const answer = await fx.request(`/api/v1/connect/${id}/callback?state=abc&code=def`, {
        headers: { cookie: cookies.admin ?? "" },
      });
      const location = new URL(answer.headers.get("location") ?? "", "https://app.example.test");
      expect([answer.status, location.pathname, location.searchParams.get("reason")]).toEqual([
        302,
        "/connect/result",
        "connect_refused",
      ]);
      expect([await flows(), outbound]).toEqual([before, calls]);
    },
  );
});

describe("what the paste step refuses of a webhook address", () => {
  it.each([
    ["a host the manifest does not list", "https://evil.example.test/api/webhooks/1/token"],
    ["a subdomain of the listed host", `https://sub.${HOOK_HOST}/api/webhooks/1/token`],
    ["plain http", `http://${HOOK_HOST}/api/webhooks/1/token`],
    ["user information", `https://user:pass@${HOOK_HOST}/api/webhooks/1/token`],
    ["an empty user", `https://@${HOOK_HOST}/api/webhooks/1/token`],
    ["a user that makes another host", `https://${HOOK_HOST}\\@evil.example.test/api/webhooks/1/token`],
    ["an empty authority", `https:///${HOOK_HOST}/api/webhooks/1/token`],
    ["a tab inside the host", `https://hooks.exam\tple.test/api/webhooks/1/token`],
    ["a newline inside the host", `https://hooks.example\n.test/api/webhooks/1/token`],
    ["an uppercase host", `https://${HOOK_HOST.toUpperCase()}/api/webhooks/1/token`],
    ["a trailing dot", `https://${HOOK_HOST}./api/webhooks/1/token`],
    ["an internationalised look-alike of the host", `https://hоoks.example.test/api/webhooks/1/token`],
    ["a punycode look-alike of the host", `https://xn--hooks-5ve.example.test/api/webhooks/1/token`],
    ["an encoded at sign", `https://${HOOK_HOST}%40evil.example.test/api/webhooks/1/token`],
    ["a backslash", `https://${HOOK_HOST}\\api/webhooks/1/token`],
    ["a port", `https://${HOOK_HOST}:8443/api/webhooks/1/token`],
    ["the default port spelled out", `https://${HOOK_HOST}:443/api/webhooks/1/token`],
    ["a query", `https://${HOOK_HOST}/api/webhooks/1/token?wait=true`],
    ["an empty query", `https://${HOOK_HOST}/api/webhooks/1/token?`],
    ["a fragment", `https://${HOOK_HOST}/api/webhooks/1/token#top`],
  ])("refuses a webhook address with %s, before any request leaves", async (_name, secret) => {
    const before = checked.length;
    const answer = await call("admin", workspace, "POST", `${HOOK}/secret`, { secret });
    expect(await errorOf(answer)).toEqual([422, "unprocessable_content", "host_not_allowed"]);
    expect(checked).toHaveLength(before);
  });
});

async function pasted(token: string, channel?: string) {
  const answer = await call("admin", workspace, "POST", `${BOT}/secret`, {
    secret: token,
    ...(channel === undefined ? {} : { channel_id: channel }),
  });
  const { data } = (await answer.json()) as { data: { challenge_id: string; word: string } };
  return data;
}
// The chat answering is what the poll records; here the same call the poll makes.
async function answered(id: string, word: string, chat = "-1007") {
  const [{ bot_digest: digest }] = (
    await fx.admin((c) => c.query("SELECT bot_digest FROM app.connect_challenges WHERE id = $1", [id]))
  ).rows as [{ bot_digest: Buffer }];
  await withSystem(fx.db.pool("worker"), "connect_challenge_poll", (tx) =>
    tx.query("SELECT app.connect_challenge_match($1, $2, $3, $4, $5)", [
      digest,
      wordDigest(word),
      chat,
      "Route chat",
      1,
    ]),
  );
}

describe("a challenge an Admin renews and completes", () => {
  it("renews to a new word on the same challenge", async () => {
    const { challenge_id: id, word } = await pasted("route-bot-3:secret");
    const answer = await call("admin", workspace, "POST", `${BOT}/challenge/${id}/renew`);
    const { data } = (await answer.json()) as { data: { word: string; expires_at: string } };
    expect(answer.status).toBe(200);
    expect(data.word).not.toBe(word);
    expect(Date.parse(data.expires_at)).toBeGreaterThan(Date.now());
  });

  it("refuses a wrong word and leaves the challenge ready, then completes with the right word", async () => {
    const { challenge_id: id, word } = await pasted("route-bot-4:secret");
    await answered(id, word);
    const wrong = await call("admin", workspace, "POST", `${BOT}/challenge/${id}/complete`, {
      word: "wrongword234",
    });
    expect(await errorOf(wrong)).toEqual([404, "not_found", undefined]);
    const right = await call("admin", workspace, "POST", `${BOT}/challenge/${id}/complete`, { word });
    const { data } = (await right.json()) as { data: { channel_id: string } };
    expect(right.status).toBe(200);
    expect(data.channel_id).toEqual(expect.any(String));
  });
});

describe("a bot that reconnects its channel", () => {
  it("clears the operator fault mark", async () => {
    const connect = async (channel?: string) => {
      const data = await pasted("route-bot-5:secret", channel);
      await answered(data.challenge_id, data.word);
      const done = await call("admin", workspace, "POST", `${BOT}/challenge/${data.challenge_id}/complete`, {
        word: data.word,
      });
      expect(done.status).toBe(200);
      return ((await done.json()) as { data: { channel_id: string } }).data.channel_id;
    };
    const mark = async (channel: string) =>
      (
        await fx.admin((c) =>
          c.query(
            `SELECT refresh_config_since AS since FROM app.channel_credentials
               WHERE channel_id = $1 AND state = 'active'`,
            [channel],
          ),
        )
      ).rows.map((row) => row.since as Date | null);
    const channel = await connect();
    await fx.admin((c) =>
      c.query("UPDATE app.channel_credentials SET refresh_config_since = now() WHERE channel_id = $1", [
        channel,
      ]),
    );
    expect(await connect(channel)).toBe(channel);
    expect(await mark(channel)).toEqual([null]);
  });
});

/** The paste, the chat's answer and the completion of one Telegram bot; answers the channel and every body seen. */
async function connectTelegram(token: string, chat: string) {
  const bodies: string[] = [];
  const send = async (method: string, path: string, body?: object) => {
    const answer = await call("admin", workspace, method, path, body);
    bodies.push(await answer.clone().text(), JSON.stringify([...answer.headers]));
    return answer;
  };
  const made = await send("POST", "telegram/secret", { secret: token });
  const { data } = (await made.json()) as { data: { challenge_id: string; word: string } };
  await answered(data.challenge_id, data.word, chat);
  const done = await send("POST", `telegram/challenge/${data.challenge_id}/complete`, { word: data.word });
  expect(done.status).toBe(200);
  const channel = ((await done.json()) as { data: { channel_id: string } }).data.channel_id;
  const listed = await fx.request(`/api/v1/workspaces/${workspace}/channels`, {
    headers: { cookie: cookies.admin ?? "" },
  });
  bodies.push(await listed.text());
  return { channel, bodies };
}

/** Every row of every table of the application, as text. */
const everyRow = () =>
  fx.admin(async (client) => {
    const tables = await client.query(
      "SELECT format('%I.%I', schemaname, tablename) AS name FROM pg_tables WHERE schemaname IN ('app', 'auth')",
    );
    const rows: string[] = [];
    for (const { name } of tables.rows as { name: string }[]) {
      const found = await client.query(`SELECT row_to_json(t)::text AS row FROM ${name} AS t`);
      rows.push(...found.rows.map((one) => one.row as string));
    }
    return rows.join("\n");
  });

const pictureKeyOf = async (channel: string) =>
  (await fx.admin((c) => c.query("SELECT picture_key FROM app.channels WHERE id = $1", [channel]))).rows[0]
    ?.picture_key;

describe("a Telegram channel gets its picture and the bot token appears in no log, error, row or answer", () => {
  it.each<[Download, string, boolean]>([
    ["answers", "-2001", true],
    ["drops", "-2002", false],
    ["repeats the address", "-2003", false],
  ])("when the file host %s", async (how, chat, kept) => {
    download = how;
    const token = `${TOKEN}-${chat.slice(1)}`;
    const before = downloads.length;
    const { channel, bodies } = await connectTelegram(token, chat);
    expect(downloads.slice(before).some((url) => url.includes(token))).toBe(true);
    const key = await pictureKeyOf(channel);
    expect(typeof key === "string").toBe(kept);
    const seen = [fx.logged.join("\n"), await everyRow(), ...bodies].join("\n");
    expect(leaks(seen, [token])).toEqual([]);
  });
});
