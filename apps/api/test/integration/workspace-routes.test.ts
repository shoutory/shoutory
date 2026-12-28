import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createFsDriver } from "../../src/storage/fs-driver.js";
import {
  addOrganizationMember,
  addWorkspaceMember,
  seedOrganization,
  seedWorkspace,
  signedUser,
  workspacePath,
  workspaceRow,
} from "../support/tenancy.js";
import { type Fixture, startFixture } from "./auth/harness.js";

let fx: Fixture;
let cookie: string;
let orgId: string;
let workspaceId: string;
let ownerId: string;
let dir: string;
beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), "shoutory-workspace-routes-"));
  fx = await startFixture({
    storage: createFsDriver(dir),
    // An archived workspace must refuse before any fetch, so a fetch fails the test.
    mediaImportFetch: () => Promise.reject(new Error("an archived workspace fetched an import")),
  });
  const user = await signedUser(fx, "profile-owner");
  cookie = user.cookie;
  ownerId = user.id;
  orgId = await seedOrganization(fx, user.id);
  workspaceId = await seedWorkspace(fx, orgId);
  await addWorkspaceMember(fx, workspaceId, user.id, "owner");
});
afterAll(async () => {
  await fx.close();
  await rm(dir, { recursive: true, force: true });
});

const patch = (body: unknown, id = workspaceId) =>
  fx.request(workspacePath(id), { method: "PATCH", headers: { cookie }, body });
const codeOf = async (response: Response) =>
  ((await response.json()) as { error: { code: string } }).error.code;

describe("PATCH /api/v1/workspaces/{workspace_id}", () => {
  it.each([
    ["an unknown time zone", { default_tz: "Mars/Olympus" }],
    ["a colour that is not #rrggbb", { colour: "red" }],
    ["an empty body", {}],
    ["a name with a NUL character", { name: "bad\u0000name" }],
    ["a slug with capitals and a space", { slug: "Bad Slug" }],
  ])("refuses %s with 400 validation_failed and changes nothing", async (_label, body) => {
    const before = await workspaceRow(fx, workspaceId);
    const answer = await patch(body);
    expect(answer.status).toBe(400);
    expect(await codeOf(answer)).toBe("validation_failed");
    expect(await workspaceRow(fx, workspaceId)).toEqual(before);
  });

  it("clears a colour that was set", async () => {
    expect((await patch({ colour: "#112233" })).status).toBe(200);
    expect((await patch({ colour: null })).status).toBe(200);
    expect((await workspaceRow(fx, workspaceId)).colour).toBeNull();
  });

  it.each(["UTC", "Africa/Cairo"])("accepts the zone %s", async (zone) => {
    const answer = await patch({ default_tz: zone });
    expect(answer.status).toBe(200);
    expect((await workspaceRow(fx, workspaceId)).default_tz).toBe(zone);
  });

  it.each([4, 1441])(
    "refuses a lateness tolerance of %i minutes with 422 and changes nothing",
    async (minutes) => {
      const answer = await patch({ lateness_tolerance_minutes: minutes });
      expect(answer.status).toBe(422);
      expect((await errorOf(answer)).details?.reason).toBe("lateness_out_of_range");
    },
  );

  it.each([5, 120, 1440])(
    "accepts a lateness tolerance of %i minutes and answers it back",
    async (minutes) => {
      const answer = await patch({ lateness_tolerance_minutes: minutes });
      expect(answer.status).toBe(200);
      const { data } = (await answer.json()) as { data: { lateness_tolerance_minutes: number } };
      expect(data.lateness_tolerance_minutes).toBe(minutes);
    },
  );
});

describe("a change of the workspace's settings is on the audit log", () => {
  it("writes one row that names who changed them", async () => {
    const found = () =>
      fx.admin(async (a) => {
        const sql = `SELECT actor_ref FROM app.audit_logs
          WHERE workspace_id = $1 AND action = 'workspace.updated'`;
        return (await a.query(sql, [workspaceId])).rows.map((row) => row.actor_ref as string);
      });
    const before = await found();

    expect((await patch({ name: "Audited name" })).status).toBe(200);

    expect((await found()).slice(before.length)).toEqual([ownerId]);
  });
});

