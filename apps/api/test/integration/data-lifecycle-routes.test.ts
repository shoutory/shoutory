import { randomUUID } from "node:crypto";
import { SealedSecret } from "@shoutory/core/crypto";
import { withSystem } from "@shoutory/db/context/system";
import { manifestSchema } from "@shoutory/provider-sdk/manifest";
import { fixtureOAuthManifest } from "@shoutory/testkit/fixture-oauth/manifest";
import { createFixtureAdapter } from "@shoutory/testkit/fixture-provider/adapter";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { type ChannelProvider, createCredentialService } from "../../src/channels/credentials.js";
import { runErasures } from "../../src/jobs/erasure.js";
import { runExport } from "../../src/jobs/export.js";
import { revokeWorkspaceTokens } from "../../src/jobs/purge-revoke.js";
import { createLogger } from "../../src/logging/logger.js";
import { bodyOf, type HeadStore, headStore } from "../support/audit-seed.js";
import { connectChannel, ledgerKeys, tokenOfAccount } from "../support/ledger-credentials.js";
import { addWorkspaceMember, seedOrganization, seedWorkspace, signedUser } from "../support/tenancy.js";
import { type Fixture, startFixture } from "./auth/harness.js";

type User = { id: string; cookie: string };
let fx: Fixture;
let store: HeadStore;
let org: string;
let owner: User;
let editor: User;
let stranger: User;

beforeAll(async () => {
  store = await headStore();
  fx = await startFixture({ storage: store.storage });
  owner = await signedUser(fx, "routes-owner");
  editor = await signedUser(fx, "routes-editor");
  stranger = await signedUser(fx, "routes-stranger");
  org = await seedOrganization(fx, owner.id);
}, 60_000);
afterAll(async () => {
  await fx.close();
  await store.drop();
});

const ask = (who: User, path: string, init: { method?: string; body?: unknown } = {}) =>
  fx.request(path, {
    method: init.method ?? "GET",
    headers: { cookie: who.cookie, "idempotency-key": randomUUID() },
    ...init,
  });
const json = async (answer: Response) =>
  (await answer.json()) as {
    data?: Record<string, unknown>;
    error?: { code: string; details?: { reason?: string } };
  };

async function space(name = `routes-${randomUUID().slice(0, 8)}`): Promise<string> {
  const ws = await seedWorkspace(fx, org, name);
  await addWorkspaceMember(fx, ws, owner.id, "owner");
  await addWorkspaceMember(fx, ws, editor.id, "editor");
  return ws;
}
const exports = (ws: string) => `/api/v1/workspaces/${ws}/data-exports`;
const worker = () => fx.db.pool("worker");

describe("who may export a workspace", () => {
  it("lets the Owner request one and read its state, and answers an Editor 403 and a stranger 404", async () => {
    const ws = await space();
    const made = await ask(owner, exports(ws), { method: "POST" });
    expect(made.status).toBe(201);
    const id = (await json(made)).data?.id as string;
    expect((await json(await ask(owner, `${exports(ws)}/${id}`))).data?.state).toBe("queued");
    expect((await ask(editor, exports(ws), { method: "POST" })).status).toBe(403);
    expect((await ask(stranger, exports(ws), { method: "POST" })).status).toBe(404);
    expect((await ask(stranger, `${exports(ws)}/${id}`)).status).toBe(404);
  });
});

describe("the picture of a channel in an export", () => {
  it("is a copy the Owner downloads from the export, and an Editor does not", async () => {
    const ws = await space();
    const channel = randomUUID();
    const key = `ws/${ws}/channels/${channel}/${randomUUID()}.webp`;
    await fx.admin((a) =>
      a.query(
        `INSERT INTO app.channels (id, workspace_id, provider_id, account_kind, provider_account_id, display_name,
           connection_state, picture_key)
         VALUES ($1::uuid, $2, 'lifecycle-floor', 'profile', $1::text, 'pictured', 'connected', $3)`,
        [channel, ws, key],
      ),
    );
    await store.storage.put(key, bodyOf("webp-bytes"), 100);
    const id = (await json(await ask(owner, exports(ws), { method: "POST" }))).data?.id as string;
    await runExport(
      { pool: worker(), storage: store.storage, now: new Date() },
      { exportId: id, workspaceId: ws },
    );
    const manifest = await (await ask(owner, `${exports(ws)}/${id}/files/manifest.json`)).json();
    expect(manifest).toMatchObject({ pictures: [`channel-${channel}.webp`] });
    const path = `${exports(ws)}/${id}/files/channel-${channel}.webp`;
    const copy = await ask(owner, path);
    expect([copy.status, copy.headers.get("content-type"), await copy.text()]).toEqual([
      200,
      "image/webp",
      "webp-bytes",
    ]);
    expect((await ask(editor, path)).status).toBe(403);
  });
});

