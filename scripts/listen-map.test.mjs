import { strict as assert } from "node:assert";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { buildMap, toMermaid } from "./listen-map.mjs";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");

const SOURCES = {
  "apps/api/src/jobs/a.ts":
    'await boss.send("planted_queue", {});\nawait boss.schedule("planted_cron", "* * * * *", {});',
  "apps/api/src/jobs/b.ts":
    'await boss.work("planted_queue", opts, handler);\nawait boss.work("planted_cron", opts, handler);',
  "apps/api/src/realtime/l.ts": 'await client.query("LISTEN planted_channel");',
  "apps/api/src/realtime/n.ts": "await client.query(\"SELECT pg_notify('planted_channel', $1)\", [text]);",
};

// Every source is planted at run time, so the repository holds no fixture that the map could mistake for a real queue.
function withPlanted(run) {
  const dir = mkdtempSync(join(tmpdir(), "listen-map-"));
  try {
    for (const [name, text] of Object.entries(SOURCES)) {
      mkdirSync(dirname(join(dir, name)), { recursive: true });
      writeFileSync(join(dir, name), text);
    }
    return run(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test("a planted send, schedule, work, LISTEN and pg_notify appear with the files that hold them", () => {
  withPlanted((dir) => {
    const map = buildMap(dir);
    const queue = map.queues.find((one) => one.name === "planted_queue");
    assert.deepEqual(queue.producers, ["apps/api/src/jobs/a.ts"]);
    assert.deepEqual(queue.consumers, ["apps/api/src/jobs/b.ts"]);
    const cron = map.queues.find((one) => one.name === "planted_cron");
    assert.deepEqual(cron.producers, ["apps/api/src/jobs/a.ts"]);
    const channel = map.channels.find((one) => one.name === "planted_channel");
    assert.deepEqual(channel.listeners, ["apps/api/src/realtime/l.ts"]);
    assert.deepEqual(channel.notifiers, ["apps/api/src/realtime/n.ts"]);
  });
});

test("a queue with a producer file and a consumer file is one producer-to-consumer edge", () => {
  withPlanted((dir) => {
    const edges = buildMap(dir).edges.filter((edge) => edge.via === "planted_queue");
    assert.deepEqual(edges, [
      { from: "apps/api/src/jobs/a.ts", to: "apps/api/src/jobs/b.ts", via: "planted_queue" },
    ]);
  });
});

test("the map and its Mermaid text are identical across runs and name every planted queue and channel", () => {
  withPlanted((dir) => {
    const first = buildMap(dir);
    assert.equal(JSON.stringify(first), JSON.stringify(buildMap(dir)));
    assert.equal(toMermaid(first), toMermaid(buildMap(dir)));
    for (const name of ["planted_queue", "planted_cron", "planted_channel"]) {
      assert.match(toMermaid(first), new RegExp(name));
    }
  });
});

test("the map of this repository covers every queue of the job registry and the realtime channel", () => {
  const registry = readFileSync(join(root, "apps/api/src/jobs/registry.ts"), "utf8");
  const block = registry.slice(registry.indexOf("export const JOB_QUEUES"), registry.indexOf("} as const;"));
  const declared = [...block.matchAll(/^ {2}([a-z_]+): \{/gm)].map((hit) => hit[1]);
  assert.ok(declared.length >= 15, "the registry read gave too few queues");
  const map = buildMap(root);
  const mapped = new Set(map.queues.map((one) => one.name));
  assert.deepEqual(
    declared.filter((name) => !mapped.has(name)),
    [],
  );
  assert.ok(map.channels.some((one) => one.name === "shoutory_events"));
});
