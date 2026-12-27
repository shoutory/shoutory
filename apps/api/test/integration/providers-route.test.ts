import { SealedSecret } from "@shoutory/core/crypto";
import { manifestSchema } from "@shoutory/provider-sdk/manifest";
import { fixtureOAuthManifest } from "@shoutory/testkit/fixture-oauth/manifest";
import { startFixtureOAuthSimulator } from "@shoutory/testkit/fixture-oauth/simulator";
import { createFixtureAdapter } from "@shoutory/testkit/fixture-provider/adapter";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { makeInstanceAdmin } from "../support/instance-admin.js";
import { FAKE_CLIENT } from "../support/oauth-fake.js";
import { addWorkspaceMember, seedOrganization, seedWorkspace, signedUser } from "../support/tenancy.js";
import { type Fixture, ORIGIN, PEPPER, startFixture } from "./auth/harness.js";

type User = { id: string; cookie: string };
let fx: Fixture;
let sim: Awaited<ReturnType<typeof startFixtureOAuthSimulator>>;
let ws: string;
const users: Record<string, User> = {};
const user = (name: string): User => {
  const found = users[name];
  if (!found) throw new Error(`no user ${name}`);
  return found;
};
const SEATS = ["owner", "admin", "editor", "approver", "viewer"] as const;
const MISSING = "019a0000-0000-7000-8000-000000000000";
const ALLOWLIST = [
  "auth_kind",
  "capabilities",
  "connectable",
  "counting",
  "display_name",
  "edit_settings",
  "follow_up_roles",
  "follow_ups_are_messages",
  "id",
  "lifecycle",
  "limits",
  "linkable",
  "mention_syntax",
  "needs_instance_host",
  "needs_login_hint",
  "needs_public_origin",
  "secret_help",
  "secret_kind",
  "sensitive_setting",
  "settings",
  "settings_in_text_limit",
  "warning_setting",
];
const NO_STEPS = {
  needs_login_hint: false,
  needs_public_origin: false,
  secret_kind: null,
  secret_help: null,
};
const COMPOSER = {
  capabilities: [...fixtureOAuthManifest.capabilities],
  counting: fixtureOAuthManifest.counting,
  edit_settings: [],
  follow_up_roles: [...fixtureOAuthManifest.followUpRoles],
  follow_ups_are_messages: false,
  limits: { text_length: 500, media_max_count: 4 },
  mention_syntax: null,
  settings: [],
  settings_in_text_limit: [],
  warning_setting: null,
  sensitive_setting: null,
};
const { textLength: _length, ...limitsWithoutLength } = fixtureOAuthManifest.limits;
const manifestOf = (id: string, displayName: string, lifecycle: "beta" | "ga") =>
  manifestSchema.parse({ ...fixtureOAuthManifest, id, displayName, lifecycle });
// A provider whose host is the one each channel stores (an instance network) needs the host typed at the start.
const instanceManifestOf = (id: string, displayName: string) => {
  const { egressHosts: _hosts, ...rest } = fixtureOAuthManifest;
  return manifestSchema.parse({ ...rest, id, displayName, lifecycle: "beta", egressHostSource: "channel" });
};

// A provider whose server reads this app's own client document: nothing is registered with it.
function documentsProvider() {
  const adapter = createFixtureAdapter({ baseUrl: sim.url, clientId: FAKE_CLIENT, issuer: sim.url });
  return {
    adapter: { ...adapter, connect: { ...adapter.connect, publicDocuments: async () => ({}) } },
    manifest: manifestOf("fixture_docs", "Documents Network", "beta"),
  };
}

