import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { type HeadStore, headStore } from "../support/audit-seed.js";
import { addWorkspaceMember, seedOrganization, seedWorkspace, signedUser } from "../support/tenancy.js";
import { type Fixture, startFixture } from "./auth/harness.js";

let fx: Fixture;
let store: HeadStore;
beforeAll(async () => {
  store = await headStore();
  fx = await startFixture({ storage: store.storage });
}, 60_000);
afterAll(async () => {
  await fx.close();
  await store.drop();
});

interface World {
  readonly id: string;
  readonly cookie: string;
  readonly workspace: string;
  readonly organization: string;
  readonly workspaceName: string;
  readonly other: string;
}

// A person who owns an organization and a workspace in it and is an instance admin, so every route below reaches its
// handler with a valid caller and the guard under test is the only reason for a refusal.
async function world(): Promise<World> {
  const user = await signedUser(fx, "guards-owner");
  const organization = await seedOrganization(fx, user.id);
  const workspace = await seedWorkspace(fx, organization);
  await addWorkspaceMember(fx, workspace, user.id, "owner");
  await fx.admin((a) =>
    a.query("INSERT INTO app.instance_admins (user_id, granted_by) VALUES ($1, $2) ON CONFLICT DO NOTHING", [
      user.id,
      randomUUID(),
    ]),
  );
  const { rows } = await fx.admin((a) =>
    a.query("SELECT name FROM app.workspaces WHERE id = $1", [workspace]),
  );
  const other = (await signedUser(fx, "guards-other")).id;
  return { ...user, workspace, organization, workspaceName: rows[0].name as string, other };
}

const ROUTES: [string, (w: World) => string, (w: World) => unknown][] = [
  ["export request", (w) => `/api/v1/workspaces/${w.workspace}/data-exports`, () => undefined],
  [
    "workspace deletion",
    (w) => `/api/v1/workspaces/${w.workspace}/deletion`,
    (w) => ({ typed_name: w.workspaceName }),
  ],
  ["workspace restore", (w) => `/api/v1/workspaces/${w.workspace}/deletion/restore`, () => undefined],
  [
    "contact erasure",
    (w) => `/api/v1/workspaces/${w.workspace}/portal-contacts/${randomUUID()}/erasure`,
    () => undefined,
  ],
  ["own export", () => "/api/v1/me/exports", () => undefined],
  ["own erasure", () => "/api/v1/me/erasure", () => ({ confirm: true })],
  [
    "organization deletion",
    (w) => `/api/v1/organizations/${w.organization}/deletion`,
    () => ({ typed_name: "x" }),
  ],
  [
    "organization restore",
    (w) => `/api/v1/organizations/${w.organization}/deletion/restore`,
    () => undefined,
  ],
  ["user suspension", (w) => `/api/v1/admin/users/${w.other}/suspension`, () => ({ suspended: true })],
  ["operator workspace restore", (w) => `/api/v1/admin/workspaces/${w.workspace}/restore`, () => undefined],
];

const effects = () =>
  fx.admin(
    async (a) =>
      (
        await a.query(
          `SELECT (SELECT count(*) FROM app.data_export_jobs)::int AS exports,
                  (SELECT count(*) FROM app.erasure_requests)::int AS erasures,
                  (SELECT count(*) FROM app.workspaces WHERE deletion_requested_at IS NOT NULL)::int AS deleting,
                  (SELECT count(*) FROM auth."user" WHERE suspended_at IS NOT NULL)::int AS suspended`,
        )
      ).rows[0],
  );

type Headers = Record<string, string>;
const KEY = { "idempotency-key": "guards-key-1" };
const send = (w: World, path: string, body: unknown, headers: Headers): Promise<Response> =>
  fx.request(path, {
    method: "POST",
    headers: { cookie: w.cookie, ...headers },
    ...(body === undefined ? {} : { body }),
  });
const codeOf = async (answer: Response) =>
  ((await answer.json()) as { error?: { code: string; details?: { reason?: string } } }).error;

describe("every mutating route of the data lifecycle is guarded the same way", () => {
  it.each(ROUTES)("%s: no session answers 401 and changes nothing", async (_name, path, body) => {
    const w = await world();
    const before = await effects();
    const answer = await fx.request(path(w), {
      method: "POST",
      headers: { ...KEY },
      ...(body(w) === undefined ? {} : { body: body(w) }),
    });
    expect(answer.status).toBe(401);
    expect(await effects()).toEqual(before);
  });

  it.each(ROUTES)(
    "%s: without the web client header answers 403 csrf_rejected",
    async (_name, path, body) => {
      const w = await world();
      const before = await effects();
      const answer = await send(w, path(w), body(w), { ...KEY, "x-shoutory-client": "script" });
      expect([answer.status, (await codeOf(answer))?.code]).toEqual([403, "csrf_rejected"]);
      expect(await effects()).toEqual(before);
    },
  );

  it.each(ROUTES)("%s: a stale step-up answers 403 step_up_required", async (_name, path, body) => {
    const w = await world();
    await fx.admin((a) =>
      a.query("UPDATE app.session_step_ups SET at = at - interval '11 minutes' WHERE user_id = $1", [w.id]),
    );
    const before = await effects();
    const answer = await send(w, path(w), body(w), KEY);
    expect([answer.status, (await codeOf(answer))?.code]).toEqual([403, "step_up_required"]);
    expect(await effects()).toEqual(before);
  });

  it.each(ROUTES)("%s: no Idempotency-Key answers 400 and changes nothing", async (_name, path, body) => {
    const w = await world();
    const before = await effects();
    const answer = await send(w, path(w), body(w), {});
    const refusal = await codeOf(answer);
    expect([answer.status, refusal?.code, refusal?.details?.reason]).toEqual([
      400,
      "validation_failed",
      "idempotency_key_required",
    ]);
    expect(await effects()).toEqual(before);
  });
});
