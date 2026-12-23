import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { serve } from "@hono/node-server";
import { mintKey, startWorld, type World } from "./public-posts-world.js";

/** The app on a loopback port, with an API key that may draft, schedule and read, for the client libraries. */
export interface SdkWorld {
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

export async function startSdkWorld(): Promise<SdkWorld> {
  let handler: Fetch = () => new Response(null, { status: 503 });
  const { server, origin } = await listen((request, env) => handler(request, env));
  const w = await startWorld({ publicOrigin: origin });
  handler = (request, env) => w.fx.app.fetch(request, env);
  const { key } = await mintKey(w, ["posts:read", "posts:create", "posts:schedule"]);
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
