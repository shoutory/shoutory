import { beforeAll, describe, expect, it } from "vitest";
import { approvalDb, IP, requestId } from "../support/approval-db.js";
import { plantHolderOf } from "../support/custom-roles-seed.js";
import {
  canaryForms,
  jobAs,
  later,
  plantScene,
  readCatalog,
  type Scene,
  SQL,
  seatIn,
} from "../support/erasure-seed.js";

const t = approvalDb();
let a: Scene;
let b: Scene;

beforeAll(async () => {
  a = await t.admin((client) => plantScene(client, "export-a"));
  b = await t.admin((client) => plantScene(client, "export-b"));
});

const NOW = () => new Date();
const request = (s: Scene, who: string, ws = s.ws) =>
  t.exec(seatIn(s, who), SQL.requestExport, [ws, NOW(), requestId(), IP]);

// Everything the export job reads for one export: the claim, then every page of every exported table.
async function exportedText(s: Scene, who: string): Promise<{ text: string; tables: string[] }> {
  const asked = await request(s, who);
  expect(asked.error).toBeUndefined();
  const id = asked.rows[0]?.id as string;
  const job = jobAs("workspace_export");
  const claimed = await t.exec(job, SQL.claimExport, [id, s.ws, NOW(), 600], "worker");
  expect(claimed.error).toBeUndefined();
  // The workspace's own row is in the catalog under its organization column, so it is named here.
  const exported = (await t.admin(readCatalog)).filter(
    (row) => row.exported && (row.scope === "workspace" || row.table_name === "workspaces"),
  );
  const parts: string[] = [];
  const tables: string[] = [];
  for (const { table_name } of exported) {
    let after: string | null = null;
    for (let guard = 0; guard < 50; guard++) {
      const page = await t.exec(job, SQL.exportPage, [id, s.ws, table_name, after, 500], "worker");
      expect(page.error, table_name).toBeUndefined();
      if (page.rows.length === 0) break;
      tables.push(table_name);
      parts.push(JSON.stringify(page.rows));
      after = page.rows.at(-1)?.row_key as string;
    }
  }
  return { text: parts.join("\n"), tables: [...new Set(tables)] };
}

describe("a workspace export is a per-column allowlist of the workspace's own rows", () => {
  it("carries the workspace's words to avoid and nobody else's", async () => {
    await t.rows(
      "INSERT INTO app.brand_kits (workspace_id, banned_words) VALUES ($1, '{word-of-a}'), ($2, '{word-of-b}')",
      [a.ws, b.ws],
    );
    const { text, tables } = await exportedText(a, a.owner);
    expect(tables).toContain("brand_kits");
    expect(text).toContain("word-of-a");
    expect(text).not.toContain("word-of-b");
  });

  const forms = () =>
    Object.entries(canaryForms(a.canary)).flatMap(([encoding, found]) =>
      found.map((form) => [encoding, form] as const),
    );

  it("carries the workspace's own rows and nothing of another workspace", async () => {
    const { text, tables } = await exportedText(a, a.owner);
    expect(tables).toEqual(expect.arrayContaining(["channels", "posts", "workspace_members"]));
    expect(text).toContain(a.name);
    expect(text).not.toContain(b.name);
    expect(text).not.toContain(b.ws);
  });

  it("holds a webhook address without its query or fragment, where a receiver's token may sit", async () => {
    await t.admin((client) =>
      client.query(
        `INSERT INTO app.webhook_endpoints (id, workspace_id, url, event_types, secret_format_version,
           secret_key_id, secret_iv, secret_ciphertext, secret_auth_tag, secret_wrap_iv, secret_wrap_tag,
           secret_wrapped_dek)
         VALUES (uuidv7(), $1, 'https://hooks.example.test/in?token=export-query-1#export-fragment-1',
           '{operation.published}', 1, 'key-1', '\\x00', '\\x00', '\\x00', '\\x00', '\\x00', '\\x00')`,
        [a.ws],
      ),
    );
    const { text, tables } = await exportedText(a, a.owner);
    expect(tables).toContain("webhook_endpoints");
    expect(text).toContain('https://hooks.example.test/in"');
    expect(["export-query-1", "export-fragment-1"].filter((part) => text.includes(part))).toEqual([]);
  });

  it("holds the secret canary of every secret-bearing column in no file, in each of five encodings", async () => {
    const { text } = await exportedText(a, a.owner);
    expect(text.length).toBeGreaterThan(0);
    const found = forms()
      .filter(([, form]) => text.includes(form))
      .map(([encoding]) => encoding);
    expect(found).toEqual([]);
  });
});

