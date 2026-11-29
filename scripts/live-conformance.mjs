// Build first (`pnpm build`), then run from the repository root. `docs/providers/live-conformance.md` lists the arguments.
//
//   node scripts/live-conformance.mjs <provider> --mode simulator --out <recording file>
//   node scripts/live-conformance.mjs <provider> --mode live --credentials <file> --state <file> --phase 1 --written-yes <text>
//   node scripts/live-conformance.mjs <provider> --mode live --credentials <file> --state <file> --phase 2 --written-yes <text> --out <recording file>
//
// A live run reads nothing from the environment: every mode, file and yes is an argument.
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, relative, resolve } from "node:path";
import { createInterface } from "node:readline/promises";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

const root = new URL("../", import.meta.url);
const rootPath = fileURLToPath(root);
const load = (path) => import(new URL(path, root).href);
const { planRun } = await load("packages/provider-sdk/dist/conformance/plan.js");
const { fetchFor, runScenarios, simulatorExchanges, verifyBeforeWrite } = await load(
  "packages/provider-sdk/dist/conformance/run.js",
);
const { createPlaceholderMap } = await load(
  "packages/provider-sdk/dist/conformance/recorded/placeholders.js",
);
const { recordingText } = await load("packages/provider-sdk/dist/conformance/recorded/record.js");
const { createOperatorPolicy } = await load("packages/provider-sdk/dist/egress/policy.js");
const { builtInManifests } = await load("packages/provider-registry/dist/index.js");

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    mode: { type: "string" },
    credentials: { type: "string" },
    state: { type: "string" },
    phase: { type: "string" },
    out: { type: "string" },
    visibility: { type: "string" },
    "written-yes": { type: "string" },
    "public-yes": { type: "string" },
  },
});

const fail = (message) => {
  console.error(message);
  process.exit(1);
};

const providerId = positionals[0];
if (!builtInManifests.some((manifest) => manifest.id === providerId)) fail(`unknown provider: ${providerId}`);
if (values.mode !== "live" && values.mode !== "simulator") fail("--mode must be live or simulator");
if (values.visibility !== undefined && values.visibility !== "private" && values.visibility !== "public")
  fail("--visibility must be private or public");

// A credential file and a state file hold secrets and ids: neither may sit inside the repository.
function outside(path, name) {
  if (path === undefined) fail(`${name} is required`);
  const absolute = resolve(path);
  const inside = relative(rootPath, absolute);
  if (!inside.startsWith("..") && !isAbsolute(inside)) fail(`${name} must be outside the repository`);
  return absolute;
}

const providerModule = await load(`packages/providers/${providerId}/dist/conformance.js`);
const conformance = providerModule[`${providerId}Conformance`];
const plan = (() => {
  try {
    return planRun({
      facts: conformance.facts,
      mode: values.mode,
      writtenYes: values["written-yes"],
      publicYes: values["public-yes"],
      visibility: values.visibility,
    });
  } catch (error) {
    return fail(error instanceof Error ? error.message : String(error));
  }
})();

console.log(`provider ${providerId}, ${values.mode}, ${plan.visibility}`);
console.log(`steps: ${plan.steps.map((step) => step.action).join(", ")}`);
for (const line of plan.verifies) console.log(`verifies: ${line}`);
for (const line of plan.takesAsGiven) console.log(`takes as given: ${line}`);

function writeRecording(origin, exchanges, map) {
  if (values.out === undefined) fail("--out is required to write a recording");
  const text = recordingText(origin, exchanges, map);
  mkdirSync(dirname(resolve(values.out)), { recursive: true });
  writeFileSync(resolve(values.out), `${text}\n`);
  console.log(`wrote ${values.out}`);
}

if (values.mode === "simulator") {
  const { onto } = await load("packages/testkit/dist/simulator/rewrite.js");
  writeRecording("simulator", await simulatorExchanges(conformance, onto), createPlaceholderMap());
  process.exit(0);
}

const credentialsPath = outside(values.credentials, "--credentials");
const statePath = outside(values.state, "--state");
const phase = values.phase === "2" ? 2 : values.phase === "1" ? 1 : fail("--phase must be 1 or 2");
const credentials = JSON.parse(readFileSync(credentialsPath, "utf8"));
const map = createPlaceholderMap();
for (const value of Object.values(credentials)) if (typeof value === "string") map.add(value);

const { account, badAccount } = conformance.liveAccounts(credentials);
const policy = {
  request: conformance.egress(credentials),
  operator: createOperatorPolicy({ allowCidrs: [] }),
};
const clock = { now: () => new Date(), elapse: () => undefined };
const terminal = createInterface({ input: process.stdin, output: process.stdout });
let saved = { ids: [], exchanges: [] };
if (phase === 2) saved = JSON.parse(readFileSync(statePath, "utf8"));
const state = new Map(saved.ids);
let exchanges = saved.exchanges;
// The state file holds raw ids and answers and is as sensitive as the credential file; it stays outside the repository.
// It is written after every scenario, so a stop of any kind leaves the ids of the posts made so far.
const save = () => writeFileSync(statePath, JSON.stringify({ ids: [...state], exchanges }), { mode: 0o600 });
const stopWith = (message) => {
  save();
  if (state.size > 0)
    console.error(`posts that may still exist, delete them by hand: ${[...state.values()].join(", ")}`);
  fail(message);
};
const confirmSeen = async (what) => {
  const answer = await terminal.question(`Look at ${what} on the account. Type "seen" to go on: `);
  if (answer.trim() !== "seen") stopWith("stopped: the post was not confirmed as seen");
};
const options = {
  conformance,
  fetch: fetchFor({ kind: "live", policy }),
  clock,
  account,
  badAccount,
  visibility: plan.visibility,
  state,
  confirmSeen,
};
const stop = phase === 1 ? await verifyBeforeWrite(options) : undefined;
if (stop) fail(`stopped before any write: ${stop}`);
try {
  await runScenarios({
    ...options,
    phase,
    afterScenario: (made) => {
      exchanges = [...saved.exchanges, ...made];
      save();
    },
  });
} catch (error) {
  terminal.close();
  stopWith(error instanceof Error ? error.message : String(error));
}
terminal.close();
if (phase === 2) writeRecording("live", exchanges, map);
