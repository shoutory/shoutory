import { cloneTemplate, readTestEnv, type TestDatabase, withAdminClient } from "@shoutory/db/testing";
import { afterAll, beforeAll, describe, expect, inject, it } from "vitest";
import { TEMPLATES } from "../../src/mail/templates.js";

// A member can switch the mail of any group on, so every kind of notification has a mail template, and each renders
// in both languages from what the definers put in the mail row: a level and, where there is one, a name.
const env = readTestEnv();
let db: TestDatabase;
let kinds: string[] = [];
beforeAll(async () => {
  db = await cloneTemplate(env, inject("shoutoryTemplate"));
  // The table has no policy for a runtime role, so it is read as the administrator.
  kinds = await withAdminClient(env, db.name, async (client) =>
    (
      await client.query<{ kind: string }>("SELECT kind FROM app.notification_kind_groups ORDER BY kind")
    ).rows.map((row) => row.kind),
  );
});
afterAll(() => db.drop());

describe("the mail of every kind of notification", () => {
  it("is a registered template", () => {
    expect(kinds.length).toBeGreaterThan(20);
    expect(kinds.filter((kind) => !Object.hasOwn(TEMPLATES, kind))).toEqual([]);
  });

  it("has no sealed link, since a notice names the screen it points to in words", () => {
    expect(kinds.filter((kind) => TEMPLATES[kind as keyof typeof TEMPLATES].sealedLink)).toEqual([]);
  });
});
