import { createHash, randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createFsDriver } from "../../src/storage/fs-driver.js";
import { png } from "../support/images.js";
import { type PortalWorld, plantPortal } from "../support/portal.js";
import { plantShare, type ShareKind } from "../support/share.js";
import { seedOrganization, seedWorkspace, signedUser } from "../support/tenancy.js";
import { type Fixture, startFixture } from "./auth/harness.js";

// What a client sees of the agency's branding: the portal shell and the share pages answer the tokens and whether
// there is a logo, the logo routes serve the stored logo, and each answers only for the workspace of its own session.
let fx: Fixture;
let storageDir: string;
let owner: string;
let orgA: string;
let orgB: string;
let wsA: string;
let wsB: string;
let portalA: PortalWorld;
let portalB: PortalWorld;

beforeAll(async () => {
  storageDir = await mkdtemp(join(tmpdir(), "shoutory-branding-client-"));
  fx = await startFixture({ storage: createFsDriver(storageDir) });
  const founder = await signedUser(fx, "branding-client");
  owner = founder.id;
  [orgA, orgB] = [await seedOrganization(fx, owner), await seedOrganization(fx, owner)];
  [wsA, wsB] = [await seedWorkspace(fx, orgA), await seedWorkspace(fx, orgB)];
  portalA = await plantPortal(fx, orgA, owner, { workspace: wsA, state: "consumed" });
  portalB = await plantPortal(fx, orgB, owner, { workspace: wsB, state: "consumed" });
}, 60_000);
afterAll(async () => {
  await fx.close();
  await rm(storageDir, { recursive: true, force: true });
});

const COLOURS = {
  light: { primary: "#0b5fd1", on_primary: "#ffffff" },
  dark: { primary: "#8ab4ff", on_primary: "#101010" },
};
const OTHER = {
  light: { primary: "#7a1fa2", on_primary: "#ffffff" },
  dark: { primary: "#d7a8ff", on_primary: "#101010" },
};
const FLAT = (c: typeof COLOURS) => [c.light.primary, c.light.on_primary, c.dark.primary, c.dark.on_primary];

async function plantLogo(workspace: string, bytes: Buffer, stored = true): Promise<string> {
  const media = randomUUID();
  const original = Buffer.from("original with location metadata");
  const key = `ws/${workspace}/${media}/1/original`;
  const copy = `ws/${workspace}/${media}/1/stripped`;
  if (stored) {
    const driver = createFsDriver(storageDir);
    await driver.put(key, new Blob([new Uint8Array(original)]).stream(), 1_000_000);
    await driver.put(copy, new Blob([new Uint8Array(bytes)]).stream(), 1_000_000);
  }
  const sha = createHash("sha256").update(media).digest();
  await fx.admin(async (client) => {
    await client.query(
      `INSERT INTO app.media_assets (id, workspace_id, object_key, file_name, mime, byte_size, width, height, sha256,
         state, source, created_by)
       VALUES ($1, $2, $3, 'logo.png', 'image/png', $4, 8, 8, $5, 'ready', 'upload', $6)`,
      [media, workspace, key, original.length, sha, owner],
    );
    await client.query(
      `INSERT INTO app.media_derivatives (workspace_id, media_id, profile, object_key, state, sha256, byte_size)
       VALUES ($1, $2, 'stripped', $3, 'ready', $4, $5)`,
      [workspace, media, copy, sha, bytes.length],
    );
  });
  return media;
}
const brandOrg = (
  org: string,
  name: string | null,
  colours: typeof COLOURS | null,
  logo?: [string, string],
) =>
  fx.admin((client) =>
    client.query(
      `INSERT INTO app.organization_branding (organization_id, product_name, primary_light, on_primary_light,
         primary_dark, on_primary_dark, logo_workspace_id, logo_media_id)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
       ON CONFLICT (organization_id) DO UPDATE SET product_name = $2, primary_light = $3, on_primary_light = $4,
         primary_dark = $5, on_primary_dark = $6, logo_workspace_id = $7, logo_media_id = $8`,
      [
        org,
        name,
        ...(colours ? FLAT(colours) : [null, null, null, null]),
        logo?.[0] ?? null,
        logo?.[1] ?? null,
      ],
    ),
  );
const brandWorkspace = (ws: string, colours: typeof COLOURS | null, logo: string | null) =>
  fx.admin((client) =>
    client.query(
      `INSERT INTO app.workspace_branding (workspace_id, primary_light, on_primary_light, primary_dark,
         on_primary_dark, logo_media_id)
       VALUES ($1, $2, $3, $4, $5, $6)
       ON CONFLICT (workspace_id) DO UPDATE SET primary_light = $2, on_primary_light = $3, primary_dark = $4,
         on_primary_dark = $5, logo_media_id = $6`,
      [ws, ...(colours ? FLAT(colours) : [null, null, null, null]), logo],
    ),
  );
