import { randomUUID } from "node:crypto";
import { inspect } from "node:util";
import { type CredentialKind, seal } from "@shoutory/core/crypto";
import type { EgressRequest, EgressResponse } from "@shoutory/provider-sdk/egress";
import { createOperatorPolicy } from "@shoutory/provider-sdk/egress/policy";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { sealedParams } from "../../src/channels/credentials.js";
import { runExport } from "../../src/jobs/export.js";
import { ask, dataOf, freshTenant, orgAi, seat, workspaceAi } from "../support/ai-world.js";
import { type HeadStore, headStore } from "../support/audit-seed.js";
import { leaks } from "../support/canary.js";
import { issue, type OAuthWorld, seedClient, startOAuthWorld, type User } from "../support/oauth-world.js";
import { mintKey } from "../support/public-posts-world.js";
import { addWorkspaceMember, seedOrganization, seedWorkspace, signedUser } from "../support/tenancy.js";
import { keys } from "./auth/harness.js";

// What no route may give away or let past: the key itself, the places it can be sent, and who may write it.
const CANARY = "ai-key-canary-0003";
const SERVER_URL = "https://llm.example.test/v1";

type Reply = (request: EgressRequest) => Promise<EgressResponse>;
const answerOf = (
  request: EgressRequest,
  status: number,
  body: unknown,
  headers: Record<string, string> = {},
): EgressResponse => ({
  status,
  headers: { "content-type": "application/json", ...headers },
  body: new TextEncoder().encode(JSON.stringify(body)),
  url: request.url,
});
const listing: Reply = async (request) => answerOf(request, 200, { data: [{ id: "model-a" }] });
/** The headers a provider got, as one that quotes them would write them. */
const quoted = (request: EgressRequest) => Object.values(request.headers ?? {}).join(" ");
const refusing: Reply = async (request) =>
  answerOf(request, 401, { error: { message: quoted(request) } }, { "x-echo": quoted(request) });
const breaking: Reply = async (request) => {
  throw new Error(`connect failed, sent ${quoted(request)}`);
};

const calls: EgressRequest[] = [];
let reply: Reply = listing;
const provider: Reply = async (request) => {
  calls.push(request);
  return reply(request);
};

let store: HeadStore;
let w: OAuthWorld;
beforeAll(async () => {
  store = await headStore();
  const ai = { egress: provider, operator: createOperatorPolicy({ allowCidrs: [] }), localServers: [] };
  w = await startOAuthWorld(undefined, { ai, storage: store.storage });
}, 60_000);
beforeEach(() => {
  calls.length = 0;
  reply = listing;
});
afterAll(async () => {
  await w.fx.close();
  await store.drop();
});

const saveKey = async (base: string, body: Record<string, unknown>, who = w.owner) => {
  const saved = await ask(w, who, "POST", `${base}/keys`, { label: "main", key: CANARY, ...body });
  expect(saved.status, await saved.clone().text()).toBe(201);
  return (await dataOf(saved)).id as string;
};
const addServer = async (org: string, baseUrl = SERVER_URL, who = w.owner) => {
  const added = await ask(w, who, "POST", `${orgAi(org)}/servers`, { base_url: baseUrl });
  expect(added.status, await added.clone().text()).toBe(201);
  return (await dataOf(added)).id as string;
};
const hostsCalled = () => calls.map((call) => new URL(call.url).host);
const testKey = async (base: string, body: Record<string, unknown>) =>
  dataOf(await ask(w, w.owner, "POST", `${base}/keys/test`, body));

