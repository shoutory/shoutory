import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { egressFetch } from "@shoutory/provider-sdk/egress";
import { createOperatorPolicy } from "@shoutory/provider-sdk/egress/policy";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ask, dataOf, freshTenant, orgAi } from "../support/ai-world.js";
import { type OAuthWorld, startOAuthWorld } from "../support/oauth-world.js";

// Where an AI call may go: the real egress client, with only the name lookup and the operator's settings the test's own.
const KEY = "ai-key-canary-0006";
const METADATA = "169.254.169.254";

let w: OAuthWorld;
let provider: Server;
let port: number;
let redirecting = false;
const received: string[] = [];

beforeAll(async () => {
  provider = createServer((request, response) => {
    received.push(request.url ?? "");
    if (redirecting) {
      response.writeHead(302, { location: `http://${METADATA}/latest/meta-data/` }).end();
      return;
    }
    response.writeHead(200, { "content-type": "application/json" }).end('{"data":[{"id":"model-a"}]}');
  });
  await new Promise<void>((resolve) => provider.listen(0, "127.0.0.1", resolve));
  port = (provider.address() as AddressInfo).port;
  w = await startOAuthWorld();
}, 60_000);
afterAll(async () => {
  provider.closeAllConnections();
  provider.close();
  await w.fx.close();
});

interface Settings {
  readonly allow?: string[];
  readonly local?: string[];
  /** What each name resolves to, one answer for each time it is asked; the last one stays. */
  readonly names?: Record<string, string[]>;
  readonly asked?: string[];
}

function appFor({ allow = [], local = [], names = {}, asked = [] }: Settings) {
  const lookup = async (hostname: string) => {
    asked.push(hostname);
    const answers = names[hostname] ?? [];
    const address = answers[Math.min(asked.filter((one) => one === hostname).length, answers.length) - 1];
    if (address === undefined) throw Object.assign(new Error("no such name"), { code: "ENOTFOUND" });
    return [{ address, family: 4 as const }];
  };
  const operator = createOperatorPolicy({ allowCidrs: allow, lookup });
  return w.fx.appOn(undefined, { ai: { egress: egressFetch, operator, localServers: local } });
}

const addServer = async (app: ReturnType<typeof appFor>, baseUrl: string) => {
  const { org } = await freshTenant(w);
  const added = await ask(w, w.owner, "POST", `${orgAi(org)}/servers`, { base_url: baseUrl }, app);
  return { org, added };
};
const testServer = async (app: ReturnType<typeof appFor>, baseUrl: string) => {
  const { org, added } = await addServer(app, baseUrl);
  expect(added.status, await added.clone().text()).toBe(201);
  const body = { provider: "openai_compatible", server_id: (await dataOf(added)).id, key: KEY };
  return dataOf(await ask(w, w.owner, "POST", `${orgAi(org)}/keys/test`, body, app));
};

const PRIVATE = ["10.0.0.0/8"];
const LOOPBACK = ["127.0.0.0/8"];
const listed = (url: string) => ({ local: [new URL(url).origin] });
const SAVED: [string, string, Settings, number][] = [
  ["a public address", "https://93.184.216.34/v1", {}, 201],
  ["a private address outside every range", "https://10.1.2.3/v1", {}, 400],
  ["a private address inside a range", "https://10.1.2.3/v1", { allow: PRIVATE }, 201],
  ["loopback outside every range", "https://127.0.0.1/v1", { allow: PRIVATE }, 400],
  [
    "a listed origin inside a range",
    "http://127.0.0.1:9000/v1",
    { allow: LOOPBACK, ...listed("http://127.0.0.1:9000") },
    201,
  ],
  ["a listed origin outside every range", "http://127.0.0.1:9000/v1", listed("http://127.0.0.1:9000"), 400],
  ["the metadata address", `https://${METADATA}/v1`, { allow: PRIVATE }, 400],
  ["the metadata address as a listed origin", `http://${METADATA}/v1`, listed(`http://${METADATA}`), 400],
  ["a link-local IPv6 address", "https://[fe80::1]/v1", {}, 400],
  ["the IPv6 metadata address inside a range", "https://[fd00:ec2::254]/v1", { allow: ["fc00::/7"] }, 400],
  ["a mapped metadata address", `https://[::ffff:${METADATA}]/v1`, {}, 400],
  [
    "another cloud's metadata address inside a range",
    "https://100.100.100.200/v1",
    { allow: ["100.64.0.0/10"] },
    400,
  ],
];
const RESOLVED: [string, string][] = [
  ["a name that resolves to the metadata address", METADATA],
  ["a name that resolves to a private address outside every range", "10.1.2.3"],
  ["a name that resolves to loopback outside every range", "127.0.0.1"],
];

