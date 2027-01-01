import { Trans } from "@lingui/react/macro";
import { type BrandingView, brandingView } from "@shoutory/core/portal/view-model";
import { type ReactNode, useEffect, useState } from "react";
import { authCopy } from "../../auth/auth-copy";
import { AuthFrame } from "../../auth/auth-frame";
import { type ApiError, request } from "../../http/client";
import { BrandProvider } from "../../ui/brand";
import { Button } from "../../ui/button";
import { ErrorPanel } from "../../ui/error-panel";
import { LoadingStatus } from "../../ui/loading-status";
import type { ShareKind, ShareOpen } from "./use-share-open";

const READY_WORDS: Readonly<Record<ShareKind, ReactNode>> = {
  calendar: (
    <Trans id="share.ready.calendar">
      This link shows a calendar of planned posts. It works on one device at a time: opening it here ends it
      on any other.
    </Trans>
  ),
  preview: (
    <Trans id="share.ready.preview">
      This link shows one post for you to read. It opens once: after you press the button, this device is the
      one that can read it.
    </Trans>
  ),
  connect: (
    <Trans id="share.ready.connect">
      This link lets you connect your own account for the team that sent it. It works on every device you open
      it on.
    </Trans>
  ),
};

function ReadyView({ share, kind }: { share: ShareOpen; kind: ShareKind }) {
  const { actions } = share;
  return (
    <div className="flex flex-col gap-5">
      <p>{READY_WORDS[kind]}</p>
      <label className="flex min-h-6 pointer-coarse:min-h-11 items-center gap-3">
        <input
          type="checkbox"
          name="remember"
          checked={share.remember}
          onChange={(event) => share.setRemember(event.target.checked)}
          className="size-5"
        />
        <Trans id="share.remember">Keep me signed in on this device</Trans>
      </label>
      <div>
        <Button
          rank="primary"
          busy={actions.busy === "open"}
          aria-disabled={actions.busy !== null || !actions.online}
          onPress={() => void share.open()}
          data-testid="share-open"
        >
          {kind === "calendar" ? <Trans id="share.open.calendar">Open the calendar</Trans> : null}
          {kind === "preview" ? <Trans id="share.open.preview">Open the post</Trans> : null}
          {kind === "connect" ? <Trans id="share.open.connect">Continue</Trans> : null}
        </Button>
      </div>
    </div>
  );
}

function Message({ children, retry }: { children: ReactNode; retry?: () => void }) {
  return (
    <div className="flex flex-col gap-3">
      <p role="status">{children}</p>
      {retry ? (
        <div>
          <Button onPress={retry}>
            <Trans id="share.retry">Try again</Trans>
          </Button>
        </div>
      ) : null}
    </div>
  );
}

function Failure({ error }: { error: ApiError }) {
  if (error.details?.reason === "no_nonce") return null;
  if (error.code === "too_many_requests")
    return (
      <ErrorPanel
        focusOnMount
        error={error}
        what={<Trans id="share.throttled.what">Too many tries</Trans>}
        meaning={
          <Trans id="share.throttled.meaning">Wait a while, then try again. Nothing was changed.</Trans>
        }
      />
    );
  return <ErrorPanel focusOnMount error={error} {...authCopy("link", error)} />;
}

function Heading({ phase, kind }: { phase: ShareOpen["phase"]; kind: ShareKind }) {
  if (phase === "dead" || phase === "used" || phase === "unavailable")
    return <Trans id="share.heading.link">Your link</Trans>;
  if (kind === "connect") return <Trans id="share.heading.connect">Connect your account</Trans>;
  return kind === "calendar" ? (
    <Trans id="share.heading.calendar">Planned posts</Trans>
  ) : (
    <Trans id="share.heading.preview">A post to read</Trans>
  );
}

function Body({ share, kind }: { share: ShareOpen; kind: ShareKind }) {
  switch (share.phase) {
    case "loading":
      return (
        <LoadingStatus
          shape="detail"
          label={<Trans id="system.loading">Loading</Trans>}
          retry={() => void share.load()}
        />
      );
    case "ready":
      return <ReadyView share={share} kind={kind} />;
    case "dead":
      return (
        <Message>
          <Trans id="share.dead">
            This link no longer works here. It may have ended, been replaced by opening it on another device,
            or never existed. Ask the person who sent it for a new one.
          </Trans>
        </Message>
      );
    case "used":
      return (
        <Message>
          <Trans id="share.used">This link was already opened on another device.</Trans>
        </Message>
      );
    case "unavailable":
      return (
        <Message>
          <Trans id="share.unavailable">
            This link is not available right now. Ask the person who sent it.
          </Trans>
        </Message>
      );
    case "stale":
      return (
        <Message retry={() => void share.load()}>
          <Trans id="share.stale">This page was open too long. Load it again to continue.</Trans>
        </Message>
      );
    case "failed":
      return (
        <Message retry={() => void share.load()}>
          <Trans id="share.failed">We could not load this page. Try again.</Trans>
        </Message>
      );
    case "opened":
      return null;
  }
}

const BRANDING_WAIT_MS = 8000;

// The agency's look, read once the link is open and before the content shows, so nothing moves when it arrives. A read
// that fails, answers something unexpected or takes too long leaves the page as the instance's own: the content's own
// reads tell a link that has ended.
function Branded({ children }: { children: ReactNode }) {
  const [view, setView] = useState<BrandingView | null | "none">(null);
  useEffect(() => {
    let current = true;
    const give = (next: BrandingView | "none") => {
      if (current) setView(next);
    };
    const patience = setTimeout(() => give("none"), BRANDING_WAIT_MS);
    request(brandingView, "/api/share/branding").then(give, () => give("none"));
    return () => {
      current = false;
      clearTimeout(patience);
    };
  }, []);
  if (view === null)
    return <LoadingStatus shape="detail" label={<Trans id="system.loading">Loading</Trans>} />;
  if (view === "none") return <>{children}</>;
  return (
    <BrandProvider view={view} logo="/api/share/branding/logo">
      {children}
    </BrandProvider>
  );
}

/** The page frame of a share link: everything before the content, and the content once the link is open. */
export function ShareGate({
  share,
  kind,
  children,
}: {
  share: ShareOpen;
  kind: ShareKind;
  children: ReactNode;
}) {
  if (share.phase === "opened") return <Branded>{children}</Branded>;
  return (
    <AuthFrame title={<Heading phase={share.phase} kind={kind} />} step={share.phase}>
      <Body share={share} kind={kind} />
      {share.actions.failure ? <Failure error={share.actions.failure} /> : null}
    </AuthFrame>
  );
}
