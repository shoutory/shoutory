import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { issue, type OAuthWorld, seedClient, startOAuthWorld } from "../../support/oauth-world.js";
import { DEVICE_COOKIE, plantPortal } from "../../support/portal.js";
import { bearer, mintKey, type World } from "../../support/public-posts-world.js";
import { addWorkspaceMember, signedUser } from "../../support/tenancy.js";

// Every webhook route under every principal: the people who may manage webhooks, and each one who may not, by real
// calls. An allowed principal passes the checks in front of the handler; a refused one gets 401 or 403 and the
// endpoint is left as it was.
type Headers = Record<string, string>;
interface Route {
  readonly name: string;
  readonly method: string;
  readonly path: (ws: string, id: string) => string;
  readonly body?: unknown;
  readonly headers?: Headers;
}
const ROUTES: readonly Route[] = [
  { name: "list", method: "GET", path: (ws) => `/api/v1/workspaces/${ws}/webhook-endpoints` },
  {
    name: "create",
    method: "POST",
    path: (ws) => `/api/v1/workspaces/${ws}/webhook-endpoints`,
    body: { url: "https://hooks.example.test/in", event_types: ["operation.published"] },
  },
  { name: "read", method: "GET", path: (ws, id) => `/api/v1/workspaces/${ws}/webhook-endpoints/${id}` },
  {
    name: "change",
    method: "PATCH",
    path: (ws, id) => `/api/v1/workspaces/${ws}/webhook-endpoints/${id}`,
    body: { event_types: ["operation.failed"] },
    headers: { "if-match": '"1"' },
  },
  {
    name: "delete",
    method: "DELETE",
    path: (ws, id) => `/api/v1/workspaces/${ws}/webhook-endpoints/${id}`,
    headers: { "if-match": '"1"' },
  },
  {
    name: "rotate",
    method: "POST",
    path: (ws, id) => `/api/v1/workspaces/${ws}/webhook-endpoints/${id}/rotate-secret`,
    body: {},
  },
  {
    name: "test",
    method: "POST",
    path: (ws, id) => `/api/v1/workspaces/${ws}/webhook-endpoints/${id}/test`,
    body: {},
  },
  { name: "event types", method: "GET", path: (ws) => `/api/v1/workspaces/${ws}/webhook-event-types` },
];

let w: OAuthWorld;
let admin: { id: string; cookie: string };
let approver: { id: string; cookie: string };
let wsKey: string;
let plainKey: string;
let demotedKey: string;
let oauthWith: string;
let oauthWithout: string;
let portalCookie: string;

const asWorld = () =>
  ({
    fx: w.fx,
    org: w.org,
    ws: w.wsA,
    other: w.other,
    owner: w.owner,
    editor: w.editor,
    foreign: w.foreign,
  }) as unknown as World;
const call = (route: Route, who: { cookie?: string; headers?: Headers }, id: string) =>
  w.fx.request(route.path(w.wsA, id), {
    method: route.method,
    headers: { ...(who.cookie ? { cookie: who.cookie } : {}), ...who.headers, ...route.headers },
    body: route.body,
  });
const plant = async (): Promise<string> => {
  // A workspace holds at most twenty endpoints, so each row starts from none.
  await w.fx.admin((c) => c.query("DELETE FROM app.webhook_endpoints WHERE workspace_id = $1", [w.wsA]));
  const made = await w.fx.request(`/api/v1/workspaces/${w.wsA}/webhook-endpoints`, {
    method: "POST",
    headers: { cookie: w.owner.cookie },
    body: { url: "https://hooks.example.test/in", event_types: ["operation.published"] },
  });
  return ((await made.json()) as { data: { id: string } }).data.id;
};
const version = async (id: string) =>
  (await w.fx.admin((a) => a.query("SELECT url, version FROM app.webhook_endpoints WHERE id = $1", [id])))
    .rows[0];

beforeAll(async () => {
  w = await startOAuthWorld(undefined, {
    webhooks: {
      fetch: async () => ({ status: 200, headers: {}, body: new Uint8Array() }),
      lookup: async () => [{ address: "93.184.216.34", family: 4 }],
    },
  } as never);
  [admin, approver] = await Promise.all([signedUser(w.fx, "wha-admin"), signedUser(w.fx, "wha-approver")]);
  await addWorkspaceMember(w.fx, w.wsA, admin.id, "admin");
  await addWorkspaceMember(w.fx, w.wsA, approver.id, "approver");
  wsKey = (await mintKey(asWorld(), ["webhooks:manage"])).key;
  plainKey = (await mintKey(asWorld(), ["posts:read"])).key;
  const formerAdmin = await signedUser(w.fx, "wha-former");
  await addWorkspaceMember(w.fx, w.wsA, formerAdmin.id, "admin");
  demotedKey = (await mintKey(asWorld(), ["webhooks:manage"], { creator: formerAdmin as never })).key;
  await w.fx.admin((a) =>
    a.query(
      `UPDATE app.workspace_members SET role_id = (SELECT id FROM app.roles WHERE workspace_id IS NULL AND key = 'viewer')
        WHERE workspace_id = $1 AND user_id = $2`,
      [w.wsA, formerAdmin.id],
    ),
  );
  const client = await seedClient(w);
  oauthWith = (await issue(w, w.owner, { clientId: client, workspaceIds: [w.wsA], scope: "webhooks:manage" }))
    .access;
  oauthWithout = (await issue(w, w.owner, { clientId: await seedClient(w), workspaceIds: [w.wsA] })).access;
  const portal = await plantPortal(w.fx, w.org, w.owner.id, { state: "consumed", workspace: w.wsA });
  portalCookie = `${DEVICE_COOKIE}=${portal.device}`;
}, 120_000);
afterAll(() => w.fx.close());

const ALLOWED: [string, () => { cookie?: string; headers?: Headers }][] = [
  ["an Owner", () => ({ cookie: w.owner.cookie })],
  ["an Admin", () => ({ cookie: admin.cookie })],
  ["a key with the webhooks scope", () => ({ headers: bearer(wsKey) })],
];
const REFUSED: [string, () => { cookie?: string; headers?: Headers }][] = [
  ["an Editor", () => ({ cookie: w.editor.cookie })],
  ["an Approver", () => ({ cookie: approver.cookie })],
  ["a Viewer", () => ({ cookie: w.viewer.cookie })],
  ["a member of another workspace", () => ({ cookie: w.foreign.cookie })],
  ["a portal principal", () => ({ cookie: portalCookie })],
  ["a key without the webhooks scope", () => ({ headers: bearer(plainKey) })],
  ["a key whose creator holds no developers code", () => ({ headers: bearer(demotedKey) })],
  ["an OAuth grant that holds webhooks:manage", () => ({ headers: bearer(oauthWith) })],
  ["an OAuth grant without webhooks:manage", () => ({ headers: bearer(oauthWithout) })],
  ["nobody", () => ({})],
];

describe.each(ROUTES)("the $method route to $name", (route) => {
  it.each(ALLOWED)("lets %s through to the handler", async (_name, who) => {
    const id = await plant();
    const answer = await call(route, who(), id);
    expect([401, 403]).not.toContain(answer.status);
  });

  // A person who is no member of the workspace is answered as if it did not exist.
  it.each(REFUSED)("refuses %s and leaves the endpoint as it was", async (name, who) => {
    const id = await plant();
    const before = await version(id);
    const answer = await call(route, who(), id);
    expect(name === "a member of another workspace" ? [404] : [401, 403]).toContain(answer.status);
    expect(await version(id)).toEqual(before);
  });
});
