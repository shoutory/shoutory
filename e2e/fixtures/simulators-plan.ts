// What the e2e simulators answer for. No imports, so Node can load this file as it is (the contract test does) and the
// bundle that runs in the simulators container reads the same table the certificates and the compose aliases come from.

export const MASTODON_HOST = "social.test";

// The global setup writes the browser's launch arguments here, as JSON, and the config file reads them: a worker loads
// the config file again, so a change the setup makes to the loaded config never reaches it, while the environment does.
export const BROWSER_ARGS_VARIABLE = "SHOUTORY_E2E_BROWSER_ARGS";

// The feed the app reads is served here over https: a name the member types as a feed address.
export const FEED_HOST = "feeds.test";

// The company identity provider an organization signs in through. The client the spec types into the panel is fixed here
// so the simulator and the spec agree; the person it signs in is fixed too. The company's own domain sits under the
// provider's host, so the name looked up to verify it is one the telemetry spec already counts as a simulator name.
export const OIDC_HOST = "idp.test";
export const OIDC_CLIENT_ID = "e2e-company-client";
export const OIDC_CLIENT_SECRET = `${OIDC_CLIENT_ID}-value`;
export const OIDC_COMPANY_DOMAIN = `corp.${OIDC_HOST}`;
export const OIDC_PERSON = { sub: "e2e-company-person", email: `person@${OIDC_COMPANY_DOMAIN}` } as const;

// A model server of an organization's own, which answers as an OpenAI-compatible API does.
export const AI_HOST = "ai.test";

// Where webhooks are delivered to the sample receiver.
const RECEIVER_HOST = "receiver.test";

// The agent is a native app: it names itself by the document at this address and takes its callback on the loopback.
const AGENT_HOST = "agent.test";
export const AGENT_CLIENT_ID = `https://${AGENT_HOST}/client.json`;
export const AGENT_CALLBACK = "http://127.0.0.1:53682/callback";

// The Bluesky simulator's documents name these hosts themselves (its handle, PDS, authorization server and web DID), and
// the adapter follows what they say, so the names cannot be chosen here.
export const SIMULATOR_HOSTS = {
  feeds: [FEED_HOST],
  oidc: [OIDC_HOST],
  receiver: [RECEIVER_HOST],
  agent: [AGENT_HOST],
  ai: [AI_HOST],
  telegram: ["api.telegram.org"],
  discord: ["discord.com"],
  mastodon: [MASTODON_HOST],
  bluesky: ["alice.example", "bob.example", "pds.example", "auth.example", "plc.directory", "video.bsky.app"],
} as const;

export const ALL_HOSTS: readonly string[] = Object.values(SIMULATOR_HOSTS).flat();

/** Names the run's certificate also holds, for webhook receivers that a measurement starts beside the simulators. */
export const RECEIVER_HOSTS: readonly string[] = ["hooks.test", "silent.test"];

// The name the app is opened by, on the published https port; its certificate names it too, and the simulators container
// answers to it on the network so a container that calls the app reaches it. A name under the reserved `.test` domain, not `localhost`: the app treats a localhost origin as not public, and a
// provider that reads the app's client document then refuses to connect.
export const APP_HOST = "app.shoutory.test";
export const APP_TARGET = "http://shoutory:3000";
