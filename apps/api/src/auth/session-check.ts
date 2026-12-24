import type { BetterAuthInstance } from "./auth.js";
import { sessionCookies, withoutForgedSession } from "./cookie.js";
import { refusalFromThrown } from "./error-map.js";

export interface AuthSession {
  readonly id: string;
  readonly userId: string;
  readonly name: string;
  readonly email: string;
  readonly emailVerified: boolean;
  /** Read fresh with the session (the library's cookie cache is off), so a change shows at once. */
  readonly twoFactorEnabled: boolean;
  readonly expiresAt: Date;
}

export interface ResolvedSession {
  readonly session: AuthSession;
  readonly cookies: readonly string[];
}

export type SessionResolver = (headers: Headers) => Promise<ResolvedSession | null>;

export const SESSION_CAP_MS = 30 * 24 * 60 * 60 * 1000;

export interface SessionRules {
  readonly now: () => number;
  /** The end a company sign-in's organization sets on a session it made. */
  readonly ssoCap: (sessionId: string) => Promise<Date | null>;
  /**
   * With mail set, a session of an account nobody confirmed ends: whoever confirms the address takes the account over,
   * so nobody else may be working in it until then.
   */
  readonly confirmedOnly: boolean;
}

/**
 * The session of the person that the headers carry, or none. A session made by a company sign-in also ends at the
 * lifetime of the organization that made it, counted from its creation, whatever the library's own refresh did.
 * A failing database is a 503 (the cause chain is read), never a 401.
 */
export async function readSession(
  library: BetterAuthInstance,
  headers: Headers,
  { now, ssoCap, confirmedOnly }: SessionRules,
): Promise<ResolvedSession | null> {
  try {
    // A page checking when its session ends is not the person's activity, so that check must not extend it.
    const peek = headers.get("x-shoutory-session-peek") === "1";
    const found = await library.api.getSession({
      headers: withoutForgedSession(headers),
      returnHeaders: true,
      ...(peek ? { query: { disableRefresh: true } } : {}),
    });
    if (!found.response) return null;
    const { session, user } = found.response;
    const company = await ssoCap(session.id);
    const limit = Math.min(
      new Date(session.createdAt).getTime() + SESSION_CAP_MS,
      company === null ? Number.POSITIVE_INFINITY : company.getTime(),
    );
    // Written so that an age that cannot be computed (NaN) is over the cap: the check fails closed.
    if (!(now() < limit) || (confirmedOnly && !user.emailVerified)) {
      const context = await library.$context;
      await context.adapter.delete({ model: "session", where: [{ field: "id", value: session.id }] });
      return null;
    }
    return {
      session: {
        id: session.id,
        userId: user.id,
        name: user.name,
        email: user.email,
        emailVerified: user.emailVerified,
        twoFactorEnabled: user.twoFactorEnabled === true,
        // A refresh may push the stored expiry past the cap; what the session reports never does.
        expiresAt: new Date(Math.min(session.expiresAt.getTime(), limit)),
      },
      cookies: sessionCookies(found.headers),
    };
  } catch (error) {
    throw refusalFromThrown(error);
  }
}