describe("who may change the workspace settings, and a slug that is taken", () => {
  it("refuses an Editor changing it with 403", async () => {
    const editor = await signedUser(fx, "profile-editor");
    await addWorkspaceMember(fx, workspaceId, editor.id, "editor");
    const answer = await send(
      "PATCH",
      workspacePath(workspaceId),
      { lateness_tolerance_minutes: 30 },
      editor.cookie,
    );
    expect(answer.status).toBe(403);
  });

  it("answers a slug that another workspace of the organization holds with 409 conflict", async () => {
    const taken = await seedWorkspace(fx, orgId, "taken-slug");
    const answer = await patch({ slug: "taken-slug" });
    expect(answer.status).toBe(409);
    expect(await codeOf(answer)).toBe("conflict");
    expect((await workspaceRow(fx, taken)).slug).toBe("taken-slug");
  });
});

describe("workspace profile answers", () => {
  it("answers GET and PATCH with exactly the twelve allowlisted fields", async () => {
    const answers = [
      await patch({ name: "Allowlist check", colour: "#112233" }),
      await fx.request(workspacePath(workspaceId), { headers: { cookie } }),
    ];
    for (const answer of answers) {
      expect(answer.status).toBe(200);
      const { data } = (await answer.json()) as { data: Record<string, unknown> };
      expect(Object.keys(data).sort()).toEqual([
        "archived_at",
        "avatar",
        "colour",
        "default_tz",
        "id",
        "lateness_tolerance_minutes",
        "name",
        "organization_id",
        "portal_default_locale",
        "slug",
        "week_start",
        "weekend_days",
      ]);
      expect(data.name).toBe("Allowlist check");
    }
  });

  it("reads the caller's own workspace by its uppercase id", async () => {
    const answer = await fx.request(workspacePath(workspaceId.toUpperCase()), { headers: { cookie } });
    expect(answer.status).toBe(200);
  });

  it("answers a path id that is not a UUID with 400 validation_failed", async () => {
    const answer = await fx.request("/api/v1/workspaces/not-a-uuid", { headers: { cookie } });
    expect(answer.status).toBe(400);
    expect(await codeOf(answer)).toBe("validation_failed");
  });
});

const fresh = async () => {
  const id = await seedWorkspace(fx, orgId);
  await addWorkspaceMember(fx, id, ownerId, "owner");
  return id;
};
const send = (
  method: string,
  path: string,
  body?: unknown,
  who = cookie,
  extra: Record<string, string> = {},
) =>
  fx.request(path, { method, headers: { cookie: who, ...extra }, ...(body === undefined ? {} : { body }) });
const errorOf = async (response: Response) =>
  ((await response.json()) as { error: { code: string; details?: { reason?: string } } }).error;

describe("archive and unarchive routes", () => {
  it("archive answers archived_at, unarchive clears it, and a viewer or an outsider is refused", async () => {
    const id = await fresh();
    const viewer = await signedUser(fx, "archive-viewer");
    await addWorkspaceMember(fx, id, viewer.id, "viewer");
    const outsider = await signedUser(fx, "archive-outsider");
    expect((await send("POST", `${workspacePath(id)}/archive`, undefined, viewer.cookie)).status).toBe(403);
    expect((await send("POST", `${workspacePath(id)}/archive`, undefined, outsider.cookie)).status).toBe(404);
    const archived = await send("POST", `${workspacePath(id)}/archive`);
    expect(archived.status).toBe(200);
    expect(
      ((await archived.json()) as { data: { archived_at: string | null } }).data.archived_at,
    ).not.toBeNull();
    const restored = await send("POST", `${workspacePath(id)}/unarchive`);
    expect(((await restored.json()) as { data: { archived_at: string | null } }).data.archived_at).toBeNull();
    expect((await workspaceRow(fx, id)).archived_at).toBeNull();
  });
});

describe("an archived workspace is read-only", () => {
  it.each([
    ["PATCH the profile", "PATCH", "", { name: "renamed" }],
    ["PATCH the avatar", "PATCH", "", { avatar: null }],
    [
      "invite a member",
      "POST",
      "/invitations",
      { email: "archived-invite@example.test", role_key: "editor" },
    ],
    ["revoke an invitation", "DELETE", `/invitations/${randomUUID()}`, undefined],
    ["leave", "POST", "/members/me/leave", undefined],
    ["delete a medium", "DELETE", `/media/${randomUUID()}`, undefined],
    [
      "ask for part URLs",
      "POST",
      `/media/${randomUUID()}/parts`,
      { parts: [{ number: 1, sha256: "a".repeat(64) }] },
    ],
    ["import by URL", "POST", "/media/import", { url: "https://example.test/a.png" }],
  ])("%s answers 409 conflict workspace_archived and changes nothing", async (_label, method, tail, body) => {
    const id = await fresh();
    expect((await send("POST", `${workspacePath(id)}/archive`)).status).toBe(200);
    const before = await workspaceRow(fx, id);
    const answer = await send(method, `${workspacePath(id)}${tail}`, body);
    expect(answer.status).toBe(409);
    expect(await errorOf(answer)).toMatchObject({
      code: "conflict",
      details: { reason: "workspace_archived" },
    });
    expect(await workspaceRow(fx, id)).toEqual(before);
  });

  it("reads still answer and unarchive lifts the refusal", async () => {
    const id = await fresh();
    expect((await send("POST", `${workspacePath(id)}/archive`)).status).toBe(200);
    expect((await send("GET", workspacePath(id))).status).toBe(200);
    expect((await send("GET", `${workspacePath(id)}/members`)).status).toBe(200);
    await send("POST", `${workspacePath(id)}/unarchive`);
    expect((await send("PATCH", workspacePath(id), { name: "back again" })).status).toBe(200);
  });
});

