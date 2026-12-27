import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  addOrganizationMember,
  addWorkspaceMember,
  seedOrganization,
  seedWorkspace,
  signedUser,
} from "../support/tenancy.js";
import { type Fixture, startFixture } from "./auth/harness.js";

type User = { id: string; cookie: string };

// The records the sender check can see: a name that is absent answers none, and a broken name fails the lookup.
const dns = new Map<string, string[]>();
const broken = new Set<string>();
const resolveTxt = async (name: string): Promise<string[]> => {
  if (broken.has(name)) throw new Error("the lookup failed");
  return dns.get(name) ?? [];
};

let fx: Fixture;
let org: string;
let ws: string;
let otherWs: string;
const who: Record<"owner" | "admin" | "member" | "editor" | "viewer" | "stranger" | "otherOwner", User> =
  {} as never;

beforeAll(async () => {
  fx = await startFixture({
    ssoResolveTxt: resolveTxt,
    mail: { from: "Shoutory <noreply@mail.example.test>", dkimSelector: "s1" },
  });
  who.owner = await signedUser(fx, "brand-owner");
  org = await seedOrganization(fx, who.owner.id);
  ws = await seedWorkspace(fx, org);
  who.admin = await signedUser(fx, "brand-admin");
  await addOrganizationMember(fx, org, who.admin.id, "admin");
  who.member = await signedUser(fx, "brand-member");
  await addOrganizationMember(fx, org, who.member.id, "member");
  who.editor = await signedUser(fx, "brand-editor");
  await addWorkspaceMember(fx, ws, who.editor.id, "editor");
  who.viewer = await signedUser(fx, "brand-viewer");
  await addWorkspaceMember(fx, ws, who.viewer.id, "viewer");
  who.stranger = await signedUser(fx, "brand-stranger");
  who.otherOwner = await signedUser(fx, "brand-other");
  const otherOrg = await seedOrganization(fx, who.otherOwner.id);
  otherWs = await seedWorkspace(fx, otherOrg);
});
afterAll(() => fx.close());

const GOOD = {
  light: { primary: "#0b5fd1", on_primary: "#ffffff" },
  dark: { primary: "#8ab4ff", on_primary: "#101010" },
};
const ORG_BODY = { product_name: "Acme Social", colours: GOOD, logo: null, sender: null };
const WS_BODY = { colours: GOOD, logo_media_id: null };

const orgPath = () => `/api/v1/organizations/${org}/branding`;
const wsPath = () => `/api/v1/workspaces/${ws}/branding`;
const call = (user: User | null, method: string, path: string, body?: unknown) =>
  fx.request(path, {
    method,
    headers: user ? { cookie: user.cookie } : {},
    ...(body === undefined ? {} : { body }),
  });
const json = async (answer: Response) => (await answer.clone().json()) as Record<string, unknown>;
const dataOf = async (answer: Response) => (await json(answer)).data as Record<string, unknown>;
const codeOf = async (answer: Response) =>
  ((await json(answer)).error as { code?: string } | undefined)?.code;

async function plantMedia(o: { mime?: string } = {}): Promise<string> {
  const id = randomUUID();
  const workspace = ws;
  const bytes = 20_000;
  await fx.admin(async (client) => {
    await client.query(
      `INSERT INTO app.media_assets (id, workspace_id, object_key, file_name, mime, byte_size, width, height, source,
         created_by, state, sha256)
       VALUES ($1::uuid, $2::uuid, 'ws/' || $2::text || '/' || $1::text || '/1/original', 'logo.png', $3, $4, 256, 256,
         'upload', $5::uuid, 'ready', sha256(convert_to($1::text, 'UTF8')))`,
      [id, workspace, o.mime ?? "image/png", bytes, who.owner.id],
    );
    await client.query(
      `INSERT INTO app.media_derivatives (workspace_id, media_id, profile, object_key, state, sha256, byte_size)
       VALUES ($1::uuid, $2::uuid, 'stripped', 'ws/' || $1::text || '/' || $2::text || '/1/stripped', 'ready',
         sha256(convert_to($2::text, 'UTF8')), $3)`,
      [workspace, id, bytes],
    );
  });
  return id;
}

// Every new route: who may call it, and the answer for everyone else.
const ROUTES: [string, string, () => string, unknown][] = [
  ["save the organization branding", "PUT", orgPath, ORG_BODY],
  ["save the workspace branding", "PUT", wsPath, WS_BODY],
  ["check the sender", "POST", () => `${orgPath()}/sender/check`, {}],
];