beforeAll(async () => {
  sim = await startFixtureOAuthSimulator({ now: () => new Date() });
  // Declared in reverse id order, so the sorted answer is the route's doing. The second adapter has no client id and
  // so no connect side.
  fx = await startFixture({
    channels: {
      providers: {
        fixture_secret: {
          adapter: createFixtureAdapter({ baseUrl: sim.url }),
          manifest: manifestSchema.parse({
            ...fixtureOAuthManifest,
            id: "fixture_secret",
            displayName: "Secret Network",
            auth: { method: "bot_token" },
            followUpsAreMessages: true,
            mentionSyntax: {
              template: "<{handle}>",
              source: "https://docs.fixture.example/mentions",
              checked: "2026-12-02",
            },
            limits: {
              ...limitsWithoutLength,
              textBytes: { ...fixtureOAuthManifest.limits.textLength, value: 1000 },
              hashtagMaxCount: { ...fixtureOAuthManifest.limits.textLength, value: 30 },
              captionLength: { ...fixtureOAuthManifest.limits.textLength, value: 200 },
              altTextLength: { ...fixtureOAuthManifest.limits.textLength, value: 0 },
            },
            providerDefault: { tag: "x", sensitive: false, max_length: 280, note: "", body: "" },
            settingsAllowed: { tag: ["x", "y"] },
            settingsText: { note: { max: 20, link: true }, body: { max: 40 } },
            settingsInTextLimit: ["tag"],
            warningSetting: "tag",
            sensitiveSetting: "sensitive",
          }),
        },
        fixture_docs: documentsProvider(),
        fixture_beta: {
          adapter: createFixtureAdapter({ baseUrl: sim.url }),
          manifest: instanceManifestOf("fixture_beta", "Beta Network"),
        },
        fixture_alpha: {
          adapter: createFixtureAdapter({ baseUrl: sim.url, clientId: FAKE_CLIENT, issuer: sim.url }),
          manifest: manifestOf("fixture_alpha", "Alpha Network", "ga"),
        },
      },
      fetch,
      pepper: new SealedSecret(PEPPER),
    },
  });
  const founder = await signedUser(fx, "prov-org");
  await fx.admin((client) => makeInstanceAdmin(client, founder.id));
  users.instanceAdmin = founder;
  ws = await seedWorkspace(fx, await seedOrganization(fx, founder.id));
  for (const name of [...SEATS, "outsider", "foreign"]) users[name] = await signedUser(fx, `prov-${name}`);
  for (const seat of SEATS) await addWorkspaceMember(fx, ws, user(seat).id, seat);
  const other = await seedWorkspace(fx, await seedOrganization(fx, user("foreign").id));
  await addWorkspaceMember(fx, other, user("foreign").id, "owner");
});
afterAll(async () => {
  await sim.close();
  await fx.close();
});

const providers = (who: User, workspace = ws) =>
  fx.request(`/api/v1/workspaces/${workspace}/providers`, { headers: { cookie: who.cookie } });
const errorOf = async (answer: Response) => {
  const { error } = (await answer.json()) as { error: { code: string } };
  return [answer.status, error.code];
};

describe("who may read the providers (channels.view)", () => {
  it.each([
    ["owner", 200],
    ["admin", 200],
    ["editor", 200],
    ["approver", 403],
    ["viewer", 403],
  ])("a %s gets %i", async (role, status) => {
    expect((await providers(user(role))).status).toBe(status);
  });

  it.each(["outsider", "foreign"])(
    "%s (a non-member, a member of another workspace) gets the identical 404 as for a missing workspace",
    async (who) => {
      const real = await providers(user(who));
      const missing = await providers(user(who), MISSING);
      expect(real.status).toBe(404);
      expect(await errorOf(real)).toEqual(await errorOf(missing));
    },
  );

  it("a caller who is not signed in gets 401", async () => {
    expect((await fx.request(`/api/v1/workspaces/${ws}/providers`)).status).toBe(401);
  });
});

describe("what the providers route answers", () => {
  it("lists every registered provider by id with exactly the allowlisted fields, the display name from its manifest and whether it can connect", async () => {
    const answer = await providers(user("admin"));
    const text = await answer.text();
    const body = JSON.parse(text) as { data: Array<Record<string, unknown>> };
    expect(body.data.map((row) => Object.keys(row).sort())).toEqual(body.data.map(() => ALLOWLIST));
    expect(body.data.filter((row) => ["fixture_alpha", "fixture_beta"].includes(String(row.id)))).toEqual([
      {
        id: "fixture_alpha",
        display_name: "Alpha Network",
        lifecycle: "ga",
        auth_kind: "oauth2_pkce",
        connectable: true,
        linkable: true,
        needs_instance_host: false,
        ...NO_STEPS,
        ...COMPOSER,
      },
      {
        id: "fixture_beta",
        display_name: "Beta Network",
        lifecycle: "beta",
        auth_kind: "oauth2_pkce",
        connectable: false,
        linkable: false,
        needs_instance_host: true,
        ...NO_STEPS,
        ...COMPOSER,
      },
    ]);
    // Nothing of the manifest's internals or of the adapter reaches the answer: scopes, hosts, limit sources.
    for (const internal of fixtureOAuthManifest.scopes) expect(text).not.toContain(internal);
    for (const internal of [
      ...fixtureOAuthManifest.egressHosts,
      "docs.fixture.example",
      "scopes",
      "source",
    ]) {
      expect(text).not.toContain(internal);
    }
    expect(text).not.toContain(new URL(sim.url).host);
  });

  it.each([
    ["fixture_alpha", true],
    ["fixture_docs", true],
    ["fixture_secret", false],
    ["fixture_beta", false],
  ])("says whether a client can connect %s through a link: %s", async (id, linkable) => {
    const body = (await (await providers(user("admin"))).json()) as { data: Array<Record<string, unknown>> };
    expect(body.data.find((row) => row.id === id)?.linkable).toBe(linkable);
  });
});

