import { strict as assert } from "node:assert";
import { createRequire } from "node:module";
import { test } from "node:test";
import { seedOne } from "../all-clients-seed.mjs";
import { checkSignIn, loadPeople, passwordHash, seedMedia, signInBucketSize, signInSeed } from "./seed.mjs";

// The phases read the people through `world.people()`, so the cache behind it must not sit under the same name.
test("the people of the load are seeded once, as members of the load's workspaces", async (t) => {
  t.mock.method(globalThis, "fetch", async () => new Response("", { headers: { "set-cookie": "s=1" } }));
  const asked = [];
  const world = {
    targets: [{ workspace: "w" }],
    neighbourTargets: [{ workspace: "w" }, { workspace: "n" }],
    client: { query: async (query) => asked.push(query) },
  };
  world.people = () => loadPeople(world, { url: "http://app.test", origin: "http://app.test" });
  const people = await world.people();
  assert.equal(people.length, 200);
  assert.equal(people[0].cookie, "s=1");
  assert.equal(await world.people(), people);
  assert.equal(asked.length, 2);
  assert.deepEqual(asked[1].values[1], ["w", "n"]);
});

// The library that checks the password at sign-in, found the way the app finds it.
const { verifyPassword } = createRequire(
  createRequire(new URL("../../apps/api/package.json", import.meta.url)).resolve("better-auth"),
)("@better-auth/utils/password");

test("the shared password hash is one the library's own check accepts, and only for that password", async () => {
  const hash = await passwordHash("load-password-1");
  assert.equal(await verifyPassword(hash, "load-password-1"), true);
  assert.equal(await verifyPassword(hash, "load-password-2"), false);
});

test("the sign-in users go in as one statement: verified, lowercase and each with a credential account", () => {
  const emails = ["load-signin-1@e2e.test", "load-signin-2@e2e.test"];
  const { text, values } = signInSeed(emails, "salt:key");
  assert.equal(text.split(";").filter((part) => part.trim() !== "").length, 1);
  assert.deepEqual(values, [emails, "salt:key"]);
  assert.match(text, /email_verified/);
  assert.match(text, /'credential'/);
  assert.ok(values[0].every((email) => email === email.toLowerCase()));
});

const USERS = { emails: ["load-signin-1@e2e.test", "load-signin-2@e2e.test"], password: "load-password-1" };

const BUCKET = 5;

const CHECKS = [
  {
    why: "a seeded user and distinct forwarded addresses that all answer 200 pass",
    status: () => 200,
    want: null,
  },
  {
    why: "a seeded user the app rejects names the hash, the verified flag and the password",
    status: () => 401,
    want: /seeded user.*401.*hash.*verified/s,
  },
  {
    why: "a user that signs in but not from a forwarded address names the forwarded address",
    status: ({ forwardedFor }) => (forwardedFor ? 429 : 200),
    want: /forwarded address.*429/s,
  },
  {
    why: "an app that ignores the forwarded address runs out of its one bucket for the peer and fails",
    status: (_one, count) => (count > BUCKET ? 429 : 200),
    want: /forwarded address.*429/s,
  },
];

for (const row of CHECKS) {
  test(`before the load: ${row.why}`, async () => {
    const sent = [];
    const post = async (one) => {
      sent.push(one);
      return row.status(one, sent.length);
    };
    const run = () => checkSignIn(post, USERS, BUCKET);
    if (row.want === null) await run();
    else await assert.rejects(run, row.want);
    assert.equal(sent[0].forwardedFor, null, "the first sign-in is a real one, with no forwarded address");
    if (row.want === null) {
      assert.equal(sent.length, 1 + BUCKET + 1, "one more forwarded sign-in than the bucket holds");
      assert.equal(new Set(sent.slice(1).map((one) => one.forwardedFor)).size, sent.length - 1);
    }
  });
}

test("the per-address sign-in bucket size is read from the database's limit, and a missing limit is an error", async () => {
  const asking = (rows) => ({
    query: async (sql) => (sql.includes("bucket_limits('login_ip')") ? { rows } : { rows: [] }),
  });
  assert.equal(await signInBucketSize(asking([{ capacity: 60 }])), 60);
  await assert.rejects(signInBucketSize(asking([])), /per-address sign-in limit/);
});

// An active approval policy covers every post of its workspace, so moving one asks for a confirmation: the workspaces whose
// posts are moved are seeded with channels only.
test("a post seed plants an approval policy unless it is asked for none, which a workspace whose posts are moved asks for", () => {
  assert.match(seedOne("ws-1", 3), /INSERT INTO app\.approval_policies/);
  const channelsOnly = seedOne("ws-1", 0, { policy: false });
  assert.doesNotMatch(channelsOnly, /approval_policies/);
  assert.match(channelsOnly, /INSERT INTO app\.channels/);
  assert.ok(channelsOnly.trimEnd().endsWith(";"));
});

// A list reads a post's present version, so a post planted without one makes it answer 500.
test("a post seed gives each post the version it plants for it", () => {
  const [, columns, values] = seedOne("ws-1", 3).match(
    /INSERT INTO app\.posts \(([^)]*)\)\s+SELECT ([\s\S]*?) FROM made/,
  );
  const at = columns.split(",").findIndex((column) => column.trim() === "current_version_id");
  assert.equal(values.split(",")[at]?.trim(), "version_id", columns);
});

// The seeds of several workspaces are joined by newlines and sent as one query, so each must end its own statement.
test("a media seed and a post seed each end with a semicolon, so joined seeds are separate statements", () => {
  for (const sql of [seedMedia("ws-1", 3, "author-1"), seedOne("ws-1", 3)]) {
    assert.ok(sql.trimEnd().endsWith(";"), sql.trimEnd().slice(-40));
  }
});
