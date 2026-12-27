import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { approvalDb, IP, requestId } from "../support/approval-db.js";
import { asUser, OA, U, WA, WB } from "../support/members-seed.js";

const t = approvalDb();

const ORG_LOGO = `SELECT app.organization_branding_save($1, 'Acme', '#0b5fd1', '#ffffff', '#8ab4ff', '#101010',
  $2, $3, NULL, NULL, $4, $5)`;
const WS_LOGO = `SELECT app.workspace_branding_save($1, '#0b5fd1', '#ffffff', '#8ab4ff', '#101010', $2, $3, $4)`;

const orgLogo = (org: string, ws: string | null, media: string | null) =>
  t.exec(asUser(U.orgOwner), ORG_LOGO, [org, ws, media, requestId(), IP]);
const wsLogo = (ws: string, media: string | null) =>
  t.exec(asUser(U.owner), WS_LOGO, [ws, media, requestId(), IP]);

interface Planted {
  ws?: string;
  state?: string;
  mime?: string | null;
  bytes?: number;
  // The metadata-stripped copy that clients are shown; "ready" unless said otherwise.
  stripped?: "ready" | "pending" | "failed" | "none";
  strippedBytes?: number;
  width?: number;
  height?: number;
  // Days since a collection run found the asset unused; NULL means no run has.
  unreferencedDays?: number | null;
}
async function plantAsset(o: Planted = {}): Promise<string> {
  const id = randomUUID();
  const [ws, state] = [o.ws ?? WA, o.state ?? "ready"];
  await t.admin((client) =>
    client.query(
      `INSERT INTO app.media_assets (id, workspace_id, object_key, file_name, mime, byte_size, width, height, source,
         created_by, state, sha256, unreferenced_since)
       VALUES ($1::uuid, $2::uuid, 'ws/' || $2::text || '/' || $1::text || '/1/original', 'logo.png', $3, $4, $5, $6,
         'upload', $7::uuid, $8::text,
         CASE WHEN $8::text IN ('uploaded', 'scanning', 'processing', 'ready') THEN sha256(convert_to($1::text, 'UTF8')) END,
         CASE WHEN $9::float8 IS NOT NULL THEN now() - make_interval(secs => $9::float8 * 86400) END)`,
      [
        id,
        ws,
        o.mime === undefined ? "image/png" : o.mime,
        o.bytes ?? 20_000,
        o.width ?? 256,
        o.height ?? 256,
        U.editor,
        state,
        o.unreferencedDays === undefined ? 31 : o.unreferencedDays,
      ],
    ),
  );
  const copy = o.stripped ?? "ready";
  if (copy !== "none") {
    await t.admin((client) =>
      client.query(
        `INSERT INTO app.media_derivatives (workspace_id, media_id, profile, object_key, state, sha256, byte_size)
         VALUES ($1::uuid, $2::uuid, 'stripped', 'ws/' || $1::text || '/' || $2::text || '/1/stripped', $3::text,
           sha256(convert_to($2::text, 'UTF8')), $4)`,
        [ws, id, copy, o.strippedBytes ?? o.bytes ?? 20_000],
      ),
    );
  }
  return id;
}

// The logo as a stored reference, set by the administrator so the reference tests do not depend on the writers.
const pinOrg = (ws: string | null, media: string | null) =>
  t.admin((client) =>
    client.query(
      `INSERT INTO app.organization_branding (organization_id, product_name, logo_workspace_id, logo_media_id)
       VALUES ($1, 'Acme', $2, $3)
       ON CONFLICT (organization_id) DO UPDATE SET logo_workspace_id = $2, logo_media_id = $3`,
      [OA, ws, media],
    ),
  );
const pinWs = (ws: string, media: string | null) =>
  t.admin((client) =>
    client.query(
      `INSERT INTO app.workspace_branding (workspace_id, primary_light, logo_media_id) VALUES ($1, '#0b5fd1', $2)
       ON CONFLICT (workspace_id) DO UPDATE SET logo_media_id = $2`,
      [ws, media],
    ),
  );

const orgRow = async () =>
  (await t.rows("SELECT * FROM app.organization_branding WHERE organization_id = $1", [OA]))[0];
const wsRow = async () =>
  (await t.rows("SELECT * FROM app.workspace_branding WHERE workspace_id = $1", [WA]))[0];

