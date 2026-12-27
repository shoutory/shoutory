import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ACCESS_PREFIX, storedHashOf } from "../../../src/auth/oauth-provider/tokens.js";
import { probeWhileHeld } from "../../support/lock-probe.js";
import { argsFor, call, type McpWorld, startMcpWorld } from "../../support/mcp-world.js";
import {
  approve,
  exchange,
  grantRows,
  issue,
  MCP,
  raw,
  refreshWith,
  SAME_ORIGIN,
  seedClient,
  type User,
} from "../../support/oauth-world.js";
import { DEVICE_COOKIE, plantPortal } from "../../support/portal.js";
import { bearer, idem, mintKey, postsPath, send, variantOf } from "../../support/public-posts-world.js";
import { addOrganizationMember, addWorkspaceMember, signedUser } from "../../support/tenancy.js";

// Changing what a connected app may do: a lowering holds at once, a raise works without reconnecting, and only the
// person or a developers code holder may change it, within what the person holds.
let w: McpWorld;
beforeAll(async () => {
  w = await startMcpWorld();
}, 120_000);
afterAll(() => w.fx.close());

const READ_ONLY = ["posts:read"];
const WRITE = ["posts:read", "posts:create"];
const UNKNOWN_POST = "01890000-0000-7000-8000-000000000000";
const sorted = (scopes: string[]) => [...scopes].sort();

async function connect(who: User, scopes: string[], workspaces = [w.wsA], resource?: string) {
  const clientId = await seedClient(w, { scopes: [...scopes, "offline_access"] });
  const scope = [...scopes, "offline_access"].join(" ");
  const issued = await issue(w, who, {
    clientId,
    workspaceIds: workspaces,
    scope,
    ...(resource ? { resource } : {}),
  });
  const rows = await grantRows(w, clientId);
  const grant = (workspace: string) => rows.find((row) => row.workspace_id === workspace)?.id as string;
  return { ...issued, grant };
}

const stored = async (grant: string): Promise<string[]> =>
  (await w.fx.admin((a) => a.query("SELECT scopes FROM app.oauth_workspace_grants WHERE id = $1", [grant])))
    .rows[0].scopes;

const patch = (
  grant: string,
  scopes: string[],
  previous: string[],
  headers: Record<string, string>,
): Promise<Response> =>
  raw(w, `/api/me/connected-apps/grants/${grant}`, {
    method: "PATCH",
    headers: { ...SAME_ORIGIN, ...headers },
    body: JSON.stringify({ scopes, previous_scopes: previous }),
  });
const cookie = (who: User) => ({ cookie: who.cookie });
const change = async (who: User, grant: string, scopes: string[]) =>
  patch(grant, scopes, await stored(grant), cookie(who));

const write = async (token: string, workspace = w.wsA) =>
  (
    await send(w, "POST", postsPath(workspace), {
      headers: { ...bearer(token), ...idem() },
      body: { draft: { variants: [variantOf(w.channel)] } },
    })
  ).status;
const readPosts = async (token: string) =>
  (await send(w, "GET", postsPath(w.wsA), { headers: bearer(token) })).status;

// The two readers of a token's scopes: the public API's `/me` and the definer the MCP route reads.
const apiScopes = async (token: string, workspace = w.wsA): Promise<string[]> => {
  const answer = await send(w, "GET", "/api/v1/me", { headers: bearer(token) });
  const { data } = (await answer.json()) as { data: { workspaces: { id: string; scopes: string[] }[] } };
  return data.workspaces.find((item) => item.id === workspace)?.scopes ?? [];
};
const mcpScopes = async (token: string, workspace = w.wsA): Promise<string[]> => {
  const found = await w.fx.admin((a) =>
    a.query("SELECT scopes FROM app.oauth_grant_workspaces($1) WHERE workspace_id = $2", [
      storedHashOf(token.slice(ACCESS_PREFIX.length)),
      workspace,
    ]),
  );
  return (found.rows[0]?.scopes ?? []).filter((scope: string) => scope !== "offline_access");
};

