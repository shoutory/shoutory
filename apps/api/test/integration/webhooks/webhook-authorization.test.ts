import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { issue, type OAuthWorld, seedClient, startOAuthWorld } from "../../support/oauth-world.js";
import { DEVICE_COOKIE, plantPortal } from "../../support/portal.js";
import { bearer, mintKey, type World } from "../../support/public-posts-world.js";
import { addWorkspaceMember, signedUser } from "../../support/tenancy.js";
import { fakeReceiver, post, publicLookup, workerOf } from "../../support/webhook-world.js";

// Every webhook route under every principal: the people who may manage webhooks, and each one who may not, by real
// calls. An allowed principal passes the checks in front of the handler; a refused one gets 401 or 403 and the
// endpoint is left as it was.
type Headers = Record<string, string>;
interface Route {
  readonly name: string;
  readonly method: string;
  readonly path: (ws: string, id: string, delivery: string) => string;
  readonly body?: unknown;
  readonly headers?: Headers;
  /** The status an allowed principal gets, on an endpoint with a delivery to read or send again. */
  readonly success?: number;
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
  {
    name: "deliveries",
    method: "GET",
    path: (ws, id) => `/api/v1/workspaces/${ws}/webhook-endpoints/${id}/deliveries`,
    success: 200,
  },
  {
    name: "redeliver",
    method: "POST",
    path: (ws, id, delivery) =>
      `/api/v1/workspaces/${ws}/webhook-endpoints/${id}/deliveries/${delivery}/redeliver`,
    body: {},
    success: 202,
  },
];

let w: OAuthWorld;
let admin: { id: string; cookie: string };
let approver: { id: string; cookie: string };
let wsKey: string;
let plainKey: string;
let demotedKey: string;
let elsewhereKey: string;
let oauthWith: string;
let oauthWithout: string;
let portalCookie: string;
let worker: ReturnType<typeof workerOf>;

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
const call = (route: Route, who: { cookie?: string; headers?: Headers }, id: string, delivery: string) =>
  w.fx.request(route.path(w.wsA, id, delivery), {
    method: route.method,
    headers: {
      ...(who.cookie ? { cookie: who.cookie } : {}),
      ...(route.method === "POST" && route.success ? { "idempotency-key": randomUUID() } : {}),
      ...who.headers,
      ...route.headers,
    },
    body: route.body,
  });
// A delivered event of the endpoint; an id of nothing while nothing delivers.
const plantDelivery = async (endpoint: string): Promise<string> => {
  await worker.emit(w.wsA, "post.created", post());
  await worker.drain();
  const found = (await worker.deliveries()).find((row) => row.endpoint_id === endpoint);
  return found?.id ?? randomUUID();
};
const plant = async (): Promise<string> => {
  // A workspace holds at most twenty endpoints, so each row starts from none.
  await w.fx.admin((c) => c.query("DELETE FROM app.webhook_endpoints WHERE workspace_id = $1", [w.wsA]));
  const made = await w.fx.request(`/api/v1/workspaces/${w.wsA}/webhook-endpoints`, {
    method: "POST",
    headers: { cookie: w.owner.cookie },
    body: { url: "https://hooks.example.test/in", event_types: ["operation.published", "post.created"] },
  });
  return ((await made.json()) as { data: { id: string } }).data.id;
};
const version = async (id: string) =>
  (await w.fx.admin((a) => a.query("SELECT url, version FROM app.webhook_endpoints WHERE id = $1", [id])))
    .rows[0];

beforeAll(async () => {
  const egress = { fetch: fakeReceiver().fetch, lookup: publicLookup };
  w = await startOAuthWorld(undefined, { webhooks: egress } as never);
  worker = workerOf(asWorld(), egress);
  [admin, approver] = await Promise.all([signedUser(w.fx, "wha-admin"), signedUser(w.fx, "wha-approver")]);
  await addWorkspaceMember(w.fx, w.wsA, admin.id, "admin");
  await addWorkspaceMember(w.fx, w.wsA, approver.id, "approver");
  wsKey = (await mintKey(asWorld(), ["webhooks:manage"])).key;
  plainKey = (await mintKey(asWorld(), ["posts:read"])).key;
  elsewhereKey = (await mintKey(asWorld(), ["webhooks:manage"], { workspaces: [w.wsB] })).key;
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
  // No app is given the scope now; this grant is one that was made when it could be.
  const holder = await seedClient(w);
  oauthWith = (await issue(w, w.owner, { clientId: holder, workspaceIds: [w.wsA] })).access;
  await w.fx.admin((a) =>
    a.query(
      `UPDATE app.oauth_workspace_grants SET scopes = scopes || 'webhooks:manage'::text
        WHERE client_id = $1`,
      [holder],
    ),
  );
  const plain = await seedClient(w);
  oauthWithout = (await issue(w, w.owner, { clientId: plain, workspaceIds: [w.wsA] })).access;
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
  ["a key bound to another workspace", () => ({ headers: bearer(elsewhereKey) })],
];

describe.each(ROUTES)("the $method route to $name", (route) => {
  it.each(ALLOWED)("lets %s through to the handler", async (_name, who) => {
    const id = await plant();
    const delivery = route.success ? await plantDelivery(id) : "";
    const answer = await call(route, who(), id, delivery);
    if (route.success) expect(answer.status).toBe(route.success);
    else expect([401, 403]).not.toContain(answer.status);
  });

  // A person who is no member of the workspace is answered as if it did not exist.
  it.each(REFUSED)("refuses %s and leaves the endpoint as it was", async (name, who) => {
    const id = await plant();
    const delivery = route.success ? await plantDelivery(id) : "";
    const before = [await version(id), (await worker.deliveries()).length];
    const answer = await call(route, who(), id, delivery);
    const hidden = ["a member of another workspace", "a key bound to another workspace"].includes(name);
    expect(hidden ? [404] : [401, 403]).toContain(answer.status);
    expect([await version(id), (await worker.deliveries()).length]).toEqual(before);
  });
});
