import { Trans, useLingui } from "@lingui/react/macro";
import { lazy, Suspense, useContext, useEffect, useState } from "react";
import { Link as AriaLink } from "react-aria-components";
import {
  Link,
  matchRoutes,
  Navigate,
  NavLink,
  Outlet,
  UNSAFE_DataRouterContext,
  useMatch,
  useParams,
  useRevalidator,
  useSearchParams,
} from "react-router";
import { NotificationBell } from "../features/notifications/bell";
import { RestoreBanner } from "../features/posts/restore-banner";
import { LiveStreamProvider } from "../live/live-stream";
import { MyInvitations } from "../onboarding/my-invitations";
import { UnfinishedSteps } from "../onboarding/unfinished-steps";
import { NotFoundPage } from "../pages/system-pages";
import { isChunkFailure } from "../stale-chunk";
import { BANNER_ROOM } from "../ui/banner";
import { DirText } from "../ui/dir-text";
import { EmptyState } from "../ui/empty-state";
import { ErrorPanel } from "../ui/error-panel";
import { LoadingStatus } from "../ui/loading-status";
import { AccountMenu } from "./account-menu";
import { AttentionDot, AttentionProvider } from "./attention";
import { AttentionList } from "./attention-list";
import { lastWorkspace, rememberWorkspace } from "./last-workspace";
import { type MoreLink, MoreMenu } from "./more-menu";
import { NoticeLine, NoticeProvider } from "./notice";
import { OfflineBanner } from "./offline-banner";
import {
  type ShellData,
  useAiWriting,
  useCan,
  useCanEditPosts,
  useCanOpenShareLinks,
  useShellData,
  useShellWorkspace,
} from "./shell-data";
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

const NAV_LINK = "min-h-6 pointer-coarse:min-h-11 link";

interface RailLink extends MoreLink {
  /** Kept in the bottom bar below 768 px; every other link is in More there. */
  readonly bar?: true;
  readonly end?: true;
}

const own = (to: string, key: string, label: string, flags: Partial<RailLink> = {}): RailLink => ({
  key,
  to,
  label,
  ...flags,
});

function useWorkspaceLinks(
  ws: string,
  { canCompose, canAudit }: { canCompose: boolean; canAudit: boolean },
): RailLink[] {
  const { t } = useLingui();
  const here = (path: string) => `/w/${ws}${path}`;
  return [
    own(here(""), "home", t({ id: "shell.nav.home", message: "Home" }), { bar: true, end: true }),
    own(here("/channels"), "channels", t({ id: "shell.nav.channels", message: "Channels" })),
    own(here("/posts"), "posts", t({ id: "posts.title", message: "Posts" }), { bar: true, end: true }),
    ...(canCompose
      ? [
          own(here("/posts/new"), "new-post", t({ id: "posts.new", message: "New post" }), {
            bar: true,
            end: true,
          }),
        ]
      : []),
    // Not in the bottom bar: with a fourth link the bar needs a second row at 320 px.
    own(here("/calendar"), "calendar", t({ id: "shell.nav.calendar", message: "Calendar" })),
    own(here("/board"), "board", t({ id: "shell.nav.board", message: "Board" })),
    own(here("/labels"), "labels", t({ id: "shell.nav.labels", message: "Labels" })),
    own(here("/utm-presets"), "utm-presets", t({ id: "shell.nav.utm_presets", message: "UTM presets" })),
    own(here("/campaigns"), "campaigns", t({ id: "shell.nav.campaigns", message: "Campaigns" })),
    own(here("/queues"), "queues", t({ id: "shell.nav.queues", message: "Queues" })),
    own(here("/recurring"), "recurring", t({ id: "shell.nav.recurring", message: "Recurring posts" })),
    own(here("/import"), "import", t({ id: "shell.nav.import", message: "Import" })),
    own(here("/rss"), "rss", t({ id: "shell.nav.rss", message: "Feeds" })),
    own(here("/evergreen"), "evergreen", t({ id: "shell.nav.evergreen", message: "Evergreen" })),
    own(here("/ideas"), "ideas", t({ id: "shell.nav.ideas", message: "Ideas" })),
    own(
      here("/notifications"),
      "notifications",
      t({ id: "shell.nav.notifications", message: "Notifications" }),
    ),
    own(here("/media"), "media", t({ id: "shell.nav.media", message: "Media" })),
    ...(canAudit
      ? [own(here("/settings/audit"), "audit", t({ id: "audit.title", message: "Audit log" }))]
      : []),
  ];
}