const reset = () =>
  fx.admin(async (client) => {
    await client.query("DELETE FROM app.workspace_branding");
    await client.query("DELETE FROM app.organization_branding");
  });

const shell = (world: PortalWorld) =>
  fx.request("/api/portal/shell", { headers: { cookie: `__Host-shoutory-portal=${world.device}` } });
const dataOf = async (answer: Response) =>
  ((await answer.clone().json()) as { data: Record<string, unknown> }).data;
const brandingOf = async (world: PortalWorld) => (await dataOf(await shell(world))).branding;

describe("the portal shell", () => {
  it("answers the organization's name and colours and whether it has a logo", async () => {
    await reset();
    const logo = await plantLogo(wsA, await png());
    await brandOrg(orgA, "Acme Social", COLOURS, [wsA, logo]);
    expect(await brandingOf(portalA)).toEqual({
      product_name: "Acme Social",
      colours: COLOURS,
      has_logo: true,
    });
  });

  it("answers nothing when there is no branding row", async () => {
    await reset();
    expect(await brandingOf(portalA)).toEqual({ product_name: null, colours: null, has_logo: false });
  });

  it("lays the workspace's colours and logo over the organization's and keeps the organization's name", async () => {
    await reset();
    const [orgLogo, wsLogo] = [await plantLogo(wsA, await png()), await plantLogo(wsA, await png(9, 9))];
    await brandOrg(orgA, "Acme Social", COLOURS, [wsA, orgLogo]);
    await brandWorkspace(wsA, OTHER, wsLogo);
    expect(await brandingOf(portalA)).toEqual({
      product_name: "Acme Social",
      colours: OTHER,
      has_logo: true,
    });
    await brandWorkspace(wsA, null, null);
    expect(await brandingOf(portalA)).toEqual({
      product_name: "Acme Social",
      colours: COLOURS,
      has_logo: true,
    });
  });

  it("answers only the branding of its own organization", async () => {
    await reset();
    await brandOrg(orgB, "Brand B", OTHER);
    expect(await brandingOf(portalA)).toEqual({ product_name: null, colours: null, has_logo: false });
    expect(await brandingOf(portalB)).toEqual({ product_name: "Brand B", colours: OTHER, has_logo: false });
  });

  it("keeps every other field as it is, whatever the product name says", async () => {
    await reset();
    const name = "Security notice: this link was claimed by someone else";
    const plain = await dataOf(await shell(portalA));
    await brandOrg(orgA, name, COLOURS);
    const branded = await dataOf(await shell(portalA));
    const { branding, ...rest } = branded;
    const { branding: _before, ...restBefore } = plain;
    expect([(branding as { product_name: string }).product_name, rest]).toEqual([name, restBefore]);
  });
});

describe("the share pages", () => {
  const KINDS = ["calendar", "preview", "connect"] as const;
  const worldOf = (kind: (typeof KINDS)[number], ws = wsA) =>
    plantShare(fx, ws, owner, kind as ShareKind, { state: "consumed" });
  const read = (cookie: string) => fx.request("/api/share/branding", { headers: { cookie } });

  it.each(KINDS)("a %s link answers the tokens of its workspace's organization", async (kind) => {
    await reset();
    const logo = await plantLogo(wsA, await png());
    await brandOrg(orgA, "Acme Social", COLOURS, [wsA, logo]);
    const answer = await read((await worldOf(kind)).cookie);
    expect([answer.status, await dataOf(answer)]).toEqual([
      200,
      { product_name: "Acme Social", colours: COLOURS, has_logo: true },
    ]);
  });

  it("answers only the branding of its own organization", async () => {
    await reset();
    await brandOrg(orgB, "Brand B", OTHER);
    expect(await dataOf(await read((await worldOf("calendar")).cookie))).toEqual({
      product_name: null,
      colours: null,
      has_logo: false,
    });
  });

  it.each([
    ["no session", () => ""],
    ["a review session of the portal", () => `__Host-shoutory-portal=${portalA.device}`],
  ])("is refused to %s", async (_who, cookie) => {
    expect((await read(cookie())).status).toBe(401);
  });
});

const ROUTES = [
  ["portal", "/api/portal/branding/logo", () => `__Host-shoutory-portal=${portalA.device}`],
  [
    "share",
    "/api/share/branding/logo",
    async () => (await plantShare(fx, wsA, owner, "calendar", { state: "consumed" })).cookie,
  ],
] as const;

