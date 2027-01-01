import { SealedSecret } from "@shoutory/core/crypto";
import { manifestSchema } from "@shoutory/provider-sdk/manifest";
import { fixtureOAuthManifest } from "@shoutory/testkit/fixture-oauth/manifest";
import { createFixtureAdapter } from "@shoutory/testkit/fixture-provider/adapter";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  addWorkspaceMember,
  seedChannel,
  seedOrganization,
  seedWorkspace,
  signedUser,
} from "../support/tenancy.js";
import { versionRead } from "../support/version-read.js";
import { type Fixture, PEPPER, startFixture } from "./auth/harness.js";

// A mention is stored as a neutral token. The draft keeps it, so the editor and a copy see what was typed; the version is
// frozen with the text as the channel's provider writes it, which is what is counted, hashed and published.
const base = {
  ...fixtureOAuthManifest,
  providerDefault: { max_length: 280, sensitive: false, tag: "x" },
  limits: {
    ...fixtureOAuthManifest.limits,
    textLength: { ...fixtureOAuthManifest.limits.textLength, value: 500 },
  },
};
const syntax = (template: string) => ({
  template,
  source: "https://docs.fixture.example/mentions",
  checked: "2026-12-02",
});
const manifestOf = (id: string, mentionSyntax?: unknown) =>
  manifestSchema.parse({ ...base, id, ...(mentionSyntax === undefined ? {} : { mentionSyntax }) });

let fx: Fixture;
let ws: string;
let cookie: string;
const channels: Record<string, string> = {};
const send = (method: string, path: string, body?: unknown, headers: Record<string, string> = {}) =>
  fx.request(path, { method, headers: { cookie, ...headers }, ...(body === undefined ? {} : { body }) });
const posts = () => `/api/v1/workspaces/${ws}/posts`;
const variantOf = (channel: string, text: string, parts: string[] = []) => ({
  channel_id: channel,
  locale: null,
  post_type: "text",
  text,
  parts: parts.map((part) => ({ kind: "thread_reply", text: part })),
  settings: {},
  media: [],
});
const dataOf = async (answer: Response) => ((await answer.json()) as { data: Record<string, unknown> }).data;
const snapshotOf = async (version: string) =>
  (
    await fx.admin((client) =>
      client.query("SELECT snapshot FROM app.post_versions WHERE id = $1", [version]),
    )
  ).rows[0].snapshot as {
    draft: { variants: { text: string; parts: { text: string }[] }[] };
    resolved: { variants: { text: string; parts: { text: string }[] }[] };
  };

beforeAll(async () => {
  const providers = Object.fromEntries(
    [
      ["fixture_at", manifestOf("fixture_at", syntax("@{handle}"))],
      ["fixture_angle", manifestOf("fixture_angle", syntax("<{handle}>"))],
      ["fixture_plain", manifestOf("fixture_plain")],
    ].map(([id, manifest]) => [
      id,
      {
        adapter: createFixtureAdapter({ baseUrl: "http://127.0.0.1:1", clientId: "c" }),
        manifest: manifest as ReturnType<typeof manifestOf>,
      },
    ]),
  );
  fx = await startFixture({ channels: { providers, fetch, pepper: new SealedSecret(PEPPER) } });
  const founder = await signedUser(fx, "mention-founder");
  ws = await seedWorkspace(fx, await seedOrganization(fx, founder.id));
  await addWorkspaceMember(fx, ws, founder.id, "owner");
  cookie = founder.cookie;
  for (const id of Object.keys(providers)) {
    channels[id] = await seedChannel(fx, ws, "connected", `mention-${id}`, id);
  }
});
afterAll(() => fx.close());

describe("a mention at the version freeze", () => {
  // [provider, the draft text, a follow-up part, the text and part as the provider is sent them]
  const CASES: [string, string, string, string, string][] = [
    [
      "fixture_at",
      "Hi {{mention:alice@example.social}}",
      "{{mention:bob}} too",
      "Hi @alice@example.social",
      "@bob too",
    ],
    ["fixture_angle", "Hi {{mention:alice}}", "{{mention:bob}} too", "Hi <alice>", "<bob> too"],
    ["fixture_plain", "Hi {{mention:alice}}", "{{mention:bob}} too", "Hi @alice", "@bob too"],
  ];
  it.each(CASES)(
    "%s: the draft keeps the token and the version carries the rendered text and part",
    async (provider, text, part, rendered, renderedPart) => {
      const made = await send("POST", posts(), {
        draft: { variants: [variantOf(channels[provider] as string, text, [part])] },
      });
      expect(made.status).toBe(201);
      const snapshot = await snapshotOf((await dataOf(made)).version_id as string);
      expect(snapshot.draft.variants[0]).toMatchObject({ text, parts: [{ text: part }] });
      expect(snapshot.resolved.variants[0]).toMatchObject({
        text: rendered,
        parts: [{ text: renderedPart }],
      });
    },
  );

  it("a variant with no mention writes no rendered copy of its text or parts", async () => {
    const made = await send("POST", posts(), {
      draft: { variants: [variantOf(channels.fixture_at as string, "Plain words", ["A plain part"])] },
    });
    const snapshot = await snapshotOf((await dataOf(made)).version_id as string);
    expect(Object.keys(snapshot.resolved.variants[0] ?? {}).sort()).toEqual([
      "channel_id",
      "locale",
      "settings",
    ]);
  });

  it("a draft read back for editing or copying still holds the token", async () => {
    const made = await send("POST", posts(), {
      draft: { variants: [variantOf(channels.fixture_at as string, "Hi {{mention:alice}}")] },
    });
    const id = (await dataOf(made)).id as string;
    const read = await dataOf(await send("GET", `${posts()}/${id}`));
    expect(JSON.stringify(read)).toContain("{{mention:alice}}");
  });
});

describe("a mention at scheduling", () => {
  it("counts the rendered text, not the token", async () => {
    const send500 = async (text: string) => {
      const made = await send("POST", posts(), {
        draft: { variants: [variantOf(channels.fixture_at as string, text)] },
      });
      const id = (await dataOf(made)).id as string;
      const path = `${posts()}/${id}/schedule`;
      const named = { "idempotency-key": `mention-${text.length}`, ...(await versionRead(fx, path)) };
      return send("POST", path, { local_due: "2099-01-05T09:00" }, named);
    };
    // 490 characters and a token of 17 are 507 as typed and 496 once written as `@alice`.
    const fits = await send500(`${"x".repeat(490)}{{mention:alice}}`);
    const over = await send500(`${"x".repeat(496)}{{mention:alice}}`);
    const reasons = async (answer: Response) =>
      (
        (await answer.json()) as { error?: { details?: { issues?: { reason: string }[] } } }
      ).error?.details?.issues?.map((issue) => issue.reason);
    expect((await reasons(fits)) ?? []).not.toContain("too_long");
    expect(await reasons(over)).toContain("too_long");
  });
});
