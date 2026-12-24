import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  approve,
  bearer,
  exchange,
  type OAuthWorld,
  READ,
  seedClient,
  startOAuthWorld,
} from "../../support/oauth-world.js";

// With mail set, whoever confirms an address takes the account over, so until then nothing acts for it.
let w: OAuthWorld;
let bare: ReturnType<OAuthWorld["fx"]["appNoMail"]>;
const credentials: Record<string, string> = {};
let read = "";

beforeAll(async () => {
  w = await startOAuthWorld();
  bare = w.fx.appNoMail();
  read = READ.replace("{workspace_id}", w.wsA);
  const clientId = await seedClient(w, { scopes: ["posts:read"] });
  const got = await approve(w, w.owner, { clientId, workspaceIds: [w.wsA] });
  const issued = await exchange(w, { clientId, code: got.code, verifier: got.verifier });
  credentials["app token"] = String(issued.body.access_token);
  const made = await w.fx.request(`/api/v1/organizations/${w.org}/api-keys`, {
    headers: { cookie: w.owner.cookie },
    body: { name: "unconfirmed-creator", scopes: ["posts:read"], workspace_ids: [w.wsA] },
  });
  credentials["API key"] = ((await made.json()) as { data: { key: string } }).data.key;
  await w.fx.admin((a) =>
    a.query('UPDATE auth."user" SET email_verified = false WHERE id = $1', [w.owner.id]),
  );
}, 120_000);
afterAll(() => w.fx.close());

describe.each(["API key", "app token"])("the %s of a person nobody confirmed", (kind) => {
  const call = (app: typeof bare) =>
    w.fx.request(read, { headers: bearer(credentials[kind] as string) }, app);

  it("is refused while mail is set up", async () => {
    const answer = await call(w.fx.app);
    expect(answer.status).toBe(403);
    expect(await answer.json()).toMatchObject({ error: { code: "email_not_verified" } });
  });

  it("acts as before on a server with no mail", async () => {
    expect((await call(bare)).status).toBe(200);
  });
});