describe("the addresses a server may have", () => {
  it.each(SAVED)(
    "private address only inside the operator ranges; metadata and link-local refused always (table address x range x listed origin): %s",
    async (_name, url, settings, status) => {
      const { added } = await addServer(appFor(settings), url);
      expect(added.status).toBe(status);
    },
  );

  it.each(RESOLVED)(
    "private address only inside the operator ranges; metadata and link-local refused always (table address x range x listed origin): %s",
    async (_name, address) => {
      const app = appFor({ names: { "llm.example.test": [address] } });
      expect(await testServer(app, "https://llm.example.test/v1")).toEqual({ verdict: "blocked_address" });
    },
  );
});

describe("what a listed local origin opens", () => {
  const origin = () => `http://ai.test:${port}`;
  const app = () => appFor({ allow: LOOPBACK, local: [origin()], names: { "ai.test": ["127.0.0.1"] } });
  const NEAR: [string, () => string][] = [
    ["the listed origin on another port", () => `http://ai.test:${port + 1}/v1`],
    ["the listed origin over https", () => `https://ai.test:${port}/v1`],
    ["a name that only starts like it", () => `http://ai.test.example:${port}/v1`],
    ["a public address over http", () => "http://93.184.216.34/v1"],
  ];
  const title =
    "a listed origin may use its port and http only inside the ranges; a near origin, a public address over http and a webhook to the same origin are refused";

  it(`${title}: the listed origin answers`, async () => {
    expect(await testServer(app(), `${origin()}/v1`)).toEqual({ verdict: "ok" });
  });

  it.each(NEAR)(`${title}: %s`, async (_name, url) => {
    const { added } = await addServer(app(), url());
    expect(added.status).toBe(400);
  });

  it(`${title}: a webhook to the same origin`, async () => {
    // As the server builds them: one operator policy for both, and the local servers for AI alone.
    const lookup = async () => [{ address: "127.0.0.1", family: 4 as const }];
    const operator = createOperatorPolicy({ allowCidrs: LOOPBACK, lookup });
    const app = w.fx.appOn(undefined, {
      ai: { egress: egressFetch, operator, localServers: [origin()] },
      webhooks: {
        fetch: (request) => egressFetch(request, { request: { kind: "user_url" }, operator }),
        lookup,
        allows: operator.allows,
      },
    });
    const { org, ws } = await freshTenant(w);
    const added = await ask(w, w.owner, "POST", `${orgAi(org)}/servers`, { base_url: `${origin()}/v1` }, app);
    expect(added.status, await added.clone().text()).toBe(201);
    const hook = { url: `${origin()}/hook`, event_types: ["post.created"] };
    const made = await ask(w, w.owner, "POST", `/api/v1/workspaces/${ws}/webhook-endpoints`, hook, app);
    expect(made.status).toBe(400);
  });

  it(`${title}: a public address listed over http`, async () => {
    const settings = { allow: LOOPBACK, local: ["http://93.184.216.34"] };
    const { added } = await addServer(appFor(settings), "http://93.184.216.34/v1");
    expect(added.status).toBe(400);
  });

  it(`${title}: a public address listed over http by name`, async () => {
    const settings = {
      allow: LOOPBACK,
      local: [`http://ai.test:${port}`],
      names: { "ai.test": ["93.184.216.34"] },
    };
    expect(await testServer(appFor(settings), `${origin()}/v1`)).toEqual({ verdict: "blocked_address" });
  });
});

describe("the call itself", () => {
  const title = "no redirect is followed, including to 169.254.169.254; a second resolution is not used";
  const settings = (names: string[], asked: string[] = []) => ({
    allow: LOOPBACK,
    local: [`http://ai.test:${port}`],
    names: { "ai.test": names },
    asked,
  });

  it(`${title}: a redirect`, async () => {
    redirecting = true;
    received.length = 0;
    try {
      const verdict = await testServer(appFor(settings(["127.0.0.1"])), `http://ai.test:${port}/v1`);
      expect(verdict).toEqual({ verdict: "redirect" });
      expect(received).toEqual(["/v1/models"]);
    } finally {
      redirecting = false;
    }
  });

  it(`${title}: a second resolution`, async () => {
    const asked: string[] = [];
    const app = appFor(settings(["127.0.0.1", METADATA], asked));
    expect(await testServer(app, `http://ai.test:${port}/v1`)).toEqual({ verdict: "ok" });
    expect(asked).toEqual(["ai.test"]);
  });
});
