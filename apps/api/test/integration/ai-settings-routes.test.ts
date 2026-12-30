import type { EgressRequest, EgressResponse } from "@shoutory/provider-sdk/egress";
import { createOperatorPolicy } from "@shoutory/provider-sdk/egress/policy";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { ask, dataOf, freshTenant, orgAi, seat, workspaceAi } from "../support/ai-world.js";
import { type OAuthWorld, startOAuthWorld, type User } from "../support/oauth-world.js";
import { addWorkspaceMember, seedOrganization, seedWorkspace, signedUser } from "../support/tenancy.js";

const KEY = "ai-key-canary-0021";
const WORDS = "provider-words-canary";
const calls: EgressRequest[] = [];
let listing: { status: number; body: unknown } = { status: 200, body: { data: [] } };
const provider = async (request: EgressRequest): Promise<EgressResponse> => {
  calls.push(request);
  const body = new TextEncoder().encode(JSON.stringify(listing.body));
  return { status: listing.status, headers: {}, body, url: request.url };
};
const ai = { egress: provider, operator: createOperatorPolicy({ allowCidrs: [] }), localServers: [] };

let w: OAuthWorld;
beforeAll(async () => {
  w = await startOAuthWorld(undefined, { ai });
}, 60_000);
afterAll(async () => {
  await w.fx.close();
});
beforeEach(() => {
  listing = { status: 200, body: { data: [] } };
  calls.length = 0;
});

const saveKey = (ws: string) =>
  ask(w, w.owner, "POST", `${workspaceAi(ws)}/keys`, { provider: "openai", label: "main", key: KEY });
const usage = async (ws: string, who: User = w.owner) =>
  dataOf(await ask(w, who, "GET", `${workspaceAi(ws)}/usage`));
const chooseModel = (ws: string, who: User = w.owner, model = "model-a") =>
  ask(w, who, "PUT", `${workspaceAi(ws)}/provider`, { provider: "openai", model });
const saveLimit = (ws: string, cap: unknown, who: User = w.owner) =>
  ask(w, who, "PUT", `${workspaceAi(ws)}/limit`, { daily_credit_cap: cap });
const turn = (ws: string, to: "on" | "off", who: User = w.owner) =>
  ask(w, who, "POST", `${workspaceAi(ws)}/${to}`);
const listModels = (ws: string, who: User = w.owner) =>
  ask(w, who, "POST", `${workspaceAi(ws)}/models`, { provider: "openai" });

const refusal = async (answer: Response) => {
  const { error } = (await answer.clone().json()) as {
    error?: { code: string; details?: { reason?: string } };
  };
  return [answer.status, error?.code, error?.details?.reason];
};

const audited = (ws: string) =>
  w.fx.admin(async (client) => {
    const found = await client.query(
      "SELECT action FROM app.audit_logs WHERE workspace_id = $1 AND action LIKE 'ai_settings.%' ORDER BY action",
      [ws],
    );
    return found.rows.map((row) => row.action as string);
  });

const person = async (tenant: { org: string; ws: string }, role: Parameters<typeof seat>[3]) => {
  const who = await signedUser(w.fx, `ai-settings-${role}`);
  await seat(w, tenant, who, role);
  return who;
};

describe("usage and settings", () => {
  it("reads the defaults, then what was saved, each save leaving the rest as it was", async () => {
    const { ws } = await freshTenant(w);
    const unset = { ai_enabled: true, daily_credit_cap: 5_000_000, used_credits: 0, by_feature: {} };
    expect(await usage(ws)).toMatchObject({ ...unset, provider: null, model: null, providers: [] });
    await saveKey(ws);
    expect((await chooseModel(ws)).status).toBe(204);
    expect((await saveLimit(ws, 12_500_000)).status).toBe(204);
    expect((await chooseModel(ws, w.owner, "model-b")).status).toBe(204);
    expect(await usage(ws)).toMatchObject({
      daily_credit_cap: 12_500_000,
      provider: "openai",
      server_id: null,
      model: "model-b",
      providers: [{ provider: "openai", server_id: null, source: "workspace", base_url: null }],
    });
    expect(await audited(ws)).toEqual(["ai_settings.saved", "ai_settings.saved", "ai_settings.saved"]);
  });

  it("names the organization as the source of a key it serves the workspace with", async () => {
    const { org, ws } = await freshTenant(w);
    const saved = await ask(w, w.owner, "POST", `${orgAi(org)}/keys`, {
      provider: "groq",
      label: "shared",
      key: KEY,
    });
    const id = (await dataOf(saved)).id as string;
    await ask(w, w.owner, "PUT", `${orgAi(org)}/keys/${id}/workspaces/${ws}`);
    expect((await usage(ws)).providers).toEqual([
      { provider: "groq", server_id: null, source: "org", base_url: null },
    ]);
  });

  it.each([
    ["under US$1", 999_999],
    ["over US$10,000", 10_000_000_001],
    ["a fraction", 1_000_000.5],
    ["a string", "5000000"],
  ])("refuses a limit %s and keeps the one saved", async (_title, cap) => {
    const { ws } = await freshTenant(w);
    expect((await saveLimit(ws, cap)).status).toBe(400);
    expect((await usage(ws)).daily_credit_cap).toBe(5_000_000);
  });
});

