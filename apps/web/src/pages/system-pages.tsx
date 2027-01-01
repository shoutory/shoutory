import { Trans } from "@lingui/react/macro";
import type { ReactNode } from "react";
import { Link, useParams, useRouteLoaderData, useSearchParams } from "react-router";
import { safeReturnTo, signInPath } from "../session/return-to";
import { isUnknownWorkspace, SHELL_ROUTE_ID, type ShellData } from "../shell/shell-data";
import { Button } from "../ui/button";
import { DirText } from "../ui/dir-text";

// Under the shell the shell owns `main`; a page outside it (sign-in, the error page) keeps its own.
function Page({ title, children }: { title: ReactNode; children: ReactNode }) {
  const Frame = useRouteLoaderData(SHELL_ROUTE_ID) === undefined ? "main" : "div";
  return (
    <Frame
      {...(Frame === "main" ? { id: "main" } : {})}
      className="mx-auto flex max-w-prose flex-col gap-5 px-5 py-10"
    >
      <h1 className="font-heading text-2xl">{title}</h1>
      {children}
    </Frame>
  );
}

const ACTION = "text-link underline";

function HomeLink() {
  return (
    <Link to="/" className={ACTION}>
      <Trans id="system.action.home">Go to the start page</Trans>
    </Link>
  );
}

// The same words for a workspace one was removed from and one that never existed, so neither tells which it is.
function NoAccessPage() {
  return (
    <Page title={<Trans id="system.no_access.title">You cannot open this workspace</Trans>}>
      <p data-testid="not-found">
        <Trans id="system.no_access.body">
          Either you were removed from it, or it does not exist. An owner of the workspace can add you.
        </Trans>
      </p>
      <HomeLink />
    </Page>
  );
}

export function NotFoundPage() {
  const { ws } = useParams();
  const shell = useRouteLoaderData(SHELL_ROUTE_ID) as ShellData | undefined;
  if (shell && isUnknownWorkspace(shell, ws)) return <NoAccessPage />;
  return (
    <Page title={<Trans id="system.not_found.title">Page not found</Trans>}>
      <p data-testid="not-found">
        <Trans id="system.not_found.body">We could not find the page you asked for.</Trans>
      </p>
      <HomeLink />
    </Page>
  );
}

export function ForbiddenPage() {
  return (
    <Page title={<Trans id="system.forbidden.title">You do not have access to this page</Trans>}>
      <p data-testid="forbidden">
        <Trans id="system.forbidden.body">
          Nothing was changed. Ask an owner or admin of the workspace to give you access.
        </Trans>
      </p>
      <HomeLink />
    </Page>
  );
}

export function SessionExpiredPage() {
  const [params] = useSearchParams();
  const back = safeReturnTo(params.get("return-to"));
  return (
    <Page title={<Trans id="system.session_expired.title">Your session has ended</Trans>}>
      <p>
        <Trans id="system.session_expired.body">
          Changes you had not saved are not kept. Sign in again to continue where you were.
        </Trans>
      </p>
      <Link to={signInPath(back)} className={ACTION}>
        <Trans id="system.session_expired.action">Sign in again</Trans>
      </Link>
    </Page>
  );
}

function ReloadButton() {
  return (
    <div>
      <Button rank="primary" onPress={() => window.location.reload()}>
        <Trans id="system.maintenance.action">Reload the page</Trans>
      </Button>
    </div>
  );
}

export function MaintenancePage() {
  return (
    <Page title={<Trans id="system.maintenance.title">Shoutory is not reachable right now</Trans>}>
      <p>
        <Trans id="system.maintenance.body">
          Content you already saved is not affected. Wait a moment, then reload the page.
        </Trans>
      </p>
      <ReloadButton />
    </Page>
  );
}

/** A fault of the page in the browser: the server said nothing wrong. */
export function PageFailurePage() {
  return (
    <Page title={<Trans id="system.page_failure.title">This page stopped working</Trans>}>
      <p>
        <Trans id="system.page_failure.body">
          Something failed in the browser. What you saved is not affected. Reload the page; if it happens
          again, update the browser.
        </Trans>
      </p>
      <ReloadButton />
    </Page>
  );
}

export function StartupFailurePage({ requestId }: { requestId?: string | undefined }) {
  return (
    <Page title={<Trans id="system.startup_failure.title">Shoutory did not start correctly</Trans>}>
      <p>
        <Trans id="system.startup_failure.body">
          The server answered with an error, so nothing was loaded and nothing was changed. If you run this
          server, check its logs; otherwise ask the person who does.
        </Trans>
      </p>
      {requestId ? (
        <details>
          <summary className="pointer-coarse:min-h-11">
            <Trans id="system.startup_failure.details">Details</Trans>
          </summary>
          <Trans id="system.startup_failure.reference">Reference</Trans>{" "}
          <DirText dir="ltr">{requestId}</DirText>
        </details>
      ) : null}
    </Page>
  );
}