describe("the kept AI answers in a workspace export", () => {
  it("carries the workspace's own and nobody else's", async () => {
    await t.rows(
      `INSERT INTO app.ai_generations (workspace_id, ai_call_id, purpose, client_request_id, prompt_hash, output)
       SELECT w.id, uuidv7(), 'rewrite', uuidv7(), sha256('prompt'), w.answer
         FROM (VALUES ($1::uuid, 'answer-of-a'), ($2::uuid, 'answer-of-b')) AS w (id, answer)`,
      [a.ws, b.ws],
    );
    const { text, tables } = await exportedText(a, a.owner);
    expect(tables).toContain("ai_generations");
    expect(text).toContain("answer-of-a");
    expect(text).not.toContain("answer-of-b");
  });
});

describe("who may ask for a workspace export", () => {
  it.each([
    ["an Editor", "SH403", () => request(a, a.editor)],
    ["a Viewer", "SH403", () => request(a, a.member)],
    ["a member of another workspace", "42501", () => request(b, b.owner, a.ws)],
    [
      "a stranger with no membership",
      "42501",
      () => t.exec(seatIn(a, b.owner), SQL.requestExport, [a.ws, NOW(), requestId(), IP]),
    ],
  ])("%s is refused", async (_who, code, run) => {
    const answer = await run();
    expect(answer.error?.code).toBe(code);
  });

  it("an Admin is allowed, a custom role with data.export is allowed and one with settings.manage alone is refused", async () => {
    expect((await request(a, a.admin)).error).toBeUndefined();
    const holds = await t.admin((client) => plantHolderOf(client, a.ws, ["posts.view", "data.export"]));
    expect((await request(a, holds.id)).error).toBeUndefined();
    const lacks = await t.admin((client) => plantHolderOf(client, a.ws, ["posts.view", "settings.manage"]));
    expect((await request(a, lacks.id)).error?.code).toBe("SH403");
  });

  it("a request is audited with who asked and carries no export content", async () => {
    const asked = await request(a, a.admin);
    expect(asked.error).toBeUndefined();
    const logged = await t.rows(
      "SELECT actor_ref, resource_id, metadata::text AS metadata FROM app.audit_logs WHERE workspace_id = $1 AND action = 'export.requested' AND resource_id = $2",
      [a.ws, String(asked.rows[0]?.id)],
    );
    expect(logged).toHaveLength(1);
    expect(logged[0]?.actor_ref).toBe(a.admin);
    expect(String(logged[0]?.metadata)).not.toContain(a.name);
  });
});

describe("who may read a workspace export", () => {
  it("the other workspace's owner reads none of the export rows and cannot page its file", async () => {
    const mine = await request(a, a.owner);
    const id = mine.rows[0]?.id as string;
    const seen = await t.exec(seatIn(b, b.owner), "SELECT id FROM app.data_export_jobs WHERE id = $1", [id]);
    expect([seen.error, seen.rows]).toEqual([undefined, []]);
    const job = jobAs("workspace_export");
    const stolen = await t.exec(job, SQL.exportPage, [id, b.ws, "posts", null, 10], "worker");
    expect(stolen.error?.code).toBe("42501");
  });

  it("a file that is past its seven days cannot be paged", async () => {
    const asked = await request(a, a.owner);
    const id = asked.rows[0]?.id as string;
    const job = jobAs("workspace_export");
    await t.exec(job, SQL.claimExport, [id, a.ws, NOW(), 600], "worker");
    const expired = await t.exec(job, SQL.exportPage, [id, a.ws, "posts", null, 10], "worker");
    expect(expired.error).toBeUndefined();
    await t.admin((client) =>
      client.query("UPDATE app.data_export_jobs SET expires_at = $2 WHERE id = $1", [id, later(-1)]),
    );
    const after = await t.exec(job, SQL.exportPage, [id, a.ws, "posts", null, 10], "worker");
    expect(after.error?.code).toBe("42501");
  });
});

