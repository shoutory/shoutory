import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { leaks } from "../support/canary.js";
import { outboxFor, postOpen } from "../support/portal.js";
import { sendAsSessionsEnd } from "../support/session-ends.js";
import {
  addWorkspaceMember,
  seedOrganization,
  seedWorkspace,
  signedUser,
  unique,
} from "../support/tenancy.js";
import { type Fixture, startFixture } from "./auth/harness.js";

// The switch that lets the team copy review links, and the one answer a copied link appears in.
type User = { id: string; cookie: string };
type App = ReturnType<Fixture["appNoMail"]>;
let fx: Fixture;
let bare: App;
let ws: string;
let other: string;
let owner: User;
let admin: User;
let outsider: User;

beforeAll(async () => {
  fx = await startFixture();
  bare = fx.appNoMail();
  [owner, admin, outsider] = await Promise.all([
    signedUser(fx, "handed-owner"),
    signedUser(fx, "handed-admin"),
    signedUser(fx, "handed-outsider"),
  ]);
  const org = await seedOrganization(fx, (await signedUser(fx, "handed-org")).id);
  [ws, other] = [await seedWorkspace(fx, org), await seedWorkspace(fx, org)];
  await addWorkspaceMember(fx, ws, owner.id, "owner");
  await addWorkspaceMember(fx, ws, admin.id, "admin");
  await addWorkspaceMember(fx, other, outsider.id, "owner");
}, 60_000);
afterAll(() => fx.close());

const base = (workspace = ws) => `/api/v1/workspaces/${workspace}/portal`;
const call = (who: User, method: string, path: string, body?: unknown, app?: App, key?: string) =>
  fx.request(
    `${base()}${path}`,
    {
      method,
      headers: {
        cookie: who.cookie,
        ...(method === "POST" ? { "idempotency-key": key ?? unique("handed") } : {}),
      },
      ...(body ? { body } : {}),
    },
    app,
  );
const turn = (who: User, enabled: boolean) => call(who, "PUT", "/handed-links", { enabled });
const enabled = async () =>
  ((await (await call(owner, "GET", "/handed-links")).json()) as { data: { enabled: boolean } }).data.enabled;
const contact = async () => {
  const email = `${unique("handed")}@example.test`;
  const answer = await call(admin, "POST", "/contacts", { email, locale: "en" });
  return { email, id: ((await answer.json()) as { data: { id: string } }).data.id };
};
const hand = (contactId: string, app?: App, key?: string) =>
  call(admin, "POST", "/grants/handed", { contact_id: contactId }, app, key);
const rows = (sql: string, params: unknown[] = []) =>
  fx.admin(async (client) => (await client.query(sql, params)).rows);
const errorOf = async (answer: Response) =>
  ((await answer.clone().json()) as { error?: { code: string; details?: { reason?: string } } }).error;

const REFUSALS: [string, () => Promise<Response>, number][] = [
  ["a make while the switch is off", async () => hand((await contact()).id), 409],
  ["an Admin turning it on", () => turn(admin, true), 403],
  [
    "the Owner of another workspace turning it on",
    () => call(outsider, "PUT", "/handed-links", { enabled: true }),
    404,
  ],
  ["the Owner of another workspace reading it", () => call(outsider, "GET", "/handed-links"), 404],
  [
    "the Owner with no recent step-up",
    async () => {
      await rows("UPDATE app.session_step_ups SET at = at - interval '11 minutes'");
      const answer = await turn(owner, true);
      await rows("UPDATE app.session_step_ups SET at = now()");
      return answer;
    },
    403,
  ],
];