describe("a key never follows a changed address", () => {
  it("a changed base URL never carries the old key: an entry cannot be edited, a test with a saved key takes no URL", async () => {
    const { org, ws } = await freshTenant(w);
    const withUrl = { key_id: randomUUID(), base_url: "https://other.example.test/v1" };
    const refused = await ask(w, w.owner, "POST", `${workspaceAi(ws)}/keys/test`, withUrl);
    expect(refused.status).toBe(400);

    const server = await addServer(org);
    const other = await addServer(org, "https://other.example.test/v1");
    const key = await saveKey(workspaceAi(ws), { provider: "openai_compatible", server_id: server });
    for (const method of ["PUT", "PATCH"]) {
      const edited = await ask(w, w.owner, method, `${orgAi(org)}/servers/${server}`, {
        base_url: "https://other.example.test/v1",
      });
      expect([404, 405]).toContain(edited.status);
    }
    const moved = await ask(w, w.owner, "POST", `${workspaceAi(ws)}/keys/test`, {
      key_id: key,
      server_id: other,
    });
    expect(moved.status).toBe(400);
    expect(calls).toEqual([]);
    expect(await testKey(workspaceAi(ws), { key_id: key })).toEqual({ verdict: "ok" });
    expect(hostsCalled()).toEqual(["llm.example.test"]);
  });
});

async function exportedFiles(ws: string): Promise<string> {
  const job = await w.fx.admin((client) =>
    client.query(
      `INSERT INTO app.data_export_jobs (scope, workspace_id, requested_by, state, lease_expires_at, created_at, expires_at)
       VALUES ('workspace', $1, $2, 'queued', now() + interval '10 minutes', now(), now() + interval '7 days') RETURNING id`,
      [ws, w.owner.id],
    ),
  );
  const id = job.rows[0].id as string;
  await runExport(
    { pool: w.fx.db.pool("worker"), storage: store.storage, now: new Date() },
    { exportId: id, workspaceId: ws },
  );
  const listed = (await store.storage.list(`exports/${ws}/${id}/`, { limit: 1000 })).keys;
  expect(listed).toContain(`exports/${ws}/${id}/ai_credentials.jsonl`);
  return (await Promise.all(listed.map((key) => store.read(key)))).join("\n");
}

type Call = [name: string, method: string, path: string, body?: unknown];

/** The status, the body and the headers of each answer, one after another. */
async function everyAnswer(requests: Call[]): Promise<string> {
  const answers: string[] = [];
  for (const [, method, path, body] of requests) {
    const answer = await ask(w, w.owner, method, path, body);
    answers.push(`${answer.status} ${await answer.text()}\n${inspect([...answer.headers])}`);
  }
  return answers.join("\n");
}

/** Every road a saved key has out of a workspace's routes, the refused ones included. */
async function workspaceAnswers(ws: string): Promise<string> {
  const base = workspaceAi(ws);
  const id = await saveKey(base, { provider: "openai" });
  return everyAnswer([
    ["list", "GET", `${base}/keys`],
    ["test saved", "POST", `${base}/keys/test`, { key_id: id }],
    ["test typed", "POST", `${base}/keys/test`, { provider: "openai", key: CANARY }],
    ["rotate", "PUT", `${base}/keys/${id}`, { key: CANARY }],
    // Refused ones, whose error bodies could echo what was sent.
    ["second", "POST", `${base}/keys`, { provider: "openai", label: "again", key: CANARY }],
    ["bad field", "POST", `${base}/keys`, { provider: CANARY, label: "main", key: CANARY }],
    ["unknown", "PUT", `${base}/keys/${randomUUID()}`, { key: CANARY }],
    ["revoke", "DELETE", `${base}/keys/${id}`],
  ]);
}

async function organizationAnswers({ org, ws }: { org: string; ws: string }): Promise<string> {
  const base = orgAi(org);
  const id = await saveKey(base, { provider: "anthropic" });
  const server = await addServer(org);
  return everyAnswer([
    ["list", "GET", `${base}/keys`],
    ["servers", "GET", `${base}/servers`],
    ["test saved", "POST", `${base}/keys/test`, { key_id: id }],
    ["test typed", "POST", `${base}/keys/test`, { provider: "anthropic", key: CANARY }],
    ["rotate", "PUT", `${base}/keys/${id}`, { key: CANARY }],
    ["grant", "PUT", `${base}/keys/${id}/workspaces/${ws}`],
    ["ungrant", "DELETE", `${base}/keys/${id}/workspaces/${ws}`],
    ["second", "POST", `${base}/keys`, { provider: "anthropic", label: "again", key: CANARY }],
    ["revoke", "DELETE", `${base}/keys/${id}`],
    ["remove server", "DELETE", `${base}/servers/${server}`],
  ]);
}

