import { type LoaderFunctionArgs, replace, type ShouldRevalidateFunctionArgs } from "react-router";
import { z } from "zod";
import { ApiError, request } from "../http/client";
import { activateLocale, detectLocale, storedLocale } from "../i18n/i18n";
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
    /** The language the person chose; null while they never chose one. */
    locale: z.enum(["en", "ar"]).nullish(),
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

// The session and the language last taken from it: applied again only when either differs, so that a choice made
// here that could not be saved is not undone by the next read of the same session.
let applied = "";

// Before the page is drawn, so that a person who signs in never sees the other language first.
async function applyChosen({ session, user }: Session) {
  if (!user.locale) return leaveAccountLanguage();
  const key = `${session.id}:${user.locale}`;
  if (key === applied) return;
  applied = key;
  // Where its messages cannot be fetched the page keeps its language, and the next read tries again.
  await activateLocale(user.locale).catch(() => {
    applied = "";
  });
}

// The next person on this browser must not inherit the language of the last one's account.
async function leaveAccountLanguage() {
  const left = applied;
  if (!left) return;
  applied = "";
  // Where its messages cannot be fetched the page keeps its language, and the next call tries again.
  await activateLocale(detectLocale(storedLocale(), navigator.languages)).catch(() => {
    applied = left;
  });
}

/** For the pages a person lands on once signed out: they speak the browser's own language. */
export async function signedOutLoader() {
  await leaveAccountLanguage();
  return null;
}

export async function sessionGuard({ request: navigation }: LoaderFunctionArgs) {
  try {
    const session = await readSession();
    await applyChosen(session);
    return session;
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