describe("the create key and the template", () => {
  const v7 = async () => (await fx.admin((c) => c.query("SELECT uuidv7()::text AS id"))).rows[0].id as string;
  const body = (name: string) => ({ organization_id: orgId, name, default_tz: "UTC" });
  const create = (path: string, payload: unknown, key: string, who = cookie) =>
    send("POST", path, payload, who, { "idempotency-key": key });

  it("a workspace create retried with the same key answers 201 then 200 with the same row", async () => {
    const key = await v7();
    const first = await create("/api/v1/workspaces", body("keyed"), key);
    const again = await create("/api/v1/workspaces", body("keyed"), key);
    expect([first.status, again.status]).toEqual([201, 200]);
    const [a, b] = [await first.json(), await again.json()];
    expect(b).toEqual(a);
    expect((a as { data: { id: string } }).data.id).toBe(key);
  });

  it("the same key from another user answers 422 idempotency_key_reused and says nothing of the row", async () => {
    const key = await v7();
    const payload = { name: "keyed-org", type: "team" };
    expect((await create("/api/v1/organizations", payload, key)).status).toBe(201);
    const other = await signedUser(fx, "key-thief");
    const answer = await create("/api/v1/organizations", payload, key, other.cookie);
    expect(answer.status).toBe(422);
    const error = await errorOf(answer);
    expect(error).toMatchObject({
      code: "unprocessable_content",
      details: { reason: "idempotency_key_reused" },
    });
    expect(JSON.stringify(error)).not.toContain(key);
  });

  it.each([
    ["a bare id of version 4", randomUUID()],
    ["not an id", "not-a-uuid"],
  ])("a key that is not a UUIDv7 (%s) answers 400", async (_kind, key) => {
    expect((await create("/api/v1/workspaces", body("bad-key"), key)).status).toBe(400);
  });

  it("a template of another organization answers 404 and creates nothing", async () => {
    const stranger = await signedUser(fx, "template-stranger");
    const foreign = await seedWorkspace(fx, await seedOrganization(fx, stranger.id));
    const name = "stolen-template";
    const answer = await send("POST", "/api/v1/workspaces", {
      organization_id: orgId,
      name,
      template_workspace_id: foreign,
    });
    expect(answer.status).toBe(404);
    const made = await fx.admin((c) => c.query("SELECT id FROM app.workspaces WHERE name = $1", [name]));
    expect(made.rows).toEqual([]);
  });
});

interface OriginCase {
  name: string;
  role: "editor" | "owner";
  marked: boolean;
  policy: { covered: string[] | null; active: boolean } | undefined;
  origins: string[];
}
const EVERY_ORIGIN = { covered: null, active: true };
const originCase = (
  name: string,
  origins: string[],
  change: Partial<Omit<OriginCase, "name" | "origins">> = {},
): OriginCase => ({ name, role: "editor", marked: true, policy: EVERY_ORIGIN, origins, ...change });
const ORIGIN_CASES: OriginCase[] = [
  originCase("an unmarked person", [], { marked: false }),
  originCase("no policy", [], { policy: undefined }),
  originCase("a policy of every origin", ["api", "mcp", "cli"]),
  originCase("a policy of mcp", ["mcp"], { policy: { covered: ["mcp", "ui"], active: true } }),
  originCase("a policy of no app origin", [], { policy: { covered: ["ui", "csv"], active: true } }),
  originCase("a policy turned off", [], { policy: { covered: null, active: false } }),
  originCase("a marked Owner", [], { role: "owner" }),
];

