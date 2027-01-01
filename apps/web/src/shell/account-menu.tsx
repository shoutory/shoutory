import { Trans, useLingui } from "@lingui/react/macro";
import { useRef, useState } from "react";
import { Dialog, DialogTrigger, Popover } from "react-aria-components";
import { Link, useNavigate, useRouteLoaderData } from "react-router";
import { z } from "zod";
import { forgetInvitations } from "../auth/invitation-token";
import { forgetKeptWords } from "../features/composer/kept-words";
import { ApiError, request } from "../http/client";
import { SESSION_ROUTE_ID, type Session } from "../session/session";
import { Avatar, personPicture } from "../ui/avatar";
import { Button } from "../ui/button";
import { DirText } from "../ui/dir-text";
import { ErrorPanel } from "../ui/error-panel";
import { Named } from "../ui/tooltip";
import { PHONE, useMediaQuery } from "../ui/use-media-query";
import { AttentionDot } from "./attention";
import { forgetWorkspace } from "./last-workspace";
import { useOnline } from "./offline-banner";
import { useShellData } from "./shell-data";
import { ShortcutsDialog } from "./shortcuts";

function useSignOut() {
  const navigate = useNavigate();
  const session = useRouteLoaderData(SESSION_ROUTE_ID) as Session | undefined;
  const [signingOut, setSigningOut] = useState(false);
  const [failure, setFailure] = useState<ApiError | null>(null);

  // No guard against a second press or being offline: an aria-disabled Button passes no handler on.
  async function signOut() {
    setSigningOut(true);
    setFailure(null);
    let signedOut = true;
    try {
      await request(z.object({ success: z.boolean() }), "/api/auth/sign-out", {
        method: "POST",
        body: {},
        envelope: false,
      });
    } catch (error) {
      // An ended session is already signed out; anything else keeps the user in and says so.
      if (!(error instanceof ApiError)) throw error;
      signedOut = error.state === "session_expired";
      if (!signedOut) setFailure(error);
    } finally {
      setSigningOut(false);
    }
    if (signedOut) {
      forgetWorkspace();
      forgetKeptWords(session?.user.id);
      forgetInvitations();
      await navigate("/sign-in");
    }
  }
  return { signOut, signingOut, failure };
}

/** In the top bar, and on a phone, where the bar has no room for it, in the account menu. */
export function HelpLink({ onClick }: { onClick?: () => void }) {
  const { t } = useLingui();
  return (
    <a
      href="https://docs.shoutory.com"
      target="_blank"
      rel="noopener noreferrer"
      aria-label={t({ id: "shell.help_label", message: "Help (opens in a new tab)" })}
      onClick={onClick}
      className="min-h-6 pointer-coarse:min-h-11 link-alone"
    >
      <Trans id="shell.help">Help</Trans>
    </a>
  );
}

export function AccountMenu() {
  const { t } = useLingui();
  const phone = useMediaQuery(PHONE);
  const session = useRouteLoaderData<Session>(SESSION_ROUTE_ID);
  const online = useOnline();
  const data = useShellData();
  const admin = !("error" in data) && data.admin === true;
  const [open, setOpen] = useState(false);
  const [shortcuts, setShortcuts] = useState(false);
  const opener = useRef<HTMLButtonElement>(null);
  const { signOut, signingOut, failure } = useSignOut();
  // A person who gave no name stands under the first letter of their address.
  const person = session?.user.name || session?.user.email || "";
  const unavailable = signingOut || !online;
  const reason = signingOut
    ? t({ id: "shell.signing_out", message: "Signing out" })
    : t({ id: "shell.sign_out_offline", message: "You are offline. Signing out needs the server." });
  return (
    <>
      <DialogTrigger isOpen={open} onOpenChange={setOpen}>
        <Named name={t({ id: "shell.account", message: "Account" })}>
          <Button data-testid="account-menu" ref={opener} alone className="relative">
            <Avatar name={person} src={personPicture(session?.user.avatarAt ?? null)} size={24} />
            <span className="sr-only">
              <Trans id="shell.account">Account</Trans>
            </span>
            {admin ? (
              <span className="absolute top-0 end-0 flex">
                <AttentionDot />
              </span>
            ) : null}
          </Button>
        </Named>
        <Popover className="rounded-md border border-border bg-surface p-5 shadow-lg">
          <Dialog
            aria-label={t({ id: "shell.account", message: "Account" })}
            className="flex flex-col gap-3 outline-none"
          >
            {session ? (
              <span>
                <DirText dir="ltr">{session.user.email}</DirText>
              </span>
            ) : null}
            <Link to="/account/profile" onClick={() => setOpen(false)} className="link-alone">
              <Trans id="shell.profile">Profile</Trans>
            </Link>
            <Link to="/account/security" onClick={() => setOpen(false)} className="link-alone">
              <Trans id="shell.security">Security</Trans>
            </Link>
            <Link to="/account/connected-apps" onClick={() => setOpen(false)} className="link-alone">
              <Trans id="connected_apps.title">Connected apps</Trans>
            </Link>
            <Link to="/account/data" onClick={() => setOpen(false)} className="link-alone">
              <Trans id="account.data.title">Your data</Trans>
            </Link>
            <Link to="/about" onClick={() => setOpen(false)} className="link-alone">
              <Trans id="system.about.link">About Shoutory</Trans>
            </Link>
            {phone ? <HelpLink onClick={() => setOpen(false)} /> : null}
            {admin ? (
              <Link to="/admin" data-testid="nav-admin" onClick={() => setOpen(false)} className="link-alone">
                <Trans id="shell.nav.admin">Admin</Trans>
                <AttentionDot />
              </Link>
            ) : null}
            <Button
              data-testid="shortcuts-open"
              onPress={() => {
                setOpen(false);
                // The list gives focus back to what held it when it opened; the menu button inside goes away.
                opener.current?.focus();
                setShortcuts(true);
              }}
            >
              <Trans id="shell.shortcuts.open">Keyboard shortcuts</Trans>
            </Button>
            <Button
              aria-disabled={unavailable}
              busy={signingOut}
              {...(unavailable ? { reason } : {})}
              onPress={signOut}
            >
              <Trans id="shell.sign_out">Sign out</Trans>
            </Button>
            {failure ? (
              <ErrorPanel
                what={<Trans id="shell.sign_out_failed.what">We could not sign you out</Trans>}
                meaning={<Trans id="shell.sign_out_failed.meaning">You are still signed in.</Trans>}
                error={failure}
              />
            ) : null}
          </Dialog>
        </Popover>
      </DialogTrigger>
      <ShortcutsDialog isOpen={shortcuts} onOpenChange={setShortcuts} />
    </>
  );
}
