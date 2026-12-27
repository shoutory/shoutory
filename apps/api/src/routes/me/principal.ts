import { SCOPES } from "@shoutory/core/authz/scopes";
import { z } from "zod";
import type { AuthService } from "../../auth/auth.js";
import { type App, defineRoute, type Reached } from "../../http/define-route.js";

const output = z.object({
  // A key that reaches no live workspace has no name to give.
  principal: z.object({ kind: z.enum(["api_key", "oauth_grant"]), name: z.string().nullable() }),
  workspaces: z.array(z.object({ id: z.string(), name: z.string(), scopes: z.array(z.enum(SCOPES)) })),
});

async function principalOf(auth: AuthService, { door, workspaces }: Reached) {
  if (door.kind === "api_key") return { kind: "api_key" as const, name: workspaces[0]?.keyName ?? null };
  const context = await auth.library.$context;
  const person = await context.internalAdapter.findUserById(door.userId);
  return { kind: "oauth_grant" as const, name: person?.name ?? "" };
}

/** Who a key or token is, and the workspaces it reaches with the scopes it holds in each. */
export function registerPrincipal(app: App, auth: AuthService): void {
  defineRoute(app, {
    method: "get",
    path: "/api/v1/me",
    policy: "bearer",
    access: "credential",
    publicApi: true,
    output,
    meta: { summary: "Who this credential is", tags: ["me"] },
    handler: async ({ reached }) => ({
      principal: await principalOf(auth, reached),
      workspaces: reached.workspaces.map((item) => ({
        id: item.workspaceId,
        name: item.name,
        scopes: item.key.scopes,
      })),
    }),
  });
}