describe("the limits the providers route states", () => {
  it("states a limit as a number only where the manifest has it, and leaves any other limit out", async () => {
    const body = (await (await providers(user("admin"))).json()) as { data: Array<Record<string, unknown>> };
    const secret = body.data.find((row) => row.id === "fixture_secret");
    expect(secret?.limits).toEqual({
      text_bytes: 1000,
      media_max_count: 4,
      hashtag_max_count: 30,
      caption_length: 200,
      alt_length: 0,
    });
    expect(secret?.settings_in_text_limit).toEqual(["tag"]);
    expect([secret?.warning_setting, secret?.sensitive_setting]).toEqual(["tag", "sensitive"]);
    expect(secret?.mention_syntax).toBe("<{handle}>");
  });
});

describe("how the providers route says a part arrives", () => {
  it("says where a part is sent as a message of its own rather than a reply", async () => {
    const body = (await (await providers(user("admin"))).json()) as { data: Array<Record<string, unknown>> };
    const secret = body.data.find((row) => row.id === "fixture_secret");
    expect(secret?.follow_ups_are_messages).toBe(true);
  });
});

describe("the settings the providers route declares", () => {
  it("states each declared setting with its type, default and allowed values, by key, and none where none is declared", async () => {
    const body = (await (await providers(user("admin"))).json()) as { data: Array<Record<string, unknown>> };
    expect(body.data.find((row) => row.id === "fixture_secret")?.settings).toEqual([
      { key: "max_length", type: "number", default: 280, allowed: null },
      { key: "sensitive", type: "boolean", default: false, allowed: null },
      { key: "tag", type: "string", default: "x", allowed: ["x", "y"] },
      // A setting with a text rule follows the others, in the order the manifest declares it.
      { key: "note", type: "string", default: "", allowed: null, max_length: 20, link: true },
      { key: "body", type: "string", default: "", allowed: null, max_length: 40 },
    ]);
    expect(body.data.find((row) => row.id === "fixture_alpha")?.settings).toEqual([]);
  });
});

describe("the operator's provider list (instance admins only)", () => {
  const adminProviders = (who: User) =>
    fx.request("/api/v1/admin/providers", { headers: { cookie: who.cookie } });

  it("answers each provider with exactly the allowlisted fields and the redirect URI an operator registers", async () => {
    const answer = await adminProviders(user("instanceAdmin"));
    expect(answer.status).toBe(200);
    const text = await answer.text();
    const body = JSON.parse(text) as { data: Array<Record<string, unknown>> };
    const fields = [
      "api_ends_on",
      "api_version",
      "auth_kind",
      "display_name",
      "id",
      "lifecycle",
      "needs_instance_host",
      "redirect_uri",
      "registration",
    ];
    expect(body.data.map((row) => Object.keys(row).sort())).toEqual(body.data.map(() => fields));
    // Only a provider that registers a redirect address shows one; the others name what they do instead.
    expect(body.data).toMatchObject([
      {
        id: "fixture_alpha",
        registration: "redirect_uri",
        redirect_uri: `${ORIGIN}/api/v1/connect/fixture_alpha/callback`,
      },
      { id: "fixture_beta", registration: "per_server", redirect_uri: null, needs_instance_host: true },
      { id: "fixture_docs", registration: "client_document", redirect_uri: null },
      { id: "fixture_secret", registration: "none", redirect_uri: null },
    ]);
    for (const internal of fixtureOAuthManifest.scopes) expect(text).not.toContain(internal);
    expect(text).not.toContain(new URL(sim.url).host);
    expect(text).not.toContain(FAKE_CLIENT);
  });

  it.each(["owner", "outsider"])("a %s who is not an instance admin gets 404", async (who) => {
    const answer = await adminProviders(user(who));
    expect(await errorOf(answer)).toEqual([404, "not_found"]);
  });
});
