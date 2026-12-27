import { strict as assert } from "node:assert";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { CLAIM_PICK, claimPlans, recordBurst, recordRefusals, recordWaiting } from "./records.mjs";

// A client that keeps every statement; `answers` picks rows by the first pattern that matches.
function client(answers = []) {
  const seen = [];
  return {
    seen,
    async query(text, values) {
      seen.push({ text, values });
      const hit = answers.find(([pattern]) => pattern.test(text));
      if (hit?.[1] instanceof Error) throw hit[1];
      return { rows: hit?.[1] ?? [] };
    },
  };
}
const texts = (one) => one.seen.map((query) => query.text);
const reads = (one) => texts(one).filter((text) => /^SELECT \* FROM \(/.test(text));

const runOf = () => {
  const written = {};
  return { written, write: (name, value) => Object.assign(written, { [name]: value }) };
};

test("case 11 keeps each post's times, every send and the small workspaces' wait, each read bounded", async () => {
  const run = runOf();
  const one = client();
  await recordBurst(run, { client: one }, { workspaces: ["w1", "w2"], quiet: ["w2"], began: new Date(5000) });
  assert.deepEqual(Object.keys(run.written["case-11-times.json"]), ["posts", "attempts", "quiet"]);
  assert.equal(reads(one).length, 3);
  assert.ok(reads(one).every((text) => text.endsWith("LIMIT 20000")));
  assert.ok(texts(one).includes("SET LOCAL statement_timeout = '60s'"));
});

test("a record that cannot be read says so and never fails its case", async () => {
  const run = runOf();
  const one = client([[/^SELECT \* FROM \(/, new Error("canceling statement due to statement timeout")]]);
  await recordBurst(run, { client: one }, { workspaces: ["w1"], quiet: [], began: new Date(0) });
  assert.match(run.written["case-11-times.json"].posts.notRead, /statement timeout/);
  assert.ok(texts(one).includes("ROLLBACK"));
});

test("case 17 keeps the waiting events by type and workspace, never their payload", async () => {
  const run = runOf();
  const one = client();
  await recordWaiting(run, { client: one }, "before removal 1");
  const [events] = reads(one);
  assert.match(events, /GROUP BY type, workspace_id/);
  assert.doesNotMatch(events, /payload/);
  assert.ok("before removal 1" in run.written["case-17-events.json"]);
});

// The real claim locks the events it picks; the record only plans the read, so the relay loses no row to it.
test("the plans of a claim lock nothing, run as the definer and are rolled back", async () => {
  const one = client([[/^EXPLAIN/, [{ "QUERY PLAN": "Index Scan using outbox_waiting_idx" }]]]);
  const plans = await claimPlans(one, "post.changed");
  assert.deepEqual(Object.keys(plans), ["with work", "without work"]);
  assert.deepEqual(plans["with work"], ["Index Scan using outbox_waiting_idx"]);
  const said = texts(one);
  assert.ok(said.includes("BEGIN READ ONLY"));
  assert.ok(said.includes("SET LOCAL ROLE shoutory_definer"));
  assert.ok(said.includes("ROLLBACK"));
  assert.ok(!said.includes("COMMIT"));
  assert.ok(said.every((text) => !/FOR UPDATE|UPDATE app\./.test(text)));
});

const APP_JIT = (query) => query.values?.[0] === "jit" && query.values[1] === "off";

test("the claim is planned under the app's session options, before the record's own time limit", async () => {
  const one = client();
  await claimPlans(one, "post.changed");
  const jit = one.seen.findIndex(APP_JIT);
  assert.ok(jit !== -1 && jit < texts(one).findIndex((text) => text.startsWith("EXPLAIN")));
  assert.ok(jit < texts(one).indexOf("SET LOCAL statement_timeout = '60s'"));
});

test("the planned read is the one the claim makes", () => {
  const squeezed = (text) => text.replace(/\s+/g, " ");
  const migration = squeezed(
    readFileSync(new URL("../../packages/db/migrations/0004_platform.sql", import.meta.url), "utf8"),
  );
  const claim = migration.slice(migration.indexOf("CREATE FUNCTION app.outbox_claim"));
  const picked = claim
    .slice(claim.indexOf("WITH RECURSIVE waiting"), claim.indexOf(", moved AS"))
    .replace(" FOR UPDATE OF o SKIP LOCKED", "");
  const planned = squeezed(CLAIM_PICK)
    .replace(" SELECT * FROM picked", "")
    .replaceAll("$1::text[]", "outbox_claim.only_types")
    .replaceAll("$2::text[]", "outbox_claim.skip_types")
    .replaceAll("LIMIT $3", "LIMIT outbox_claim.lim");
  assert.equal(planned.trim(), picked.trim());
});

test("case F2 keeps every send of the network and the post furthest past its limit with its history", async () => {
  const run = runOf();
  const one = client();
  const worst = { operation: "op-1", channel: "ch-1", due: 1, at: 9, refusedAt: 4 };
  await recordRefusals(run, { client: one }, { network: "discord", since: new Date(0), worst });
  const written = run.written["case-f2-sends.json"];
  assert.deepEqual(Object.keys(written), ["worst", "sends", "states"]);
  assert.deepEqual(written.worst, worst);
  const [sends, states] = reads(one);
  assert.match(sends, /c\.provider_id = \$1/);
  assert.match(sends, /finished_at/);
  assert.match(states, /public\.perf_writes/);
});
