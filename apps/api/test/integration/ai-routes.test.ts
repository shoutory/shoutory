import type { EgressRequest, EgressResponse } from "@shoutory/provider-sdk/egress";
import { createOperatorPolicy } from "@shoutory/provider-sdk/egress/policy";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ask, dataOf, freshTenant, orgAi, workspaceAi } from "../support/ai-world.js";
import { type OAuthWorld, startOAuthWorld } from "../support/oauth-world.js";
import {
  addOrganizationMember,
  addWorkspaceMember,
  seedOrganization,
  signedUser,
} from "../support/tenancy.js";

// What the routes answer and refuse beyond the security floor.
const KEY = "ai-key-canary-0008";
const calls: EgressRequest[] = [];
const provider = async (request: EgressRequest): Promise<EgressResponse> => {
  calls.push(request);
  return { status: 200, headers: {}, body: new TextEncoder().encode('{"data":[]}'), url: request.url };
};
const ai = { egress: provider, operator: createOperatorPolicy({ allowCidrs: [] }), localServers: [] };

let w: OAuthWorld;
beforeAll(async () => {
  w = await startOAuthWorld(undefined, { ai });
  // A name no other text of an answer holds.
  await w.fx.admin((client) =>
    client.query(`UPDATE auth."user" SET name = 'Nour Adder' WHERE id = $1`, [w.owner.id]),
  );
}, 60_000);
afterAll(async () => {
  await w.fx.close();
});

const save = (base: string, who = w.owner) =>
  ask(w, who, "POST", `${base}/keys`, { provider: "openai", label: "main", key: KEY });

describe("what a workspace learns of its organization's keys", () => {
  it("only that one serves it and of which provider: no label, last four or id", async () => {
    const { org, ws } = await freshTenant(w);
    const id = (await dataOf(await save(orgAi(org)))).id as string;
    const seen = async () => ask(w, w.owner, "GET", `${workspaceAi(ws)}/keys`);
    expect(await dataOf(await seen())).toEqual({ keys: [], organization_providers: [], servers: [] });
    expect((await ask(w, w.owner, "PUT", `${orgAi(org)}/keys/${id}/workspaces/${ws}`)).status).toBe(204);
    const answer = await seen();
    expect(await dataOf(answer)).toEqual({ keys: [], organization_providers: ["openai"], servers: [] });
    const text = await answer.text();
    for (const secret of [id, "main", KEY.slice(-4), await nameOf(w.owner.id)]) {
      expect(text).not.toContain(secret);
    }
  });
});

const nameOf = async (id: string): Promise<string> =>
  w.fx.admin(async (client) => {
    const found = await client.query('SELECT name FROM auth."user" WHERE id = $1', [id]);
    return found.rows[0].name as string;
  });

const listedKeys = async (base: string) =>
  (await dataOf(await ask(w, w.owner, "GET", `${base}/keys`))).keys as { added_by: string | null }[];

describe("who added a key", () => {
  it("is named in the workspace's list and in the organization's", async () => {
    const { org, ws } = await freshTenant(w);
    await save(workspaceAi(ws));
    await save(orgAi(org));
    const name = await nameOf(w.owner.id);
    for (const base of [workspaceAi(ws), orgAi(org)]) {
      expect((await listedKeys(base)).map((key) => key.added_by)).toEqual([name]);
    }
  });

  it("is null once that person is gone", async () => {
    const { ws } = await freshTenant(w);
    const person = await signedUser(w.fx, "ai-leaver");
    await addWorkspaceMember(w.fx, ws, person.id, "admin");
    expect((await save(workspaceAi(ws), person)).status).toBe(201);
    await w.fx.admin(async (client) => {
      await client.query("DELETE FROM app.workspace_members WHERE user_id = $1", [person.id]);
      await client.query('DELETE FROM auth."user" WHERE id = $1', [person.id]);
    });
    expect((await listedKeys(workspaceAi(ws))).map((key) => key.added_by)).toEqual([null]);
  });
});

