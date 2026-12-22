import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { type App, defineRoute } from "../routes/define-route.js";

// The same depth from the sources and from the built files, in a checkout and in the image.
const ROOT = new URL("../../../../", import.meta.url);

const MARKDOWN = "text/markdown; charset=utf-8";

// The whole list of files anyone may read: a path that is not here is not served, whatever lies in the folder.
const FILES: readonly (readonly [path: string, file: string, type: string])[] = [
  ["/llms.txt", "docs/developers/llms.txt", "text/plain; charset=utf-8"],
  ["/docs/developers/mcp.md", "docs/developers/mcp.md", MARKDOWN],
  ["/docs/developers/cli.md", "docs/developers/cli.md", MARKDOWN],
  ["/docs/developers/webhooks.md", "docs/developers/webhooks.md", MARKDOWN],
  [
    "/docs/developers/webhook-receiver.mjs",
    "docs/developers/webhook-receiver.mjs",
    "text/javascript; charset=utf-8",
  ],
  ["/docs/developers/deprecation.md", "docs/developers/deprecation.md", MARKDOWN],
  ["/docs/developers/server.json", "docs/developers/server.json", "application/json"],
  // The checked-in document: a contract test holds it to the code, so it is this version's and cannot drift.
  ["/docs/developers/openapi.json", "apps/api/openapi/v1.json", "application/json"],
];

export function registerDiscovery(app: App): void {
  for (const [path, file, type] of FILES) {
    const location = fileURLToPath(new URL(file, ROOT));
    defineRoute(app, {
      method: "get",
      path,
      policy: "public",
      access: "none",
      handler: async () =>
        new Response(await readFile(location), {
          headers: { "Content-Type": type, "Cache-Control": "no-cache" },
        }),
    });
  }
}