describe("who may read and change", () => {
  const UNMANAGING = ["editor", "approver", "viewer", "org-member"] as const;
  it.each(UNMANAGING)("refuses all of it to the role %s", async (role) => {
    const tenant = await freshTenant(w);
    await saveKey(tenant.ws);
    const who = await person(tenant, role);
    calls.length = 0;
    const answers = [
      await ask(w, who, "GET", `${workspaceAi(tenant.ws)}/usage`),
      await chooseModel(tenant.ws, who),
      await saveLimit(tenant.ws, 2_000_000, who),
      await turn(tenant.ws, "off", who),
      await turn(tenant.ws, "on", who),
      await listModels(tenant.ws, who),
    ];
    for (const answer of answers) expect([403, 404]).toContain(answer.status);
    expect(calls).toEqual([]);
    expect(await audited(tenant.ws)).toEqual([]);
  });

  it("lets an Admin turn AI off, and only the Owner turn it on again", async () => {
    const tenant = await freshTenant(w);
    const admin = await person(tenant, "admin");
    expect((await turn(tenant.ws, "off", admin)).status).toBe(204);
    expect((await usage(tenant.ws, admin)).ai_enabled).toBe(false);
    expect(await refusal(await turn(tenant.ws, "on", admin))).toEqual([403, "forbidden", "rank_too_low"]);
    expect((await turn(tenant.ws, "on")).status).toBe(204);
    expect((await usage(tenant.ws)).ai_enabled).toBe(true);
    expect(await audited(tenant.ws)).toEqual(["ai_settings.switched", "ai_settings.switched"]);
  });

  it("asks an Owner to confirm it is them before AI goes on again, and not before it goes off", async () => {
    const owner = await signedUser(w.fx, "ai-stale-owner");
    const org = await seedOrganization(w.fx, owner.id);
    const ws = await seedWorkspace(w.fx, org);
    await addWorkspaceMember(w.fx, ws, owner.id, "owner");
    await w.fx.admin((client) =>
      client.query("UPDATE app.session_step_ups SET at = at - interval '11 minutes' WHERE user_id = $1", [
        owner.id,
      ]),
    );
    expect((await turn(ws, "off", owner)).status).toBe(204);
    expect(await refusal(await turn(ws, "on", owner))).toEqual([403, "step_up_required", undefined]);
    expect((await usage(ws, owner)).ai_enabled).toBe(false);
  });
});

describe("the list of models", () => {
  it("is the provider's names, each once and sorted, with nothing odd among them", async () => {
    const { ws } = await freshTenant(w);
    await saveKey(ws);
    const ids = ["model-b", "model-a", "model-a", "bad\u0000name", "", "x".repeat(200)];
    listing = { status: 200, body: { data: ids.map((id) => ({ id })) } };
    expect(await dataOf(await listModels(ws))).toEqual({
      provider: "openai",
      verdict: "ok",
      models: ["model-a", "model-b", "x".repeat(200)],
    });
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({ timeoutMs: 10_000, maxBytes: 1_048_576, followRedirects: false });
  });

  it("holds no more than 500 names", async () => {
    const { ws } = await freshTenant(w);
    await saveKey(ws);
    listing = { status: 200, body: { data: Array.from({ length: 700 }, (_, at) => ({ id: `m-${at}` })) } };
    expect((await dataOf(await listModels(ws))).models).toHaveLength(500);
  });

  it.each([
    [401, "rejected_key"],
    [500, "unreachable"],
    [200, "bad_answer"],
  ])("says which provider did not answer after a %i, never its words", async (status, verdict) => {
    const { ws } = await freshTenant(w);
    await saveKey(ws);
    listing = { status, body: { error: { message: `${WORDS} ${KEY}` } } };
    const answer = await listModels(ws);
    expect(await dataOf(answer)).toEqual({ provider: "openai", verdict, models: [] });
    const text = await answer.text();
    expect(text).not.toContain(WORDS);
    expect(text).not.toContain(KEY);
  });

  it("is refused where no key serves the provider, and after three in a minute, with nothing sent", async () => {
    const { ws } = await freshTenant(w);
    expect(await refusal(await listModels(ws))).toEqual([404, "not_found", "ai_no_key"]);
    await saveKey(ws);
    for (let at = 1; at <= 3; at += 1) expect((await listModels(ws)).status).toBe(200);
    calls.length = 0;
    const fourth = await listModels(ws);
    expect(fourth.status).toBe(429);
    expect(fourth.headers.get("retry-after")).not.toBeNull();
    expect(calls).toEqual([]);
  });
});