const LIMITS = 256 * 1024;
const ACCEPTED: [string, Planted][] = [
  ["a ready PNG", { mime: "image/png" }],
  ["a ready JPEG", { mime: "image/jpeg" }],
  ["a PNG of exactly 256 KiB", { bytes: LIMITS }],
  ["a PNG of exactly 1024 by 1024 pixels", { width: 1024, height: 1024 }],
];
const REFUSED: [string, Planted][] = [
  ["an SVG", { mime: "image/svg+xml" }],
  ["a GIF", { mime: "image/gif" }],
  ["a WebP", { mime: "image/webp" }],
  ["an image with no known type", { mime: null }],
  ["a file over 256 KiB", { bytes: LIMITS + 1 }],
  ["an image 1025 pixels wide", { width: 1025 }],
  ["an image 1025 pixels high", { height: 1025 }],
  ["an image with no stripped copy", { stripped: "none" }],
  ["an image whose stripped copy is still being made", { stripped: "pending" }],
  ["an image whose stripped copy failed", { stripped: "failed" }],
  ["an image whose stripped copy is over 256 KiB", { strippedBytes: LIMITS + 1 }],
  ["a deleted medium", { state: "deleted" }],
  ["a medium still processing", { state: "processing" }],
  ["a rejected medium", { state: "rejected" }],
  ["a medium of a workspace of another organization", { ws: WB }],
];

describe("the organization logo", () => {
  it.each(ACCEPTED)("accepts %s of a workspace of the organization", async (_what, planted) => {
    const media = await plantAsset(planted);
    expect((await orgLogo(OA, WA, media)).error).toBeUndefined();
    expect(await orgRow()).toMatchObject({ logo_workspace_id: WA, logo_media_id: media });
  });

  it.each(REFUSED)("refuses %s", async (_what, planted) => {
    const media = await plantAsset(planted);
    const answer = await orgLogo(OA, planted.ws ?? WA, media);
    expect(answer.error?.code).toBe("SH422");
  });

  it("refuses a medium that does not exist and a workspace of another organization", async () => {
    const real = await plantAsset();
    expect((await orgLogo(OA, WA, randomUUID())).error?.code).toBe("SH422");
    expect((await orgLogo(OA, WB, real)).error?.code).toBe("SH422");
  });

  it("a refused logo changes nothing: the row keeps the logo it had", async () => {
    const kept = await plantAsset();
    await orgLogo(OA, WA, kept);
    const refused = await plantAsset({ mime: "image/gif" });
    await orgLogo(OA, WA, refused);
    expect(await orgRow()).toMatchObject({ logo_media_id: kept });
  });

  it("saving with no logo clears it", async () => {
    await orgLogo(OA, WA, await plantAsset());
    expect((await orgLogo(OA, null, null)).error).toBeUndefined();
    expect(await orgRow()).toMatchObject({ logo_workspace_id: null, logo_media_id: null });
  });
});

describe("the workspace logo", () => {
  it.each(ACCEPTED)("accepts %s of the workspace", async (_what, planted) => {
    const media = await plantAsset(planted);
    expect((await wsLogo(WA, media)).error).toBeUndefined();
    expect(await wsRow()).toMatchObject({ workspace_id: WA, logo_media_id: media });
  });

  it.each(REFUSED.filter(([, planted]) => planted.ws === undefined))("refuses %s", async (_what, planted) => {
    expect((await wsLogo(WA, await plantAsset(planted))).error?.code).toBe("SH422");
  });

  it("refuses a medium of another workspace", async () => {
    expect((await wsLogo(WA, await plantAsset({ ws: WB }))).error?.code).toBe("SH422");
  });
});

describe("the logo is a reference to its medium", () => {
  it("clears the logo of both rows when the medium row goes, and keeps the rest of the row", async () => {
    const media = await plantAsset();
    await pinOrg(WA, media);
    await pinWs(WA, media);
    await t.admin((client) => client.query("DELETE FROM app.media_assets WHERE id = $1", [media]));
    expect(await orgRow()).toMatchObject({ logo_media_id: null, product_name: "Acme" });
    expect(await wsRow()).toMatchObject({ logo_media_id: null, primary_light: "#0b5fd1" });
  });
});

describe("the two logo columns of the organization row", () => {
  it.each([
    ["a workspace and no medium", (media: string) => [WA, null, media] as const],
    ["a medium and no workspace", (media: string) => [null, media, media] as const],
  ])("a row naming %s is refused by the table", async (_what, values) => {
    const media = await plantAsset();
    const [ws, id] = values(media);
    const refused = await t.admin((client) =>
      client
        .query(
          `INSERT INTO app.organization_branding (organization_id, logo_workspace_id, logo_media_id)
           VALUES ($1, $2, $3) ON CONFLICT (organization_id) DO UPDATE SET logo_workspace_id = $2, logo_media_id = $3`,
          [OA, ws, id],
        )
        .then(
          () => undefined,
          (error: { code?: string }) => error.code,
        ),
    );
    expect(refused).toBe("23514");
  });
});