describe("who may write branding", () => {
  it.each([
    ["an organization Owner", 200, 200, () => who.owner],
    ["an organization Admin", 200, 200, () => who.admin],
    ["an organization member", 403, 404, () => who.member],
    ["a workspace Editor", 404, 403, () => who.editor],
    ["a workspace Viewer", 404, 403, () => who.viewer],
    ["a stranger", 404, 404, () => who.stranger],
    ["the Owner of another organization", 404, 404, () => who.otherOwner],
  ])(
    "%s: the organization write answers %i and the workspace write %i",
    async (_who, orgStatus, wsStatus, user) => {
      const [org1, ws1] = [
        await call(user(), "PUT", orgPath(), ORG_BODY),
        await call(user(), "PUT", wsPath(), WS_BODY),
      ];
      expect([org1.status, ws1.status]).toEqual([orgStatus, wsStatus]);
    },
  );
});

describe("who is told that colours are too faint", () => {
  it.each([
    ["a workspace Editor", 404, 403, () => who.editor],
    ["an organization member", 403, 404, () => who.member],
    ["a stranger", 404, 404, () => who.stranger],
    ["an organization Owner", 422, 422, () => who.owner],
  ])(
    "%s: colours below the minimum change nothing and are named only to a caller who may write (%i, %i)",
    async (_who, orgStatus, wsStatus, user) => {
      await fx.admin((client) => client.query("DELETE FROM app.organization_branding"));
      const faint = { ...GOOD, light: { primary: "#0b5fd1", on_primary: "#a9c5f1" } };
      const [org1, ws1] = [
        await call(user(), "PUT", orgPath(), { ...ORG_BODY, colours: faint }),
        await call(user(), "PUT", wsPath(), { colours: faint, logo_media_id: null }),
      ];
      const rows = await fx.admin(
        async (client) =>
          (await client.query("SELECT count(*)::int AS n FROM app.organization_branding")).rows,
      );
      expect([org1.status, ws1.status, rows[0]?.n]).toEqual([orgStatus, wsStatus, 0]);
    },
  );
});

describe("the guards every branding write route has", () => {
  it.each(ROUTES)("%s: a caller with no session is refused", async (_title, method, path, body) => {
    expect((await call(null, method, path(), body)).status).toBe(401);
  });

  it.each(ROUTES)(
    "%s: a request without the web client headers is refused and changes nothing",
    async (_title, method, path, body) => {
      await fx.admin((client) => client.query("DELETE FROM app.organization_branding"));
      const answer = await fx.app.request(
        path(),
        {
          method,
          headers: { cookie: who.owner.cookie, "content-type": "application/json" },
          body: JSON.stringify(body),
        },
        { incoming: { socket: { remoteAddress: "192.0.2.201" } } },
      );
      const rows = await fx.admin(
        async (client) =>
          (await client.query("SELECT count(*)::int AS n FROM app.organization_branding")).rows,
      );
      expect([answer.status, rows[0]?.n]).toEqual([403, 0]);
    },
  );
});

describe("who may read branding", () => {
  it.each([
    ["an organization Owner", 200, 200, () => who.owner],
    ["an organization Admin", 200, 200, () => who.admin],
    ["an organization member with no workspace", 404, 404, () => who.member],
    ["a workspace Viewer", 404, 200, () => who.viewer],
    ["a stranger", 404, 404, () => who.stranger],
    ["the Owner of another organization", 404, 404, () => who.otherOwner],
  ])(
    "%s: the organization read answers %i and the workspace read %i",
    async (_who, orgStatus, wsStatus, user) => {
      const [org1, ws1] = [await call(user(), "GET", orgPath()), await call(user(), "GET", wsPath())];
      expect([org1.status, ws1.status]).toEqual([orgStatus, wsStatus]);
    },
  );
});