/** A provider that quotes the key back, in a refusal and in a transport error. */
async function quotingAnswers(ws: string): Promise<string> {
  const base = workspaceAi(ws);
  const id = await saveKey(base, { provider: "openai" });
  const typed = { provider: "openai", key: CANARY };
  reply = refusing;
  const saved = await testKey(base, { key_id: id });
  const refused = await testKey(base, typed);
  reply = breaking;
  const broken = await testKey(base, typed);
  expect([saved, refused, broken]).toEqual([
    { verdict: "rejected_key" },
    { verdict: "rejected_key" },
    { verdict: "unreachable" },
  ]);
  expect(quoted(calls.at(-1) as EgressRequest)).toContain(CANARY);
  return JSON.stringify([saved, refused, broken]);
}

const storedRecords = (org: string, workspaces: string[]) =>
  w.fx.admin(async (client) => ({
    audit: (
      await client.query(
        "SELECT * FROM app.audit_logs WHERE organization_id = $1 OR workspace_id = ANY ($2::uuid[])",
        [org, workspaces],
      )
    ).rows,
    requests: (await client.query("SELECT * FROM app.api_request_log")).rows,
  }));

describe("an AI key never leaves the server", () => {
  it("an AI key is absent from responses, logs, error bodies, audit data and export, in the five canary forms", async () => {
    const tenant = await freshTenant(w);
    const quoting = await freshTenant(w);
    const responses = [
      await workspaceAnswers(tenant.ws),
      await organizationAnswers(tenant),
      await quotingAnswers(quoting.ws),
    ].join("\n");
    const stored = await storedRecords(tenant.org, [tenant.ws, quoting.ws]);
    const actions = stored.audit.map((row) => `${row.workspace_id === null ? "org" : "ws"} ${row.action}`);
    expect(actions).toEqual(
      expect.arrayContaining(["ws ai_key.created", "org ai_key.created", "org ai_host.added"]),
    );
    const surfaces = {
      responses,
      logs: w.fx.logged.join(""),
      audit: JSON.stringify(stored),
      export: await exportedFiles(tenant.ws),
    };
    for (const [name, surface] of Object.entries(surfaces))
      expect(leaks(surface, [CANARY]), name).toEqual([]);
  });
});

/** Puts the value into a saved key's row, sealed as the server seals it. */
const plantSealed = (ws: string, id: string, value: string) =>
  w.fx.admin(async (client) => {
    const salt = await client.query("SELECT salt FROM app.workspace_key_salts WHERE workspace_id = $1", [ws]);
    const aad = {
      formatVersion: 1,
      scopeId: ws,
      ownerId: id,
      credentialKind: "ai_key" as CredentialKind,
      generation: 1,
    };
    await client.query(
      `UPDATE app.ai_credentials SET key_format_version = $2, key_key_id = $3, key_iv = $4, key_ciphertext = $5,
         key_auth_tag = $6, key_wrap_iv = $7, key_wrap_tag = $8, key_wrapped_dek = $9 WHERE id = $1`,
      [id, ...sealedParams(seal(value, aad, keys, salt.rows[0].salt))],
    );
  });

