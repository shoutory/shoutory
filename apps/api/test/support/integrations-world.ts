import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { serve } from "@hono/node-server";
import { mintKey, startWorld, type World } from "./public-posts-world.js";
import { fakeReceiver, publicLookup } from "./webhook-world.js";

/** The app on a loopback port with webhooks, and a key with the scopes an integration asks for. */
export interface IntegrationsWorld {
  readonly w: World;
  readonly origin: string;
  readonly key: string;
  close(): Promise<void>;
}

type Fetch = Parameters<typeof serve>[0]["fetch"];

function listen(fetch: Fetch): Promise<{ server: Server; origin: string }> {
  return new Promise((resolve) => {
    const server = serve({ fetch, port: 0, hostname: "127.0.0.1" }, (info: AddressInfo) =>
      resolve({ server: server as Server, origin: `http://127.0.0.1:${info.port}` }),
    );
  });
}

export async function startIntegrationsWorld(): Promise<IntegrationsWorld> {
  let handler: Fetch = () => new Response(null, { status: 503 });
  const { server, origin } = await listen((request, env) => handler(request, env));
  const webhooks = { fetch: fakeReceiver().fetch, lookup: publicLookup };
  const w = await startWorld({ publicOrigin: origin, webhooks });
  handler = (request, env) => w.fx.app.fetch(request, env);
  const { key } = await mintKey(w, [
    "posts:read",
    "posts:create",
    "posts:schedule",
    "channels:read",
    "webhooks:manage",
  ]);
  return {
    w,
    origin,
    key,
    close: async () => {
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
      await w.fx.close();
    },
  };
}

export const postCount = (w: World): Promise<number> =>
  w.fx.admin(async (a) =>
    Number((await a.query("SELECT count(*) AS n FROM app.posts WHERE workspace_id = $1", [w.ws])).rows[0].n),
  );

export const postText = (w: World, id: string): Promise<string> =>
  w.fx.admin(async (a) =>
    String(
      (
        await a.query("SELECT row_to_json(v)::text AS row FROM app.post_versions v WHERE v.post_id = $1", [
          id,
        ])
      ).rows[0]?.row,
    ),
  );

export const endpoints = (w: World) =>
  w.fx.admin(
    async (a) =>
      (await a.query("SELECT id, url, event_types FROM app.webhook_endpoints ORDER BY id")).rows as {
        id: string;
        url: string;
        event_types: string[];
      }[],
  );
