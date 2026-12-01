// What the e2e simulators answer for. No imports, so Node can load this file as it is (the contract test does) and the
// bundle that runs in the simulators container reads the same table the certificates and the compose aliases come from.

export const MASTODON_HOST = "social.test";

// The global setup writes the browser's launch arguments here, as JSON, and the config file reads them: a worker loads
// the config file again, so a change the setup makes to the loaded config never reaches it, while the environment does.
export const BROWSER_ARGS_VARIABLE = "SHOUTORY_E2E_BROWSER_ARGS";

// The feed the app reads is served here over https: a name the member types as a feed address.
export const FEED_HOST = "feeds.test";

// The Bluesky simulator's documents name these hosts themselves (its handle, PDS, authorization server and web DID), and
// the adapter follows what they say, so the names cannot be chosen here.
export const SIMULATOR_HOSTS = {
  feeds: [FEED_HOST],
  telegram: ["api.telegram.org"],
  discord: ["discord.com"],
  mastodon: [MASTODON_HOST],
  bluesky: ["alice.example", "bob.example", "pds.example", "auth.example", "plc.directory"],
} as const;

export const ALL_HOSTS: readonly string[] = Object.values(SIMULATOR_HOSTS).flat();

// The name the app is opened by, on the published https port; its certificate names it too, and the simulators container
// answers to it on the network so a container that calls the app reaches it. A name under the reserved `.test` domain, not `localhost`: the app treats a localhost origin as not public, and a
// provider that reads the app's client document then refuses to connect.
export const APP_HOST = "app.shoutory.test";
export const APP_TARGET = "http://shoutory:3000";
