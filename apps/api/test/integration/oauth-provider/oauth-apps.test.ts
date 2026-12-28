import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { clientRow } from "../../support/cimd-world.js";
import { type OAuthWorld, startOAuthWorld, type User } from "../../support/oauth-world.js";

const CANARY = "canary-k08-body-text-1";
let w: OAuthWorld;
beforeAll(async () => {
  w = await startOAuthWorld();
}, 90_000);
afterAll(() => w.fx.close());

const call = (who: User, method: string, path: string, body?: unknown) =>
  w.fx.request(path, { method, headers: { cookie: who.cookie }, ...(body === undefined ? {} : { body }) });
const listPath = (workspace: string) => `/api/v1/workspaces/${workspace}/oauth-apps`;
const create = (who: User, workspace: string, over: Record<string, unknown> = {}) =>
  call(who, "POST", listPath(workspace), {
    name: "Fixture third-party app",
    redirect_uris: ["https://app.customer.example.test/oauth/callback"],
    ...over,
  });
const countIn = (workspace: string) =>
  w.fx.admin(
    async (a) =>
      (
        await a.query(
          "SELECT count(*)::int AS n FROM auth.oauth_client WHERE reference_id = $1 AND registration_kind = 'k08'",
          [workspace],
        )
      ).rows[0].n as number,
  );
const idOf = async (answer: Response) =>
  ((await answer.json()) as { data: { client_id: string } }).data.client_id;
const codeOf = async (answer: Response) => ((await answer.json()) as { error: { code: string } }).error.code;

describe("registering a third-party app", () => {
  it("is done by an Owner, stores a public k08 client of the workspace and shows no secret anywhere", async () => {
    const answer = await create(w.owner, w.wsA);
    expect(answer.status).toBe(201);
    const text = await answer.clone().text();
    expect(text).not.toContain("client_secret");
    const id = await idOf(answer);
    const row = await clientRow(w, id);
    expect([
      row?.registration_kind,
      row?.reference_id,
      row?.token_endpoint_auth_method,
      row?.client_secret,
    ]).toEqual(["k08", w.wsA, "none", null]);
    const listed = await call(w.owner, "GET", listPath(w.wsA));
    expect(await listed.text()).not.toContain("client_secret");
    const shown = await call(w.owner, "GET", `/api/oauth/client-display?client_id=${encodeURIComponent(id)}`);
    expect(((await shown.json()) as { data: { verified: boolean } }).data.verified).toBe(false);
  });

  it("answers a Viewer 403 and a member of another workspace 404, and writes nothing", async () => {
    const before = await countIn(w.wsA);
    const viewer = await create(w.viewer, w.wsA);
    const foreign = await create(w.foreign, w.wsA);
    expect([viewer.status, foreign.status]).toEqual([403, 404]);
    expect(await countIn(w.wsA)).toBe(before);
    expect([(await call(w.viewer, "GET", listPath(w.wsA))).status]).toEqual([403]);
    const owned = await idOf(await create(w.owner, w.wsA));
    expect((await call(w.foreign, "DELETE", `/api/v1/oauth-apps/${owned}`)).status).toBe(404);
    expect((await call(w.viewer, "PATCH", `/api/v1/oauth-apps/${owned}`, { name: "renamed" })).status).toBe(
      404,
    );
  });

  it("answers the 21st app in a workspace 409 limit_reached and counts each workspace on its own", async () => {
    for (let i = 0; i < 20; i++)
      expect((await create(w.owner, w.wsB, { name: `App ${i}` })).status).toBe(201);
    const refused = await create(w.owner, w.wsB, { name: "App 21" });
    expect([refused.status, await codeOf(refused)]).toEqual([409, "limit_reached"]);
    expect(await countIn(w.wsB)).toBe(20);
    expect((await create(w.owner, w.wsA)).status).toBe(201);
  });
});

describe("registering an app for a workspace that is going away", () => {
  const asked = (value: string) =>
    w.fx.admin((a) =>
      a.query(`UPDATE app.workspaces SET deletion_requested_at = ${value} WHERE id = $1`, [w.wsA]),
    );
  afterEach(() => asked("NULL"));

  it("answers 409 with the pending deletion and what to do next, and writes nothing", async () => {
    await asked("now()");
    const before = await countIn(w.wsA);
    const answer = await create(w.owner, w.wsA);
    expect(answer.status).toBe(409);
    expect(await answer.json()).toMatchObject({
      error: {
        code: "conflict",
        next_step: "Ask an Owner to restore it.",
        details: { reason: "workspace_deletion_pending" },
      },
    });
    expect(await countIn(w.wsA)).toBe(before);
  });
});