describe("a key that is no header value", () => {
  it("a typed key with an inner newline is refused at save and test and appears in no answer or log", async () => {
    const { ws } = await freshTenant(w);
    const broken = "ai-key-canary\n0004";
    const base = workspaceAi(ws);
    const answers = [
      await ask(w, w.owner, "POST", `${base}/keys`, { provider: "openai", label: "main", key: broken }),
      await ask(w, w.owner, "POST", `${base}/keys/test`, { provider: "openai", key: broken }),
    ];
    expect(answers.map((answer) => answer.status)).toEqual([400, 400]);
    expect(calls).toEqual([]);
    const shown = (await Promise.all(answers.map((answer) => answer.text()))).join("\n");
    expect(leaks(`${shown}\n${w.fx.logged.join("")}`, [broken])).toEqual([]);
  });

  it("a stored key that is not a header value is refused when opened and appears nowhere", async () => {
    const { ws } = await freshTenant(w);
    const id = await saveKey(workspaceAi(ws), { provider: "openai" });
    // The control: the same planting with a good key opens and is sent, so the row below cannot pass because the
    // planted bytes failed to open.
    const good = "ai-key-canary-0007";
    await plantSealed(ws, id, good);
    expect(await testKey(workspaceAi(ws), { key_id: id })).toEqual({ verdict: "ok" });
    expect(calls.map(quoted).join()).toContain(good);
    calls.length = 0;

    const broken = "ai-key-canary\n0005";
    await plantSealed(ws, id, broken);
    const tested = await ask(w, w.owner, "POST", `${workspaceAi(ws)}/keys/test`, { key_id: id });
    expect(await dataOf(tested)).toEqual({ verdict: "rejected_key" });
    expect(calls).toEqual([]);
    expect(leaks(`${await tested.text()}\n${w.fx.logged.join("")}`, [broken])).toEqual([]);
  });
});

/** An organization and a workspace of a person who belongs to no other one here. */
async function strangersTenant(): Promise<{ org: string; ws: string }> {
  const org = await seedOrganization(w.fx, w.foreign.id);
  const ws = await seedWorkspace(w.fx, org);
  await addWorkspaceMember(w.fx, ws, w.foreign.id, "owner");
  return { org, ws };
}

const rowsOf = (ids: string[]) =>
  w.fx.admin(
    async (client) =>
      (await client.query("SELECT * FROM app.ai_credentials WHERE id = ANY ($1::uuid[]) ORDER BY id", [ids]))
        .rows,
  );

const workspaceRoutes = (ws: string, keyId: string = randomUUID()): Call[] => {
  const base = workspaceAi(ws);
  return [
    ["list", "GET", `${base}/keys`],
    ["create", "POST", `${base}/keys`, { provider: "openai", label: "main", key: CANARY }],
    ["rotate", "PUT", `${base}/keys/${keyId}`, { key: CANARY }],
    ["revoke", "DELETE", `${base}/keys/${keyId}`],
    ["test", "POST", `${base}/keys/test`, { provider: "openai", key: CANARY }],
  ];
};
const organizationRoutes = (
  org: string,
  ws: string,
  keyId: string = randomUUID(),
  serverId: string = randomUUID(),
): Call[] => {
  const base = orgAi(org);
  const key = `${base}/keys/${keyId}`;
  return [
    ["list keys", "GET", `${base}/keys`],
    ["create key", "POST", `${base}/keys`, { provider: "openai", label: "main", key: CANARY }],
    ["rotate key", "PUT", key, { key: CANARY }],
    ["revoke key", "DELETE", key],
    ["test key", "POST", `${base}/keys/test`, { provider: "openai", key: CANARY }],
    ["grant", "PUT", `${key}/workspaces/${ws}`],
    ["ungrant", "DELETE", `${key}/workspaces/${ws}`],
    ["add server", "POST", `${base}/servers`, { base_url: SERVER_URL }],
    ["remove server", "DELETE", `${base}/servers/${serverId}`],
  ];
};

async function statuses(who: string, person: User, routes: Call[]): Promise<string[]> {
  const found: string[] = [];
  for (const [name, method, path, body] of routes) {
    found.push(`${who} ${name}: ${(await ask(w, person, method, path, body)).status}`);
  }
  return found;
}
const expected = (who: string, routes: Call[], status: number) =>
  routes.map(([name]) => `${who} ${name}: ${status}`);

