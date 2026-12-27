import { APP_SCOPES } from "@shoutory/core/authz/scopes";
import { type App, defineRoute } from "../../http/define-route.js";
import type { AuthService } from "../auth.js";
import { AUTH_BASE } from "../paths.js";
import { serverMetadata } from "./handlers.js";
import { audiencesOf } from "./provider.js";

const METADATA_CACHE = "public, max-age=3600";

// RFC 8414 with the path of the issuer inserted after the well-known name, as a client that read the issuer builds
// it; the library's own path sits under the issuer.
function mountServerMetadata(app: App, auth: AuthService): void {
  defineRoute(app, {
    method: "get",
    path: `/.well-known/oauth-authorization-server${AUTH_BASE}`,
    policy: "public",
    access: "none",
    handler: () => serverMetadata(auth),
  });
}

// An app that reads the metadata asks for every scope it lists, so deleting, which few people may grant and no MCP
// tool uses, is left out.
const LISTED_SCOPES = APP_SCOPES.filter((scope) => scope !== "posts:delete");

// RFC 9728: one document per audience, naming the one authorization server.
function mountResourceMetadata(app: App, auth: AuthService): void {
  const { api, mcp } = audiencesOf(auth.publicOrigin);
  for (const resource of [api, mcp]) {
    const document = {
      resource,
      authorization_servers: [`${auth.publicOrigin}${AUTH_BASE}`],
      scopes_supported: LISTED_SCOPES,
      bearer_methods_supported: ["header"],
    };
    defineRoute(app, {
      method: "get",
      path: `/.well-known/oauth-protected-resource${new URL(resource).pathname}`,
      policy: "public",
      access: "none",
      handler: ({ c }) => {
        c.header("cache-control", METADATA_CACHE);
        return c.json(document);
      },
    });
  }
}

export function mountOAuthMetadata(app: App, auth: AuthService): void {
  mountServerMetadata(app, auth);
  mountResourceMetadata(app, auth);
}