async function seatedEverywhere() {
  const person = await signedUser(w.fx, "ai-lister");
  const seated = async (role: "admin" | "member" | "billing") => {
    const org = await seedOrganization(w.fx, w.owner.id);
    await addOrganizationMember(w.fx, org, person.id, role);
    return org;
  };
  const owner = await seedOrganization(w.fx, person.id);
  const admin = await seated("admin");
  return { person, owner, admin, member: await seated("member"), billing: await seated("billing") };
}

async function flagsOf(person: { id: string; cookie: string }, app = w.fx.app) {
  const answer = await ask(w, person, "GET", "/api/v1/organizations?limit=100", undefined, app);
  const { data } = (await answer.json()) as { data: { id: string; can_add_ai_servers: boolean }[] };
  return Object.fromEntries(data.map((row) => [row.id, row.can_add_ai_servers]));
}

describe("the organization list's word on model servers", () => {
  it("is yes for an Owner or an Admin only, asked of the port once for each such row", async () => {
    const { person, owner, admin, member, billing } = await seatedEverywhere();
    const asked: string[] = [];
    const aiHosts = { mayAdd: async (id: string) => asked.push(id) > 0 };
    const flags = await flagsOf(person, w.fx.appOn(undefined, { ai, aiHosts }));
    expect(flags).toEqual({ [owner]: true, [admin]: true, [member]: false, [billing]: false });
    expect(asked.sort()).toEqual([owner, admin].sort());
  });

  it.each([
    ["the port says no", { ai, aiHosts: { mayAdd: async () => false } }],
    ["no AI routes are registered", { ai: undefined }],
  ])("is no where %s", async (_name, options) => {
    const { person } = await seatedEverywhere();
    const flags = await flagsOf(person, w.fx.appOn(undefined, options));
    expect(Object.values(flags)).toEqual([false, false, false, false]);
  });
});

describe("the key test", () => {
  it("answers a verdict only, and the fourth in a minute is refused before anything is sent", async () => {
    const { ws } = await freshTenant(w);
    const test = () =>
      ask(w, w.owner, "POST", `${workspaceAi(ws)}/keys/test`, { provider: "openai", key: KEY });
    for (let at = 1; at <= 3; at += 1) expect(await dataOf(await test())).toEqual({ verdict: "ok" });
    calls.length = 0;
    const fourth = await test();
    expect(fourth.status).toBe(429);
    expect(fourth.headers.get("retry-after")).not.toBeNull();
    expect(calls).toEqual([]);
  });
});

describe("a saved key", () => {
  it("is one for each provider: a second is a conflict", async () => {
    const { ws } = await freshTenant(w);
    expect((await save(workspaceAi(ws))).status).toBe(201);
    expect((await save(workspaceAi(ws))).status).toBe(409);
  });

  it.each([
    ["a NUL", "ma\u0000in"],
    ["a line break", "ma\nin"],
    ["a direction mark", "ma\u202Ein"],
    ["only spaces", "   "],
    ["65 characters", "x".repeat(65)],
  ])("has a label of visible text, not %s", async (_name, label) => {
    const { org, ws } = await freshTenant(w);
    for (const base of [workspaceAi(ws), orgAi(org)]) {
      const body = { provider: "openai", label, key: KEY };
      expect((await ask(w, w.owner, "POST", `${base}/keys`, body)).status).toBe(400);
    }
  });

  it("is saved, as the shortener's is, by a custom role holding only settings.manage", async () => {
    const { ws } = await freshTenant(w);
    const person = await signedUser(w.fx, "ai-settings-only");
    // Every role reads posts; this one holds nothing else but the settings.
    await w.fx.admin(async (client) => {
      const role = await client.query(
        `INSERT INTO app.roles (workspace_id, key, name, permissions)
         VALUES ($1, 'settings-only', 'Settings only', ARRAY['posts.view', 'settings.manage']) RETURNING id`,
        [ws],
      );
      await client.query(
        "INSERT INTO app.workspace_members (workspace_id, user_id, role_id) VALUES ($1, $2, $3)",
        [ws, person.id, role.rows[0].id],
      );
    });
    expect((await save(workspaceAi(ws), person)).status).toBe(201);
    const shortener = { endpoint: "https://sho.example.test/x", key: "probe-key-1" };
    const app = w.fx.appOn(undefined, { ai, shortenerFetch: provider });
    const kept = await ask(w, person, "PUT", `/api/v1/workspaces/${ws}/link-shortener`, shortener, app);
    expect(kept.status, await kept.clone().text()).toBe(200);
  });
});

