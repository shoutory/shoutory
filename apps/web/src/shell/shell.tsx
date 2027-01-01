import { Trans, useLingui } from "@lingui/react/macro";
import { lazy, Suspense, useEffect, useState } from "react";
import { Link as AriaLink } from "react-aria-components";
import { Link, Navigate, Outlet, useMatch, useParams, useRevalidator, useSearchParams } from "react-router";
import { NotificationBell } from "../features/notifications/bell";
import { RestoreBanner } from "../features/posts/restore-banner";
import { LiveStreamProvider } from "../live/live-stream";
import { MyInvitations } from "../onboarding/my-invitations";
import { UnfinishedSteps, useUnfinishedSteps } from "../onboarding/unfinished-steps";
import { NotFoundPage } from "../pages/system-pages";
import { BANNER_ROOM } from "../ui/banner";
import { DirText } from "../ui/dir-text";
import { EmptyState } from "../ui/empty-state";
import { ErrorPanel } from "../ui/error-panel";
import { LoadingStatus } from "../ui/loading-status";
import { AccountMenu } from "./account-menu";
import { AttentionProvider } from "./attention";
import { AttentionList } from "./attention-list";
import { lastWorkspace, rememberWorkspace } from "./last-workspace";
import { NoticeLine, NoticeProvider } from "./notice";
import { OfflineBanner } from "./offline-banner";
import { MenuButton, Rail } from "./rail";
import { SectionNav } from "./section-nav";
import { useCan, useShellData, useShellWorkspace, type Workspace } from "./shell-data";
import { Switchers } from "./switcher";
import { TodayCard } from "./today-cards";

const HELP_URL = "https://docs.shoutory.com";

// Every signed-in page waits for this file and what it imports. These two are for a person with no workspace and for an
// archived one, so their code is asked for only then.
const Onboarding = lazy(async () => ({ default: (await import("../onboarding/onboarding")).Onboarding }));
const WorkspaceBanners = lazy(async () => ({
  default: (await import("../settings/danger-zone")).WorkspaceBanners,
}));

function ArchiveBanners() {
  const { ws } = useParams();
  const data = useShellData();
  const archived = !("error" in data) && data.workspaces.some((one) => one.id === ws && one.archived_at);
  if (!archived) return null;
  const room = <div aria-hidden="true" data-testid="banner-room" className={BANNER_ROOM} />;
  return (
    <Suspense fallback={room}>
      <WorkspaceBanners />
    </Suspense>
  );
}

// The skip link moves focus into main itself: a hash change alone does not focus it in every browser.
const focusMain = () => document.getElementById("main")?.focus();

function TopBar() {
  const { t } = useLingui();
  const data = useShellData();
  const ws = useShellWorkspace();
  const { revalidate } = useRevalidator();
  const inWorkspace = !("error" in data) && data.workspaces.some((workspace) => workspace.id === ws);
  return (
    // One row at every width: the switcher gives up its room first. Only a failed read's panel may take another line.
    <header
      className={`flex items-center gap-3 border-b border-border bg-surface px-5 py-3 ${"error" in data ? "flex-wrap" : ""}`}
    >
      <MenuButton />
      <span translate="no" className="font-heading text-lg max-sm:sr-only">
        Shoutory
      </span>
      <div className="flex min-w-0 flex-1 items-center gap-3">
        {"error" in data ? (
          <ErrorPanel
            what={
              <Trans id="shell.lists_error.what">We could not load your organizations and workspaces</Trans>
            }
            meaning={
              <Trans id="shell.lists_error.meaning">
                Nothing was changed. The rest of the page still works.
              </Trans>
            }
            error={data.error}
            onRetry={() => void revalidate()}
          />
        ) : (
          <Switchers organizations={data.organizations} workspaces={data.workspaces} />
        )}
      </div>
      {inWorkspace && ws !== undefined ? <NotificationBell key={ws} ws={ws} /> : null}
      <a
        href={HELP_URL}
        target="_blank"
        rel="noopener noreferrer"
        aria-label={t({ id: "shell.help_label", message: "Help (opens in a new tab)" })}
        className="min-h-6 pointer-coarse:min-h-11 link"
      >
        <Trans id="shell.help">Help</Trans>
      </a>
      <AccountMenu />
    </header>
  );
}

// One stream of live updates for the tab and the workspace, shared by the bell and every screen that follows it. A role
// that cannot see the workspace's posts is refused it, so it has none and its screens read again when the window returns.
export function Shell() {
  const ws = useShellWorkspace();
  const canFollow = useCan(ws ?? "", "posts.view");
  const data = useShellData();
  // The start address only picks where to go. A frame drawn here has no workspace, and everything in it would move
  // when the destination's frame replaces it.
  const leaving = useMatch("/") !== null && !("error" in data) && data.workspaces.length > 0;
  if (leaving) return <Outlet />;
  return (
    <LiveStreamProvider workspace={ws} enabled={canFollow}>
      <AttentionProvider asked={!("error" in data) && data.admin === true}>
        <NoticeProvider initial={"error" in data ? null : data.notice}>
          <div className="flex min-h-dvh flex-col lg:grid lg:grid-cols-[auto_1fr] lg:grid-rows-[auto_1fr]">
            <AriaLink
              href="#main"
              onPress={focusMain}
              className="sr-only focus:not-sr-only focus:absolute focus:z-50 focus:bg-surface focus:p-3"
            >
              <Trans id="shell.skip">Skip to main content</Trans>
            </AriaLink>
            <div className="lg:col-span-2">
              <TopBar />
            </div>
            <Rail />
            {/* A section's tabs are navigation, so they stand before the page's content, not inside it. */}
            <div className="flex min-w-0 flex-col">
              <SectionNav />
              <main
                id="main"
                tabIndex={-1}
                className="flex min-w-0 flex-col gap-5 px-5 py-8 pb-20 outline-none md:pb-8 [nav+&]:pt-5"
              >
                <NoticeLine />
                <OfflineBanner />
                <ArchiveBanners />
                <RestoreBanner />
                <Outlet />
              </main>
            </div>
          </div>
        </NoticeProvider>
      </AttentionProvider>
    </LiveStreamProvider>
  );
}

