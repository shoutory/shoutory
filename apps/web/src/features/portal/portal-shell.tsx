import { Trans, useLingui } from "@lingui/react/macro";
import { type PortalShell, portalShell } from "@shoutory/core/portal/view-model";
import { createContext, type ReactNode, useContext, useEffect, useMemo, useState } from "react";
import { NavLink, Outlet } from "react-router";
import type { ApiError } from "../../http/client";
import { activateLocale, type Locale } from "../../i18n/i18n";
import { OfflineBanner } from "../../shell/offline-banner";
import { CHOSEN } from "../../shell/page-link";
import { BrandMark, BrandProvider } from "../../ui/brand";
import { Button } from "../../ui/button";
import { DirText } from "../../ui/dir-text";
import { ErrorPanel } from "../../ui/error-panel";
import { LoadingStatus } from "../../ui/loading-status";
import { IP_KEPT_DAYS, readOne, usePortalLoad } from "./portal-data";

// The page of a client: the agency's name, the client's name, a language switch and two places to go, and nothing else.
export interface Identity {
  readonly name: string;
  readonly email: string;
}
interface PortalValue {
  readonly shell: PortalShell;
  /** What the client typed as their name and email, kept for the next decision of this visit. */
  readonly identity: Identity;
  readonly setIdentity: (next: Identity) => void;
}
const PortalContext = createContext<PortalValue | null>(null);

export function usePortal(): PortalValue {
  const value = useContext(PortalContext);
  if (value === null) throw new Error("usePortal outside the portal shell");
  return value;
}

/** The refusal of a read: an ended session says so plainly, anything else can be retried. */
export function PortalFailure({ error, onRetry }: { error: ApiError; onRetry: () => void }) {
  if (error.state === "session_expired") {
    return (
      <section className="flex flex-col gap-3">
        <h1 className="font-heading text-2xl">
          <Trans id="portal.ended.title">This link is no longer active</Trans>
        </h1>
        <p>
          <Trans id="portal.ended.body">
            Nothing more can be done here. Ask the person who sent it for a new link.
          </Trans>
        </p>
      </section>
    );
  }
  return (
    <ErrorPanel
      focusOnMount
      error={error}
      onRetry={onRetry}
      what={<Trans id="portal.failed.what">We could not load this page</Trans>}
      meaning={<Trans id="portal.failed.meaning">Try again. Nothing was changed.</Trans>}
    />
  );
}

// Kept apart from a member's own choice on the same browser.
const LOCALE_KEY = "shoutory.portal.locale";

function chosenLocale(): Locale | null {
  try {
    const stored = localStorage.getItem(LOCALE_KEY);
    return stored === "en" || stored === "ar" ? stored : null;
  } catch (error) {
    if (!(error instanceof DOMException)) throw error;
    return null;
  }
}

function choose(locale: Locale) {
  try {
    localStorage.setItem(LOCALE_KEY, locale);
  } catch (error) {
    // Blocked or full storage is a normal answer: the choice holds for this page only.
    if (!(error instanceof DOMException)) throw error;
  }
  void activateLocale(locale);
}

function LanguageSwitch() {
  const { i18n } = useLingui();
  const other: Locale = i18n.locale === "ar" ? "en" : "ar";
  return (
    <Button data-testid="portal-language" onPress={() => choose(other)}>
      {other === "ar" ? <DirText lang="ar">العربية</DirText> : <DirText lang="en">English</DirText>}
    </Button>
  );
}

const LINK = `min-h-6 pointer-coarse:min-h-11 inline-flex items-center px-3 ${CHOSEN}`;

function Header({ shell }: { shell: PortalShell }) {
  const { t } = useLingui();
  return (
    // On a phone: names and language on one row, the two places under them, so the post starts high on the screen.
    <header className="flex flex-wrap items-center justify-between gap-3 border-b border-border px-5 py-4 max-md:gap-x-3 max-md:gap-y-1 max-md:py-2">
      <div className="flex min-w-0 flex-1 flex-wrap items-center gap-4">
        <BrandMark fallback={null} />
        <div className="flex flex-col">
          <span className="font-heading text-lg">
            <DirText>{shell.workspace_name}</DirText>
          </span>
          <span className="text-sm text-text-muted">
            <DirText>{shell.contact_name}</DirText>
          </span>
        </div>
      </div>
      <nav
        aria-label={t({ id: "portal.nav.label", message: "Your review" })}
        className="flex items-center gap-1 max-md:order-last max-md:w-full"
      >
        <NavLink to="/portal" end className={LINK}>
          <Trans id="portal.nav.waiting">Waiting for you</Trans>
        </NavLink>
        <NavLink to="/portal/decided" className={LINK}>
          <Trans id="portal.nav.decided">Decided</Trans>
        </NavLink>
      </nav>
      <LanguageSwitch />
    </header>
  );
}

function Frame({ shell, children }: { shell: PortalShell; children: ReactNode }) {
  const days = IP_KEPT_DAYS;
  return (
    <div className="flex min-h-dvh flex-col">
      <Header shell={shell} />
      <main id="main" className="mx-auto flex w-full max-w-3xl grow flex-col gap-5 px-5 py-8">
        <OfflineBanner />
        {children}
      </main>
      <footer className="mx-auto w-full max-w-3xl px-5 pb-10 text-sm text-text-muted">
        <Trans id="portal.record_note">
          We record the date and the IP address of your decision for the audit trail, for {days} days.
        </Trans>
      </footer>
    </div>
  );
}

export function PortalShellPage() {
  const { state, reload } = usePortalLoad(() => readOne(portalShell, "/api/portal/shell"), "shell");
  const [identity, setIdentity] = useState<Identity>({ name: "", email: "" });
  const loaded = state.status === "done" ? state.data : null;
  useEffect(() => {
    if (loaded === null) return;
    setIdentity((now) => (now.name === "" ? { ...now, name: loaded.contact_name } : now));
    const leaving = new AbortController();
    void activateLocale(chosenLocale() ?? loaded.locale, leaving.signal);
    return () => leaving.abort();
  }, [loaded]);
  const value = useMemo(() => (loaded ? { shell: loaded, identity, setIdentity } : null), [loaded, identity]);
  if (state.status === "failed") {
    return (
      <main id="main" className="mx-auto flex w-full max-w-3xl flex-col gap-5 px-5 py-10">
        <PortalFailure error={state.error} onRetry={reload} />
      </main>
    );
  }
  if (value === null) {
    return (
      <main id="main" className="mx-auto w-full max-w-3xl px-5 py-10">
        <LoadingStatus shape="detail" label={<Trans id="system.loading">Loading</Trans>} retry={reload} />
      </main>
    );
  }
  return (
    <PortalContext value={value}>
      <BrandProvider view={value.shell.branding} logo="/api/portal/branding/logo">
        <Frame shell={value.shell}>
          <Outlet />
        </Frame>
      </BrandProvider>
    </PortalContext>
  );
}