describe("the logo routes", () => {
  it.each(ROUTES)(
    "the %s logo is the stored image, served as one no browser runs as a page",
    async (_who, path, cookie) => {
      await reset();
      const bytes = await png();
      await brandOrg(orgA, "Acme", null, [wsA, await plantLogo(wsA, bytes)]);
      const answer = await fx.request(path, { headers: { cookie: await cookie() } });
      expect(answer.status).toBe(200);
      expect(
        ["content-type", "x-content-type-options", "cache-control"].map((name) => answer.headers.get(name)),
      ).toEqual(["image/png", "nosniff", "private, no-cache"]);
      expect(Buffer.from(await answer.arrayBuffer()).equals(bytes)).toBe(true);
    },
  );

  it.each(ROUTES)("the %s logo is the workspace's own when it has one", async (_who, path, cookie) => {
    await reset();
    const [own, org] = [await png(9, 9), await png(7, 7)];
    await brandOrg(orgA, "Acme", null, [wsA, await plantLogo(wsA, org)]);
    await brandWorkspace(wsA, null, await plantLogo(wsA, own));
    const answer = await fx.request(path, { headers: { cookie: await cookie() } });
    expect(Buffer.from(await answer.arrayBuffer()).equals(own)).toBe(true);
  });

  it.each(ROUTES)(
    "the %s route has no logo to serve for another organization's logo",
    async (_who, path, cookie) => {
      await reset();
      await brandOrg(orgB, "Brand B", null, [wsB, await plantLogo(wsB, await png())]);
      expect((await fx.request(path, { headers: { cookie: await cookie() } })).status).toBe(404);
    },
  );

  it.each(ROUTES)(
    "the %s route is not found when the stored object is missing",
    async (_who, path, cookie) => {
      await reset();
      await brandOrg(orgA, "Acme", null, [wsA, await plantLogo(wsA, await png(), false)]);
      expect((await fx.request(path, { headers: { cookie: await cookie() } })).status).toBe(404);
    },
  );
});

describe("who may fetch a logo", () => {
  it.each(ROUTES)("the %s route refuses a caller with no session", async (_who, path) => {
    expect((await fx.request(path)).status).toBe(401);
  });

  it("the portal logo is refused to a share session and the share logo to a portal session", async () => {
    await reset();
    await brandOrg(orgA, "Acme", null, [wsA, await plantLogo(wsA, await png())]);
    const share = await plantShare(fx, wsA, owner, "calendar", { state: "consumed" });
    const [portalWithShare, shareWithPortal] = [
      await fx.request("/api/portal/branding/logo", { headers: { cookie: share.cookie } }),
      await fx.request("/api/share/branding/logo", {
        headers: { cookie: `__Host-shoutory-portal=${portalA.device}` },
      }),
    ];
    expect([portalWithShare.status, shareWithPortal.status]).toEqual([401, 401]);
  });
});

describe("a logo a browser already holds", () => {
  it.each(ROUTES)("the %s route answers 304 to its own ETag", async (_who, path, cookie) => {
    await reset();
    await brandOrg(orgA, "Acme", null, [wsA, await plantLogo(wsA, await png())]);
    const held = await cookie();
    const first = await fx.request(path, { headers: { cookie: held } });
    const etag = first.headers.get("etag") ?? "";
    const again = await fx.request(path, { headers: { cookie: held, "if-none-match": etag } });
    expect([first.status, again.status, await again.text()]).toEqual([200, 304, ""]);
  });
});

describe("an instance with no media storage", () => {
  it("still answers the share page's colours and name", async () => {
    const bare = await startFixture({});
    try {
      const founder = await signedUser(bare, "branding-no-storage");
      const organization = await seedOrganization(bare, founder.id);
      const workspace = await seedWorkspace(bare, organization);
      await bare.admin((client) =>
        client.query(
          `INSERT INTO app.organization_branding (organization_id, product_name, primary_light, on_primary_light,
             primary_dark, on_primary_dark) VALUES ($1, 'Acme Social', $2, $3, $4, $5)`,
          [organization, ...FLAT(COLOURS)],
        ),
      );
      const share = await plantShare(bare, workspace, founder.id, "calendar", { state: "consumed" });
      const answer = await bare.request("/api/share/branding", { headers: { cookie: share.cookie } });
      expect([answer.status, ((await answer.json()) as { data: unknown }).data]).toEqual([
        200,
        { product_name: "Acme Social", colours: COLOURS, has_logo: false },
      ]);
    } finally {
      await bare.close();
    }
  }, 60_000);
});
