// Build first (`pnpm build`), then run from the repository root. `docs/providers/live-conformance.md` describes it.
//
//   node scripts/live-bluesky-sign-in.mjs --handle <handle> --credentials <file outside the repository>
import { parseArgs } from "node:util";
import { outsideRepository } from "./live-paths.mjs";

const USAGE =
  "usage: node scripts/live-bluesky-sign-in.mjs --handle <handle> --credentials <file outside the repository>";

const fail = (message) => {
  console.error(message);
  process.exit(1);
};

const { values } = parseArgs({
  options: { handle: { type: "string" }, credentials: { type: "string" }, help: { type: "boolean" } },
});
if (values.help) {
  console.log(USAGE);
  process.exit(0);
}
if (values.handle === undefined) fail(USAGE);
const credentialsPath = outsideRepository(values.credentials, "--credentials", fail);

const load = (path) => import(new URL(`../packages/${path}`, import.meta.url).href);
const { failureText, signIn } = await load("providers/bluesky/dist/sign-in.js");
const { blueskyManifest } = await load("providers/bluesky/dist/manifest.js");
const { fetchFor } = await load("provider-sdk/dist/conformance/run.js");
const { createOperatorPolicy, requestPolicyOf } = await load("provider-sdk/dist/egress/policy.js");
const { egressResolveTxt } = await load("provider-sdk/dist/egress/txt.js");

// The same client and policy as a live conformance run.
const operator = createOperatorPolicy({ allowCidrs: [] });
const policy = { request: requestPolicyOf(blueskyManifest, undefined), operator };
const context = {
  fetch: fetchFor({ kind: "live", policy }),
  now: () => new Date(),
  resolveTxt: (name) => egressResolveTxt(name, operator),
};

try {
  await signIn(context, { handle: values.handle, credentialsPath, say: (line) => console.log(line) });
} catch (error) {
  fail(failureText(error));
}
