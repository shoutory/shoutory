import { SealedSecret } from "@shoutory/core/crypto";
import type { ProviderConformance, Scenario } from "@shoutory/provider-sdk/conformance/run";
import { commitOf, requireOk, standardScenarios } from "@shoutory/provider-sdk/conformance/scenarios";
import { requestPolicyOf } from "@shoutory/provider-sdk/egress/policy";
import { createMastodonAdapter } from "./adapter.js";
import { mastodonManifest } from "./manifest.js";
import { startMastodonSimulator } from "./simulator.js";

const SIMULATED_HOST = "social.example";
const REDIRECT = "https://app.example.test/callback";
const REPEAT_KEY = "conformance-repeat-1";
const WINDOW_MS = 61 * 60 * 1000;
const REPEAT_IDS = "repeat-ids";

const field = (credentials: Readonly<Record<string, string>>, name: string): string => {
  const value = credentials[name];
  if (value === undefined || value === "") throw new Error(`the credential file has no ${name}`);
  return value;
};

const accountOf = (token: string, instanceHost: string) => ({
  accessToken: new SealedSecret(token),
  instanceHost,
});

// A repeat of the same key at once, and after the documented one hour window: both are recorded as the instance answers.
const keyRepeat = (id: string, phase: 1 | 2, text: string): Scenario => ({
  id,
  title:
    phase === 1 ? "the same Idempotency-Key sent again at once" : "the same Idempotency-Key after 61 minutes",
  phase,
  async run(scenario) {
    if (phase === 2) scenario.elapse(WINDOW_MS);
    for (let sent = 0; sent < (phase === 1 ? 2 : 1); sent += 1) {
      const result = await scenario.adapter.commit(scenario.context, commitOf(scenario, text, REPEAT_KEY));
      const known = scenario.state.get(REPEAT_IDS) ?? "";
      scenario.state.set(REPEAT_IDS, `${known} ${requireOk(result, "the repeated write")}`.trim());
    }
  },
});

const deleteRepeats: Scenario = {
  id: "delete-repeats",
  title: "delete the posts of the key repeats after they were seen",
  phase: 2,
  async run(scenario) {
    await scenario.confirmSeen("the posts of the key repeats");
    const ids = new Set((scenario.state.get(REPEAT_IDS) ?? "").split(" ").filter(Boolean));
    for (const externalId of ids)
      await scenario.adapter.delete(scenario.context, { externalId, account: scenario.account });
  },
};

const registerApp: Scenario = {
  id: "app-registration",
  title: "register the app, then register one with a narrower scope list",
  phase: 1,
  async run(scenario) {
    const instanceHost = scenario.account.instanceHost ?? SIMULATED_HOST;
    await scenario.adapter.connect?.registerApp?.(scenario.context, { instanceHost, redirectUri: REDIRECT });
    const narrow = new URLSearchParams({
      client_name: "conformance narrow scopes",
      redirect_uris: REDIRECT,
      scopes: "read:accounts",
    });
    await scenario.context.fetch(`https://${instanceHost}/api/v1/apps`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: narrow.toString(),
    });
  },
};

export const mastodonConformance: ProviderConformance = {
  facts: {
    id: mastodonManifest.id,
    privateMode: true,
    verifies: ["every write sends the visibility parameter as private before it leaves"],
    takesAsGiven: ["the instance host and the access token belong to the dedicated test account"],
  },
  adapter: createMastodonAdapter(),
  egress: (credentials) => {
    const policy = requestPolicyOf(mastodonManifest, field(credentials, "instanceHost"));
    if (!policy) throw new Error("no egress policy for the instance host");
    return policy;
  },
  settings: (visibility) => ({ visibility }),
  scenarios: [
    ...standardScenarios({
      image: { mime: "image/png", maxBytes: mastodonManifest.limits.imageMaxBytes?.value ?? 0 },
    }),
    keyRepeat("key-repeat-immediate", 1, "Conformance run: key repeat."),
    keyRepeat("key-repeat-after-window", 2, "Conformance run: key repeat."),
    registerApp,
    deleteRepeats,
  ],
  async startSimulator(clock) {
    const sim = await startMastodonSimulator({ now: () => clock.now() });
    return {
      account: accountOf(sim.issueToken(), SIMULATED_HOST),
      badAccount: accountOf("conformance-bad-token-1", SIMULATED_HOST),
      url: sim.url,
      close: () => sim.close(),
    };
  },
  liveAccounts: (credentials) => {
    const host = field(credentials, "instanceHost");
    return {
      account: accountOf(field(credentials, "accessToken"), host),
      badAccount: accountOf("conformance-bad-token-1", host),
    };
  },
};
