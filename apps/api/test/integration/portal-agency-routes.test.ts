import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { leaks } from "../support/canary.js";
import { outboxFor } from "../support/portal.js";
import {
  addWorkspaceMember,
  seedOrganization,
  seedWorkspace,
  signedUser,
  unique,
} from "../support/tenancy.js";
import { type Fixture, startFixture, tokenOf } from "./auth/harness.js";

type User = { id: string; cookie: string };
let fx: Fixture;
let ws: string;
const users: Record<string, User> = {};
const ROLES = ["owner", "admin", "editor", "approver", "viewer"] as const;

beforeAll(async () => {
  fx = await startFixture();
  ws = await seedWorkspace(fx, await seedOrganization(fx, (await signedUser(fx, "agency-org")).id));
  for (const role of ROLES) {
    users[role] = await signedUser(fx, `agency-${role}`);
    await addWorkspaceMember(fx, ws, users[role].id, role);
  }
});
afterAll(() => fx.close());

const base = `/api/v1/workspaces`;
const call = (who: string, method: string, path: string, body?: Record<string, unknown>) =>
  fx.request(`${base}/${ws}/portal${path}`, {
    method,
    headers: {
      cookie: users[who]?.cookie ?? "",
      ...(method === "POST" ? { "idempotency-key": unique("grant-key") } : {}),
    },
    ...(body ? { body } : {}),
  });
const addContact = async (who = "admin", email = `${unique("client")}@example.test`) => {
  const answer = await call(who, "POST", "/contacts", { email, display_name: "A Client", locale: "en" });
  const body = (await answer.clone().json()) as { data?: { id: string } };
  return { answer, email, id: body.data?.id ?? "" };
};
const issue = async (contact: string, who = "admin") => {
  const answer = await call(who, "POST", "/grants", { contact_id: contact, scope: "workspace_review_scope" });
  const body = (await answer.clone().json()) as { data?: { id: string } };
  return { answer, id: body.data?.id ?? "" };
};
const grantsOf = (contact: string) =>
  fx.admin(
    async (client) =>
      (
        await client.query(
          "SELECT id, revoked_at FROM app.portal_grants WHERE portal_contact_id = $1 ORDER BY id",
          [contact],
        )
      ).rows as { id: string; revoked_at: Date | null }[],
  );

describe("the agency routes", { timeout: 30_000 }, () => {
  it("add, issue, resend and revoke; no answer carries a token or a link", async () => {
    const { answer: added, email, id: contact } = await addContact();
    expect(added.status).toBe(201);
    const { answer: issued, id: first } = await issue(contact);
    expect(issued.status).toBe(201);
    const [firstMail] = await fx.mails(email);
    expect(firstMail?.template).toBe("portal_review");
    expect(firstMail?.recipient).toBe(email);
    const resent = await call("admin", "POST", `/grants/${first}/resend`);
    expect(resent.status).toBe(200);
    const mails = await fx.mails(email);
    expect(mails).toHaveLength(2);
    const tokens = mails.map((mail) => tokenOf(mail));
    expect(new Set(tokens).size).toBe(2);
    const live = (await grantsOf(contact)).filter((row) => row.revoked_at === null);
    expect(live).toHaveLength(1);
    const revoked = await call("admin", "POST", `/grants/${live[0]?.id}/revoke`);
    expect(revoked.status).toBe(200);
    expect((await grantsOf(contact)).filter((row) => row.revoked_at === null)).toEqual([]);
    const texts = [added, issued, resent, revoked, await call("admin", "GET", "/grants")].map((r) => r);
    for (const response of texts) {
      const text = await response.clone().text();
      expect(leaks(text, tokens), "a token in an answer").toEqual([]);
      expect(text).not.toContain("review#");
      expect(text).not.toContain("token_hash");
    }
  });

  it("lists are cursor paged, and a duplicate address answers a defined conflict", async () => {
    const emails = [1, 2, 3].map(() => `${unique("paged")}@example.test`);
    for (const email of emails) await addContact("admin", email);
    const first = (await (await call("admin", "GET", "/contacts?limit=2")).json()) as {
      data: { email: string }[];
      meta: { next_cursor: string | null };
    };
    expect(first.data).toHaveLength(2);
    expect(first.meta.next_cursor).not.toBeNull();
    const second = (await (
      await call("admin", "GET", `/contacts?limit=2&cursor=${first.meta.next_cursor}`)
    ).json()) as {
      data: { email: string }[];
    };
    expect(second.data.length).toBeGreaterThan(0);
    const again = await addContact("admin", emails[0]?.toUpperCase());
    expect(again.answer.status).toBe(409);
  });
});