describe("lowering a permission", () => {
  it("holds at the next call and after a refresh, and keeps offline_access", async () => {
    const app = await connect(w.owner, WRITE);
    expect(await write(app.access)).toBe(201);
    expect((await change(w.owner, app.grant(w.wsA), READ_ONLY)).status).toBe(200);
    expect([await write(app.access), await readPosts(app.access)]).toEqual([403, 200]);
    const next = await refreshWith(w, { clientId: app.clientId, refresh: app.refresh });
    expect(next.status).toBe(200);
    const access = String(next.body.access_token);
    expect([await write(access), await readPosts(access)]).toEqual([403, 200]);
    expect((await stored(app.grant(w.wsA))).sort()).toEqual(["offline_access", "posts:read"]);
  });
});

describe("raising a permission", () => {
  it("works at the next call without reconnecting, in that workspace alone, for both readers", async () => {
    const app = await connect(w.owner, READ_ONLY, [w.wsA, w.wsB]);
    expect(await write(app.access)).toBe(403);
    expect((await change(w.owner, app.grant(w.wsA), WRITE)).status).toBe(200);
    expect(await write(app.access)).toBe(201);
    expect(await write(app.access, w.wsB)).toBe(403);
    const both = [await apiScopes(app.access), await mcpScopes(app.access)];
    expect(both.map(sorted)).toEqual([WRITE, WRITE].map(sorted));
    expect([await apiScopes(app.access, w.wsB), await mcpScopes(app.access, w.wsB)]).toEqual([
      READ_ONLY,
      READ_ONLY,
    ]);
  });

  it("works at the next tool call of an MCP token", async () => {
    const app = await connect(w.owner, READ_ONLY, [w.wsA], MCP);
    const draft = () => call(w, app.access, "create_draft", argsFor("create_draft", w.wsA, w.channel));
    expect((await draft()).error?.code).toBe("forbidden");
    expect((await change(w.owner, app.grant(w.wsA), ["posts:read", "drafts:create"])).status).toBe(200);
    expect((await draft()).isError).toBe(false);
  });
});

describe("a grant made when an app could be given the webhooks right", () => {
  it("is read without it everywhere, and a change of the grant drops it", async () => {
    const app = await connect(w.owner, READ_ONLY, [w.wsA], MCP);
    const grant = app.grant(w.wsA);
    await w.fx.admin((a) =>
      a.query(
        "UPDATE app.oauth_workspace_grants SET scopes = scopes || 'webhooks:manage'::text WHERE id = $1",
        [grant],
      ),
    );
    const tool = await call(w, app.access, "list_webhooks", argsFor("list_webhooks", w.wsA, w.channel));
    expect([tool.isError, tool.challenge]).toEqual([true, null]);
    const answer = await raw(w, "/api/me/connected-apps", { headers: cookie(w.owner) });
    const apps = ((await answer.json()) as { data: { grants: { id: string; scopes: string[] }[] }[] }).data;
    const shown = apps.flatMap((one) => one.grants).find((one) => one.id === grant)?.scopes ?? [];
    expect(sorted(shown)).toEqual(["offline_access", "posts:read"]);
    const raised = ["offline_access", "posts:read", "posts:create"];
    expect((await patch(grant, raised, shown, cookie(w.owner))).status).toBe(200);
    expect(sorted(await stored(grant))).toEqual(sorted(raised));
  });
});

describe("a raise that ends", () => {
  it.each(["lowering", "a new consent"])("is gone after %s", async (how) => {
    const app = await connect(w.owner, READ_ONLY);
    expect((await change(w.owner, app.grant(w.wsA), WRITE)).status).toBe(200);
    let token = app.access;
    if (how === "lowering") {
      expect((await change(w.owner, app.grant(w.wsA), READ_ONLY)).status).toBe(200);
    } else {
      const scope = "posts:read offline_access";
      const again = await approve(w, w.owner, { clientId: app.clientId, workspaceIds: [w.wsA], scope });
      const issued = await exchange(w, {
        clientId: app.clientId,
        code: again.code,
        verifier: again.verifier,
      });
      token = String(issued.body.access_token);
    }
    expect([await write(token), await mcpScopes(token)]).toEqual([403, ["posts:read"]]);
  });
});