describe("who may read an export", () => {
  it("serves a table file and a medium to the Owner while the export lives, and 410 once it expired", async () => {
    const ws = await space();
    const asset = randomUUID();
    await fx.admin((a) =>
      a.query(
        `INSERT INTO app.media_assets (id, workspace_id, object_key, file_name, mime, source, created_by, state, sha256, byte_size)
         VALUES ($1::uuid, $2, $3, 'kept.png', 'image/png', 'upload', $4, 'ready', sha256($1::text::bytea), 3)`,
        [asset, ws, `ws/${ws}/${asset}/1/original`, owner.id],
      ),
    );
    await store.storage.put(`ws/${ws}/${asset}/1/original`, bodyOf("png"), 100);
    const id = (await json(await ask(owner, exports(ws), { method: "POST" }))).data?.id as string;
    await runExport(
      { pool: worker(), storage: store.storage, now: new Date() },
      { exportId: id, workspaceId: ws },
    );
    const table = await ask(owner, `${exports(ws)}/${id}/files/media_assets.jsonl`);
    expect(table.status).toBe(200);
    expect(table.headers.get("content-type")).toContain("ndjson");
    expect(await table.text()).toContain("kept.png");
    const medium = await ask(owner, `${exports(ws)}/${id}/assets/${asset}`);
    expect([
      medium.status,
      await medium.text(),
      table.headers.get("x-content-type-options"),
      medium.headers.get("x-content-type-options"),
      medium.headers.get("content-type"),
    ]).toEqual([200, "png", "nosniff", "nosniff", "image/png"]);
    expect((await ask(editor, `${exports(ws)}/${id}/files/media_assets.jsonl`)).status).toBe(403);
    await fx.admin((a) =>
      a.query("UPDATE app.data_export_jobs SET expires_at = now() - interval '1 minute' WHERE id = $1", [id]),
    );
    expect((await ask(owner, `${exports(ws)}/${id}/files/media_assets.jsonl`)).status).toBe(410);
    expect((await json(await ask(owner, `${exports(ws)}/${id}`))).data?.state).toBe("expired");
  });
});

