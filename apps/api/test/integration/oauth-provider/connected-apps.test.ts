import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  authorize,
  issue,
  type OAuthWorld,
  queryOf,
  raw,
  readAt,
  SAME_ORIGIN,
  seedClient,
  startOAuthWorld,
  type User,
} from "../../support/oauth-world.js";

let w: OAuthWorld;
beforeAll(async () => {
  w = await startOAuthWorld();
}, 90_000);
afterAll(() => w.fx.close());

const as = (who: User | undefined, path: string, method = "GET") =>
  raw(w, path, { method, headers: { ...SAME_ORIGIN, ...(who ? { cookie: who.cookie } : {}) } });

interface Group {
  client_id: string;
  name: string | null;
  verified: boolean;
  grants: {
    id: string;
    workspace_id: string;
    user_id: string;
    scopes: string[];
    last_used_at: string | null;
  }[];
}
const listed = async (who: User, query = ""): Promise<Group[]> => {
  const answer = await as(who, `/api/me/connected-apps${query}`);
  expect(answer.status).toBe(200);
  return ((await answer.json()) as { data: Group[] }).data;
};
const grantIds = (groups: Group[], client: string) =>
  groups.find((g) => g.client_id === client)?.grants.map((g) => g.id) ?? [];

describe("the list of connected apps", () => {
  it("groups a member's own grants by app with workspaces, scopes and last use, and shows no one else's", async () => {
    const client = await seedClient(w);
    const mine = await issue(w, w.owner, { clientId: client, workspaceIds: [w.wsA, w.wsB] });
    await issue(w, w.editor, { clientId: client, workspaceIds: [w.wsA] });
    const before = (await listed(w.owner)).find((g) => g.client_id === client);
    expect(before?.name).toMatch(/^Test client/);
    expect(before?.verified).toBe(true);
    expect(before?.grants.map((g) => g.workspace_id).sort()).toEqual([w.wsA, w.wsB].sort());
    expect(before?.grants.every((g) => g.user_id === w.owner.id && g.last_used_at === null)).toBe(true);
    expect(JSON.stringify(before)).not.toContain(w.editor.id);
    expect((await readAt(w, mine.access, w.wsA)).status).toBe(200);
    const after = (await listed(w.owner)).find((g) => g.client_id === client);
    expect(after?.grants.find((g) => g.workspace_id === w.wsA)?.last_used_at).not.toBeNull();
  });

  it("shows the members' grants of a workspace only to a holder of the developers code, and never the caller's own", async () => {
    const client = await seedClient(w);
    await issue(w, w.owner, { clientId: client, workspaceIds: [w.wsA] });
    await issue(w, w.editor, { clientId: client, workspaceIds: [w.wsA] });
    const owner = await listed(w.owner, "?scope=workspace");
    expect(owner.find((g) => g.client_id === client)?.grants.map((g) => g.user_id)).toEqual([w.editor.id]);
    expect(await listed(w.editor, "?scope=workspace")).toEqual([]);
    expect(await listed(w.foreign, "?scope=workspace")).toEqual([]);
  });

  it("pages by app, so one app never splits across two pages", async () => {
    const clients = [await seedClient(w), await seedClient(w), await seedClient(w)];
    for (const clientId of clients) await issue(w, w.owner, { clientId, workspaceIds: [w.wsA, w.wsB] });
    const pages: Group[][] = [];
    let cursor: string | null = null;
    do {
      const answer = await as(w.owner, `/api/me/connected-apps?limit=3${cursor ? `&cursor=${cursor}` : ""}`);
      expect(answer.status).toBe(200);
      const body = (await answer.json()) as { data: Group[]; meta: { next_cursor: string | null } };
      pages.push(body.data);
      cursor = body.meta.next_cursor;
    } while (cursor !== null && pages.length < 20);
    expect(pages.every((page) => page.length <= 3)).toBe(true);
    const seen = pages.flat().map((g) => g.client_id);
    expect(new Set(seen).size).toBe(seen.length);
    for (const clientId of clients) {
      expect(pages.flat().find((g) => g.client_id === clientId)?.grants).toHaveLength(2);
    }
  });

  it.each([
    ["an unknown scope word", "?scope=all", 400],
    ["a limit above the bound", "?limit=101", 400],
  ])("refuses %s", async (_name, query, status) => {
    expect((await as(w.owner, `/api/me/connected-apps${query}`)).status).toBe(status);
  });

  it("answers 401 with no session", async () => {
    expect((await as(undefined, "/api/me/connected-apps")).status).toBe(401);
  });
});

