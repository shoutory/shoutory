import { Trans } from "@lingui/react/macro";
import { type ReactNode, useEffect, useState } from "react";
import { Link, useNavigate, useSearchParams } from "react-router";
import { type ZodType, z } from "zod";
import { useLoad } from "../account/use-load";
import { ApiError, httpsAddress, request } from "../http/client";
import { followReturn, safeReturnTo } from "../session/return-to";
import { Button } from "../ui/button";
import { DirText } from "../ui/dir-text";
import { ErrorPanel } from "../ui/error-panel";
import { LoadingStatus } from "../ui/loading-status";
import { authCopy } from "./auth-copy";
import { AuthFrame, useActions } from "./auth-frame";

const providers = z.array(z.object({ id: z.string(), name: z.string() }));
export type SocialProvider = z.infer<typeof providers>[number];
const started = z.object({ url: z.string() });

const SOCIAL_PROVIDERS_PATH = "/api/auth/social/providers";
// The two social routes answer without the `{data}` envelope, like the other routes of the sign-in library.
export const readBare = <T,>(schema: ZodType<T>, path: string) => request(schema, path, { envelope: false });

// A public list never ends a session; a 401 here is a failed read, so the sign-in page is not sent to itself.
const readPublic = <T,>(schema: ZodType<T>, path: string) =>
  readBare(schema, path).catch((error: unknown) => {
    if (error instanceof ApiError && error.state === "session_expired") {
      throw new ApiError("invalid_response", 200);
    }
    throw error;
  });

/** The providers the operator switched on. A list that cannot be read offers none: the password form never waits for it. */
export function useSocialProviders() {
  return useLoad(providers, SOCIAL_PROVIDERS_PATH, 0, readPublic);
}

const RETURN_KEY = "shoutory.social-return";

// Only this browser tab knows where the person was going; the server sends every return to the same page. Storage can
// be unavailable (a private window), and then the person lands on the start page.
export function rememberReturn(path: string): void {
  try {
    sessionStorage.setItem(RETURN_KEY, path);
  } catch (error) {
    if (!(error instanceof DOMException)) throw error;
  }
}

export function takeReturn(): string | null {
  try {
    const stored = sessionStorage.getItem(RETURN_KEY);
    sessionStorage.removeItem(RETURN_KEY);
    return stored;
  } catch (error) {
    if (error instanceof DOMException) return null;
    throw error;
  }
}

/**
 * Sends the browser to the provider's page, and keeps `destination` for the return. Nothing is shown as done until
 * the provider sends the person back.
 */
export function useProviderRedirect(
  path: "/api/auth/social/start" | "/api/auth/social/link",
  destination: string,
  around: <T>(call: () => Promise<T>) => Promise<T> = (call) => call(),
) {
  const actions = useActions();
  const go = (provider: string) =>
    actions.run(provider, async () => {
      const answer = await around(() =>
        request(started, path, { method: "POST", body: { provider }, envelope: false }),
      );
      const address = httpsAddress(answer.url);
      if (address === null) throw new ApiError("invalid_response", 200);
      rememberReturn(destination);
      window.location.assign(address);
    });
  return { go, busy: actions.busy, failure: actions.failure, online: actions.online };
}

export function ProviderButton({
  provider,
  busy,
  unavailable,
  onPress,
  kind,
}: {
  provider: SocialProvider;
  busy: boolean;
  unavailable: boolean;
  onPress: () => void;
  kind: "continue" | "link";
}) {
  const { id, name } = provider;
  return (
    <Button data-testid={`social-${id}`} busy={busy} aria-disabled={unavailable} onPress={onPress}>
      {kind === "link" ? (
        <Trans id="account.social.link">
          Link <DirText>{name}</DirText>
        </Trans>
      ) : (
        <Trans id="auth.social.continue">
          Continue with <DirText>{name}</DirText>
        </Trans>
      )}
    </Button>
  );
}