describe("the name a downloaded medium is saved under", () => {
  // The two forms of the name by RFC 6266: plain ASCII for an old client, and the whole name by RFC 8187.
  const DISPOSITION =
    /^attachment; filename="([ !#-.0-[\]-~]+)"; filename\*=UTF-8''((?:[A-Za-z0-9!#$&+.^_`|~-]|%[0-9A-F]{2})+)$/;

  it.each([
    ["a quote", 'a"b.png', /^a"b\.png$/],
    ["a line break", "line\r\nbreak.png", /^line[^\p{Cc}/\\]*break\.png$/u],
    ["a path", "../../etc/passwd.png", /^passwd\.png$/],
    ["Arabic letters", "صورة المنتج.png", /^صورة المنتج\.png$/],
  ])("names a medium's download with %s safely", async (_what, fileName, expected) => {
    const ws = await space();
    const asset = randomUUID();
    await fx.admin((a) =>
      a.query(
        `INSERT INTO app.media_assets (id, workspace_id, object_key, file_name, mime, source, created_by, state, sha256, byte_size)
         VALUES ($1::uuid, $2, $3, $5, 'image/png', 'upload', $4, 'ready', sha256($1::text::bytea), 3)`,
        [asset, ws, `ws/${ws}/${asset}/1/original`, owner.id, fileName],
      ),
    );
    await store.storage.put(`ws/${ws}/${asset}/1/original`, bodyOf("png"), 100);
    const id = (await json(await ask(owner, exports(ws), { method: "POST" }))).data?.id as string;
    await runExport(
      { pool: worker(), storage: store.storage, now: new Date() },
      { exportId: id, workspaceId: ws },
    );
    const header = (await ask(owner, `${exports(ws)}/${id}/assets/${asset}`)).headers.get(
      "content-disposition",
    );
    const forms = DISPOSITION.exec(header ?? "");
    expect(forms, header ?? "no header").not.toBeNull();
    expect(decodeURIComponent(forms?.[2] ?? "")).toMatch(expected);
  });
});

describe("a medium outside the export", () => {
  it("refuses a medium of another workspace through this export", async () => {
    const ws = await space();
    const other = await space();
    const asset = randomUUID();
    await fx.admin((a) =>
      a.query(
        `INSERT INTO app.media_assets (id, workspace_id, object_key, file_name, mime, source, created_by, state, sha256, byte_size)
         VALUES ($1::uuid, $2, $3, 'theirs.png', 'image/png', 'upload', $4, 'ready', sha256($1::text::bytea), 3)`,
        [asset, other, `ws/${other}/${asset}/1/original`, owner.id],
      ),
    );
    const id = (await json(await ask(owner, exports(ws), { method: "POST" }))).data?.id as string;
    await runExport(
      { pool: worker(), storage: store.storage, now: new Date() },
      { exportId: id, workspaceId: ws },
    );
    expect((await ask(owner, `${exports(ws)}/${id}/assets/${asset}`)).status).toBe(404);
  });
});

describe("deleting a workspace through the routes", () => {
  const deletion = (ws: string) => `/api/v1/workspaces/${ws}/deletion`;
  const name = async (ws: string) =>
    (await fx.admin((a) => a.query("SELECT name FROM app.workspaces WHERE id = $1", [ws]))).rows[0]
      .name as string;

  it("needs the Owner and the typed name, shows the grace as a conflict on a write, and restores", async () => {
    const ws = await space();
    expect(
      (await ask(editor, deletion(ws), { method: "POST", body: { typed_name: await name(ws) } })).status,
    ).toBe(403);
    expect(
      (await ask(owner, deletion(ws), { method: "POST", body: { typed_name: "another name" } })).status,
    ).toBe(422);
    const started = await ask(owner, deletion(ws), { method: "POST", body: { typed_name: await name(ws) } });
    expect(started.status).toBe(201);
    expect((await json(started)).data?.purge_after).toEqual(expect.any(String));

    const write = await ask(owner, `/api/v1/workspaces/${ws}`, {
      method: "PATCH",
      body: { name: "renamed-while-deleting" },
    });
    expect([write.status, (await json(write)).error?.details?.reason]).toEqual([
      409,
      "workspace_deletion_pending",
    ]);
    expect((await ask(owner, `/api/v1/workspaces/${ws}`)).status).toBe(200);
    expect((await ask(owner, exports(ws), { method: "POST" })).status).toBe(201);

    expect((await ask(editor, `${deletion(ws)}/restore`, { method: "POST" })).status).toBe(403);
    expect((await ask(owner, `${deletion(ws)}/restore`, { method: "POST" })).status).toBe(200);
    const after = await ask(owner, `/api/v1/workspaces/${ws}`, {
      method: "PATCH",
      body: { name: "renamed-after-restore" },
    });
    expect(after.status).toBe(200);
  });

  it("answers a stranger 404 and keeps the workspace", async () => {
    const ws = await space();
    expect(
      (await ask(stranger, deletion(ws), { method: "POST", body: { typed_name: await name(ws) } })).status,
    ).toBe(404);
    expect(
      (await fx.admin((a) => a.query("SELECT deletion_requested_at FROM app.workspaces WHERE id = $1", [ws])))
        .rows[0].deletion_requested_at,
    ).toBeNull();
  });
});

describe("the grace state of a workspace", () => {
  const state = (ws: string) => `/api/v1/workspaces/${ws}/deletion`;

  it("tells every member whether the workspace is in its grace, with the day it will be purged", async () => {
    const ws = await space();
    const empty = await json(await ask(editor, state(ws)));
    expect(empty.data).toEqual({ requested_at: null, purge_after: null });
    const typed = (await fx.admin((a) => a.query("SELECT name FROM app.workspaces WHERE id = $1", [ws])))
      .rows[0].name as string;
    await ask(owner, state(ws), { method: "POST", body: { typed_name: typed } });
    const shown = (await json(await ask(editor, state(ws)))).data as Record<string, string>;
    const gap =
      new Date(shown.purge_after as string).getTime() - new Date(shown.requested_at as string).getTime();
    expect(gap).toBe(30 * 24 * 3600 * 1000);
    expect((await ask(stranger, state(ws))).status).toBe(404);
  });
});

describe("the grace state of an organization", () => {
  it("tells its Owner whether it is in its grace and answers anyone else as if it did not exist", async () => {
    const own = await seedOrganization(fx, owner.id);
    const state = `/api/v1/organizations/${own}/deletion`;
    expect((await json(await ask(owner, state))).data).toEqual({ requested_at: null, purge_after: null });
    const typed = (await fx.admin((a) => a.query("SELECT name FROM app.organizations WHERE id = $1", [own])))
      .rows[0].name as string;
    expect((await ask(owner, state, { method: "POST", body: { typed_name: typed } })).status).toBe(201);
    const shown = (await json(await ask(owner, state))).data as Record<string, string>;
    expect(
      new Date(shown.purge_after as string).getTime() - new Date(shown.requested_at as string).getTime(),
    ).toBe(30 * 24 * 3600 * 1000);
    expect((await ask(stranger, state)).status).toBe(404);
  });
});

describe("a person's own export and erasure through the routes", () => {
  it("builds the export for the person alone and refuses another person's", async () => {
    const mine = await signedUser(fx, "routes-me");
    const theirs = await signedUser(fx, "routes-them");
    const made = await ask(mine, "/api/v1/me/exports", { method: "POST" });
    expect(made.status).toBe(201);
    const id = (await json(made)).data?.id as string;
    expect((await ask(theirs, `/api/v1/me/exports/${id}`)).status).toBe(404);
    await runExport(
      { pool: worker(), storage: store.storage, now: new Date() },
      { exportId: id, workspaceId: null },
    );
    const file = await ask(mine, `/api/v1/me/exports/${id}/files/data.json`);
    expect(file.status).toBe(200);
    const text = await file.text();
    expect(text).toContain("routes-me");
    expect(text).not.toContain("routes-them");
    expect((await ask(theirs, `/api/v1/me/exports/${id}/files/data.json`)).status).toBe(404);
  });
});

describe("the files an export says it holds", () => {
  it.each([
    ["set after the export was built", false, ["data.json"]],
    ["removed after the export was built", true, ["data.json", "avatar.webp"]],
  ])("answers the files that were written when the picture was %s", async (_name, hadOne, files) => {
    const mine = await signedUser(fx, `routes-files-${hadOne ? "had" : "none"}`);
    const picture = `users/${mine.id}/avatar.webp`;
    const putPicture = () => store.storage.put(picture, bodyOf("webp"), 100);
    if (hadOne) await putPicture();
    const made = await ask(mine, "/api/v1/me/exports", { method: "POST" });
    const id = (await json(made)).data?.id as string;
    const newest = async () => (await json(await ask(mine, "/api/v1/me/exports"))).data?.files;
    expect(await newest()).toEqual([]);
    await runExport(
      { pool: worker(), storage: store.storage, now: new Date() },
      { exportId: id, workspaceId: null },
    );
    await (hadOne ? store.storage.delete(picture) : putPicture());
    expect(await newest()).toEqual(files);
    expect((await json(await ask(mine, `/api/v1/me/exports/${id}`))).data?.files).toEqual(files);
  });
});

describe("the newest export of a person", () => {
  it("answers the caller's newest own export, never another person's or a workspace's", async () => {
    const mine = await signedUser(fx, "routes-newest");
    const theirs = await signedUser(fx, "routes-newest-other");
    const ws = await seedWorkspace(fx, await seedOrganization(fx, mine.id));
    await addWorkspaceMember(fx, ws, mine.id, "owner");
    const newest = async (who: User) => {
      const answer = await ask(who, "/api/v1/me/exports");
      expect(answer.status).toBe(200);
      return (await json(answer)).data as { id: string; state: string } | null;
    };
    const request = async (who: User, path: string) => {
      const made = await ask(who, path, { method: "POST" });
      expect(made.status).toBe(201);
      return (await json(made)).data?.id as string;
    };
    expect(await newest(mine)).toBeNull();
    await request(mine, "/api/v1/me/exports");
    const second = await request(mine, "/api/v1/me/exports");
    await request(mine, exports(ws));
    const other = await request(theirs, "/api/v1/me/exports");
    expect(await newest(mine)).toMatchObject({ id: second, state: "queued" });
    expect((await newest(theirs))?.id).toBe(other);
    await fx.admin((a) =>
      a.query(
        "UPDATE app.data_export_jobs SET state = 'ready', expires_at = now() - interval '1 minute' WHERE id = $1",
        [second],
      ),
    );
    expect(await newest(mine)).toMatchObject({ id: second, state: "expired" });
  });
});

describe("a person's own erasure through the routes", () => {
  it("queues an erasure for a person and refuses a sole Owner with the reason", async () => {
    const lone = await signedUser(fx, "routes-lone");
    const queued = await ask(lone, "/api/v1/me/erasure", { method: "POST", body: { confirm: true } });
    expect(queued.status).toBe(201);
    const ws = await seedWorkspace(fx, await seedOrganization(fx, owner.id));
    const soleOwner = await signedUser(fx, "routes-sole");
    await addWorkspaceMember(fx, ws, soleOwner.id, "owner");
    const refused = await ask(soleOwner, "/api/v1/me/erasure", { method: "POST", body: { confirm: true } });
    expect([refused.status, (await json(refused)).error?.details?.reason]).toEqual([409, "sole_owner"]);
  });
});

// Every table the catalog of tenant data purges, with the number of rows the workspace or organization holds in it.
async function heldBy(id: string, scope: "workspace" | "organization" = "workspace") {
  return fx.admin(async (a) => {
    const tables = await a.query(
      "SELECT table_name FROM app.tenant_data_catalog WHERE purged AND scope = $1 AND table_name <> $2",
      [scope, `${scope}s`],
    );
    const counted: [string, string][] = tables.rows.map((row) => [row.table_name, `${scope}_id`]);
    const found: Record<string, number> = {};
    for (const [table, column] of [...counted, [`${scope}s`, "id"]]) {
      const n = (await a.query(`SELECT count(*)::int AS n FROM app.${table} WHERE ${column} = $1`, [id]))
        .rows[0].n as number;
      if (n > 0) found[table as string] = n;
    }
    return found;
  });
}

const revoked: string[] = [];
const base = createFixtureAdapter({ baseUrl: "http://127.0.0.1:1", clientId: "c" });
const providers: Record<string, ChannelProvider> = {
  fixture_oauth: {
    manifest: manifestSchema.parse({
      ...fixtureOAuthManifest,
      providerDefault: { max_length: 280, sensitive: false, tag: "x" },
    }),
    adapter: {
      ...base,
      revoke: async (_context, grant) => void revoked.push(grant.accessToken.expose()),
    } as typeof base,
  },
};
const quiet = () => createLogger({ secrets: [], stream: { write: () => undefined } });
const revoke = (workspaceId: string) =>
  revokeWorkspaceTokens(
    {
      pool: worker(),
      providers,
      logger: quiet(),
      credentials: createCredentialService({
        pool: worker(),
        keys: ledgerKeys,
        pepper: new SealedSecret("ledger-test-pepper-0123456789abcdef"),
        fetch,
        now: () => new Date(),
        logger: quiet(),
        providers,
      }),
    },
    workspaceId,
  );
const scalar = async (sql: string, params: unknown[] = []) =>
  (await fx.admin((a) => a.query(sql, params))).rows[0]?.n as number;

// A "Just me" account with a post, a file, a channel and a send waiting in its outbox of work.
async function justMe(label: string) {
  const me = await signedUser(fx, label);
  const home = await seedOrganization(fx, me.id);
  await fx.admin((a) => a.query("UPDATE app.organizations SET type = 'personal' WHERE id = $1", [home]));
  const ws = await seedWorkspace(fx, home);
  await addWorkspaceMember(fx, ws, me.id, "owner");
  const account = `justme-${label}`;
  const channel = await connectChannel(worker(), { workspace: ws, provider: "fixture_oauth", account });
  const asset = randomUUID();
  const file = `ws/${ws}/${asset}/1/original`;
  await fx.admin(async (a) => {
    await a.query(
      `INSERT INTO app.media_assets (id, workspace_id, object_key, file_name, mime, source, created_by, state, sha256, byte_size)
       VALUES ($1::uuid, $2, $3, 'mine.png', 'image/png', 'upload', $4, 'ready', sha256($1::text::bytea), 3)`,
      [asset, ws, file, me.id],
    );
    const post = (
      await a.query(
        "INSERT INTO app.posts (workspace_id, author_kind, author_id, status) VALUES ($1, 'user', $2, 'scheduled') RETURNING id",
        [ws, me.id],
      )
    ).rows[0].id;
    await a.query(
      `INSERT INTO app.post_variants (workspace_id, post_id, channel_id, schedule_state, due_at)
       VALUES ($1, $2, $3, 'scheduled', now() - interval '10 seconds')`,
      [ws, post, channel],
    );
  });
  await store.storage.put(file, bodyOf("png"), 100);
  await withSystem(fx.db.pool("worker"), "ledger", (tx) =>
    tx.query("SELECT * FROM app.admit_due_targets(100, $1::jsonb)", [
      JSON.stringify({
        fixture_oauth: { margin_seconds: 300, lease_seconds: { publish: 60, edit: 60, delete: 60 } },
      }),
    ]),
  );
  return { me, home, ws, token: tokenOfAccount(account) };
}

describe("the erasure of a one-person account", () => {
  it.each([
    ["with its workspace in use", false],
    ["with its workspace already in its 30 days", true],
  ])("takes the account, its organization and its tenant %s", async (_label, deleting) => {
    revoked.length = 0;
    const account = await justMe(`routes-justme-${deleting}`);
    if (deleting) {
      await fx.admin((a) =>
        a.query("UPDATE app.workspaces SET deletion_requested_at = now() WHERE id = $1", [account.ws]),
      );
    }
    const due = await seedOrganization(fx, owner.id);
    await seedWorkspace(fx, due);
    await fx.admin((a) =>
      a.query(
        "UPDATE app.organizations SET deletion_requested_at = now() - interval '31 days' WHERE id = $1",
        [due],
      ),
    );
    const bystander = await space();
    // Requests other rows of this file left queued are applied first, so the ledger counts only this account.
    await runErasures({ pool: worker(), storage: store.storage, ledger: store.storage, now: new Date() });
    const [before, ledgerBefore, sending] = [
      await heldBy(bystander),
      await scalar("SELECT count(*)::int AS n FROM app.erasure_ledger"),
      await scalar("SELECT count(*)::int AS n FROM app.operations WHERE workspace_id = $1", [account.ws]),
    ];
    expect(sending).toBe(1);

    const asked = await ask(account.me, "/api/v1/me/erasure", { method: "POST", body: { confirm: true } });
    expect(asked.status).toBe(201);
    await runErasures({
      pool: worker(),
      storage: store.storage,
      ledger: store.storage,
      now: new Date(),
      revoke,
      closing: new AbortController().signal,
      over: () => false,
    });

    expect([await heldBy(account.ws), await heldBy(account.home, "organization")]).toEqual([{}, {}]);
    expect(await scalar('SELECT count(*)::int AS n FROM auth."user" WHERE id = $1', [account.me.id])).toBe(0);
    expect(
      await scalar("SELECT count(*)::int AS n FROM app.organizations WHERE id = $1", [account.home]),
    ).toBe(0);
    expect((await store.storage.list(`ws/${account.ws}/`, { limit: 100 })).keys).toEqual([]);
    expect(revoked).toEqual([account.token]);
    expect(await scalar("SELECT count(*)::int AS n FROM app.erasure_ledger")).toBe(ledgerBefore + 2);
    expect(await heldBy(bystander)).toEqual(before);
    expect(await scalar("SELECT count(*)::int AS n FROM app.organizations WHERE id = $1", [due])).toBe(1);
  });
});

describe("the operator's users and workspaces through the routes", () => {
  it("answers an instance admin and refuses everyone else as an absent route", async () => {
    const admin = await signedUser(fx, "routes-admin");
    await fx.admin((a) =>
      a.query("INSERT INTO app.instance_admins (user_id, granted_by) VALUES ($1, $2)", [
        admin.id,
        randomUUID(),
      ]),
    );
    const users = await ask(admin, "/api/v1/admin/users?limit=100");
    expect(users.status).toBe(200);
    expect((await ask(stranger, "/api/v1/admin/users")).status).toBe(404);
    expect((await ask(stranger, "/api/v1/admin/workspaces")).status).toBe(404);
    const listed = (await json(await ask(admin, "/api/v1/admin/workspaces?limit=100"))) as unknown as {
      data: Record<string, unknown>[];
    };
    expect(listed.data.length).toBeGreaterThan(0);
    expect(listed.data.every((one) => one.held_by_operations === false)).toBe(true);
    // The screen reads the sizes as numbers, so a count never travels as the text a bigint becomes.
    expect(listed.data.map((one) => [typeof one.member_count, typeof one.post_count])).toEqual(
      listed.data.map(() => ["number", "number"]),
    );
    const target = await signedUser(fx, "routes-target");
    const suspended = await ask(admin, `/api/v1/admin/users/${target.id}/suspension`, {
      method: "POST",
      body: { suspended: true },
    });
    expect(suspended.status).toBe(200);
    expect((await ask(target, "/api/v1/me/exports", { method: "POST" })).status).toBe(401);
    expect(
      (
        await ask(stranger, `/api/v1/admin/users/${target.id}/suspension`, {
          method: "POST",
          body: { suspended: false },
        })
      ).status,
    ).toBe(404);
  });
});