describe("saving and reading the organization branding", () => {
  it("what is saved is read back, with exactly the documented fields", async () => {
    expect((await call(who.admin, "PUT", orgPath(), ORG_BODY)).status).toBe(200);
    const read = await dataOf(await call(who.admin, "GET", orgPath()));
    expect(read).toEqual({
      product_name: "Acme Social",
      colours: GOOD,
      logo: null,
      sender: null,
    });
  });

  it("a sender is saved unverified and shown with its address and name", async () => {
    const body = { ...ORG_BODY, sender: { address: "hello@acme.example.test", name: "Acme Social" } };
    expect((await call(who.owner, "PUT", orgPath(), body)).status).toBe(200);
    const read = await dataOf(await call(who.owner, "GET", orgPath()));
    expect(read.sender).toEqual({
      address: "hello@acme.example.test",
      name: "Acme Social",
      verified_at: null,
      challenge: {
        name: "_shoutory-sender.acme.example.test",
        value: expect.stringMatching(/^shoutory-sender=[0-9a-f]{64}$/),
      },
    });
  });

  it("the organization and the workspace answer their own values", async () => {
    await call(who.owner, "PUT", orgPath(), ORG_BODY);
    await call(who.owner, "PUT", wsPath(), { colours: GOOD, logo_media_id: null });
    const read = await dataOf(await call(who.viewer, "GET", wsPath()));
    expect(read).toEqual({ colours: GOOD, logo_media_id: null });
    expect((await call(who.stranger, "GET", `/api/v1/workspaces/${otherWs}/branding`)).status).toBe(404);
  });
});

const withColours = (light: { primary: string; on_primary: string }) => ({
  ...ORG_BODY,
  colours: { ...GOOD, light },
});

describe("the colours of a write", () => {
  it("refuses a pair below 4.5 to one and names it, in either write", async () => {
    const faint = { primary: "#0b5fd1", on_primary: "#a9c5f1" };
    const answers = [
      await call(who.owner, "PUT", orgPath(), withColours(faint)),
      await call(who.owner, "PUT", wsPath(), { colours: { ...GOOD, light: faint }, logo_media_id: null }),
    ];
    for (const answer of answers) {
      const error = (await json(answer)).error as {
        code: string;
        details: { pairs: string[]; ratios: string[] };
      };
      expect([answer.status, error.code, error.details.pairs]).toEqual([
        422,
        "unprocessable_content",
        ["light:on_primary"],
      ]);
      expect(Number(error.details.ratios[0])).toBeLessThan(4.5);
    }
  });

  it("refuses a focus ring below 3 to one in the dark theme and names it", async () => {
    const answer = await call(who.owner, "PUT", orgPath(), {
      ...ORG_BODY,
      colours: { ...GOOD, dark: { primary: "#1f1d1a", on_primary: "#ffffff" } },
    });
    const error = (await json(answer)).error as { details: { pairs: string[] } };
    expect([answer.status, error.details.pairs]).toEqual([422, ["dark:focus_ring"]]);
  });
});

describe("what the body may hold", () => {
  it.each([
    ["colours of one theme only", { ...ORG_BODY, colours: { light: GOOD.light } }],
    ["a colour that is not lower-case hex", withColours({ primary: "#0B5FD1", on_primary: "#ffffff" })],
    ["a colour name", withColours({ primary: "blue", on_primary: "#ffffff" })],
    ["a product name with a line break", { ...ORG_BODY, product_name: "Acme\nBcc: x@example.test" }],
    [
      "a sender address with a line break",
      { ...ORG_BODY, sender: { address: "a@acme.example.test\nBcc: x", name: "A" } },
    ],
    ["a sender address with no domain dot", { ...ORG_BODY, sender: { address: "a@localhost", name: "A" } }],
    ["an unknown field", { ...ORG_BODY, extra: true }],
  ])("refuses %s", async (_what, body) => {
    expect((await call(who.owner, "PUT", orgPath(), body)).status).toBe(400);
  });
});

describe("the logo of the organization", () => {
  it("is a ready PNG of a workspace of the organization, shown by its workspace and medium", async () => {
    const media = await plantMedia();
    const saved = await call(who.owner, "PUT", orgPath(), {
      ...ORG_BODY,
      logo: { workspace_id: ws, media_id: media },
    });
    expect(saved.status).toBe(200);
    expect((await dataOf(await call(who.owner, "GET", orgPath()))).logo).toEqual({
      workspace_id: ws,
      media_id: media,
    });
  });

  it("answers a refused medium as content that cannot be processed", async () => {
    const media = await plantMedia({ mime: "image/svg+xml" });
    const answer = await call(who.owner, "PUT", orgPath(), {
      ...ORG_BODY,
      logo: { workspace_id: ws, media_id: media },
    });
    expect([answer.status, await codeOf(answer)]).toEqual([422, "unprocessable_content"]);
  });
});
