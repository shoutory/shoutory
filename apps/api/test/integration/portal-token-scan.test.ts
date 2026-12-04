import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { leaks } from "../support/canary.js";
import { PAGE, plantPortal, postNewLink, postOpen } from "../support/portal.js";
import { seedOrganization, signedUser } from "../support/tenancy.js";
import { type Fixture, startFixture } from "./auth/harness.js";

let fx: Fixture;
let org: string;
let owner: string;
beforeAll(async () => {
  fx = await startFixture();
  const founder = await signedUser(fx, "portal-scan");
  owner = founder.id;
  org = await seedOrganization(fx, founder.id);
});
afterAll(() => fx.close());

// The planted token is a canary: it is in no logger secret list, so only the code's own care keeps it out.
const FORMS = (token: string) => [token, Buffer.from(token, "base64url").toString("hex")];

describe("a portal token in the logs", () => {
  it("a planted portal token through the real portal routes is absent from logs and answers in the raw, percent-encoded, hex, base64 and JSON-escaped forms", async () => {
    const world = await plantPortal(fx, org, owner, { state: "expired" });
    const secrets = FORMS(world.token);
    const answers: string[] = [];
    const page = await fx.request(`${PAGE}?token=${encodeURIComponent(world.token)}`);
    answers.push(await page.text());
    await fx.request(PAGE);
    await fx.admin((c) =>
      c.query(
        "ALTER FUNCTION app.portal_open(bytea, bytea, bytea, text, bytea, boolean) RENAME TO portal_open_off",
      ),
    );
    try {
      const failed = await postOpen(fx, world.token);
      expect(failed.response.status).toBe(500);
      answers.push(await failed.response.text());
    } finally {
      await fx.admin((c) =>
        c.query(
          "ALTER FUNCTION app.portal_open_off(bytea, bytea, bytea, text, bytea, boolean) RENAME TO portal_open",
        ),
      );
    }
    const link = await postNewLink(fx, world.token);
    answers.push(JSON.stringify(link.body));
    const open = await postOpen(fx, world.token);
    answers.push(JSON.stringify(open.body));
    expect(fx.logged.length).toBeGreaterThan(0);
    expect(leaks(fx.logged.join("\n"), secrets)).toEqual([]);
    expect(leaks(answers.join("\n"), secrets)).toEqual([]);
  });
});

describe("the stored rows", () => {
  it("outbox, grant and rate_buckets rows hold no usable portal token", async () => {
    const world = await plantPortal(fx, org, owner, { state: "consumed" });
    const second = await plantPortal(fx, org, owner, { state: "expired" });
    await postOpen(fx, world.token);
    await postNewLink(fx, second.token);
    const [mail] = await fx.mails(second.email);
    const mailed = new URL(mail?.link ?? "http://none.invalid").hash.replace(/^#token=/, "");
    expect(mailed).not.toBe("");
    const dump = await fx.admin(async (client) => {
      const tables = ["app.email_outbox", "app.portal_grants", "app.rate_buckets", "app.audit_logs"];
      const parts: string[] = [];
      for (const table of tables) {
        parts.push(
          (
            await client.query(
              `SELECT coalesce(string_agg(to_jsonb(t)::text, E'\\n'), '') AS dump FROM ${table} t`,
            )
          ).rows[0].dump,
        );
      }
      return parts.join("\n");
    });
    expect(leaks(dump, [...FORMS(world.token), ...FORMS(second.token), ...FORMS(mailed)])).toEqual([]);
    const stored = await fx.admin(
      async (c) =>
        (
          await c.query(
            "SELECT count(*)::int AS n FROM app.portal_grants WHERE octet_length(token_hash) <> 32",
          )
        ).rows[0].n,
    );
    expect(stored).toBe(0);
  });
});
