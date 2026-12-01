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
import { controlHandler, createGate, type Gate } from "./simulators-control";
import { APP_HOST, APP_TARGET, SIMULATOR_HOSTS } from "./simulators-plan";

// A step the control adds moves the clock the Mastodon and Bluesky simulators read; the app's own clock stays real.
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

async function main(): Promise<void> {
  const token = process.env.SHOUTORY_E2E_CONTROL_TOKEN;
  if (!token) throw new Error("the control token is not set");
  const telegram = await startTelegramSimulator();
  const discord = await startDiscordSimulator();
  const mastodon = await startMastodonSimulator({ now });
  const bluesky = await startBlueskySimulator({ now });
  const targets = new Map<string, URL>([[APP_HOST, new URL(APP_TARGET)]]);
  const behind = { telegram, discord, mastodon, bluesky };
  for (const [name, hosts] of Object.entries(SIMULATOR_HOSTS)) {
    for (const host of hosts) targets.set(host, new URL(behind[name as keyof typeof behind].url));
  }
  const gate = createGate();
  const server = createServer(
    { key: readFileSync("/sim/server.key"), cert: readFileSync("/sim/server.pem") },
    forwarder(targets, gate),
  );
  const handler = controlHandler(token, {
    providers: behind,
    say: (chat, text) => telegram.say(chat as Parameters<typeof telegram.say>[0], text),
    advance: (ms) => {
      skewMs += ms;
    },
    gate,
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
      telegramToken: telegram.issueToken(),
      discordWebhook: discord.urlFor(),
      blueskyTokens: bluesky.issuedTokens(),
    }),
  );
}

await main();