describe("a server", () => {
  const add = (org: string, app = w.fx.app) =>
    ask(w, w.owner, "POST", `${orgAi(org)}/servers`, { base_url: "https://llm.example.test/v1" }, app);

  it("is not added where the port says no, and the list says so", async () => {
    const { org } = await freshTenant(w);
    const barred = w.fx.appOn(undefined, { ai, aiHosts: { mayAdd: async () => false } });
    expect((await add(org, barred)).status).toBe(403);
    const listed = await ask(w, w.owner, "GET", `${orgAi(org)}/servers`, undefined, barred);
    expect(await dataOf(listed)).toEqual({ can_add: false, servers: [] });
    expect((await add(org)).status).toBe(201);
  });

  it.each([
    "https://user:pass@llm.example.test/v1",
    "https://llm.example.test/v1?key=1",
    "https://llm.example.test/v1#part",
    "http://llm.example.test/v1",
    "https://llm.example.test:8443/v1",
    "ftp://llm.example.test/v1",
    "llm.example.test",
  ])("is refused for an address no key may go to: %s", async (url) => {
    const { org } = await freshTenant(w);
    const added = await ask(w, w.owner, "POST", `${orgAi(org)}/servers`, { base_url: url });
    expect(added.status).toBe(400);
  });
});

describe("a stranger to the organization", () => {
  it("says nothing about an address to a stranger, whose answer never changes with it", async () => {
    const { org } = await freshTenant(w);
    const stranger = await signedUser(w.fx, "ai-stranger");
    const barred = w.fx.appOn(undefined, { ai, aiHosts: { mayAdd: async () => false } });
    for (const app of [w.fx.app, barred]) {
      for (const base_url of [
        "https://llm.example.test/v1",
        "http://llm.example.test/v1",
        "not an address",
      ]) {
        const added = await ask(w, stranger, "POST", `${orgAi(org)}/servers`, { base_url }, app);
        expect(added.status, base_url).toBe(404);
      }
    }
  });
});

describe("a server in the list", () => {
  const add = (org: string) =>
    ask(w, w.owner, "POST", `${orgAi(org)}/servers`, { base_url: "https://llm.example.test/v1" });

  it("is named in the list with the keys its removal would stop, and the removal names them", async () => {
    const { org, ws } = await freshTenant(w);
    const server = (await dataOf(await add(org))).id as string;
    const body = { provider: "openai_compatible", server_id: server, label: "own", key: KEY };
    const key = (await dataOf(await ask(w, w.owner, "POST", `${workspaceAi(ws)}/keys`, body))).id as string;
    const listed = await dataOf(await ask(w, w.owner, "GET", `${orgAi(org)}/servers`));
    expect(listed).toEqual({
      can_add: true,
      servers: [
        {
          id: server,
          base_url: "https://llm.example.test/v1",
          keys: [{ id: key, workspace_id: ws, label: "own" }],
        },
      ],
    });
    const removed = await ask(w, w.owner, "DELETE", `${orgAi(org)}/servers/${server}`);
    expect(await dataOf(removed)).toEqual({ revoked_key_ids: [key] });
  });
});