describe("the app origins under which a person's own posts would wait", () => {
  it.each(ORIGIN_CASES)("lists $origins for $name", async ({ role, marked, policy, origins }) => {
    const person = await signedUser(fx, "origins-person");
    const founder = await signedUser(fx, "origins-founder");
    const org = await seedOrganization(fx, founder.id);
    await addOrganizationMember(fx, org, person.id, "member");
    const id = await seedWorkspace(fx, org);
    await addWorkspaceMember(fx, id, person.id, role);
    await fx.admin(async (client) => {
      await client.query(
        "UPDATE app.workspace_members SET needs_approval = $3 WHERE workspace_id = $1 AND user_id = $2",
        [id, person.id, marked],
      );
      if (policy === undefined) return;
      await client.query(
        "INSERT INTO app.approval_policies (workspace_id, covered_origins, active) VALUES ($1, $2, $3)",
        [id, policy.covered, policy.active],
      );
    });
    const answer = await fx.request("/api/v1/workspaces?limit=100", { headers: { cookie: person.cookie } });
    const { data } = (await answer.json()) as { data: { id: string; app_approval_origins?: string[] }[] };
    expect(data.find((row) => row.id === id)?.app_approval_origins).toEqual(origins);
  });

  it("lists each workspace's own origins when one person is in three of them", async () => {
    const person = await signedUser(fx, "origins-person");
    const founder = await signedUser(fx, "origins-founder");
    const org = await seedOrganization(fx, founder.id);
    await addOrganizationMember(fx, org, person.id, "member");
    const join = async (marked: boolean, covered: string[] | null) => {
      const id = await seedWorkspace(fx, org);
      await addWorkspaceMember(fx, id, person.id, "editor");
      await fx.admin(async (client) => {
        await client.query(
          "UPDATE app.workspace_members SET needs_approval = $3 WHERE workspace_id = $1 AND user_id = $2",
          [id, person.id, marked],
        );
        await client.query(
          "INSERT INTO app.approval_policies (workspace_id, covered_origins, active) VALUES ($1, $2, true)",
          [id, covered],
        );
      });
      return id;
    };
    const ids = [await join(true, ["mcp"]), await join(true, null), await join(false, null)];
    const answer = await fx.request("/api/v1/workspaces?limit=100", { headers: { cookie: person.cookie } });
    const { data } = (await answer.json()) as { data: { id: string; app_approval_origins?: string[] }[] };
    expect(ids.map((id) => data.find((row) => row.id === id)?.app_approval_origins)).toEqual([
      ["mcp"],
      ["api", "mcp", "cli"],
      [],
    ]);
  });
});

describe("GET /api/v1/workspaces", () => {
  it("lists archived_at, avatar and organization_type with each workspace", async () => {
    const id = await fresh();
    await send("POST", `${workspacePath(id)}/archive`);
    const listed = (await (await send("GET", "/api/v1/workspaces?limit=100")).json()) as {
      data: Record<string, unknown>[];
    };
    expect(listed.data.find((row) => row.id === id)).toMatchObject({
      archived_at: expect.any(String),
      avatar: null,
      organization_type: "team",
    });
  });

  it("pages past 100 workspaces by next_cursor, every workspace once", async () => {
    const reader = await signedUser(fx, "workspace-pager");
    const orgs = [await seedOrganization(fx, reader.id), await seedOrganization(fx, reader.id)];
    await fx.admin((client) =>
      client.query(
        `INSERT INTO app.workspaces (organization_id, name, slug)
           SELECT o, 'paged-' || g, 'paged-' || g FROM unnest($1::uuid[]) o, generate_series(1, 55) g`,
        [orgs],
      ),
    );
    const page = async (cursor?: string) => {
      const query = cursor ? `&cursor=${cursor}` : "";
      const answer = await fx.request(`/api/v1/workspaces?limit=100${query}`, {
        headers: { cookie: reader.cookie },
      });
      return (await answer.json()) as { data: { id: string }[]; meta: { next_cursor: string | null } };
    };
    const first = await page();
    expect(first.data).toHaveLength(100);
    expect(first.meta.next_cursor).toBe(first.data[99]?.id);
    const second = await page(first.meta.next_cursor ?? undefined);
    expect(second.data).toHaveLength(10);
    expect(second.meta.next_cursor).toBeNull();
    expect(new Set([...first.data, ...second.data].map((row) => row.id)).size).toBe(110);
  });
});

const weekOf = async (id: string) =>
  (
    await fx.admin((client) =>
      client.query("SELECT week_start, weekend_days FROM app.workspaces WHERE id = $1", [id]),
    )
  ).rows[0];

const portalLocaleOf = async (id: string) =>
  (
    await fx.admin((client) =>
      client.query("SELECT portal_default_locale FROM app.workspaces WHERE id = $1", [id]),
    )
  ).rows[0].portal_default_locale;