// Approval is for workspaces of a shared organization: whoever can read posts sees the inbox, whoever manages settings
// the policy and the roles, and whoever manages the portal or the client links the share links.
function useApprovalLinks(
  ws: string,
  can: { canView: boolean; canManage: boolean; canShare: boolean },
): RailLink[] {
  const { t } = useLingui();
  return [
    ...(can.canView
      ? [own(`/w/${ws}/approvals`, "approvals", t({ id: "approval.inbox.title", message: "Approvals" }))]
      : []),
    ...(can.canManage
      ? [
          own(
            `/w/${ws}/settings/approval-policy`,
            "approval-policy",
            t({ id: "approval.title", message: "Approval policy" }),
          ),
        ]
      : []),
    ...(can.canShare
      ? [
          own(
            `/w/${ws}/settings/share-links`,
            "share-links",
            t({ id: "share_links.title", message: "Share links" }),
          ),
        ]
      : []),
    ...(can.canManage
      ? [own(`/w/${ws}/settings/roles`, "roles", t({ id: "roles.title", message: "Roles" }))]
      : []),
  ];
}

// The last links of a workspace: export for whoever holds the export code, deleting the workspace for its Owner, and
// Settings for everyone.
function useWorkspaceTailLinks(ws: string | undefined): RailLink[] {
  const { t } = useLingui();
  const canExport = useCan(ws ?? "", "data.export");
  const canDelete = useCan(ws ?? "", "workspace.danger");
  const canDevelop = useCan(ws ?? "", "developers.manage");
  // The agents page also holds the AI keys, which settings.manage opens, and, while the writing features are on, the
  // words to avoid, which every reader of the workspace sees.
  const canManageAi = useCan(ws ?? "", "settings.manage");
  const canRead = useCan(ws ?? "", "posts.view");
  const writes = useAiWriting(ws ?? "");
  if (!ws) return [];
  return [
    ...(canDevelop
      ? [
          own(`/w/${ws}/settings/developers`, "developers", t({ id: "start.title", message: "Developers" })),
          own(`/w/${ws}/settings/api-keys`, "api-keys", t({ id: "api_keys.title", message: "API keys" })),
          own(
            `/w/${ws}/settings/oauth-apps`,
            "oauth-apps",
            t({ id: "oauth_apps.title", message: "OAuth apps" }),
          ),
          own(`/w/${ws}/settings/webhooks`, "webhooks", t({ id: "webhooks.title", message: "Webhooks" })),
        ]
      : []),
    ...(canDevelop || canManageAi || (canRead && writes)
      ? [
          own(
            `/w/${ws}/settings/agents`,
            "agents",
            t({ id: "agents.policy.title", message: "Agents and AI" }),
          ),
        ]
      : []),
    ...(canDevelop
      ? [
          own(
            `/w/${ws}/settings/request-log`,
            "request-log",
            t({ id: "request_log.title", message: "Request log" }),
          ),
        ]
      : []),
    ...(canExport
      ? [own(`/w/${ws}/settings/data`, "data", t({ id: "data_export.title", message: "Data export" }))]
      : []),
    ...(canDelete
      ? [own(`/w/${ws}/settings/danger`, "danger", t({ id: "danger.title", message: "Delete workspace" }))]
      : []),
    own(`/w/${ws}/settings/general`, "settings", t({ id: "shell.nav.settings", message: "Settings" })),
  ];
}