describe("the client display", () => {
  const display = (who: User | undefined, client: string, oauthQuery?: string) =>
    as(
      who,
      `/api/oauth/client-display?client_id=${encodeURIComponent(client)}${
        oauthQuery === undefined ? "" : `&oauth_query=${encodeURIComponent(oauthQuery)}`
      }`,
    );

  it("answers the app's name and the scopes of a signed request, and no scopes when the signature fails", async () => {
    const client = await seedClient(w);
    const query = queryOf(await authorize(w, w.owner, { clientId: client, scope: "posts:read" }));
    const signed = await display(w.owner, client, query);
    expect(signed.status).toBe(200);
    const body = ((await signed.json()) as { data: Record<string, unknown> }).data;
    expect(body).toMatchObject({ client_id: client, verified: true, scopes: ["posts:read"] });
    expect(Object.keys(body).sort()).toEqual([
      "client_id",
      "name",
      "publisher_host",
      "reached",
      "redirect_host",
      "redirect_local",
      "registration_kind",
      "scopes",
      "verified",
    ]);
    const forged = await display(w.owner, client, query.replace("posts%3Aread", "posts%3Adelete"));
    expect(((await forged.json()) as { data: { scopes: unknown } }).data.scopes).toBeNull();
  });

  it("answers an unknown app and a disabled app with the same 404, and a missing session with 401", async () => {
    const disabled = await seedClient(w);
    await w.fx.admin((a) =>
      a.query("UPDATE auth.oauth_client SET disabled = true WHERE client_id = $1", [disabled]),
    );
    const unknown = await display(w.owner, "no-such-client");
    const off = await display(w.owner, disabled);
    expect([unknown.status, off.status]).toEqual([404, 404]);
    const shape = async (answer: Response) => {
      const { error } = (await answer.json()) as { error: Record<string, unknown> };
      return { ...error, requestId: "x" };
    };
    expect(await shape(off)).toEqual(await shape(unknown));
    expect((await display(undefined, disabled)).status).toBe(401);
  });
});

describe("the workspaces an app already reaches", () => {
  const reached = async (who: User, client: string) => {
    const answer = await as(who, `/api/oauth/client-display?client_id=${encodeURIComponent(client)}`);
    expect(answer.status).toBe(200);
    return ((await answer.json()) as { data: { reached: Record<string, unknown>[] } }).data.reached;
  };
  const row = (workspace_id: string) => ({
    workspace_id,
    name: expect.any(String),
    mode: expect.stringMatching(/^(supervised|bounded)$/),
    daily_post_cap: expect.any(Number),
  });

  it("lists each one with its mode and daily cap", async () => {
    const client = await seedClient(w);
    await issue(w, w.owner, { clientId: client, workspaceIds: [w.wsA, w.wsB] });
    const rows = await reached(w.owner, client);
    expect(rows).toHaveLength(2);
    expect(rows).toEqual(expect.arrayContaining([row(w.wsA), row(w.wsB)]));
  });

  it("is empty for an app with no grant", async () => {
    expect(await reached(w.owner, await seedClient(w))).toEqual([]);
  });

  it("never shows another person's grant of the same app", async () => {
    const client = await seedClient(w);
    await issue(w, w.editor, { clientId: client, workspaceIds: [w.wsA] });
    expect(await reached(w.owner, client)).toEqual([]);
    await issue(w, w.owner, { clientId: client, workspaceIds: [w.wsB] });
    expect(await reached(w.owner, client)).toEqual([row(w.wsB)]);
  });
});