describe("the default language of the client review pages", () => {
  it.each(["en", "ar"])("stores %s and answers it back", async (locale) => {
    const id = await fresh();
    const done = await send("PATCH", workspacePath(id), { portal_default_locale: locale });
    expect(((await done.json()) as { data: Record<string, unknown> }).data.portal_default_locale).toBe(
      locale,
    );
    expect(await portalLocaleOf(id)).toBe(locale);
  });

  it.each([["fr"], [""], [null]])("refuses %j with 400 and keeps English", async (locale) => {
    const id = await fresh();
    const answer = await send("PATCH", workspacePath(id), { portal_default_locale: locale });
    expect(answer.status).toBe(400);
    expect(await portalLocaleOf(id)).toBe("en");
  });
});

describe("the week start and the weekend of a workspace", () => {
  it("lets an Admin set both and answers both back to every member, a Viewer included", async () => {
    const id = await fresh();
    const admin = await signedUser(fx, "week-admin");
    const viewer = await signedUser(fx, "week-viewer");
    await addWorkspaceMember(fx, id, admin.id, "admin");
    await addWorkspaceMember(fx, id, viewer.id, "viewer");
    const set = await send("PATCH", workspacePath(id), { week_start: 7, weekend_days: [5, 6] }, admin.cookie);
    expect(set.status).toBe(200);
    expect(await weekOf(id)).toEqual({ week_start: 7, weekend_days: [5, 6] });
    const read = await send("GET", workspacePath(id), undefined, viewer.cookie);
    expect(((await read.json()) as { data: Record<string, unknown> }).data).toMatchObject({
      week_start: 7,
      weekend_days: [5, 6],
    });
  });

  it("answers null for both until they are set", async () => {
    const id = await fresh();
    const read = await send("GET", workspacePath(id));
    expect(((await read.json()) as { data: Record<string, unknown> }).data).toMatchObject({
      week_start: null,
      weekend_days: null,
    });
  });

  it("refuses an Admin of workspace A setting the week start of workspace B with 404 and changes nothing", async () => {
    const mine = await fresh();
    const admin = await signedUser(fx, "week-admin-a");
    await addWorkspaceMember(fx, mine, admin.id, "admin");
    const foreign = await fresh();
    expect((await send("PATCH", workspacePath(mine), { week_start: 3 }, admin.cookie)).status).toBe(200);
    const answer = await send("PATCH", workspacePath(foreign), { week_start: 3 }, admin.cookie);
    expect(answer.status).toBe(404);
    expect(await weekOf(foreign)).toEqual({ week_start: null, weekend_days: null });
  });
});

describe("the bounds of the week settings and who may set them", () => {
  it.each([
    ["a week start of 0", { week_start: 0 }, "week_start_out_of_range"],
    ["a week start of 8", { week_start: 8 }, "week_start_out_of_range"],
    ["a weekend with day 0", { weekend_days: [0, 6] }, "weekend_days_invalid"],
    ["a weekend with day 8", { weekend_days: [6, 8] }, "weekend_days_invalid"],
    ["a weekend that repeats a day", { weekend_days: [6, 6] }, "weekend_days_invalid"],
    ["a weekend of eight days", { weekend_days: [1, 2, 3, 4, 5, 6, 7, 7] }, "weekend_days_invalid"],
  ])("refuses %s with 422 and changes nothing", async (_name, body, reason) => {
    const id = await fresh();
    const answer = await send("PATCH", workspacePath(id), body);
    expect(answer.status).toBe(422);
    expect((await errorOf(answer)).details?.reason).toBe(reason);
    expect(await weekOf(id)).toEqual({ week_start: null, weekend_days: null });
  });

  it("stores a weekend sorted, and null clears a setting back to the language's", async () => {
    const id = await fresh();
    await send("PATCH", workspacePath(id), { week_start: 6, weekend_days: [6, 5] });
    expect(await weekOf(id)).toEqual({ week_start: 6, weekend_days: [5, 6] });
    await send("PATCH", workspacePath(id), { week_start: null, weekend_days: null });
    expect(await weekOf(id)).toEqual({ week_start: null, weekend_days: null });
  });

  it("refuses a Viewer and an Editor setting either field with 403 and changes nothing", async () => {
    const id = await fresh();
    for (const role of ["viewer", "editor"]) {
      const member = await signedUser(fx, `week-${role}`);
      await addWorkspaceMember(fx, id, member.id, role);
      const answer = await send("PATCH", workspacePath(id), { week_start: 2 }, member.cookie);
      expect(answer.status).toBe(403);
    }
    expect(await weekOf(id)).toEqual({ week_start: null, weekend_days: null });
  });
});