describe("a raise past what the holder may do", () => {
  const decide = ["approvals:decide", "decide_needs_approver"] as const;
  const remove = ["posts:delete", "delete_needs_admin"] as const;
  const BEYOND: [string, () => User, () => User, readonly [string, string]][] = [
    ["a Viewer raising approvals:decide", () => w.viewer, () => w.viewer, decide],
    ["an Editor raising posts:delete", () => w.editor, () => w.editor, remove],
  ];

  it.each(BEYOND)("refuses %s", async (_case, holder, editor, [scope, reason]) => {
    const app = await connect(holder(), [...READ_ONLY, "channels:read"]);
    // The holder may lower their own grant, so the refusal below is about the scope and not the person.
    expect((await change(holder(), app.grant(w.wsA), READ_ONLY)).status).toBe(200);
    const before = await stored(app.grant(w.wsA));
    const answer = await change(editor(), app.grant(w.wsA), [...READ_ONLY, scope]);
    expect(answer.status).toBe(403);
    expect(await answer.text()).toContain(reason);
    expect(await stored(app.grant(w.wsA))).toEqual(before);
    expect(await apiScopes(app.access)).toEqual(READ_ONLY);
  });
});

// A member of the first workspace whose role holds, beyond the view every role has, only the code that opens other
// people's connections.
async function developerOnly(): Promise<User> {
  const holder = await signedUser(w.fx, "scopes-developer");
  const key = `custom_${holder.id.replaceAll("-", "").slice(-25)}`;
  await w.fx.admin(async (a) => {
    const role = await a.query(
      "INSERT INTO app.roles (workspace_id, key, name, permissions) VALUES ($1, $2, $3, $4) RETURNING id",
      [w.wsA, key, `developer ${key.slice(-6)}`, ["posts.view", "developers.manage"]],
    );
    await a.query("INSERT INTO app.workspace_members (workspace_id, user_id, role_id) VALUES ($1, $2, $3)", [
      w.wsA,
      holder.id,
      role.rows[0].id,
    ]);
  });
  return holder;
}

async function memberAs(role: string): Promise<User> {
  const member = await signedUser(w.fx, `scopes-${role}`);
  await addOrganizationMember(w.fx, w.org, member.id, "member");
  await addWorkspaceMember(w.fx, w.wsA, member.id, role);
  return member;
}

describe("another person's app", () => {
  const CHANGERS: [string, () => Promise<User>, () => Promise<User>, string[]][] = [
    ["developers.manage alone adding posts:schedule", async () => w.owner, developerOnly, ["posts:schedule"]],
    ["developers.manage alone adding posts:delete", async () => w.owner, developerOnly, ["posts:delete"]],
    [
      "developers.manage alone adding approvals:decide",
      async () => w.owner,
      developerOnly,
      ["approvals:decide"],
    ],
    [
      "an Admin adding to a member's app",
      () => memberAs("editor"),
      () => memberAs("admin"),
      ["posts:create"],
    ],
  ];

  it.each(CHANGERS)("cannot be raised: %s", async (_case, holder, changer, added) => {
    const app = await connect(await holder(), READ_ONLY);
    const grant = app.grant(w.wsA);
    const before = await stored(grant);
    const answer = await change(await changer(), grant, [...READ_ONLY, ...added]);
    expect(answer.status).toBe(403);
    expect(await answer.text()).toContain("raise_needs_holder");
    expect(await stored(grant)).toEqual(before);
    expect(await apiScopes(app.access)).toEqual(READ_ONLY);
  });

  it.each([
    ["developers.manage alone", developerOnly],
    ["an Admin", () => memberAs("admin")],
  ])("can be lowered by %s, and its person may add", async (_case, changer) => {
    const holder = await memberAs("editor");
    const app = await connect(holder, WRITE);
    const grant = app.grant(w.wsA);
    expect((await change(await changer(), grant, READ_ONLY)).status).toBe(200);
    expect(await apiScopes(app.access)).toEqual(READ_ONLY);
    expect((await change(holder, grant, WRITE)).status).toBe(200);
    expect(sorted(await apiScopes(app.access))).toEqual(sorted(WRITE));
  });

  it("refuses the whole of a lowering that also adds", async () => {
    const app = await connect(w.editor, WRITE);
    const grant = app.grant(w.wsA);
    const before = await stored(grant);
    const answer = await change(w.owner, grant, ["posts:read", "channels:read"]);
    expect(answer.status).toBe(403);
    expect(await stored(grant)).toEqual(before);
  });
});

