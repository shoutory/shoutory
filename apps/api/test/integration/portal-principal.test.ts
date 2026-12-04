import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { DEVICE_COOKIE, plantPortal, postOpen, probe, SESSION } from "../support/portal.js";
import { addWorkspaceMember, seedOrganization, seedWorkspace, signedUser } from "../support/tenancy.js";
import { type Fixture, startFixture } from "./auth/harness.js";

let fx: Fixture;
let ws: string;
let admin: { id: string; cookie: string };
let device: string;
beforeAll(async () => {
  fx = await startFixture();
  const founder = await signedUser(fx, "principal-org");
  const org = await seedOrganization(fx, founder.id);
  ws = await seedWorkspace(fx, org);
  admin = await signedUser(fx, "principal-admin");
  await addWorkspaceMember(fx, ws, admin.id, "admin");
  const world = await plantPortal(fx, org, founder.id, { workspace: ws });
  const opened = await postOpen(fx, world.token);
  device =
    opened.response.headers
      .getSetCookie()
      .find((line) => line.startsWith(`${DEVICE_COOKIE}=`))
      ?.split(";")[0]
      ?.split("=")[1] ?? "";
});
afterAll(() => fx.close());

const member = { cookie: () => admin.cookie };
const portalCookie = () => `${DEVICE_COOKIE}=${device}`;
const state = async (response: Response) =>
  ((await response.json()) as { data?: { state?: string } }).data?.state;

describe("the two principals never meet", () => {
  it("a portal request never carries a member session: a member cookie alone reads as no portal session", async () => {
    expect(await state(await fx.request(SESSION, { headers: { cookie: member.cookie() } }))).toBe("none");
    expect(await state(await probe(fx, device))).toBe("ready");
    const both = await fx.request(SESSION, { headers: { cookie: `${member.cookie()}; ${portalCookie()}` } });
    expect(await state(both)).toBe("ready");
  });

  it("a member request never carries the portal principal: the device cookie beside a member session changes nothing", async () => {
    const path = `/api/v1/workspaces/${ws}/portal/grants`;
    const plain = await fx.request(path, { headers: { cookie: member.cookie() } });
    const withDevice = await fx.request(path, {
      headers: { cookie: `${member.cookie()}; ${portalCookie()}` },
    });
    expect([plain.status, withDevice.status]).toEqual([200, 200]);
    expect(await withDevice.json()).toEqual(await plain.json());
  });

  it("a portal request with an Authorization header is refused", async () => {
    for (const headers of [
      { authorization: "Bearer shy_not-a-key-1", cookie: portalCookie() },
      { authorization: "Basic dGVzdDp0ZXN0" },
    ]) {
      const answer = await fx.request(SESSION, { headers });
      expect([answer.status, ((await answer.json()) as { error: { code: string } }).error.code]).toEqual([
        401,
        "unauthenticated",
      ]);
    }
  });

  it.each([
    ["the workspace", `/api/v1/workspaces/${"WS"}`],
    ["the agency grants list", `/api/v1/workspaces/${"WS"}/portal/grants`],
    ["the approval policy", `/api/v1/workspaces/${"WS"}/approval-policy`],
    ["the posts list", `/api/v1/workspaces/${"WS"}/posts`],
  ])("a portal principal never reaches /api/v1: %s answers 401", async (_name, path) => {
    const answer = await fx.request(path.replace("WS", ws), { headers: { cookie: portalCookie() } });
    expect(answer.status).toBe(401);
  });
});
