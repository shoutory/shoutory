import { Trans } from "@lingui/react/macro";
import { type ReactNode, useEffect, useState } from "react";
import { z } from "zod";
import { ApiError, httpsAddress, request } from "../http/client";
import { safeReturnTo } from "../session/return-to";
import { Button } from "../ui/button";
import { ErrorPanel } from "../ui/error-panel";
import { authCopy, SUSPENDED } from "./auth-copy";
import type { useActions } from "./auth-frame";
import { rememberReturn, SocialErrorPage } from "./social";

const offered = z.object({ sso: z.boolean() });
const started = z.object({ url: z.string() });

const WORK_EMAIL = /^[^@\s]+@[^@\s]+\.[^@\s]+$/;
const ASK_AFTER_MS = 400;

// The answer depends on the domain only, never on whether the person exists. A read that fails offers nothing: the
// password form never waits for it.
function useOffer(email: string): boolean {
  const [answer, setAnswer] = useState<{ email: string; offered: boolean } | null>(null);
  useEffect(() => {
    if (!WORK_EMAIL.test(email.trim())) return undefined;
    let current = true;
    const timer = setTimeout(() => {
      request(offered, "/api/auth/sso/discover", {
        method: "POST",
        body: { email: email.trim() },
        envelope: false,
      })
        .then((found) => current && setAnswer({ email, offered: found.sso }))
        .catch(() => current && setAnswer({ email, offered: false }));
    }, ASK_AFTER_MS);
    return () => {
      current = false;
      clearTimeout(timer);
    };
  }, [email]);
  return answer?.email === email && answer.offered;
}

interface EntryProps {
  email: string;
  returnTo: string | null;
  actions: ReturnType<typeof useActions>;
  otherBusy: boolean;
}

/** The company account button of the sign-in page: it appears only for an address whose domain has one. */
export function SsoEntry({ email, returnTo, actions, otherBusy }: EntryProps) {
  const shown = useOffer(email);
  const go = () =>
    actions.run("sso", async () => {
      const answer = await request(started, "/api/auth/sso/start", {
        method: "POST",
        body: { email: email.trim() },
        envelope: false,
      });
      const address = httpsAddress(answer.url);
      if (address === null) throw new ApiError("invalid_response", 200);
      rememberReturn(safeReturnTo(returnTo));
      window.location.assign(address);
    });
  return (
    <>
      <p role="status" className="sr-only" data-testid="sso-announce">
        {shown ? (
          <Trans id="auth.sso.available">
            Sign in with your company account is available for this address.
          </Trans>
        ) : null}
      </p>
      {shown ? (
        <section
          aria-labelledby="sso-heading"
          className="flex flex-col items-start gap-3"
          data-testid="sso-entry"
        >
          <h2 id="sso-heading" className="sr-only">
            <Trans id="auth.sso.heading">Company account</Trans>
          </h2>
          <Button
            data-testid="sso-start"
            busy={actions.busy === "sso"}
            aria-disabled={actions.busy !== null || otherBusy || !actions.online}
            onPress={() => void go()}
          >
            <Trans id="auth.sso.start">Sign in with your company account</Trans>
          </Button>
          {actions.failure ? (
            <ErrorPanel focusOnMount error={actions.failure} {...authCopy("sign-in", actions.failure)} />
          ) : null}
        </section>
      ) : null}
    </>
  );
}

const refused = {
  what: <Trans id="auth.sso.refused.what">Your company account did not accept the sign-in</Trans>,
  meaning: (
    <Trans id="auth.sso.refused.meaning">
      Nothing was changed. Try again, or ask the person who runs it.
    </Trans>
  ),
};

/** The reason words the company sign-in sends to the shared error page, and the words for any other. */
const SSO_REASONS: Record<string, { what: ReactNode; meaning: ReactNode }> = {
  unverified: {
    what: <Trans id="auth.sso.unverified.what">Your company account has not verified this email</Trans>,
    meaning: (
      <Trans id="auth.sso.unverified.meaning">
        Ask the person who runs your company sign-in to verify it, then try again.
      </Trans>
    ),
  },
  address_refused: {
    what: (
      <Trans id="auth.sso.address_refused.what">
        Your company account's email address cannot be used here
      </Trans>
    ),
    meaning: (
      <Trans id="auth.sso.address_refused.meaning">
        Nothing was changed. Ask whoever runs your company's accounts to change the address.
      </Trans>
    ),
  },
  no_access: {
    what: <Trans id="auth.sso.no_access.what">This sign-in does not give you access</Trans>,
    meaning: (
      <Trans id="auth.sso.no_access.meaning">
        Your organization has not made room for this account. Ask an Owner. Nothing was changed.
      </Trans>
    ),
  },
  link_expired: {
    what: <Trans id="auth.sso.expired.what">Your sign-in expired</Trans>,
    meaning: <Trans id="auth.sso.expired.meaning">Start again from the sign-in page.</Trans>,
  },
  unavailable: {
    what: <Trans id="auth.copy.unavailable.what">Shoutory is not reachable right now</Trans>,
    meaning: <Trans id="auth.copy.unavailable.meaning">Nothing was changed. Try again in a moment.</Trans>,
  },
  provider_refused: refused,
  account_suspended: SUSPENDED,
};

export const SsoErrorPage = () => <SocialErrorPage reasons={SSO_REASONS} fallback={refused} />;