describe("what a third-party app may ask for", () => {
  it.each([
    ["client_secret_basic", { token_endpoint_auth_method: "client_secret_basic" }],
    ["a client_secret", { client_secret: CANARY }],
    ["a redirect over plain http", { redirect_uris: ["http://app.customer.example.test/cb"] }],
    ["a redirect with a fragment", { redirect_uris: ["https://app.customer.example.test/cb#x"] }],
    ["a wildcard redirect", { redirect_uris: ["https://*.customer.example.test/cb"] }],
    ["a custom scheme", { redirect_uris: ["myapp://cb"] }],
    ["a javascript redirect", { redirect_uris: ["javascript:alert(1)"] }],
    ["a loopback redirect for a web app", { redirect_uris: ["http://127.0.0.1:8080/cb"] }],
    ["an unknown key", { skip_consent: true }],
  ])("refuses %s, stores nothing and echoes nothing", async (_name, over) => {
    expect((await create(w.owner, w.wsA)).status).toBe(201);
    const before = await countIn(w.wsA);
    const answer = await create(w.owner, w.wsA, over);
    const text = await answer.text();
    expect(answer.status).toBe(400);
    expect(text).not.toContain(CANARY);
    expect(await countIn(w.wsA)).toBe(before);
  });

  it("takes an exact HTTPS redirect and a loopback redirect for a native app", async () => {
    const native = await create(w.owner, w.wsA, {
      application_type: "native",
      redirect_uris: ["http://127.0.0.1:8080/cb", "https://app.customer.example.test/cb"],
    });
    expect(native.status).toBe(201);
  });
});

describe("changing and deleting a third-party app", () => {
  it("renames it and deletes it, and a delete with no recent step-up is refused and leaves the app", async () => {
    const id = await idOf(await create(w.owner, w.wsA, { name: "Before" }));
    const renamed = await call(w.owner, "PATCH", `/api/v1/oauth-apps/${id}`, { name: "After" });
    expect(renamed.status).toBe(200);
    expect((await clientRow(w, id))?.name).toBe("After");
    const gone = await idOf(await create(w.owner, w.wsA, { name: "Gone" }));
    expect((await call(w.owner, "DELETE", `/api/v1/oauth-apps/${gone}`)).status).toBe(200);
    expect(await clientRow(w, gone)).toBeUndefined();
    await w.fx.admin((a) => a.query("UPDATE app.session_step_ups SET at = at - interval '11 minutes'"));
    const stale = await call(w.owner, "DELETE", `/api/v1/oauth-apps/${id}`);
    expect([stale.status, await codeOf(stale), (await clientRow(w, id)) !== undefined]).toEqual([
      403,
      "step_up_required",
      true,
    ]);
  });

  it("audits the registration, the rename and the delete, and a delete ends the grants of the app", async () => {
    const id = await idOf(await create(w.owner, w.wsA, { name: "Audited" }));
    await call(w.owner, "PATCH", `/api/v1/oauth-apps/${id}`, { name: "Audited again" });
    await w.fx.admin((a) => a.query("UPDATE app.session_step_ups SET at = now()"));
    await w.fx.admin((a) =>
      a.query(
        "INSERT INTO app.oauth_workspace_grants (client_id, user_id, workspace_id, scopes) VALUES ($1, $2, $3, $4)",
        [id, w.owner.id, w.wsA, ["posts:read"]],
      ),
    );
    expect((await call(w.owner, "DELETE", `/api/v1/oauth-apps/${id}`)).status).toBe(200);
    const trail = await w.fx.admin(async (a) =>
      (
        await a.query(
          `SELECT action FROM app.audit_logs WHERE resource_id = $1 OR metadata->>'client_id' = $1 ORDER BY at, id`,
          [id],
        )
      ).rows.map((row) => row.action as string),
    );
    const live = await w.fx.admin(
      async (a) =>
        (
          await a.query(
            "SELECT count(*)::int AS n FROM app.oauth_workspace_grants WHERE client_id = $1 AND revoked_at IS NULL",
            [id],
          )
        ).rows[0].n as number,
    );
    expect([trail, live]).toEqual([
      ["oauth.client_registered", "oauth.client_updated", "oauth.grant_revoked", "oauth.client_deleted"],
      0,
    ]);
  });
});