describe("an id used from the wrong place", () => {
  it("a neighbour's key id through one's own workspace path is not found, nothing leaves and the row is unchanged", async () => {
    const mine = await freshTenant(w);
    const beside = await seedWorkspace(w.fx, mine.org);
    await addWorkspaceMember(w.fx, beside, w.owner.id, "owner");
    const theirs = await strangersTenant();
    const person = await signedUser(w.fx, "ai-own-workspace");
    await seat(w, mine, person, "admin");
    const neighbours = [
      await saveKey(workspaceAi(beside), { provider: "openai" }),
      await saveKey(workspaceAi(theirs.ws), { provider: "openai" }, w.foreign),
      await saveKey(orgAi(mine.org), { provider: "anthropic" }),
    ];
    const before = await rowsOf(neighbours);
    const got: string[] = [];
    const want: string[] = [];
    for (const [at, id] of neighbours.entries()) {
      const base = workspaceAi(mine.ws);
      const routes: Call[] = [
        ["test", "POST", `${base}/keys/test`, { key_id: id }],
        ["rotate", "PUT", `${base}/keys/${id}`, { key: CANARY }],
        ["revoke", "DELETE", `${base}/keys/${id}`],
      ];
      got.push(...(await statuses(`key ${at}`, person, routes)));
      want.push(...expected(`key ${at}`, routes, 404));
    }
    expect(got).toEqual(want);
    expect(calls).toEqual([]);
    expect(await rowsOf(neighbours)).toEqual(before);
  });
});

describe("another organization's servers and people", () => {
  it("a server of another organization is not found in a save and in a test", async () => {
    const mine = await freshTenant(w);
    const theirs = await strangersTenant();
    const server = await addServer(theirs.org, SERVER_URL, w.foreign);
    const on = { provider: "openai_compatible", server_id: server, key: CANARY };
    const routes: Call[] = [];
    for (const [place, base] of [
      ["workspace", workspaceAi(mine.ws)],
      ["organization", orgAi(mine.org)],
    ]) {
      routes.push([`${place} save`, "POST", `${base}/keys`, { label: "main", ...on }]);
      routes.push([`${place} test`, "POST", `${base}/keys/test`, on]);
    }
    expect(await statuses("owner", w.owner, routes)).toEqual(expected("owner", routes, 404));
    expect(calls).toEqual([]);
    const held = await w.fx.admin((client) =>
      client.query("SELECT count(*)::int AS n FROM app.ai_credentials WHERE host_entry_id = $1", [server]),
    );
    expect(held.rows[0]).toEqual({ n: 0 });
  });

  it("the owner of another organization is refused on every route as the neighbouring organization routes refuse a stranger", async () => {
    const mine = await freshTenant(w);
    const key = await saveKey(orgAi(mine.org), { provider: "openai" });
    const server = await addServer(mine.org);
    const inOrganization = organizationRoutes(mine.org, mine.ws, key, server);
    const inWorkspace = workspaceRoutes(mine.ws, key);
    const refusalOf = async (path: string) => (await ask(w, w.foreign, "GET", path)).status;
    const organization = await refusalOf(`/api/v1/organizations/${mine.org}/sso`);
    const workspace = await refusalOf(`/api/v1/workspaces/${mine.ws}/link-shortener`);
    expect(await statuses("stranger", w.foreign, inOrganization)).toEqual(
      expected("stranger", inOrganization, organization),
    );
    expect(await statuses("stranger", w.foreign, inWorkspace)).toEqual(
      expected("stranger", inWorkspace, workspace),
    );
    expect(calls).toEqual([]);
  });
});

/** Each write of a key, a grant or a server, with the status and the error code it answers. */
async function refusalsOf(who: User, routes: Call[]): Promise<string[]> {
  const found: string[] = [];
  for (const [name, method, path, body] of routes) {
    const answer = await ask(w, who, method, path, body);
    const code = ((await answer.json()) as { error?: { code?: string } }).error?.code;
    found.push(`${name}: ${answer.status} ${code}`);
  }
  return found;
}

