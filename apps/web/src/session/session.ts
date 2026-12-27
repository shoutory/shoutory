import { type LoaderFunctionArgs, replace, type ShouldRevalidateFunctionArgs } from "react-router";
import { z } from "zod";
import { ApiError, request } from "../http/client";
import { forgetWorkspace } from "../shell/last-workspace";
import { signInPath } from "./return-to";

const sessionSchema = z.object({
  session: z.object({ id: z.string(), expiresAt: z.string() }),
  user: z.object({
    id: z.string(),
    name: z.string(),
    email: z.string(),
    emailVerified: z.boolean(),
    avatarAt: z.string().nullable(),
  }),
});

export type Session = z.infer<typeof sessionSchema>;

export const readSession = () => request(sessionSchema, "/api/auth/get-session");

/** Reads when the session ends without extending it: only the person's own activity may do that. */
export const peekSession = () =>
  request(sessionSchema, "/api/auth/get-session", { headers: { "X-Shoutory-Session-Peek": "1" } });

export const SESSION_ROUTE_ID = "session";

/**
 * A filter, a view or a date is only the query of the page one is on: it reads neither the session nor the shell
 * again, so a lost network leaves the page standing. Everything else reads as the router would by itself.
 */
export function rereadLayout(change: ShouldRevalidateFunctionArgs): boolean {
  const { currentUrl, nextUrl } = change;
  if (currentUrl.pathname === nextUrl.pathname && currentUrl.search !== nextUrl.search) return false;
  return change.defaultShouldRevalidate;
}

export async function sessionGuard({ request: navigation }: LoaderFunctionArgs) {
  try {
    return await readSession();
  } catch (error) {
    if (error instanceof ApiError && error.state === "session_expired") {
      // The next person on this browser must not inherit the last workspace.
      forgetWorkspace();
      const asked = new URL(navigation.url);
      throw replace(signInPath(asked.pathname + asked.search));
    }
    throw error;
  }
}