describe("turning a contact off and on", { timeout: 30_000 }, () => {
  it("is for portal.manage alone, and a link asked for a contact who is off says why", async () => {
    const { id: contact } = await addContact();
    await issue(contact);
    expect((await call("editor", "POST", `/contacts/${contact}/disable`)).status).toBe(403);
    expect((await call("admin", "POST", `/contacts/${contact}/disable`)).status).toBe(200);
    expect((await grantsOf(contact)).every((grant) => grant.revoked_at !== null)).toBe(true);
    const { answer: refused } = await issue(contact);
    const { error } = (await refused.json()) as { error: { details?: { reason?: string } } };
    expect([refused.status, error.details?.reason]).toEqual([409, "contact_disabled"]);
    expect((await call("admin", "POST", `/contacts/${contact}/enable`)).status).toBe(200);
    expect((await issue(contact)).answer.status).toBe(201);
  });
});

// Each step: its number, how many approvals it needs and who may give them.
const planPolicy = (steps: readonly (readonly [number, number, readonly string[]])[]) =>
  fx.admin(async (client) => {
    const insert = "INSERT INTO app.approval_policies (workspace_id) VALUES ($1) RETURNING id";
    const policy = (await client.query(insert, [ws])).rows[0].id;
    for (const [step, needed, contacts] of steps) {
      const made = await client.query(
        `INSERT INTO app.approval_policy_steps (workspace_id, policy_id, step_no, kind, min_approvals)
         VALUES ($1, $2, $3, 'portal', $4) RETURNING id`,
        [ws, policy, step, needed],
      );
      await client.query(
        `INSERT INTO app.approval_step_portal_contacts (workspace_id, step_id, portal_contact_id)
         SELECT $1, $2, unnest($3::uuid[])`,
        [ws, made.rows[0].id, contacts],
      );
    }
  });

const neededIn = async (...contacts: string[]) => {
  const listed = (await (await call("admin", "GET", "/contacts?limit=100")).json()) as {
    data: { id: string; needed_in_steps: number[] }[];
  };
  return contacts.map((id) => listed.data.find((row) => row.id === id)?.needed_in_steps);
};

describe("the steps that would have too few people without a contact", { timeout: 30_000 }, () => {
  it("names none without an active policy, then each step the contact cannot be spared from", async () => {
    const [{ id: first }, { id: second }] = [await addContact(), await addContact()];
    expect(await neededIn(first, second)).toEqual([[], []]);
    await planPolicy([
      [1, 1, [first]],
      [2, 1, [first, second]],
      [3, 2, [first, second]],
    ]);
    expect(await neededIn(first, second)).toEqual([[1, 3], [3]]);
  });
});

describe("the key of a grant", { timeout: 30_000 }, () => {
  it("a grant issued twice under one key is one grant and one mail, and the repeat is a replay; a missing key is 400", async () => {
    const { id: contact } = await addContact();
    const send = (headers: Record<string, string>) =>
      fx.request(`${base}/${ws}/portal/grants`, {
        method: "POST",
        headers: { cookie: users.admin?.cookie ?? "", ...headers },
        body: { contact_id: contact, scope: "workspace_review_scope" },
      });
    const headers = { "idempotency-key": unique("grant-replay") };
    const first = await send(headers);
    const second = await send(headers);
    expect([first.status, second.status]).toEqual([201, 201]);
    expect(second.headers.get("idempotent-replayed")).toBe("true");
    expect(await second.json()).toEqual(await first.json());
    expect(await grantsOf(contact)).toHaveLength(1);
    const keyed = await fx.admin(async (client) =>
      JSON.stringify((await client.query("SELECT t::text AS row FROM app.idempotency_keys AS t")).rows),
    );
    expect(leaks(keyed, [(users.admin?.cookie ?? "").split("=").slice(1).join("=")])).toEqual([]);
    const missing = await send({});
    expect([missing.status, await grantsOf(contact).then((rows) => rows.length)]).toEqual([400, 1]);
  });
});