const setRole = (user: User, role: string) =>
  w.fx.admin((a) =>
    a.query(
      `UPDATE app.workspace_members SET role_id = (SELECT id FROM app.roles WHERE key = $3 AND workspace_id IS NULL)
        WHERE workspace_id = $1 AND user_id = $2`,
      [w.wsA, user.id, role],
    ),
  );
const markedNotLive = async (who: User, grant: string) => {
  const answer = await raw(w, "/api/me/connected-apps", { headers: cookie(who) });
  const body = (await answer.json()) as {
    data: { grants: { id: string; delete_not_live?: boolean }[] }[];
  };
  return body.data.flatMap((group) => group.grants).find((item) => item.id === grant)?.delete_not_live;
};
// A delete of an unknown post answers 404 when the delete itself was let through.
const deleteStatus = async (token: string) =>
  (
    await send(w, "DELETE", postsPath(w.wsA, `/${UNKNOWN_POST}`), {
      headers: { ...bearer(token), ...idem(), "if-match": `"${UNKNOWN_POST}"` },
    })
  ).status;

describe("a raised delete", () => {
  it("is dropped when the holder stops being Admin, in both readers, and the list says so", async () => {
    const admin = await signedUser(w.fx, "scopes-admin");
    await addOrganizationMember(w.fx, w.org, admin.id, "member");
    await addWorkspaceMember(w.fx, w.wsA, admin.id, "admin");
    const app = await connect(admin, READ_ONLY);
    const grant = app.grant(w.wsA);
    expect((await change(admin, grant, [...READ_ONLY, "posts:delete"])).status).toBe(200);
    const seen = async () => [
      await deleteStatus(app.access),
      (await apiScopes(app.access)).includes("posts:delete"),
      (await mcpScopes(app.access)).includes("posts:delete"),
      await markedNotLive(admin, grant),
    ];
    expect(await seen()).toEqual([404, true, true, false]);
    await setRole(admin, "editor");
    expect(await seen()).toEqual([403, false, false, true]);
    await setRole(admin, "admin");
    expect(await seen()).toEqual([404, true, true, false]);
  });
});

type Attempt = (grant: string, access: string, previous: string[]) => Promise<Response>;
const REFUSED: [string, Attempt, number[]][] = [
  [
    "another member with no developers code",
    (grant, _access, previous) => patch(grant, READ_ONLY, previous, cookie(w.viewer)),
    [403, 404],
  ],
  [
    "an API key",
    async (grant, _access, previous) =>
      patch(grant, READ_ONLY, previous, bearer((await mintKey(w, ["posts:read"])).key)),
    [401],
  ],
  [
    "a person of another workspace",
    (grant, _access, previous) => patch(grant, READ_ONLY, previous, cookie(w.foreign)),
    [404],
  ],
  [
    "a scope outside the catalogue",
    (grant, _access, previous) => patch(grant, ["posts:read", "posts:own"], previous, cookie(w.editor)),
    [400],
  ],
  [
    "the grant's own access token",
    (grant, access, previous) => patch(grant, READ_ONLY, previous, bearer(access)),
    [401],
  ],
  [
    "a portal session",
    async (grant, _access, previous) => {
      const portal = await plantPortal(w.fx, w.org, w.owner.id, { state: "consumed", workspace: w.wsA });
      return patch(grant, READ_ONLY, previous, { cookie: `${DEVICE_COOKIE}=${portal.device}` });
    },
    [401, 403],
  ],
  [
    "a request with no CSRF header",
    (grant, _access, previous) =>
      patch(grant, READ_ONLY, previous, { ...cookie(w.editor), "x-shoutory-client": "" }),
    [403],
  ],
  ["a stale set", (grant) => patch(grant, READ_ONLY, ["posts:create"], cookie(w.editor)), [409]],
  ["an empty set", (grant, _access, previous) => patch(grant, [], previous, cookie(w.editor)), [400]],
  [
    "a set of offline_access alone",
    (grant, _access, previous) => patch(grant, ["offline_access"], previous, cookie(w.editor)),
    [400],
  ],
];

// The route does work: without this, a missing route would answer the not-found some refusals expect.
const worksForItsHolder = async () => {
  const app = await connect(w.owner, WRITE);
  expect((await change(w.owner, app.grant(w.wsA), READ_ONLY)).status).toBe(200);
};

