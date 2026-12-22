import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { type HeadStore, headStore } from "../support/audit-seed.js";
import {
  addOrganizationMember,
  addWorkspaceMember,
  seedOrganization,
  seedWorkspace,
  signedUser,
} from "../support/tenancy.js";
import { type Fixture, startFixture } from "./auth/harness.js";

// Each action that needs a recent step-up is called by its path and method with a step-up that is eleven minutes old:
// the answer is 403 step_up_required and the audit log gains nothing. The first user of the instance is its admin.
type User = { id: string; cookie: string };
interface Call {
  readonly method: string;
  readonly path: string;
  readonly body: unknown;
  readonly headers?: Readonly<Record<string, string>>;
  readonly as: () => User;
}

let fx: Fixture;
let store: HeadStore;
let instanceAdmin: User;
let wsOwner: User;
let orgOwner: User;
let org: string;
let ws: string;
let endpoint: string;

const day = new Date(Date.now() - 2 * 86_400_000).toISOString().slice(0, 10);
const OVERRIDE_REQUEST = "018f0000-0000-7000-8000-000000000001";
const CALLS: readonly (readonly [string, () => Call])[] = [
  [
    "a workspace's audit retention is changed",
    () => ({
      method: "PUT",
      path: `/api/v1/workspaces/${ws}/audit-retention`,
      body: { months: 48 },
      as: () => wsOwner,
    }),
  ],
  [
    "an organization's audit retention floor is changed",
    () => ({
      method: "PUT",
      path: `/api/v1/organizations/${org}/audit-retention-floor`,
      body: { months: 30 },
      as: () => orgOwner,
    }),
  ],
  [
    "an audit export is requested",
    () => ({
      method: "POST",
      path: `/api/v1/workspaces/${ws}/audit-exports`,
      body: { from: day, to: day },
      as: () => wsOwner,
    }),
  ],
  [
    "the owner override toggle is changed",
    () => ({
      method: "PUT",
      path: `/api/v1/workspaces/${ws}/approval-policy`,
      body: {
        expected_version: null,
        allow_owner_override: true,
        deletes_need_approval: true,
        covered_origins: null,
        steps: [{ kind: "members", min_approvals: 1, approver_ids: [wsOwner.id] }],
      },
      as: () => wsOwner,
    }),
  ],
  [
    "the owner override is used",
    () => ({
      method: "POST",
      path: `/api/v1/workspaces/${ws}/approval-requests/${OVERRIDE_REQUEST}/override`,
      body: { reason: "the approver is away" },
      as: () => wsOwner,
    }),
  ],
  [
    "an API key is created",
    () => ({
      method: "POST",
      path: `/api/v1/organizations/${org}/api-keys`,
      body: { name: "stale-step-up", scopes: ["posts:read"], workspace_ids: [ws] },
      as: () => wsOwner,
    }),
  ],
  [
    "an API key is reassigned",
    () => ({
      method: "POST",
      path: `/api/v1/api-keys/${OVERRIDE_REQUEST}/reassign`,
      body: { user_id: wsOwner.id },
      as: () => wsOwner,
    }),
  ],
  [
    "an agent policy is saved",
    () => ({
      method: "PUT",
      path: `/api/v1/workspaces/${ws}/agent-policies/${OVERRIDE_REQUEST}`,
      body: { mode: "bounded", daily_post_cap: 5, allowed_kinds: ["create_draft", "schedule"] },
      as: () => wsOwner,
    }),
  ],
  [
    "a request over an agent's daily limit is decided",
    () => ({
      method: "POST",
      path: `/api/v1/workspaces/${ws}/budget-requests/${OVERRIDE_REQUEST}/decide`,
      body: { decision: "approve" },
      as: () => wsOwner,
    }),
  ],
  [
    "a webhook endpoint's secret is rotated",
    () => ({
      method: "POST",
      path: `/api/v1/workspaces/${ws}/webhook-endpoints/${endpoint}/rotate-secret`,
      body: {},
      as: () => wsOwner,
    }),
  ],
  [
    "a webhook endpoint's address is changed",
    () => ({
      method: "PATCH",
      path: `/api/v1/workspaces/${ws}/webhook-endpoints/${endpoint}`,
      body: { url: "https://hooks.example.test/moved" },
      headers: { "if-match": '"1"' },
      as: () => wsOwner,
    }),
  ],
  [
    "an instance flag override is set",
    () => ({
      method: "PUT",
      path: "/api/v1/admin/flags/any-flag/override",
      body: { on: true },
      as: () => instanceAdmin,
    }),
  ],
];

const auditCount = () =>
  fx.admin(async (a) => (await a.query("SELECT count(*)::int AS n FROM app.audit_logs")).rows[0].n as number);

beforeAll(async () => {
  store = await headStore();
  fx = await startFixture({
    storage: store.storage,
    webhooks: {
      fetch: () => Promise.reject(new Error("no request is expected")),
      lookup: () => Promise.resolve([{ address: "93.184.216.34", family: 4 }]),
    },
  });
  instanceAdmin = await signedUser(fx, "step-up-contract-admin");
  [wsOwner, orgOwner] = await Promise.all([
    signedUser(fx, "step-up-contract-ws"),
    signedUser(fx, "step-up-contract-org"),
  ]);
  org = await seedOrganization(fx, orgOwner.id);
  ws = await seedWorkspace(fx, org);
  await addWorkspaceMember(fx, ws, wsOwner.id, "owner");
  await addOrganizationMember(fx, org, wsOwner.id, "owner");
  const made = await fx.request(`/api/v1/workspaces/${ws}/webhook-endpoints`, {
    method: "POST",
    headers: { cookie: wsOwner.cookie },
    body: { url: "https://hooks.example.test/in", event_types: ["operation.published"] },
  });
  endpoint = ((await made.json()) as { data: { id: string } }).data.id;
}, 60_000);
afterAll(async () => {
  await fx.close();
  await store.drop();
});

describe("the step-up contract of the listed actions, by real calls", () => {
  it.each(CALLS)(
    "%s: a stale step-up answers 403 step_up_required and writes nothing",
    async (_action, make) => {
      const call = make();
      await fx.admin((a) => a.query("UPDATE app.session_step_ups SET at = at - interval '11 minutes'"));
      const before = await auditCount();
      const answer = await fx.request(call.path, {
        method: call.method,
        headers: { cookie: call.as().cookie, ...call.headers },
        body: call.body,
      });
      expect([answer.status, ((await answer.json()) as { error: { code: string } }).error.code]).toEqual([
        403,
        "step_up_required",
      ]);
      expect(await auditCount()).toBe(before);
    },
  );
});