// The organization links of a shared organization. All clients is for a person who reaches several of its clients or
// owns or administers it: the server answers not-found to anyone else. Clients, Billing and the audit log are for a
// person with a seat in the organization (its owners and admins read the audit log); one who only holds a seat in a
// workspace sees All clients alone.
function useOrganizationLinks(
  lists: Extract<ShellData, { organizations: unknown }> | undefined,
  orgId: string | undefined,
): RailLink[] {
  const { t } = useLingui();
  const org = lists?.organizations.find((candidate) => candidate.id === orgId);
  const type = org?.type ?? lists?.workspaces.find((w) => w.organization_id === orgId)?.organization_type;
  if (!lists || type === undefined || type === "personal") return [];
  const admin = org?.org_role === "owner" || org?.org_role === "admin";
  const reaches = lists.workspaces.filter((w) => w.organization_id === orgId && !w.archived_at).length;
  const all = admin || reaches > 1;
  return [
    ...(all
      ? [
          own(`/o/${orgId}`, "all-clients", t({ id: "all_clients.title", message: "All clients" }), {
            end: true,
          }),
        ]
      : []),
    ...(org
      ? [
          own(`/o/${orgId}/clients`, "clients", t({ id: "shell.nav.clients", message: "Clients" })),
          own(`/o/${orgId}/billing`, "billing", t({ id: "shell.nav.billing", message: "Billing" })),
        ]
      : []),
    ...(admin
      ? [
          own(
            `/o/${orgId}/members`,
            "org-members",
            t({ id: "shell.nav.org_members", message: "Organization members" }),
          ),
          own(
            `/o/${orgId}/audit`,
            "org-audit",
            t({ id: "audit.org.title", message: "Organization audit log" }),
          ),
          own(`/o/${orgId}/ai-keys`, "ai-keys", t({ id: "ai.keys.title", message: "AI keys" })),
        ]
      : []),
    ...(org?.org_role === "owner"
      ? [own(`/o/${orgId}/data`, "org-data", t({ id: "org_data.title", message: "Organization data" }))]
      : []),
  ];
}

// The links in the order of the side rail. New post is offered only to a role that may edit posts, the organization
// links to a shared organization, Members to a workspace of one, and Admin to an instance admin.
function useRailLinks(): RailLink[] {
  const { org } = useParams();
  const ws = useShellWorkspace();
  const { t } = useLingui();
  const data = useShellData();
  // Every hook is asked on every page; outside a workspace what it answers is not shown.
  const id = ws ?? "";
  const canCompose = useCanEditPosts(id);
  const canManage = useCan(id, "settings.manage");
  const canView = useCan(id, "posts.view");
  const canShare = useCanOpenShareLinks(id);
  const canAudit = useCan(id, "audit.read");
  const tail = useWorkspaceTailLinks(ws);
  const lists = "error" in data ? undefined : data;
  const current = lists?.workspaces.find((workspace) => workspace.id === ws);
  const orgId = org ?? current?.organization_id;
  const workspaceRail = useWorkspaceLinks(id, { canCompose, canAudit });
  const organizationRail = useOrganizationLinks(lists, orgId);
  const approvalRail = useApprovalLinks(id, { canView, canManage, canShare });
  return [
    ...(ws ? workspaceRail : []),
    ...organizationRail,
    // A personal organization has none of those links; its owner still adds model servers.
    ...(lists?.organizations.some(
      (one) => one.id === orgId && one.type === "personal" && one.can_add_ai_servers,
    )
      ? [own(`/o/${orgId}/ai-keys`, "ai-keys", t({ id: "ai.keys.title", message: "AI keys" }))]
      : []),
    ...(current && current.organization_type !== "personal"
      ? [own(`/w/${ws}/settings/members`, "members", t({ id: "shell.nav.members", message: "Members" }))]
      : []),
    ...(lists?.admin === true
      ? [own("/admin", "admin", t({ id: "shell.nav.admin", message: "Admin" }), { mark: <AttentionDot /> })]
      : []),
    ...(ws && canManage
      ? [
          own(
            `/w/${ws}/settings/link-shortener`,
            "link-shortener",
            t({ id: "shell.nav.link_shortener", message: "Link shortener" }),
          ),
        ]
      : []),
    ...(ws && current && current.organization_type !== "personal" ? approvalRail : []),
    ...tail,
  ];
}