describe("revoking", () => {
  it("lets a member revoke their own grant, and a holder of the developers code revoke a member's", async () => {
    const client = await seedClient(w);
    const mine = await issue(w, w.editor, { clientId: client, workspaceIds: [w.wsA] });
    const [grant] = grantIds(await listed(w.editor), client);
    expect((await as(w.editor, `/api/me/connected-apps/grants/${grant}`, "DELETE")).status).toBe(200);
    expect(grantIds(await listed(w.editor), client)).toEqual([]);
    expect((await readAt(w, mine.access, w.wsA)).status).toBe(401);
    await issue(w, w.editor, { clientId: client, workspaceIds: [w.wsA] });
    const [theirs] = grantIds(await listed(w.owner, "?scope=workspace"), client);
    expect((await as(w.owner, `/api/me/connected-apps/grants/${theirs}`, "DELETE")).status).toBe(200);
  });

  it.each([
    ["a member without the developers code on another member's grant", () => w.editor],
    ["a person with no membership in the workspace", () => w.foreign],
  ])("answers 404 for %s, and the grant stays", async (_name, who) => {
    const client = await seedClient(w);
    await issue(w, w.owner, { clientId: client, workspaceIds: [w.wsA] });
    const [grant] = grantIds(await listed(w.owner), client);
    expect((await as(who(), `/api/me/connected-apps/grants/${grant}`, "DELETE")).status).toBe(404);
    expect(grantIds(await listed(w.owner), client)).toEqual([grant]);
  });

  it("answers 404 for a grant of a workspace in another organization, and for an id that never existed", async () => {
    const client = await seedClient(w);
    await issue(w, w.foreign, { clientId: client, workspaceIds: [w.other] });
    const [theirs] = grantIds(await listed(w.foreign), client);
    expect((await as(w.owner, `/api/me/connected-apps/grants/${theirs}`, "DELETE")).status).toBe(404);
    const none = "01900000-0000-7000-8000-000000000000";
    expect((await as(w.owner, `/api/me/connected-apps/grants/${none}`, "DELETE")).status).toBe(404);
  });
});

describe("revoking an app", () => {
  it("ends every grant of an app for the caller only, and answers 404 when the caller has none", async () => {
    const client = await seedClient(w);
    await issue(w, w.owner, { clientId: client, workspaceIds: [w.wsA, w.wsB] });
    await issue(w, w.editor, { clientId: client, workspaceIds: [w.wsA] });
    expect((await as(w.owner, `/api/me/connected-apps/clients/${client}`, "DELETE")).status).toBe(200);
    expect(grantIds(await listed(w.owner), client)).toEqual([]);
    expect(grantIds(await listed(w.editor), client)).toHaveLength(1);
    expect((await as(w.owner, `/api/me/connected-apps/clients/${client}`, "DELETE")).status).toBe(404);
    expect((await as(w.foreign, `/api/me/connected-apps/clients/${client}`, "DELETE")).status).toBe(404);
  });

  it("keeps the cookie checks: a revoke from another site or without the client header is refused", async () => {
    const client = await seedClient(w);
    await issue(w, w.owner, { clientId: client, workspaceIds: [w.wsA] });
    const [grant] = grantIds(await listed(w.owner), client);
    const path = `/api/me/connected-apps/grants/${grant}`;
    for (const headers of [
      { ...SAME_ORIGIN, origin: "https://evil.example.test", "sec-fetch-site": "cross-site" },
      { ...SAME_ORIGIN, "x-shoutory-client": "" },
    ]) {
      const answer = await raw(w, path, {
        method: "DELETE",
        headers: { ...headers, cookie: w.owner.cookie },
      });
      expect(answer.status).toBe(403);
    }
    expect(grantIds(await listed(w.owner), client)).toEqual([grant]);
  });
});