describe("the grant list", { timeout: 30_000 }, () => {
  it("is newest first, and a cursor continues with older grants only", async () => {
    const { id: contact } = await addContact("admin");
    const made: string[] = [];
    for (let i = 0; i < 3; i++) made.push((await issue(contact, "admin")).id);
    type Listed = { data: { id: string; scope: string }[]; meta: { next_cursor: string | null } };
    const first = (await (await call("admin", "GET", "/grants?limit=2")).json()) as Listed;
    expect(first.data.map((row) => row.id)).toEqual([made[2], made[1]]);
    const next = (await (
      await call("admin", "GET", `/grants?limit=2&cursor=${first.meta.next_cursor}`)
    ).json()) as Listed;
    expect(next.data[0]?.id).toBe(made[0]);
    expect(next.data.every((row) => row.id < (made[1] ?? ""))).toBe(true);
  });
});

describe("the agency routes need settings.manage", { timeout: 30_000 }, () => {
  const CALLS: [string, string, string, Record<string, unknown> | undefined][] = [
    ["list contacts", "GET", "/contacts", undefined],
    [
      "add a contact",
      "POST",
      "/contacts",
      { email: "refused@example.test", display_name: "No", locale: "en" },
    ],
    ["list grants", "GET", "/grants", undefined],
    [
      "issue a grant",
      "POST",
      "/grants",
      { contact_id: "019a0000-0000-7000-8000-000000000001", scope: "workspace_review_scope" },
    ],
    ["resend a grant", "POST", "/grants/019a0000-0000-7000-8000-000000000001/resend", undefined],
    ["revoke a grant", "POST", "/grants/019a0000-0000-7000-8000-000000000001/revoke", undefined],
  ];
  it.each(
    (["editor", "approver", "viewer"] as const).flatMap((role) => CALLS.map((c) => [role, ...c] as const)),
  )("%s may not %s: 403 and nothing changes", async (role, _what, method, path, body) => {
    const before = await fx.admin(async (c) =>
      Number((await c.query("SELECT count(*) FROM app.portal_contacts")).rows[0].count),
    );
    const answer = await call(role, method, path, body);
    expect(answer.status).toBe(403);
    const after = await fx.admin(async (c) =>
      Number((await c.query("SELECT count(*) FROM app.portal_contacts")).rows[0].count),
    );
    expect(after).toBe(before);
  });
});

describe("the agency mail", { timeout: 30_000 }, () => {
  it("portal_mail limits a user: the 21st send in an hour is refused with Retry-After", async () => {
    const { id: contact } = await addContact("owner");
    const { id: grant } = await issue(contact, "owner");
    const statuses: number[] = [];
    let last: Response | undefined;
    for (let i = 0; i < 21; i++) {
      last = await call(
        "owner",
        "POST",
        `/grants/${(await grantsOf(contact)).find((g) => g.revoked_at === null)?.id ?? grant}/resend`,
      );
      statuses.push(last.status);
    }
    expect(statuses.filter((status) => status === 200).length).toBeLessThanOrEqual(19);
    expect(statuses.at(-1)).toBe(429);
    expect(Number(last?.headers.get("retry-after"))).toBeGreaterThan(0);
  });

  it("adding contacts spends no portal_mail token: 21 adds then a send all pass", async () => {
    let last = 0;
    for (let i = 0; i < 21; i++) last = (await addContact("admin")).answer.status;
    expect(last).toBe(201);
    const { id: contact } = await addContact("admin");
    expect((await issue(contact, "admin")).answer.status).toBe(201);
  });

  it("a rollback sends no mail and keeps no grant", async () => {
    const { id: contact, email } = await addContact();
    await fx.admin((c) =>
      c.query(
        "ALTER FUNCTION app.email_outbox_enqueue(uuid, uuid, text, text, text, jsonb, bytea, bytea, bytea, bytea, bytea, bytea, text, integer, text, smallint, smallint) RENAME TO email_outbox_enqueue_off",
      ),
    );
    try {
      const answer = await issue(contact);
      expect(answer.answer.status).toBe(500);
    } finally {
      await fx.admin((c) =>
        c.query(
          "ALTER FUNCTION app.email_outbox_enqueue_off(uuid, uuid, text, text, text, jsonb, bytea, bytea, bytea, bytea, bytea, bytea, text, integer, text, smallint, smallint) RENAME TO email_outbox_enqueue",
        ),
      );
    }
    expect(await grantsOf(contact)).toEqual([]);
    expect(await outboxFor(fx, email)).toEqual([]);
  });
});
