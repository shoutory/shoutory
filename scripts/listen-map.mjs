#!/usr/bin/env node
// A static map of who wakes whom: pg-boss queues (send, schedule, work), LISTEN channels and pg_notify calls, and the
// producer-to-consumer edges between the files that hold them. It reads the source only, so the measurement run pairs
// it with a LISTEN check against the live database.
//
//   node scripts/listen-map.mjs [--mermaid]
import { globSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const SOURCES = ["{apps,packages}/*/src/**/*.ts", "packages/db/migrations/*.sql"];
const REGISTRY = "apps/api/src/jobs/registry.ts";
const isTest = (file) => /\.test\.tsx?$/.test(file) || /[\\/]test[\\/]/.test(file);

const QUEUE_CALLS = [
  ["send", "producers", /\.(?:send|sendAfter|schedule)\(\s*(["'])([A-Za-z0-9_:.-]+)\1/g],
  ["work", "consumers", /\.work\(\s*(["'])([A-Za-z0-9_:.-]+)\1/g],
];
const DYNAMIC_CALL = /\.(send|sendAfter|schedule|work)\(\s*(?!["'])[A-Za-z_`]/g;
const LISTEN = /\bLISTEN\s+(?:\$\{(\w+)\}|([a-z_][a-z0-9_]*))/g;
const NOTIFY = /pg_notify\(\s*'([a-z_][a-z0-9_]*)'/g;

const sorted = (set) => [...set].sort();
const entry = (table, name, fields) => {
  if (!table.has(name)) table.set(name, Object.fromEntries(fields.map((field) => [field, new Set()])));
  return table.get(name);
};

function constantsOf(text) {
  return new Map(
    [...text.matchAll(/\bconst\s+(\w+)\s*=\s*["']([a-z_][a-z0-9_]*)["']/g)].map((hit) => [hit[1], hit[2]]),
  );
}

function registryQueues(root) {
  let text;
  try {
    text = readFileSync(resolve(root, REGISTRY), "utf8");
  } catch (error) {
    if (error.code === "ENOENT") return [];
    throw error;
  }
  const start = text.indexOf("export const JOB_QUEUES");
  const block = text.slice(start, text.indexOf("} as const;", start));
  return [...block.matchAll(/^ {2}([a-z_]+): \{/gm)].map((hit) => hit[1]);
}

function scanFile(file, text, found) {
  for (const [, side, pattern] of QUEUE_CALLS)
    for (const hit of text.matchAll(pattern))
      entry(found.queues, hit[2], ["producers", "consumers"])[side].add(file);
  for (const hit of text.matchAll(DYNAMIC_CALL)) found.dynamic.add(`${file} ${hit[1]}`);
  const constants = constantsOf(text);
  for (const hit of text.matchAll(LISTEN)) {
    const name = hit[1] === undefined ? hit[2] : constants.get(hit[1]);
    if (name) entry(found.channels, name, ["listeners", "notifiers"]).listeners.add(file);
  }
  for (const hit of text.matchAll(NOTIFY))
    entry(found.channels, hit[1], ["listeners", "notifiers"]).notifiers.add(file);
}

/** The map of the sources under `root`; every list is sorted, so two runs over the same sources are identical. */
export function buildMap(root) {
  const found = { queues: new Map(), channels: new Map(), dynamic: new Set() };
  const files = SOURCES.flatMap((pattern) => globSync(pattern, { cwd: root }))
    .map((file) => file.replaceAll("\\", "/"))
    .filter((file) => !isTest(file))
    .sort();
  for (const file of files) scanFile(file, readFileSync(resolve(root, file), "utf8"), found);
  for (const name of registryQueues(root)) entry(found.queues, name, ["producers", "consumers"]);
  const queues = [...found.queues]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([name, one]) => ({
      name,
      producers: sorted(one.producers),
      consumers: sorted(one.consumers),
    }));
  const channels = [...found.channels]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([name, one]) => ({
      name,
      listeners: sorted(one.listeners),
      notifiers: sorted(one.notifiers),
    }));
  const edges = [
    ...queues.flatMap((one) =>
      one.producers.flatMap((from) => one.consumers.map((to) => ({ from, to, via: one.name }))),
    ),
    ...channels.flatMap((one) =>
      one.notifiers.flatMap((from) => one.listeners.map((to) => ({ from, to, via: one.name }))),
    ),
  ];
  return { queues, channels, edges, dynamic: sorted(found.dynamic) };
}

/** The same map as Mermaid text: one node per file, one labelled arrow per producer-to-consumer edge. */
export function toMermaid(map) {
  const files = [...new Set(map.edges.flatMap((edge) => [edge.from, edge.to]))].sort();
  const id = (file) => `n${files.indexOf(file)}`;
  const open = map.queues.filter((one) => one.producers.length === 0 || one.consumers.length === 0);
  return [
    "flowchart LR",
    ...files.map((file) => `  ${id(file)}["${file}"]`),
    ...map.edges.map((edge) => `  ${id(edge.from)} -->|${edge.via}| ${id(edge.to)}`),
    ...open.map((one) => `  %% ${one.name}: a queue with no literal producer or consumer file`),
  ].join("\n");
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
  const map = buildMap(root);
  process.stdout.write(
    process.argv.includes("--mermaid") ? `${toMermaid(map)}\n` : `${JSON.stringify(map, null, 2)}\n`,
  );
}