describe("the logo follows its workspace", () => {
  it("clears the organization logo when its workspace is deleted", async () => {
    const ws = randomUUID();
    await t.admin((client) =>
      client.query(
        "INSERT INTO app.workspaces (id, organization_id, name, slug) VALUES ($1, $2, 'logo-ws', $3)",
        [ws, OA, `logo-${ws.slice(0, 8)}`],
      ),
    );
    const media = await plantAsset({ ws });
    await pinOrg(ws, media);
    await t.admin(async (client) => {
      await client.query("DELETE FROM app.media_assets WHERE id = $1", [media]);
      await client.query("DELETE FROM app.workspaces WHERE id = $1", [ws]);
    });
    expect(await orgRow()).toMatchObject({ logo_workspace_id: null, logo_media_id: null });
  });

  it("the workspace row goes with its workspace", async () => {
    const ws = randomUUID();
    await t.admin(async (client) => {
      await client.query(
        "INSERT INTO app.workspaces (id, organization_id, name, slug) VALUES ($1, $2, 'gone-ws', $3)",
        [ws, OA, `gone-${ws.slice(0, 8)}`],
      );
      await client.query("INSERT INTO app.workspace_branding (workspace_id) VALUES ($1)", [ws]);
      await client.query("DELETE FROM app.workspaces WHERE id = $1", [ws]);
    });
    expect(await t.rows("SELECT 1 FROM app.workspace_branding WHERE workspace_id = $1", [ws])).toEqual([]);
  });
});

const SYSTEM_JOB = { principalKind: "job" as const, principalId: randomUUID(), jobPurpose: "maintenance" };
const candidates = async () =>
  new Set(
    (await t.exec(SYSTEM_JOB, "SELECT asset_id FROM app.media_gc_candidates(500)", [], "worker")).rows.map(
      (row) => row.asset_id as string,
    ),
  );
const WORKSPACE_JOB = { principalKind: "job" as const, principalId: randomUUID(), workspaceIds: [WA] };
const take = async (media: string) =>
  (
    await t.exec(
      WORKSPACE_JOB,
      "SELECT object_key FROM app.media_gc_take($1, $2, 'unreferenced')",
      [WA, media],
      "worker",
    )
  ).rows;
const remove = (media: string) => t.exec(asUser(U.editor), "SELECT app.media_delete($1, $2)", [WA, media]);

const logos: [string, (media: string) => Promise<unknown>, (media: string) => Promise<unknown>][] = [
  ["the organization logo", (media) => pinOrg(WA, media), () => pinOrg(null, null)],
  ["a workspace logo", (media) => pinWs(WA, media), () => pinWs(WA, null)],
];

describe("a logo is never collected", () => {
  it.each(logos)(
    "%s is not offered for collection, and is once it is no longer the logo",
    async (_what, set, clear) => {
      const [logo, control] = [await plantAsset(), await plantAsset()];
      await set(logo);
      expect([(await candidates()).has(logo), (await candidates()).has(control)]).toEqual([false, true]);
      await clear(logo);
      expect((await candidates()).has(logo)).toBe(true);
    },
  );

  it.each(logos)("%s cannot be taken by the collector", async (_what, set) => {
    const [logo, control] = [await plantAsset(), await plantAsset()];
    await set(logo);
    expect(await take(logo)).toEqual([]);
    expect((await take(control)).length).toBeGreaterThan(0);
  });
});

describe("a logo is never deleted or marked unused", () => {
  it.each(logos)(
    "%s cannot be deleted from the library, and another medium still can",
    async (_what, set) => {
      const [logo, control] = [await plantAsset(), await plantAsset()];
      await set(logo);
      expect((await remove(logo)).error).toMatchObject({
        code: "SH409",
        message: "media_delete: media_in_use",
      });
      expect((await remove(control)).error).toBeUndefined();
      const states = await t.rows("SELECT id, state FROM app.media_assets WHERE id = ANY ($1)", [
        [logo, control],
      ]);
      expect(Object.fromEntries(states.map((row) => [row.id, row.state]))).toEqual({
        [logo]: "ready",
        [control]: "deleted",
      });
    },
  );

  it.each(logos)("%s does not get an unused clock from the marking run", async (_what, set) => {
    const [logo, control] = [
      await plantAsset({ unreferencedDays: null }),
      await plantAsset({ unreferencedDays: null }),
    ];
    await set(logo);
    const run = await t.exec(SYSTEM_JOB, "SELECT app.media_mark_unreferenced(500)", [], "worker");
    expect(run.error).toBeUndefined();
    const marked = await t.rows(
      "SELECT id, unreferenced_since IS NOT NULL AS marked FROM app.media_assets WHERE id = ANY ($1)",
      [[logo, control]],
    );
    expect(Object.fromEntries(marked.map((row) => [row.id, row.marked]))).toEqual({
      [logo]: false,
      [control]: true,
    });
  });
});