const Welcome = () => (
  <h1 className="font-heading text-2xl">
    <Trans id="shell.welcome">Welcome to Shoutory</Trans>
  </h1>
);

function NoWorkspaces() {
  return (
    <>
      <Welcome />
      <EmptyState
        kind="first-use"
        title={<Trans id="shell.no_workspaces.title">You have no workspaces yet</Trans>}
      >
        <Trans id="shell.no_workspaces.body">
          A workspace holds the channels and posts of one client or brand.
        </Trans>
      </EmptyState>
    </>
  );
}

function AskAnAdmin() {
  return (
    <>
      <Welcome />
      <EmptyState
        kind="first-use"
        title={<Trans id="onboarding.member_title">You are not in a workspace yet</Trans>}
      >
        <Trans id="onboarding.member_body">Ask an admin to invite you, or start your own organization.</Trans>
      </EmptyState>
      <Link to="/?new=1" className="link">
        <Trans id="onboarding.start_own">Start your own organization</Trans>
      </Link>
    </>
  );
}

const StepsLoading = () => (
  <LoadingStatus
    shape="form"
    label={<Trans id="system.loading">Loading</Trans>}
    retry={() => window.location.reload()}
  />
);

export function StartPage() {
  const data = useShellData();
  const [params] = useSearchParams();
  if ("error" in data) return <Welcome />;
  if (data.workspaces.length > 0) {
    // An archived workspace is never the landing while an active one exists; it stays reachable by the switcher.
    const active = data.workspaces.filter((workspace) => !workspace.archived_at);
    const candidates = active.length > 0 ? active : data.workspaces;
    const stored = lastWorkspace();
    const target = candidates.find((workspace) => workspace.id === stored) ?? candidates[0];
    // A person who reaches several clients of the organization lands on all of them, not on one.
    const siblings = active.filter((workspace) => workspace.organization_id === target?.organization_id);
    if (target && target.organization_type !== "personal" && siblings.length > 1) {
      // The list does not say a workspace is waiting for deletion, so the page can send the person back here when the
      // server says the organization is not theirs to see.
      return <Navigate to={`/o/${target.organization_id}`} replace state={{ home: `/w/${target.id}` }} />;
    }
    return <Navigate to={`/w/${target?.id}`} replace />;
  }
  // An organization I own or administer with no workspace is always resumed, `?new` or not: a reload after a failed
  // workspace call must not start a second organization.
  const own = data.organizations.find((org) => org.org_role === "owner" || org.org_role === "admin");
  if (own || params.has("new") || data.organizations.length === 0) {
    return (
      <>
        <MyInvitations />
        <Suspense fallback={<StepsLoading />}>
          <Onboarding resume={own} focusHeading={params.has("new")} />
        </Suspense>
      </>
    );
  }
  return (
    <>
      <MyInvitations />
      <AskAnAdmin />
    </>
  );
}

export function WorkspaceHome() {
  const { ws } = useParams();
  const data = useShellData();
  const current = "error" in data ? undefined : data.workspaces.find((workspace) => workspace.id === ws);
  useEffect(() => {
    if (current) rememberWorkspace(current.id);
  }, [current]);
  if ("error" in data) return <Welcome />;
  if (data.workspaces.length === 0) return <NoWorkspaces />;
  if (!current) return <NotFoundPage />;
  return <Today key={current.id} current={current} />;
}

// An archived workspace is read-only, so nothing is left to set up in it.
const NOTHING_TO_SET_UP: readonly string[] = [];

function Today({ current }: { current: Workspace }) {
  const [answered, setAnswered] = useState(false);
  const permissions = current.archived_at ? NOTHING_TO_SET_UP : current.permissions;
  const setup = useUnfinishedSteps(current.id, permissions);
  // A workspace with no channel has nothing else to show, so the step leads the cards. Otherwise it stands last, so
  // that a card that turns out to have nothing left to say moves no other card.
  const leads = setup.steps.includes("channel");
  const unfinished = <UnfinishedSteps ws={current.id} setup={setup} />;
  // Where it stands is known only once the steps are read, so the cards wait for that too.
  const placed = !setup.allowed || setup.failure !== null || !setup.loading;
  return (
    <>
      <h1 className="font-heading text-2xl" data-testid="workspace-name">
        <DirText>{current.name}</DirText>
      </h1>
      <AttentionList ws={current.id} onAnswered={() => setAnswered(true)} />
      {/* The list above is of unknown length until it answers: what follows loads beside it and waits, hidden, so
          that it is never pushed down. */}
      <div className="flex flex-col gap-5" hidden={!answered || !placed}>
        {leads ? unfinished : null}
        <div className="grid gap-5 md:grid-cols-2">
          {(["next", "recent"] as const).map((list) => (
            <TodayCard
              key={list}
              ws={current.id}
              list={list}
              canCompose={!current.archived_at && current.permissions.includes("posts.edit")}
            />
          ))}
        </div>
        {leads ? null : unfinished}
      </div>
    </>
  );
}