describe("handed review links", { timeout: 30_000 }, () => {
  it.each(REFUSALS)("%s is refused and no link is answered", async (_label, attempt, status) => {
    const answer = await attempt();
    expect(answer.status).toBe(status);
    expect(await answer.text()).not.toContain("review#");
    expect(await enabled()).toBe(false);
  });

  it("the Owner turns it on and off, and both are audited", async () => {
    expect((await turn(owner, true)).status).toBe(200);
    expect(await enabled()).toBe(true);
    expect((await turn(owner, true)).status).toBe(200);
    expect((await turn(owner, false)).status).toBe(200);
    const audited = await rows(
      "SELECT action FROM app.audit_logs WHERE workspace_id = $1 AND action LIKE 'portal.handed%' ORDER BY at",
      [ws],
    );
    expect(audited.map((row) => row.action)).toEqual(["portal.handed_links_on", "portal.handed_links_off"]);
  });
});

describe("the one answer a copied link appears in", { timeout: 30_000 }, () => {
  it.each([
    ["with mail set", () => undefined],
    ["with no mail", () => bare],
  ])("%s the link is in that one answer only", async (_label, app) => {
    expect((await turn(owner, true)).status).toBe(200);
    const made = await contact();
    const key = unique("handed-key");
    const answer = await hand(made.id, app(), key);
    expect(answer.status).toBe(201);
    const { url } = ((await answer.json()) as { data: { url: string } }).data;
    const token = url.split("#token=")[1] as string;
    expect(url).toMatch(/\/review#token=[\w-]{20,}$/);
    expect(await outboxFor(fx, made.email)).toEqual([]);

    const again = await hand(made.id, app(), key);
    expect((await errorOf(again))?.details?.reason).toBe("idempotency_key_consumed");
    const listed = await (await call(admin, "GET", "/grants", undefined, app())).text();
    const stored = JSON.stringify([
      await rows("SELECT * FROM app.audit_logs WHERE workspace_id = $1", [ws]),
      await rows("SELECT * FROM app.outbox WHERE workspace_id = $1", [ws]),
      await rows("SELECT * FROM app.email_outbox WHERE workspace_id = $1", [ws]),
      await rows("SELECT * FROM app.idempotency_keys WHERE workspace_id = $1", [ws]),
      await rows("SELECT * FROM app.api_request_log"),
    ]);
    expect(leaks([listed, stored, ...fx.logged, await again.text()].join("\n"), [token])).toEqual([]);
    expect((await postOpen(fx, token)).body.data?.state).toBe("opened");
  });
});

describe("a copied link asked for as the session ends", { timeout: 30_000 }, () => {
  it("a session ended before the transaction makes no link and leaves its key free", async () => {
    expect((await turn(owner, true)).status).toBe(200);
    const maker = await signedUser(fx, "handed-ending");
    await addWorkspaceMember(fx, ws, maker.id, "admin");
    const made = await contact();
    const answer = await sendAsSessionsEnd(fx, maker.id, () =>
      call(maker, "POST", "/grants/handed", { contact_id: made.id }),
    );
    expect(answer.status).toBe(401);
    const left = await rows(
      `SELECT (SELECT count(*) FROM app.portal_grants WHERE created_by = $1)::int AS grants,
         (SELECT count(*) FROM app.idempotency_keys WHERE principal_id = $1)::int AS keys`,
      [maker.id],
    );
    expect(left).toEqual([{ grants: 0, keys: 0 }]);
  });
});

describe("the mailed routes beside copied links", { timeout: 30_000 }, () => {
  it("the mailed routes still answer no link and still need mail", async () => {
    const made = await contact();
    const body = { contact_id: made.id, scope: "workspace_review_scope" };
    const mailed = await call(admin, "POST", "/grants", body);
    expect(mailed.status).toBe(201);
    const id = ((await mailed.clone().json()) as { data: { id: string } }).data.id;
    const resent = await call(admin, "POST", `/grants/${id}/resend`);
    for (const answer of [mailed, resent]) expect(await answer.text()).not.toContain("review#");
    for (const answer of [
      await call(admin, "POST", "/grants", body, bare),
      await call(admin, "POST", `/grants/${id}/resend`, undefined, bare),
    ]) {
      expect((await errorOf(answer))?.details?.reason).toBe("mail_not_set_up");
    }
  });
});
