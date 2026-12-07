import { hasRequestState } from "@better-auth/core/context";
import type { BetterAuthPlugin } from "better-auth";
import { addOAuthServerContext, createAuthMiddleware, getOAuthState } from "better-auth/api";
import { z } from "zod";
import { currentSsoCell } from "./cell.js";
import { createSsoProvider, type SsoDeps } from "./provider.js";

const providerId = z.uuid();

// The organization's provider rides the state record the library keeps across the redirect, set by us on the way out
// and never taken from the request.
async function stateProviderId(): Promise<string | undefined> {
  if (!(await hasRequestState())) return undefined;
  const state = await getOAuthState();
  const parsed = providerId.safeParse(state?.serverContext?.ssoProviderId);
  return parsed.success ? parsed.data : undefined;
}

/**
 * The one in-house plugin of the company sign-in. It registers a single provider entry, resolved on each request, so the
 * library keeps the state, the PKCE verifier, the cookie and the session; the organization it speaks for comes from our
 * own cell on the way out and from the state record on the way back.
 */
export function ssoPlugin(deps: SsoDeps) {
  const provider = createSsoProvider(deps, stateProviderId);
  const plugin = {
    id: "company-sso",
    init(context) {
      // The library reads a function entry of this list on each lookup; the type only knows finished providers.
      return { context: { socialProviders: [provider.entry as never, ...context.socialProviders] } };
    },
    hooks: {
      before: [
        {
          matcher: (context) => context.path === "/sign-in/social",
          handler: createAuthMiddleware(async (ctx) => {
            const id = currentSsoCell()?.providerId;
            if (ctx.body?.provider === "sso" && id !== undefined)
              await addOAuthServerContext({ ssoProviderId: id });
          }),
        },
      ],
    },
  } satisfies BetterAuthPlugin;
  return { plugin, config: provider.loadConfig };
}