export function SocialButtons({ returnTo }: { returnTo: string | null }) {
  const { state: list } = useSocialProviders();
  const start = useProviderRedirect("/api/auth/social/start", safeReturnTo(returnTo));
  if (list.status === "failed" || (list.status === "done" && list.data.length === 0)) return null;
  if (list.status === "loading")
    return (
      <LoadingStatus shape="rows" label={<Trans id="system.loading">Loading</Trans>} reserve="min-h-24" />
    );
  return (
    <section
      aria-labelledby="social-heading"
      className="flex min-h-24 flex-col items-start gap-3"
      data-testid="social-buttons"
    >
      <h2 id="social-heading" className="text-sm font-medium">
        <Trans id="auth.social.heading">Or sign in with</Trans>
      </h2>
      {list.data.map((provider) => (
        <ProviderButton
          key={provider.id}
          provider={provider}
          busy={start.busy === provider.id}
          unavailable={start.busy !== null || !start.online}
          onPress={() => void start.go(provider.id)}
          kind="continue"
        />
      ))}
      {start.failure ? (
        <ErrorPanel focusOnMount error={start.failure} {...authCopy("sign-in", start.failure)} />
      ) : null}
    </section>
  );
}

const REASONS: Record<string, { what: ReactNode; meaning: ReactNode }> = {
  unverified: {
    what: <Trans id="auth.social.unverified.what">That email is not verified with the provider</Trans>,
    meaning: (
      <Trans id="auth.social.unverified.meaning">
        Verify the email address there and try again, or sign in another way.
      </Trans>
    ),
  },
  address_refused: {
    what: <Trans id="auth.social.address_refused.what">This email address cannot be used here</Trans>,
    meaning: (
      <Trans id="auth.social.address_refused.meaning">
        Nothing was changed. Use an account with another email address.
      </Trans>
    ),
  },
  not_linked: {
    what: <Trans id="auth.social.not_linked.what">That sign-in could not be connected to an account</Trans>,
    meaning: (
      <Trans id="auth.social.not_linked.meaning">
        If you already have an account with this email, confirm the email with the link we sent you or reset
        your password, then try again.
      </Trans>
    ),
  },
  closed: {
    what: <Trans id="auth.social.closed.what">Sign-up is closed on this installation</Trans>,
    meaning: <Trans id="auth.social.closed.meaning">Ask the person who runs it for an invitation.</Trans>,
  },
  state: {
    what: <Trans id="auth.social.state.what">Your sign-in expired</Trans>,
    meaning: <Trans id="auth.social.state.meaning">Start again from the sign-in page.</Trans>,
  },
  denied: {
    what: <Trans id="auth.social.denied.what">The sign-in was cancelled</Trans>,
    meaning: <Trans id="auth.social.denied.meaning">Nothing was changed.</Trans>,
  },
  throttled: {
    what: <Trans id="auth.copy.too_many.what">Too many attempts</Trans>,
    meaning: <Trans id="auth.copy.too_many.meaning">Try again in a few minutes.</Trans>,
  },
  unavailable: {
    what: <Trans id="auth.copy.unavailable.what">Shoutory is not reachable right now</Trans>,
    meaning: <Trans id="auth.copy.unavailable.meaning">Nothing was changed. Try again in a moment.</Trans>,
  },
};
const REFUSED = {
  what: <Trans id="auth.social.refused.what">The provider did not accept the sign-in</Trans>,
  meaning: (
    <Trans id="auth.social.refused.meaning">Nothing was changed. Try again, or sign in another way.</Trans>
  ),
};

/** Where the server sends the browser after a provider sign-in or link has succeeded. */
export function SocialDonePage() {
  const navigate = useNavigate();
  const [shown, setShown] = useState(false);
  useEffect(() => {
    setShown(true);
    void followReturn((to) => navigate(to, { replace: true }), safeReturnTo(takeReturn()));
  }, [navigate]);
  return (
    <AuthFrame title={<Trans id="auth.social.done.title">Finishing up</Trans>}>
      <p role="status">{shown ? <Trans id="auth.social.done.body">One moment.</Trans> : null}</p>
    </AuthFrame>
  );
}

/** Where the server sends the browser when the provider flow failed; only a reason word arrives, never text. */
export function SocialErrorPage({
  reasons = REASONS,
  fallback = REFUSED,
}: {
  reasons?: Record<string, { what: ReactNode; meaning: ReactNode }>;
  fallback?: { what: ReactNode; meaning: ReactNode };
}) {
  const [params] = useSearchParams();
  const words = reasons[params.get("reason") ?? ""] ?? fallback;
  return (
    <AuthFrame title={<Trans id="auth.social.error.title">We could not sign you in</Trans>}>
      <ErrorPanel focusOnMount {...words} />
      <Link to="/sign-in" className="min-h-6 pointer-coarse:min-h-11 self-start text-link underline">
        <Trans id="auth.social.error.back">Back to sign in</Trans>
      </Link>
    </AuthFrame>
  );
}
