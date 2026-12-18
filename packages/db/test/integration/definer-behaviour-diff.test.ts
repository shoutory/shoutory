import type { Client } from "pg";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, inject, it } from "vitest";
// @ts-expect-error the script is plain JavaScript with no declaration file
import { diffSnapshots } from "../../../../scripts/catalog-diff.mjs";
// @ts-expect-error the script is plain JavaScript with no declaration file
import { behaviourLines, seedProbeRows } from "../../../../scripts/definer-behaviour-diff.mjs";
import {
  cloneTemplate,
  readTestEnv,
  type TestDatabase,
  withAdminClient,
  withDatabase,
} from "../../src/testing/template.js";

const env = readTestEnv();
const TABLES = ["roles", "organizations", "media_assets"];
const PURPOSES = ["planted_a", "planted_b"];
let left: TestDatabase;
let right: TestDatabase;
let leftBehaviour: { behaviour: string[] };

const url = (db: TestDatabase) => withDatabase(env.adminUrl, db.name);
const onRight = <T>(run: (client: Client) => Promise<T>) => withAdminClient(env, right.name, run);

async function behaviour(db: TestDatabase): Promise<{ behaviour: string[] }> {
  await seedProbeRows(url(db), TABLES);
  return { behaviour: await behaviourLines(url(db), PURPOSES, TABLES) };
}

beforeAll(async () => {
  left = await cloneTemplate(env, inject("shoutoryTemplate"));
  leftBehaviour = await behaviour(left);
});

beforeEach(async () => {
  right = await cloneTemplate(env, inject("shoutoryTemplate"));
});

afterEach(async () => {
  await right?.drop();
});

afterAll(async () => {
  await left?.drop();
});

// Each row changes what the definer role may do under one purpose and must show as a differing probe.
const PLANTS: [string, string, string][] = [
  [
    "a purpose that gains a read",
    "app.roles",
    `CREATE POLICY planted_read ON app.roles FOR SELECT TO shoutory_definer
     USING ((SELECT app.job_purpose()) = ANY ('{planted_a}'::text[]))`,
  ],
  [
    "a purpose that gains a delete",
    "app.roles",
    `CREATE POLICY planted_delete ON app.roles FOR DELETE TO shoutory_definer
     USING ((SELECT app.job_purpose()) = ANY ('{planted_b}'::text[]))`,
  ],
];

describe("the definer behaviour probes", () => {
  it("are equal for two databases built from one template", async () => {
    expect(diffSnapshots(leftBehaviour, await behaviour(right))).toEqual({});
  });

  it("answer for every purpose, including the unset and the empty one", async () => {
    const lines = leftBehaviour.behaviour;
    expect(lines.some((line) => line.startsWith("(none) | "))).toBe(true);
    expect(lines.some((line) => line.startsWith("(empty) | "))).toBe(true);
    expect(lines.some((line) => line.startsWith("planted_a | "))).toBe(true);
  });

  it.each(PLANTS)("show %s", async (_title, _table, plant) => {
    await onRight((client) => client.query(plant));
    const found = diffSnapshots(leftBehaviour, await behaviour(right));
    expect(Object.keys(found)).toContain("behaviour");
  });
});
