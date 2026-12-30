import { generateKeyPairSync } from "node:crypto";
import { SealedSecret } from "@shoutory/core/crypto";
import type { AccountAccess } from "@shoutory/provider-sdk/adapter";
import type { ProviderConformance, Scenario, ScenarioContext } from "@shoutory/provider-sdk/conformance/run";
import {
  answered,
  commitOf,
  deletePosts,
  images,
  sentPost,
  standardScenarios,
} from "@shoutory/provider-sdk/conformance/scenarios";
import { requestPolicyOf } from "@shoutory/provider-sdk/egress/policy";
import type { ProviderResult } from "@shoutory/provider-sdk/result";
import { createBlueskyAdapter } from "./adapter.js";
import { blueskyManifest } from "./manifest.js";
import { startBlueskySimulator, WORLD } from "./simulator.js";

const DUPLICATE_KEY = "duplicate-ids";
const ONE_MILLION = 1_000_000;

const field = (credentials: Readonly<Record<string, string>>, name: string): string => {
  const value = credentials[name];
  if (value === undefined || value === "") throw new Error(`the credential file has no ${name}`);
  return value;
};

const privateJwk = () => ({
  ...generateKeyPairSync("ec", { namedCurve: "P-256" }).privateKey.export({ format: "jwk" }),
  alg: "ES256",
});

const accountOf = (token: string, dpopJwk: string, did: string, pdsHost: string): AccountAccess => ({
  accessToken: new SealedSecret(token),
  instanceHost: pdsHost,
  providerAccountId: did,
  dpopKey: new SealedSecret(dpopJwk),
});

const KEY_HELD =
  "a post of an earlier run may still hold this step's key: if the account shows one, delete it first";

// The record keys of a run come from fixed idempotency keys, so a post that a stopped run left fails the first write
// of the next one.
function tellKeyHeld(scenario: ScenarioContext, result: ProviderResult): ProviderResult {
  // A held key is answered 500; a refusal of the record itself is a 400 that is not about the sign-in or the rate.
  const held =
    !result.ok &&
    (result.httpStatus === 500 || (result.httpStatus === 400 && result.errorClass === "permanent"));
  if (held) scenario.notify(KEY_HELD);
  return result;
}

const telling = (step: Scenario): Scenario => ({
  ...step,
  run: (scenario) =>
    step.run({
      ...scenario,
      adapter: {
        ...scenario.adapter,
        commit: async (context, input) =>
          tellKeyHeld(scenario, await scenario.adapter.commit(context, input)),
      },
    }),
});

// The record key comes from the idempotency key, so the second write targets a key that already holds a record.
const duplicateKey: Scenario = {
  id: "duplicate-record-key",
  title: "createRecord on a key that already holds a record, then delete it after it was seen",
  phase: 1,
  async run(scenario) {
    const input = commitOf(scenario, "Conformance run: duplicate key.", "conformance-duplicate-1");
    const sent = tellKeyHeld(scenario, await scenario.adapter.commit(scenario.context, input));
    const first = sentPost(scenario, "duplicate-record-key", sent);
    if (first === undefined) return;
    scenario.state.set(DUPLICATE_KEY, first);
    // Whatever the server answers here is what this step is after, a 5xx included: a real PDS answers a key that holds a
    // record with 500. The key is the same, so the record's id is known. With no status nothing says it arrived.
    const second = await scenario.adapter.commit(scenario.context, input);
    if (second.httpStatus === undefined) answered(second);
    scenario.state.set(DUPLICATE_KEY, [first, second.externalId ?? first].join(" "));
    await scenario.confirmSeen("the post of the duplicate key");
    await deletePosts(scenario, DUPLICATE_KEY);
  },
};

const imageAboveOneMillion: Scenario = {
  id: "image-above-one-million",
  title: "an image of 1,000,001 bytes, the size the lexicon and one reading of the docs disagree on",
  phase: 1,
  async run(scenario) {
    const media = images("image/png", 1, ONE_MILLION + 1);
    const input = {
      idempotencyKey: "conformance-image-1",
      text: "t",
      account: scenario.account,
      mediaIds: [],
    };
    await scenario.adapter.prepare({ ...scenario.context, media }, input);
  },
};

export const blueskyConformance: ProviderConformance = {
  facts: {
    id: blueskyManifest.id,
    privateMode: false,
    verifies: [],
    takesAsGiven: ["the account is the dedicated test account; every post is public until deleted"],
  },
  adapter: createBlueskyAdapter(),
  egress: (credentials) => {
    const policy = requestPolicyOf(blueskyManifest, field(credentials, "pdsHost"));
    if (!policy) throw new Error("no egress policy for the PDS host");
    return policy;
  },
  settings: () => ({}),
  scenarios: [
    ...standardScenarios({
      image: { mime: "image/png", maxBytes: blueskyManifest.limits.imageMaxBytes?.value ?? 0 },
    }).map((step) => (step.id === "publish" ? telling(step) : step)),
    duplicateKey,
    imageAboveOneMillion,
  ],
  async startSimulator(clock) {
    const sim = await startBlueskySimulator({
      now: () => clock.now(),
      duplicateRkey: "error",
      tokens: ["conformance-access-token-1"],
    });
    const dpop = JSON.stringify(privateJwk());
    return {
      account: accountOf("conformance-access-token-1", dpop, WORLD.did, WORLD.pdsHost),
      badAccount: accountOf("conformance-bad-token-1", dpop, WORLD.did, WORLD.pdsHost),
      url: sim.url,
      close: () => sim.close(),
    };
  },
  liveAccounts: (credentials) => {
    const [dpop, did, host] = [
      field(credentials, "dpopKey"),
      field(credentials, "did"),
      field(credentials, "pdsHost"),
    ];
    return {
      account: accountOf(field(credentials, "accessToken"), dpop, did, host),
      badAccount: accountOf("conformance-bad-token-1", dpop, did, host),
    };
  },
};
