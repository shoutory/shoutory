import { useEffect, useState } from "react";
import { usePrintedToken } from "./link-token";

const KEYS = { workspace: "shoutory.invite", organization: "shoutory.org-invite" } as const;
export type InvitationKind = keyof typeof KEYS;

// Storage can be unavailable (a private window): the token then lasts as long as the page does.
function inStorage<T>(work: () => T, without: T): T {
  try {
    return work();
  } catch (error) {
    if (error instanceof DOMException) return without;
    throw error;
  }
}

/**
 * The token of the invitation this tab opened: the fragment's, else the one kept from it, so it survives a sign-in and
 * stands in no address while the person is away.
 */
export function useInvitationToken(kind: InvitationKind): string {
  const printed = usePrintedToken();
  const key = KEYS[kind];
  // Read once, so that forgetting it does not change the page that is showing it.
  const [kept] = useState(() => inStorage(() => sessionStorage.getItem(key), null));
  useEffect(() => {
    if (printed !== null) inStorage(() => sessionStorage.setItem(key, printed), undefined);
  }, [key, printed]);
  return printed ?? kept ?? "";
}

// Only the shape the server takes, so that a fragment that was never a token cannot fail a sign-up.
const TOKEN_SHAPE = /^[A-Za-z0-9_-]{1,128}$/;

/** The token of an invitation this tab opened, of a workspace before an organization. */
export function keptInvitationToken(): string | undefined {
  return Object.values(KEYS)
    .map((key) => inStorage(() => sessionStorage.getItem(key), null))
    .find((token): token is string => token !== null && TOKEN_SHAPE.test(token));
}

/** For an invitation that is used up, and for a sign out: nothing is kept for whoever comes next. */
export function forgetInvitations(...kinds: InvitationKind[]): void {
  const gone = kinds.length > 0 ? kinds : (Object.keys(KEYS) as InvitationKind[]);
  inStorage(() => {
    for (const kind of gone) sessionStorage.removeItem(KEYS[kind]);
  }, undefined);
}
