import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  bearer,
  issue,
  type OAuthWorld,
  raw,
  seedClient,
  startOAuthWorld,
  type User,
} from "../../support/oauth-world.js";
import { idem, mintKey, postsPath } from "../../support/public-posts-world.js";
import { addWorkspaceMember, signedUser } from "../../support/tenancy.js";

// Deleting posts is an Owner's or an Admin's right. A credential that was given it while its person was one keeps the
// scope only for as long as they are.
let w: OAuthWorld;
beforeAll(async () => {
  w = await startOAuthWorld();
}, 120_000);
afterAll(() => w?.fx.close());

const SCOPES = ["posts:read", "posts:delete"] as const;
const UNKNOWN_POST = "01890000-0000-7000-8000-000000000000";

const setRole = (who: User, role: string) =>
  w.fx.admin((a) =>
    a.query(
      `UPDATE app.workspace_members SET role_id = (SELECT id FROM app.roles WHERE key = $3 AND workspace_id IS NULL)
        WHERE workspace_id = $1 AND user_id = $2`,
      [w.wsA, who.id, role],
    ),
  );

async function admin(label: string): Promise<User> {
  const user = await signedUser(w.fx, label);
  await addWorkspaceMember(w.fx, w.wsA, user.id, "admin");
  return user;
}

const CREDENTIALS: [string, string, (who: User) => Promise<string>][] = [
  [
    "a grant",
    "demoted-grant",
    async (who) => {
      const clientId = await seedClient(w, { scopes: [...SCOPES, "offline_access"] });
      const scope = [...SCOPES, "offline_access"].join(" ");
      return (await issue(w, who, { clientId, workspaceIds: [w.wsA], scope })).access;
    },
  ],
  [
    "an API key",
    "demoted-key",
    async (who) =>
      (await mintKey({ fx: w.fx, org: w.org, ws: w.wsA, owner: w.owner }, [...SCOPES], { creator: who })).key,
  ],
];

const remove = async (token: string) => {
  const answer = await raw(w, postsPath(w.wsA, `/${UNKNOWN_POST}`), {
    method: "DELETE",
    headers: { ...bearer(token), ...idem(), "if-match": `"${UNKNOWN_POST}"` },
  });
  return answer.status;
};
const read = async (token: string) => (await raw(w, postsPath(w.wsA), { headers: bearer(token) })).status;
const listed = async (token: string) => {
  const answer = await raw(w, "/api/v1/me", { headers: bearer(token) });
  const { data } = (await answer.json()) as { data: { workspaces: { id: string; scopes: string[] }[] } };
  return data.workspaces.find((item) => item.id === w.wsA)?.scopes;
};
// The post is unknown, so 404 means the delete was let through and 403 that the scope is gone.
const reach = async (token: string) => [await remove(token), await read(token), await listed(token)];

describe("posts:delete of a person who is no longer an Admin", () => {
  it.each(CREDENTIALS)("is gone from %s, and comes back with the role", async (_name, label, make) => {
    const who = await admin(label);
    const token = await make(who);
    expect(await reach(token), "as an Admin").toEqual([404, 200, [...SCOPES]]);
    await setRole(who, "editor");
    expect(await reach(token), "as an Editor").toEqual([403, 200, ["posts:read"]]);
    await setRole(who, "admin");
    expect(await reach(token), "an Admin again").toEqual([404, 200, [...SCOPES]]);
  });
});
