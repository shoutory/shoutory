import { oauthProvider } from "@better-auth/oauth-provider";
import { APP_SCOPES } from "@shoutory/core/authz/scopes";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ISSUER, type OAuthWorld, raw, startOAuthWorld } from "../../support/oauth-world.js";

let w: OAuthWorld;
beforeAll(async () => {
  w = await startOAuthWorld();
}, 90_000);
afterAll(() => w.fx.close());

// A run of capitals (`requirePKCE`) is one word.
const snake = (name: string): string =>
  name.replace(/([a-z0-9])([A-Z]+)/g, (_, before: string, caps: string) => `${before}_${caps.toLowerCase()}`);
// `oauthClientAssertion` only serves private_key_jwt clients, which this build does not accept.
const SKIPPED = new Set(["oauthClientAssertion"]);

type Field = { fieldName?: string };
type Model = { modelName?: string; fields: Record<string, Field> };
const pluginSchema = (): Record<string, Model> =>
  (
    oauthProvider({ loginPage: "/sign-in", consentPage: "/oauth/consent" }) as unknown as {
      schema: Record<string, Model>;
    }
  ).schema;

const missingFrom = (found: { table_name: string; column_name: string }[]): string[] =>
  Object.entries(pluginSchema())
    .filter(([key]) => !SKIPPED.has(key))
    .flatMap(([key, model]) => {
      const table = snake(model.modelName ?? key);
      const have = new Set(found.filter((r) => r.table_name === table).map((r) => r.column_name));
      const wanted = Object.entries(model.fields).map(([name, f]) => snake(f.fieldName ?? name));
      return [
        ...(have.size === 0 ? [`${table} (table)`] : []),
        ...wanted.filter((column) => !have.has(column)).map((column) => `${table}.${column}`),
      ];
    });

describe("the plugin tables of the authentication schema", () => {
  it("SQL columns match the plugin schema", async () => {
    const found = await w.fx.admin(
      async (a) =>
        (
          await a.query(
            "SELECT table_name, column_name FROM information_schema.columns WHERE table_schema = 'auth'",
          )
        ).rows as { table_name: string; column_name: string }[],
    );
    expect(missingFrom(found)).toEqual([]);
  });

  it("the scope list matches APP_SCOPES plus offline_access", async () => {
    const answer = await raw(w, "/.well-known/oauth-authorization-server/api/auth");
    expect(answer.status).toBe(200);
    const metadata = (await answer.json()) as { issuer: string; scopes_supported: string[] };
    expect(metadata.issuer).toBe(ISSUER);
    expect([...metadata.scopes_supported].sort()).toEqual([...APP_SCOPES, "offline_access"].sort());
  });
});
