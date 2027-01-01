import { Trans } from "@lingui/react/macro";
import { type ReactNode, useCallback, useEffect, useRef, useState } from "react";
import { useSearchParams } from "react-router";
import { z } from "zod";
import { ApiError, httpsAddress, request } from "../../http/client";
import { OfflineBanner, useNeedsServer } from "../../shell/offline-banner";
import { BrandMark } from "../../ui/brand";
import { Button } from "../../ui/button";
import { DirText } from "../../ui/dir-text";
import { ErrorPanel } from "../../ui/error-panel";
import { LoadingStatus } from "../../ui/loading-status";
import { ShareGate } from "./share-gate";
import { useShareOpen } from "./use-share-open";

const PAGE = "/api/share/connect";
export const pageSchema = z.object({
  provider: z.object({ id: z.string(), name: z.string() }),
  instance_host: z.string().nullable(),
  expires_at: z.string(),
});
const startSchema = z.object({ authorize_url: z.string() });
type Page = z.infer<typeof pageSchema>;

// What the client is told when the provider sends them back: a reason and nothing about the workspace or the channel.
const RESULT_WORDS: Readonly<Record<string, ReactNode>> = {
  connected: (
    <Trans id="share.connect.result.connected">
      Your account is connected. It starts working once a member of the team confirms it.
    </Trans>
  ),
  renewed: (
    <Trans id="share.connect.result.renewed">Your account is connected. You can close this page.</Trans>
  ),
  connect_wrong_account: (
    <Trans id="share.connect.result.wrong_account">
      That is not the account the team asked for. Nothing was connected.
    </Trans>
  ),
  connect_start_again: (
    <Trans id="share.connect.result.start_again">
      That attempt ended or was already used. Press Connect to start again.
    </Trans>
  ),
  connect_not_accepted: (
    <Trans id="share.connect.result.not_accepted">
      The server did not accept this sign-in. Press Connect to try again.
    </Trans>
  ),
  connect_refused: (
    <Trans id="share.connect.result.refused">
      This account cannot be connected through this link. Contact the team who sent it.
    </Trans>
  ),
  connect_failed: (
    <Trans id="share.connect.result.failed">We could not finish connecting. Nothing was connected.</Trans>
  ),
  connect_provider_error: (
    <Trans id="share.connect.result.provider_error">
      The platform did not allow the connection. Nothing was connected.
    </Trans>
  ),
  connect_rate_limited: (
    <Trans id="share.connect.result.rate_limited">Too many tries. Wait a while, then try again.</Trans>
  ),
  connect_unavailable: (
    <Trans id="share.connect.result.unavailable">We could not finish connecting right now. Try again.</Trans>
  ),
};

function Result() {
  const [query] = useSearchParams();
  const reason = query.get("reason");
  const words = reason !== null && Object.hasOwn(RESULT_WORDS, reason) ? RESULT_WORDS[reason] : undefined;
  if (words === undefined) return null;
  return (
    <p role="status" data-testid="connect-result" data-reason={reason}>
      {words}
    </p>
  );
}

function StartFailure({ error }: { error: ApiError }) {
  if (error.code === "too_many_requests") {
    return (
      <ErrorPanel
        focusOnMount
        error={error}
        what={<Trans id="share.connect.limited.what">Too many tries</Trans>}
        meaning={<Trans id="share.connect.limited.meaning">Wait a while, then try again.</Trans>}
      />
    );
  }
  return (
    <ErrorPanel
      focusOnMount
      error={error}
      what={<Trans id="share.connect.failed.what">We could not start the connection</Trans>}
      meaning={<Trans id="share.connect.failed.meaning">Nothing was changed. Try again.</Trans>}
    />
  );
}

// The one press: the connect starts once however often the button is pressed, and the browser follows only a secure
// address. The page showing again (the back button) frees the button.
function useStart() {
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<ApiError | null>(null);
  const pressed = useRef(false);
  const release = useCallback(() => {
    pressed.current = false;
    setBusy(false);
  }, []);
  useEffect(() => {
    window.addEventListener("pageshow", release);
    return () => window.removeEventListener("pageshow", release);
  }, [release]);
  const start = () => {
    if (pressed.current) return;
    pressed.current = true;
    setBusy(true);
    setFailure(null);
    request(startSchema, `${PAGE}/start`, { method: "POST", body: {} }).then(
      (answer) => {
        const safe = httpsAddress(answer.authorize_url);
        if (safe === null) {
          release();
          setFailure(new ApiError("invalid_response", 200));
        } else window.location.assign(safe);
      },
      (error: unknown) => {
        release();
        if (!(error instanceof ApiError)) throw error;
        setFailure(error);
      },
    );
  };
  return { start, busy, failure };
}

function Body({ page }: { page: Page }) {
  const { start, busy, failure } = useStart();
  const needsServer = useNeedsServer();
  const name = page.provider.name;
  const host = page.instance_host ?? "";
  return (
    <>
      <Result />
      <p>
        <Trans id="share.connect.about">
          Connecting lets the team publish posts to this account. Nothing is published until a member of the
          team confirms it.
        </Trans>
      </p>
      {page.instance_host === null ? null : (
        <p>
          <Trans id="share.connect.host">
            On <DirText dir="ltr">{host}</DirText>
          </Trans>
        </p>
      )}
      <div>
        <Button rank="primary" data-testid="connect-start" busy={busy} {...needsServer} onPress={start}>
          <Trans id="share.connect.button">Connect {name}</Trans>
        </Button>
      </div>
      {failure ? <StartFailure error={failure} /> : null}
    </>
  );
}

function usePage(onEnded: () => void) {
  const [page, setPage] = useState<Page | null>(null);
  const [failed, setFailed] = useState(false);
  const [version, setVersion] = useState(0);
  useEffect(() => {
    let current = true;
    void version;
    request(pageSchema, PAGE).then(
      (answer) => current && setPage(answer),
      (error: unknown) => {
        if (!(error instanceof ApiError)) throw error;
        if (!current) return;
        if (error.state === "session_expired") onEnded();
        else setFailed(true);
      },
    );
    return () => {
      current = false;
    };
  }, [version, onEnded]);
  const reload = () => {
    setPage(null);
    setFailed(false);
    setVersion((now) => now + 1);
  };
  return { page, failed, reload };
}

function Screen({ onEnded }: { onEnded: () => void }) {
  const { page, failed, reload } = usePage(onEnded);
  return (
    <main id="main" className="mx-auto flex w-full max-w-3xl flex-col gap-5 px-5 py-8">
      <OfflineBanner />
      <BrandMark fallback="Shoutory" />
      <h1 className="font-heading text-2xl">
        <Trans id="share.heading.connect">Connect your account</Trans>
      </h1>
      {failed ? (
        <div className="flex flex-col gap-3" role="alert">
          <p>
            <Trans id="share.failed">We could not load this page. Try again.</Trans>
          </p>
          <div>
            <Button onPress={reload}>
              <Trans id="share.retry">Try again</Trans>
            </Button>
          </div>
        </div>
      ) : page === null ? (
        <LoadingStatus shape="form" label={<Trans id="system.loading">Loading</Trans>} retry={reload} />
      ) : (
        <Body page={page} />
      )}
    </main>
  );
}

export function ShareConnectPage() {
  const probe = useCallback(() => request(pageSchema, PAGE), []);
  const share = useShareOpen("connect", probe);
  const { setPhase } = share;
  const ended = useCallback(() => setPhase("dead"), [setPhase]);
  return (
    <ShareGate share={share} kind="connect">
      <Screen onEnded={ended} />
    </ShareGate>
  );
}