describe("who cannot change a permission", () => {
  it.each(REFUSED)("refuses %s and leaves the grant", async (_who, attempt, statuses) => {
    await worksForItsHolder();
    const app = await connect(w.editor, WRITE);
    const before = await stored(app.grant(w.wsA));
    const answer = await attempt(app.grant(w.wsA), app.access, before);
    expect(statuses).toContain(answer.status);
    expect(await stored(app.grant(w.wsA))).toEqual(before);
  });

  it("refuses a raise on a grant that is being revoked at the same moment", async () => {
    const app = await connect(w.owner, READ_ONLY);
    const grant = app.grant(w.wsA);
    const previous = await stored(grant);
    const { response } = await probeWhileHeld(
      w.fx.admin,
      { sql: "UPDATE app.oauth_workspace_grants SET revoked_at = now() WHERE id = $1", params: [grant] },
      () => patch(grant, WRITE, previous, cookie(w.owner)),
      [],
    );
    expect(response.status).toBe(404);
    expect(await stored(grant)).toEqual(previous);
  });

  it("refuses a raise in an archived workspace, and still lowers there", async () => {
    const app = await connect(w.owner, WRITE, [w.wsB]);
    const grant = app.grant(w.wsB);
    const archive = (at: string) =>
      w.fx.admin((a) => a.query(`UPDATE app.workspaces SET archived_at = ${at} WHERE id = $1`, [w.wsB]));
    await archive("now()");
    try {
      expect((await change(w.owner, grant, READ_ONLY)).status).toBe(200);
      expect([403, 404]).toContain((await change(w.owner, grant, WRITE)).status);
      expect((await stored(grant)).sort()).toEqual(["offline_access", "posts:read"]);
    } finally {
      await archive("NULL");
    }
  });
});

describe("offline access", () => {
  it("is never added to a grant that does not hold it, even when sent", async () => {
    const clientId = await seedClient(w, { scopes: ["posts:read", "posts:create", "offline_access"] });
    await issue(w, w.owner, { clientId, workspaceIds: [w.wsA], scope: "posts:read posts:create" });
    const [row] = await grantRows(w, clientId);
    const grant = row?.id as string;
    expect((await change(w.owner, grant, ["posts:read", "offline_access"])).status).toBe(200);
    expect(await stored(grant)).toEqual(["posts:read"]);
  });
});

const changesOf = async (grant: string) =>
  (
    await w.fx.admin((a) =>
      a.query(
        `SELECT actor_ref, metadata FROM app.audit_logs
          WHERE action = 'oauth.grant_scopes_changed' AND resource_id = $1`,
        [grant],
      ),
    )
  ).rows;

describe("a change asked for again, its answer having been lost", () => {
  it("succeeds and writes no second record", async () => {
    const app = await connect(w.owner, WRITE);
    const grant = app.grant(w.wsA);
    const seen = await stored(grant);
    for (let time = 0; time < 2; time += 1) {
      expect((await patch(grant, READ_ONLY, seen, cookie(w.owner))).status).toBe(200);
    }
    expect(await changesOf(grant)).toHaveLength(1);
    expect(sorted(await stored(grant))).toEqual(["offline_access", "posts:read"]);
  });
});

describe("the record of a change", () => {
  it("audits oauth.grant_scopes_changed with the app, the old set and the new one", async () => {
    const app = await connect(w.editor, WRITE);
    const grant = app.grant(w.wsA);
    const before = await stored(grant);
    expect((await change(w.owner, grant, READ_ONLY)).status).toBe(200);
    const found = await w.fx.admin((a) =>
      a.query(
        `SELECT actor_ref, metadata FROM app.audit_logs
          WHERE action = 'oauth.grant_scopes_changed' AND resource_id = $1`,
        [grant],
      ),
    );
    expect(found.rows).toHaveLength(1);
    const { actor_ref, metadata } = found.rows[0];
    expect([actor_ref, metadata.client_id]).toEqual([w.owner.id, app.clientId]);
    expect([sorted(metadata.from), sorted(metadata.to)]).toEqual([
      sorted(before),
      sorted(await stored(grant)),
    ]);
  });
});