describe("a write asks for a recent confirmation", () => {
  it("create, rotate, revoke, grant, ungrant, entry add and remove ask for step-up", async () => {
    const person = await signedUser(w.fx, "ai-stale");
    const org = await seedOrganization(w.fx, person.id);
    const ws = await seedWorkspace(w.fx, org);
    await addWorkspaceMember(w.fx, ws, person.id, "owner");
    await w.fx.admin((client) =>
      client.query("UPDATE app.session_step_ups SET at = at - interval '11 minutes' WHERE user_id = $1", [
        person.id,
      ]),
    );
    const writes = [
      ...workspaceRoutes(ws),
      ...organizationRoutes(org, ws).map(([name, ...rest]): Call => [`org ${name}`, ...rest]),
    ].filter(([name]) => !/list|test/.test(name));
    expect(await refusalsOf(person, writes)).toEqual(writes.map(([name]) => `${name}: 403 step_up_required`));
    const held = await w.fx.admin((client) =>
      client.query(
        `SELECT (SELECT count(*) FROM app.ai_credentials WHERE organization_id = $1)::int AS keys,
           (SELECT count(*) FROM app.ai_host_allowlist WHERE organization_id = $1)::int AS servers`,
        [org],
      ),
    );
    expect(held.rows[0]).toEqual({ keys: 0, servers: 0 });
  });
});

describe("who may write a key, a grant and a server", () => {
  it("member, editor, approver, viewer get 403; API key and OAuth get 401; a workspace admin cannot write an organization key, grant or entry", async () => {
    const tenant = await freshTenant(w);
    const [inWorkspace, inOrganization] = [
      workspaceRoutes(tenant.ws),
      organizationRoutes(tenant.org, tenant.ws),
    ];
    const got: string[] = [];
    const want: string[] = [];
    for (const role of ["editor", "approver", "viewer", "org-member", "admin"] as const) {
      const person = await signedUser(w.fx, `ai-${role}`);
      await seat(w, tenant, person, role);
      const routes = [...(role === "org-member" || role === "admin" ? [] : inWorkspace), ...inOrganization];
      got.push(...(await statuses(role, person, routes)));
      want.push(...expected(role, routes, 403));
    }
    const key = await mintKey({ fx: w.fx, ...tenant, owner: w.owner }, ["posts:read"]);
    const clientId = await seedClient(w);
    const token = (await issue(w, w.owner, { clientId, workspaceIds: [tenant.ws] })).access;
    for (const [who, bearer] of [
      ["api key", key.key],
      ["oauth", token],
    ]) {
      for (const [name, method, path, body] of [...inWorkspace, ...inOrganization]) {
        const answer = await w.fx.request(path, {
          method,
          headers: { authorization: `Bearer ${bearer}` },
          ...(body === undefined ? {} : { body }),
        });
        got.push(`${who} ${name}: ${answer.status}`);
        want.push(`${who} ${name}: 401`);
      }
    }
    expect(got).toEqual(want);
  });

  it("an organization key and a grant are refused in a personal organization, for its owner too", async () => {
    const { org, ws } = await freshTenant(w);
    await w.fx.admin((client) =>
      client.query("UPDATE app.organizations SET type = 'personal' WHERE id = $1", [org]),
    );
    const orgKey = await ask(w, w.owner, "POST", `${orgAi(org)}/keys`, {
      provider: "openai",
      label: "main",
      key: CANARY,
    });
    expect(orgKey.status).toBe(403);
    const own = await saveKey(workspaceAi(ws), { provider: "openai" });
    const granted = await ask(w, w.owner, "PUT", `${orgAi(org)}/keys/${own}/workspaces/${ws}`);
    expect(granted.status).toBe(403);
    const rows = await w.fx.admin((client) =>
      client.query(
        `SELECT (SELECT count(*) FROM app.ai_credentials WHERE organization_id = $1 AND scope = 'org')::int AS keys,
           (SELECT count(*) FROM app.ai_credential_workspaces WHERE organization_id = $1)::int AS grants`,
        [org],
      ),
    );
    expect(rows.rows[0]).toEqual({ keys: 0, grants: 0 });
  });
});