// A link to a page that loads its code when opened starts that download as soon as the pointer or the keyboard reaches
// it, so the click finds it loaded. React Router's own prefetch belongs to its framework mode and is absent here.
function usePrefetch() {
  const router = useContext(UNSAFE_DataRouterContext)?.router;
  return (to: string) => {
    const lazy = matchRoutes(router?.routes ?? [], to)?.at(-1)?.route.lazy;
    if (typeof lazy !== "function") return;
    lazy().catch((error: unknown) => {
      // The click that follows asks again and reaches the error page, so a failed prefetch is not reported twice.
      if (!isChunkFailure(error)) throw error;
    });
  };
}

// Below 768 px the bar is one row: Home, Posts, New post and More, with the other links in the menu. At 768 px and above
// every link is in the side rail, as before.
function Rail() {
  const { t } = useLingui();
  const links = useRailLinks();
  const prefetch = usePrefetch();
  return (
    <nav
      aria-label={t({ id: "shell.nav_label", message: "Main navigation" })}
      className="fixed inset-x-0 bottom-0 z-30 flex flex-wrap items-center gap-x-4 gap-y-1 border-t border-border bg-surface px-5 py-3 max-md:min-h-(--bottom-bar) md:static md:flex-col md:items-stretch md:border-t-0 md:border-e"
    >
      {links.map((link) => (
        <NavLink
          key={link.key}
          to={link.to}
          data-testid={`nav-${link.key}`}
          {...(link.end ? { end: true } : {})}
          onPointerEnter={() => prefetch(link.to)}
          onFocus={() => prefetch(link.to)}
          className={link.bar ? NAV_LINK : `${NAV_LINK} max-md:hidden`}
        >
          {link.label}
          {link.mark}
        </NavLink>
      ))}
      <MoreMenu links={links.filter((link) => !link.bar)} />
    </nav>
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
          <div className="flex min-h-dvh flex-col md:grid md:grid-cols-[auto_1fr] md:grid-rows-[auto_1fr]">
            <AriaLink
              href="#main"
              onPress={focusMain}
              className="sr-only focus:not-sr-only focus:absolute focus:z-50 focus:bg-surface focus:p-3"
            >
              <Trans id="shell.skip">Skip to main content</Trans>
            </AriaLink>
            <div className="md:col-span-2">
              <TopBar />
            </div>
            <Rail />
            <main
              id="main"
              tabIndex={-1}
              className="flex min-w-0 flex-col gap-5 px-5 py-8 pb-20 outline-none md:pb-8"
            >
              <NoticeLine />
              <OfflineBanner />
              <ArchiveBanners />
              <RestoreBanner />
              <Outlet />
            </main>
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
  const [answered, setAnswered] = useState<string>();
  useEffect(() => {
    if (current) rememberWorkspace(current.id);
  }, [current]);
  if ("error" in data) return <Welcome />;
  if (data.workspaces.length === 0) return <NoWorkspaces />;
  if (!current) return <NotFoundPage />;
  return (
    <>
      <h1 className="font-heading text-2xl" data-testid="workspace-name">
        <DirText>{current.name}</DirText>
      </h1>
      <AttentionList key={current.id} ws={current.id} onAnswered={setAnswered} />
      {/* The list above is of unknown length until it answers: what follows loads beside it and waits, hidden, so
          that it is never pushed down. */}
      <div className="flex flex-col gap-5" hidden={answered !== current.id}>
        <div key={current.id} className="grid gap-5 md:grid-cols-2">
          {(["next", "recent"] as const).map((list) => (
            <TodayCard
              key={list}
              ws={current.id}
              list={list}
              canCompose={!current.archived_at && current.permissions.includes("posts.edit")}
            />
          ))}
        </div>
        {/* Last, so that a card that turns out to have nothing left to say moves no other card. An archived workspace
            is read-only, so nothing is left to set up in it. */}
        {current.archived_at ? null : (
          <UnfinishedSteps key={current.id} ws={current.id} permissions={current.permissions} />
        )}
      </div>
    </>
  );
}