describe("an export claim is fenced by its generation", () => {
  const job = jobAs("workspace_export");
  const claim = async (id: string, now = NOW()) =>
    (await t.exec(job, SQL.claimExport, [id, a.ws, now, 600], "worker")).rows[0]?.generation as number;
  const state = async (id: string) =>
    (await t.rows("SELECT state, lease_expires_at FROM app.data_export_jobs WHERE id = $1", [id]))[0] as {
      state: string;
      lease_expires_at: Date;
    };
  const asked = async () => (await request(a, a.owner)).rows[0]?.id as string;

  it("a job that lost its claim can neither end the export nor extend its lease", async () => {
    const id = await asked();
    const first = await claim(id);
    await t.admin((client) =>
      client.query(
        "UPDATE app.data_export_jobs SET lease_expires_at = now() - interval '1 minute' WHERE id = $1",
        [id],
      ),
    );
    const second = await claim(id);
    expect(second).toBeGreaterThan(first);
    const staleEnd = await t.exec(job, SQL.endExport, [id, first, true, null, 5, "k/", NOW()], "worker");
    const staleExtend = await t.exec(job, SQL.extendExport, [id, first, NOW(), 600], "worker");
    expect([staleEnd.rows[0]?.held, staleExtend.rows[0]?.held]).toEqual([false, false]);
    expect((await state(id))?.state).toBe("generating");
    const end = await t.exec(job, SQL.endExport, [id, second, true, null, 5, "k/", NOW()], "worker");
    expect(end.rows[0]?.held).toBe(true);
    expect((await state(id))?.state).toBe("ready");
  });

  it("the holder extends its lease", async () => {
    const id = await asked();
    const generation = await claim(id, later(-1));
    const leaseOf = async () => (await state(id)).lease_expires_at.getTime();
    const before = await leaseOf();
    const extended = await t.exec(job, SQL.extendExport, [id, generation, NOW(), 600], "worker");
    expect(extended.rows[0]?.held).toBe(true);
    expect(await leaseOf()).toBeGreaterThan(before);
  });
});

describe("a user's own export is private to that user", () => {
  it("holds profile, memberships and own audit actions, no workspace content and no session token", async () => {
    const asked = await t.exec(seatIn(a, a.owner), SQL.requestUserExport, [NOW(), requestId(), IP]);
    expect(asked.error).toBeUndefined();
    const read = await t.exec(seatIn(a, a.owner), SQL.readUserExport, [asked.rows[0]?.id]);
    expect(read.error).toBeUndefined();
    const text = JSON.stringify(read.rows[0]?.data);
    expect(text).toContain("ws-owner");
    expect(text).not.toContain(a.name);
    expect(text).not.toContain(a.canary);
  });

  it("another user reads neither the row nor the data, even a member of the same workspace", async () => {
    const asked = await t.exec(seatIn(a, a.owner), SQL.requestUserExport, [NOW(), requestId(), IP]);
    const id = asked.rows[0]?.id;
    for (const other of [a.member, a.editor, b.owner]) {
      const row = await t.exec(seatIn(a, other), "SELECT id FROM app.data_export_jobs WHERE id = $1", [id]);
      expect([row.error, row.rows]).toEqual([undefined, []]);
      const data = await t.exec(seatIn(a, other), SQL.readUserExport, [id]);
      expect(data.error?.code).toBe("42501");
    }
  });
});
