import { ApiError } from "../http/client";
import { readSession, type Session } from "../session/session";

// A visitor with no session sees the page, not a redirect. It is its own small module so the session read starts with
// the page's code instead of after it.
export async function inviteLoader(): Promise<Session | null> {
  try {
    return await readSession();
  } catch (error) {
    if (error instanceof ApiError && error.state === "session_expired") return null;
    throw error;
  }
}
