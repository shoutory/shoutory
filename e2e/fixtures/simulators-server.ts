// Runs inside the simulators container, bundled by the fixture: the four provider simulators on loopback ports behind
// one https server on 443 that picks the simulator by the Host header, and the control listener on 8080. It reads the
// certificate and key from /sim and writes /sim/ready.json once both listen.
import { readFileSync, writeFileSync } from "node:fs";
import {
  createServer as createPlain,
  request as forward,
  type IncomingMessage,
  type ServerResponse,
} from "node:http";
import { createServer } from "node:https";
import { startBlueskySimulator } from "../../packages/providers/bluesky/src/simulator";
import { startDiscordSimulator } from "../../packages/providers/discord/src/simulator";
import { startMastodonSimulator } from "../../packages/providers/mastodon/src/simulator";
import { startTelegramSimulator } from "../../packages/providers/telegram/src/simulator";
import { startAiSimulator } from "../../packages/testkit/src/simulator/ai";
import { startOidcSimulator } from "./oidc-simulator";
import { controlHandler, createGate, type Gate } from "./simulators-control";
import { noteBrokenConnections } from "./simulators-front";
import { AGENT_CALLBACK, AGENT_CLIENT_ID, APP_HOST, APP_TARGET, SIMULATOR_HOSTS } from "./simulators-plan";
import { startReceiver } from "./webhook-receiver";

// A step the control adds moves the clock the Telegram, Mastodon and Bluesky simulators read; the app's stays real.
let skewMs = 0;
const now = () => new Date(Date.now() + skewMs);

function listen(server: ReturnType<typeof createServer>, port: number): Promise<void> {
  return new Promise<void>((resolve) => server.listen(port, "0.0.0.0", resolve));
}

// The name in the Host header picks the target; a held request waits at the gate before it goes on.
function forwarder(targets: ReadonlyMap<string, URL>, gate: Gate) {
  return async (incoming: IncomingMessage, outgoing: ServerResponse): Promise<void> => {
    const host = (incoming.headers.host ?? "").replace(/:\d+$/, "");
    const target = targets.get(host);
    if (!target) {
      outgoing.writeHead(421).end();
      return;
    }
    await gate.pass(host, incoming.method ?? "", incoming.url ?? "");
    // The Host header goes on unchanged: the Mastodon simulator and the app name themselves from it.
    const onward = forward(
      {
        host: target.hostname,
        port: target.port,
        method: incoming.method,
        path: incoming.url,
        headers: incoming.headers,
      },
      (answer) => {
        outgoing.writeHead(answer.statusCode ?? 502, answer.headers);
        answer.pipe(outgoing);
      },
    );
    onward.on("error", () => (outgoing.headersSent ? outgoing.destroy() : outgoing.writeHead(502).end()));
    // A browser that leaves ends the request to the target too; without this an event stream the browser closed keeps
    // its slot on the app until the app next fails to write to it.
    outgoing.on("close", () => onward.destroy());
    incoming.pipe(onward);
  };
}

const FEED_XML = `<?xml version="1.0" encoding="utf-8"?>
<rss version="2.0"><channel><title>Fixture news</title>
<item><title>First story</title><link>https://news.test/first</link><guid>story-1</guid></item>
<item><title>Second story</title><link>https://news.test/second</link><guid>story-2</guid></item>
</channel></rss>`;

// One page with a card, and its picture, for the journey that reads a link's card.
const ARTICLE_HTML = `<!doctype html><html><head><meta charset="utf-8"><title>Fixture article</title>
<meta property="og:title" content="Fixture article"><meta property="og:description" content="A page for the card.">
<meta property="og:image" content="/cover.png"></head><body></body></html>`;
const COVER_PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
  "base64",
);
const PAGES: Readonly<Record<string, readonly [string, string | Buffer]>> = {
  "/article": ["text/html; charset=utf-8", ARTICLE_HTML],
  "/cover.png": ["image/png", COVER_PNG],
};

// Fixed documents, so a journey that reads this host reads the same thing on every run.
function startFeedServer(): Promise<{ url: string }> {
  const server = createPlain((request, response) => {
    const [type, body] = PAGES[request.url ?? ""] ?? ["application/rss+xml; charset=utf-8", FEED_XML];
    response.writeHead(200, { "content-type": type }).end(body);
  });
  return new Promise((resolve) =>
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      resolve({ url: `http://127.0.0.1:${typeof address === "object" && address ? address.port : 0}` });
    }),
  );
}

const AGENT_DOCUMENT = JSON.stringify({
  client_id: AGENT_CLIENT_ID,
  client_name: "Journey assistant",
  redirect_uris: [AGENT_CALLBACK],
  token_endpoint_auth_method: "none",
});

function startAgentDocument(): Promise<{ url: string }> {
  const server = createPlain((_request, response) => {
    response.writeHead(200, { "content-type": "application/json" }).end(AGENT_DOCUMENT);
  });
  return new Promise((resolve) =>
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      resolve({ url: `http://127.0.0.1:${typeof address === "object" && address ? address.port : 0}` });
    }),
  );
}

async function main(): Promise<void> {
  const token = process.env.SHOUTORY_E2E_CONTROL_TOKEN;
  if (!token) throw new Error("the control token is not set");
  const telegram = await startTelegramSimulator({ now });
  const discord = await startDiscordSimulator();
  const mastodon = await startMastodonSimulator({ now });
  // Set only by a run that uploads large videos; unset, the simulator takes its default of 1 MiB.
  const maxBodyBytes = Number(process.env.SHOUTORY_E2E_MAX_BODY_BYTES) || undefined;
  const bluesky = await startBlueskySimulator({ now, maxBodyBytes });
  const targets = new Map<string, URL>([[APP_HOST, new URL(APP_TARGET)]]);
  const behind = { telegram, discord, mastodon, bluesky };
  const receiver = await startReceiver();
  const served = { receiver, agent: await startAgentDocument(), ai: await startAiSimulator() };
  const upstreams = {
    ...behind,
    ...served,
    feeds: await startFeedServer(),
    oidc: await startOidcSimulator(),
  };
  for (const [name, hosts] of Object.entries(SIMULATOR_HOSTS)) {
    for (const host of hosts) targets.set(host, new URL(upstreams[name as keyof typeof upstreams].url));
  }
  const gate = createGate();
  const server = createServer(
    { key: readFileSync("/sim/server.key"), cert: readFileSync("/sim/server.pem") },
    forwarder(targets, gate),
  );
  noteBrokenConnections(server, (line) => process.stdout.write(line));
  const handler = controlHandler(token, {
    providers: behind,
    say: (chat, text) => telegram.say(chat as Parameters<typeof telegram.say>[0], text),
    advance: (ms) => {
      skewMs += ms;
    },
    gate,
    receiver,
    hosts: SIMULATOR_HOSTS,
  });
  const control = createPlain((request, response) => {
    handler(request, response).catch(() => {
      if (!response.headersSent) response.writeHead(500);
      response.end();
    });
  });
  await Promise.all([
    listen(server, 443),
    new Promise<void>((resolve) => control.listen(8080, "0.0.0.0", resolve)),
  ]);
  writeFileSync(
    "/sim/ready.json",
    JSON.stringify({
      telegramTokens: {
        checked: telegram.issueToken(),
        journey: telegram.issueToken(),
        unclear: telegram.issueToken(),
      },
      discordWebhook: discord.urlFor(),
      blueskyTokens: bluesky.issuedTokens(),
    }),
  );
}

await main();
