import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { requestLogSettled } from "../../../src/routes/define-route.js";
import { createFsDriver } from "../../../src/storage/fs-driver.js";
import { leaks } from "../../support/canary.js";
import { png } from "../../support/images.js";
import { call, type McpWorld, startMcpWorld, tokenFor } from "../../support/mcp-world.js";
import { grantRows, raw } from "../../support/oauth-world.js";
import { mintKey } from "../../support/public-posts-world.js";
import { addOrganizationMember, addWorkspaceMember, signedUser } from "../../support/tenancy.js";

// The page an upload link opens reads what the link is for: only its maker sees it, everyone else gets one not-found,
// reading never spends it, and the token stays out of every record.
let w: McpWorld;
let dir: string;
beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), "shoutory-mcp-upload-read-"));
  w = await startMcpWorld({ storage: createFsDriver(dir) });
}, 120_000);
afterAll(async () => {
  await w.fx.close();
  await rm(dir, { recursive: true, force: true });
});

type User = McpWorld["owner"];
interface Link {
  url: string;
  token: string;
  holder: User;
  revoke: () => Promise<unknown>;
}

async function person(label: string, role: string): Promise<User> {
  const user = await signedUser(w.fx, label);
  await addOrganizationMember(w.fx, w.org, user.id, "member");
  await addWorkspaceMember(w.fx, w.ws, user.id, role);
  return user;
}

async function linkWith(credential: string, size: number): Promise<{ url: string; token: string }> {
  const answer = await call(w, credential, "create_upload_link", {
    workspace_id: w.ws,
    filename: "photo.png",
    content_type: "image/png",
    size_bytes: size,
  });
  const url = String(answer.data?.upload_url);
  expect(url, answer.body.slice(0, 200)).toContain("/api/v1/uploads/");
  return { url, token: url.split("/").pop() as string };
}

async function byKey(size = 10): Promise<Link> {
  const holder = await person("upload-key-maker", "admin");
  const key = await mintKey(w, ["drafts:create"], { creator: holder });
  return {
    ...(await linkWith(key.key, size)),
    holder,
    revoke: () =>
      w.fx.admin((a) => a.query("UPDATE app.api_keys SET revoked_at = now() WHERE id = $1", [key.id])),
  };
}

async function byGrant(size = 10): Promise<Link> {
  const holder = await person("upload-grant-holder", "editor");
  const token = await tokenFor(w, holder, [w.ws], ["drafts:create"]);
  const found = await w.fx.admin((a) =>
    a.query("SELECT client_id FROM app.oauth_workspace_grants WHERE user_id = $1", [holder.id]),
  );
  const [grant] = await grantRows(w, found.rows[0].client_id);
  return {
    ...(await linkWith(token, size)),
    holder,
    revoke: () =>
      raw(w, `/api/me/connected-apps/grants/${grant?.id}`, {
        method: "DELETE",
        headers: {
          origin: "https://app.example.test",
          "sec-fetch-site": "same-origin",
          "x-shoutory-client": "web",
          cookie: holder.cookie,
        },
      }),
  };
}

async function readLink(who: User | undefined, token: string) {
  const answer = await w.fx.request("/api/me/upload-link", {
    method: "POST",
    headers: who ? { cookie: who.cookie } : {},
    body: { token },
  });
  const text = await answer.text();
  const error = (JSON.parse(text) as { error?: { code?: string } & Record<string, unknown> }).error;
  return { status: answer.status, text, error: error && { ...error, requestId: "x" } };
}

const put = async (url: string) => {
  const bytes = await png();
  return Promise.resolve(
    w.fx.app.request(
      url,
      {
        method: "PUT",
        headers: { "content-type": "image/png", "content-length": String(bytes.length) },
        body: bytes,
      },
      { incoming: { socket: { remoteAddress: "198.51.100.210" } } },
    ),
  );
};

const UNKNOWN = "A".repeat(43);
const HOLDERS: [string, () => Promise<Link>][] = [
  ["the creator of the key that made it", () => byKey()],
  ["the holder of the grant that made it", () => byGrant()],
];

describe("who reads an upload link", () => {
  it.each(HOLDERS)("is %s", async (_who, make) => {
    const link = await make();
    const first = await readLink(link.holder, link.token);
    const second = await readLink(link.holder, link.token);
    expect([first.status, second.status], first.text).toEqual([200, 200]);
    expect(leaks(first.text, [link.token])).toEqual([]);
  });

  it("leaves the link to be used after any number of reads", async () => {
    const link = await byKey((await png()).length);
    for (let n = 0; n < 3; n++) expect((await readLink(link.holder, link.token)).status).toBe(200);
    expect((await put(link.url)).status).toBe(200);
  });
});

// Each answers who asks, and for which token.
const OTHERS: [string, () => Promise<{ who: User; token: string }>][] = [
  ["another member", async () => ({ who: w.owner, token: (await byKey()).token })],
  ["a person of another workspace", async () => ({ who: w.foreign, token: (await byGrant()).token })],
  ["an unknown token", async () => ({ who: (await byKey()).holder, token: UNKNOWN })],
  [
    "the holder of a revoked grant",
    async () => {
      const link = await byGrant();
      await link.revoke();
      return { who: link.holder, token: link.token };
    },
  ],
  [
    "the creator of a revoked key",
    async () => {
      const link = await byKey();
      await link.revoke();
      return { who: link.holder, token: link.token };
    },
  ],
  [
    "a member who was removed",
    async () => {
      const link = await byKey();
      await w.fx.admin((a) =>
        a.query("DELETE FROM app.workspace_members WHERE workspace_id = $1 AND user_id = $2", [
          w.ws,
          link.holder.id,
        ]),
      );
      return { who: link.holder, token: link.token };
    },
  ],
];

describe("who is refused the upload link", () => {
  it.each(OTHERS)("gives %s the one not-found", async (_who, make) => {
    const control = await byKey();
    expect((await readLink(control.holder, control.token)).status).toBe(200);
    const { who, token } = await make();
    const answer = await readLink(who, token);
    const none = await readLink(w.owner, UNKNOWN);
    expect([answer.status, answer.error?.code]).toEqual([404, "not_found"]);
    expect(answer.error).toEqual(none.error);
  });

  it("answers 401 signed out, for a real token and an unknown one alike", async () => {
    const link = await byKey();
    const real = await readLink(undefined, link.token);
    const unknown = await readLink(undefined, UNKNOWN);
    expect([real.status, unknown.status]).toEqual([401, 401]);
    expect(real.error).toEqual(unknown.error);
  });
});

describe("where the link token never is", () => {
  it("is in no log, request log or audit row after the page, the read, the redirect and the upload", async () => {
    const link = await byKey((await png()).length);
    expect((await readLink(link.holder, link.token)).status).toBe(200);
    for (const path of [`/uploads/${link.token}`, `/api/v1/uploads/${link.token}`]) {
      await raw(w, path, { headers: { cookie: link.holder.cookie } });
    }
    await put(link.url);
    await requestLogSettled(w.fx.app);
    const rows = await w.fx.admin((a) =>
      a.query(
        `SELECT row_to_json(l)::text AS line FROM app.api_request_log AS l
         UNION ALL SELECT row_to_json(i)::text FROM app.api_request_log_instance AS i
         UNION ALL SELECT row_to_json(x)::text FROM app.audit_logs AS x`,
      ),
    );
    const text = w.fx.logged.join("\n") + rows.rows.map((row) => row.line).join("\n");
    expect(leaks(text, [link.token])).toEqual([]);
  });
});
