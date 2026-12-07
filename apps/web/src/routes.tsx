import type { MessageDescriptor } from "@lingui/core";
import { msg } from "@lingui/core/macro";
import { Trans } from "@lingui/react/macro";
import type { ReactElement } from "react";
import { Outlet, type Params, type RouteObject, replace, useMatches, useRouteError } from "react-router";
import { ProfilePage } from "./account/profile";
import { SecurityPage } from "./account/security";
import { AdminShell } from "./admin/admin-shell";
import { FlagsPage } from "./admin/flags";
import { ProvidersPage } from "./admin/providers";
import { QueuePage } from "./admin/queue";
import { ReleasesPage } from "./admin/releases";
import { SignupSwitchPage } from "./admin/signup-switch";
import { SystemPage } from "./admin/system";
import { UsersPage } from "./admin/users";
import { WorkspacesPage } from "./admin/workspaces";
import { ForgotPage } from "./auth/forgot";
import { InvitePage, inviteLoader } from "./auth/invite";
import { LinkPage } from "./auth/link";
import { MfaPage } from "./auth/mfa";
import { ResetPage } from "./auth/reset";
import { SignInPage } from "./auth/sign-in";
import { SignUpPage } from "./auth/sign-up";
import { SocialDonePage, SocialErrorPage } from "./auth/social";
import { SSO_REASONS, SSO_REFUSED } from "./auth/sso";
import { StepUpProvider } from "./auth/step-up";
import { TwoFactorSetupPage } from "./auth/two-factor-setup";
import { VerifyPage } from "./auth/verify";
import { BillingPage } from "./billing/billing";
import { AllCalendarPage } from "./features/all-clients/all-clients-calendar";
import { AllChannelsPage } from "./features/all-clients/all-clients-channels";
import { AllClientsPage } from "./features/all-clients/all-clients-page";
import { AllApprovalsPage } from "./features/all-clients/approvals/all-approvals-page";
import { ApprovalInboxPage } from "./features/approval/inbox/inbox-page";
import { ApprovalPolicyPage } from "./features/approval/policy-editor/policy-editor";
import { ApprovalRequestPage } from "./features/approval/request/request-page";
import { AuditPage, OrganizationAuditPage } from "./features/audit/audit-page";
import { BoardPage } from "./features/board/board-page";
import { CampaignsPage } from "./features/campaigns/campaigns-page";
import { ChannelDetailPage } from "./features/channels/channel-detail";
import { ChannelsHubPage } from "./features/channels/channels-hub";
import { ConnectResultPage } from "./features/channels/connect-result";
import { ComposerPage } from "./features/composer/composer";
import { EvergreenPage } from "./features/evergreen/evergreen-page";
import { IdeasPage } from "./features/ideas/ideas-page";
import { ImportPage } from "./features/import/import-page";
import { LabelsPage } from "./features/labels/labels-page";
import { PresetsPage } from "./features/links/presets-page";
import { ShortenerPage } from "./features/links/shortener-page";
import { MediaDetailPage } from "./features/media/media-detail";
import { MediaLibraryPage } from "./features/media/media-library";
import { NotificationsPage } from "./features/notifications/notifications";
import { DecidedPage, WaitingPage } from "./features/portal/portal-list";
import { RequestPage } from "./features/portal/portal-request";
import { PortalShellPage } from "./features/portal/portal-shell";
import { ReviewPage } from "./features/portal/review-page";
import { PostDetailPage } from "./features/posts/post-detail";
import { PostsPage } from "./features/posts/posts-list";
import { QueuesPage } from "./features/queues/queues-page";
import { RecurrencePage } from "./features/recurrence/recurrence-page";
import { RssPage } from "./features/rss/rss-page";
import { ShareConnectPage } from "./features/share/share-connect";
import { SharePreviewPage } from "./features/share/share-preview";
import { ShareLinksPage } from "./features/share-links/share-links-page";
import { ApiError } from "./http/client";
import { OrganizationBrandingPage } from "./org/branding";
import { ClientsPage } from "./org/clients";
import { OrganizationDataPage } from "./org/data";
import { OrganizationMembersPage } from "./org/members";
import { OrganizationSsoPage } from "./org/sso";
import { type PageHandle, usePageTitleAndFocus } from "./page-title";
import { AboutPage } from "./pages/about";
import {
  ForbiddenPage,
  MaintenancePage,
  NotFoundPage,
  SessionExpiredPage,
  StartupFailurePage,
} from "./pages/system-pages";
import { SESSION_ROUTE_ID, sessionGuard } from "./session/session";
import { SessionEnd } from "./session/session-end";
import { DangerPage } from "./settings/danger-zone";
import { DataExportPage } from "./settings/data-export";
import { GeneralPage } from "./settings/general";
import { MembersPage } from "./settings/members";
import { NotificationsSettingsPage } from "./settings/notifications";
import { RolesPage } from "./settings/roles-page";
import { Shell, StartPage, WorkspaceHome } from "./shell/shell";
import {
  isUnknownOrganization,
  isUnknownWorkspace,
  SHELL_ROUTE_ID,
  type ShellData,
  shellLoader,
} from "./shell/shell-data";
import { LoadingStatus } from "./ui/loading-status";

const TITLES = {
  signIn: msg({ id: "system.sign_in.title", message: "Sign in" }),
  about: msg({ id: "system.about.title", message: "About Shoutory" }),
  mfa: msg({ id: "auth.mfa.title", message: "Two-step verification" }),
  twoFactorSetup: msg({ id: "auth.setup.title", message: "Set up two-step verification" }),
  profile: msg({ id: "account.profile.title", message: "Profile" }),
  security: msg({ id: "account.security.title", message: "Security" }),
  invite: msg({ id: "auth.invite.title", message: "Accept your invitation" }),
  signUp: msg({ id: "auth.sign_up.title", message: "Create your account" }),
  forgot: msg({ id: "auth.forgot.title", message: "Reset your password" }),
  verify: msg({ id: "auth.verify.title", message: "Confirm your email" }),
  reset: msg({ id: "auth.reset.title", message: "Choose a new password" }),
  link: msg({ id: "auth.link.title", message: "Sign in from your link" }),
  review: msg({ id: "portal.review.title", message: "Open your review" }),
  portalWaiting: msg({ id: "portal.waiting.title", message: "Waiting for you" }),
  portalDecided: msg({ id: "portal.history.title", message: "Decided" }),
  portalRequest: msg({ id: "portal.request.page_title", message: "Review a post" }),
  shareLinks: msg({ id: "share_links.title", message: "Share links" }),
  audit: msg({ id: "audit.title", message: "Audit log" }),
  orgAudit: msg({ id: "audit.org.title", message: "Organization audit log" }),
  shareCalendar: msg({ id: "share.calendar.title", message: "Planned posts" }),
  sharePreview: msg({ id: "share.preview.title", message: "A post to read" }),
  shareConnect: msg({ id: "share.connect.title", message: "Connect your account" }),
  socialDone: msg({ id: "auth.social.done.title", message: "Finishing up" }),
  socialError: msg({ id: "auth.social.error.title", message: "We could not sign you in" }),
  orgSso: msg({ id: "org.sso.title", message: "Company sign-in" }),
  orgBranding: msg({ id: "org.branding.title", message: "Branding" }),
  sessionExpired: msg({ id: "system.session_expired.title", message: "Your session has ended" }),
  notFound: msg({ id: "system.not_found.title", message: "Page not found" }),
  workspace: msg({ id: "shell.workspace.title", message: "Workspace" }),
  channels: msg({ id: "channels.hub.title", message: "Channels" }),
  channel: msg({ id: "channels.detail.title", message: "Channel" }),
  notices: msg({ id: "notices.title", message: "Notifications" }),
  posts: msg({ id: "posts.title", message: "Posts" }),
  post: msg({ id: "posts.detail.title", message: "Post" }),
  media: msg({ id: "media.title", message: "Media" }),
  queues: msg({ id: "queues.title", message: "Queues" }),
  calendar: msg({ id: "calendar.title", message: "Calendar" }),
  board: msg({ id: "board.title", message: "Board" }),
  recurring: msg({ id: "recurring.title", message: "Recurring posts" }),
  import: msg({ id: "import.title", message: "Import posts" }),
  rss: msg({ id: "rss.title", message: "Feeds" }),
  evergreen: msg({ id: "evergreen.title", message: "Evergreen pools" }),
  ideas: msg({ id: "ideas.title", message: "Ideas" }),
  labels: msg({ id: "labels.title", message: "Labels" }),
  campaigns: msg({ id: "campaigns.title", message: "Campaigns" }),
  composerNew: msg({ id: "composer.title", message: "New post" }),
  composerEdit: msg({ id: "composer.edit.title", message: "Edit post" }),
  connectResult: msg({ id: "connect.result.title", message: "Connection result" }),
  clients: msg({ id: "org.clients.title", message: "Clients" }),
  general: msg({ id: "settings.general.title", message: "General" }),
  utmPresets: msg({ id: "links.presets.title", message: "UTM presets" }),
  shortener: msg({ id: "links.shortener.title", message: "Link shortener" }),
  notifications: msg({ id: "settings.notifications.title", message: "Notifications" }),
  roles: msg({ id: "roles.title", message: "Roles" }),
  orgMembers: msg({ id: "org.members.title", message: "Organization members" }),
  approvalPolicy: msg({ id: "approval.title", message: "Approval policy" }),
  approvals: msg({ id: "approval.inbox.title", message: "Approvals" }),
  approvalRequest: msg({ id: "approval.request.title", message: "Approval request" }),
  billing: msg({ id: "billing.title", message: "Billing" }),
  allClients: msg({ id: "all_clients.title", message: "All clients" }),
  allCalendar: msg({ id: "all_clients.calendar.title", message: "Calendar of all clients" }),
  allApprovals: msg({ id: "all_clients.approvals.title", message: "Approvals of all clients" }),
  allChannels: msg({ id: "all_clients.channels.title", message: "Channels that need you" }),
  members: msg({ id: "members.title", message: "Members" }),
  admin: msg({ id: "admin.title", message: "Admin" }),
  adminFlags: msg({ id: "admin.flags.title", message: "Feature flags" }),
  adminQueue: msg({ id: "admin.queue.title", message: "Queue health" }),
  adminSystem: msg({ id: "admin.system.title", message: "Mail and storage" }),
  adminReleases: msg({ id: "admin.releases.title", message: "Releases" }),
  adminProviders: msg({ id: "admin.providers.title", message: "Provider apps" }),
  adminSignup: msg({ id: "admin.signup.title", message: "Sign-up" }),
  adminUsers: msg({ id: "admin.users.title", message: "Users" }),
  adminWorkspaces: msg({ id: "admin.workspaces.title", message: "Workspaces" }),
  dataExport: msg({ id: "data_export.title", message: "Data export" }),
  danger: msg({ id: "danger.title", message: "Delete workspace" }),
  orgData: msg({ id: "org_data.title", message: "Organization data" }),
  forbidden: msg({ id: "system.forbidden.title", message: "You do not have access to this page" }),
  maintenance: msg({ id: "system.maintenance.title", message: "Shoutory is not reachable right now" }),
  startupFailure: msg({ id: "system.startup_failure.title", message: "Shoutory did not start correctly" }),
};
const handle = (title: MessageDescriptor): PageHandle => ({ title });

// An id that is none of mine shows the not-found page, so the page is titled as one.
const titled = (
  title: MessageDescriptor,
  unknown: (shell: ShellData, params: Params) => boolean,
): PageHandle => ({
  title: (matches) => {
    const shell = matches.find((match) => match.id === SHELL_ROUTE_ID)?.loaderData as ShellData | undefined;
    return shell && unknown(shell, matches.at(-1)?.params ?? {}) ? TITLES.notFound : title;
  },
});

// The system page for a failed call, chosen from its typed state (only a 503 or a network failure is
// maintenance). Anything else that fails while the page loads is the start-up failure page.
function errorPage(error: unknown): { title: MessageDescriptor; page: ReactElement } {
  const state = error instanceof ApiError ? error.state : "error";
  switch (state) {
    case "maintenance":
      return { title: TITLES.maintenance, page: <MaintenancePage /> };
    case "forbidden":
      return { title: TITLES.forbidden, page: <ForbiddenPage /> };
    case "not_found":
      return { title: TITLES.notFound, page: <NotFoundPage /> };
    case "session_expired":
      return { title: TITLES.sessionExpired, page: <SessionExpiredPage /> };
    default:
      return {
        title: TITLES.startupFailure,
        page: <StartupFailurePage requestId={error instanceof ApiError ? error.requestId : undefined} />,
      };
  }
}

function RouteError() {
  const { title, page } = errorPage(useRouteError());
  usePageTitleAndFocus(title);
  return page;
}

function Root() {
  const matches = useMatches();
  usePageTitleAndFocus(
    matches
      .map((match) => {
        const title = (match.handle as PageHandle | undefined)?.title;
        return typeof title === "function" ? title(matches) : title;
      })
      .findLast(Boolean),
  );
  return (
    <StepUpProvider>
      <Outlet />
    </StepUpProvider>
  );
}

function Pending() {
  return (
    <LoadingStatus
      label={<Trans id="system.loading">Loading</Trans>}
      retry={() => window.location.reload()}
      className="px-5 py-10"
    />
  );
}

export const routes: RouteObject[] = [
  {
    path: "/",
    element: <Root />,
    errorElement: <RouteError />,
    children: [
      // The auth pages are outside the session guard: a visitor with no session must be able to open them.
      { path: "sign-in", handle: handle(TITLES.signIn), element: <SignInPage /> },
      { path: "mfa", handle: handle(TITLES.mfa), element: <MfaPage /> },
      { path: "sign-up", handle: handle(TITLES.signUp), element: <SignUpPage /> },
      { path: "forgot", handle: handle(TITLES.forgot), element: <ForgotPage /> },
      // The mailed links open these two; the token is in the fragment, never the path.
      { path: "auth/verify", handle: handle(TITLES.verify), element: <VerifyPage /> },
      { path: "auth/reset", handle: handle(TITLES.reset), element: <ResetPage /> },
      { path: "auth/link", handle: handle(TITLES.link), element: <LinkPage /> },
      // A client opens a mailed review link here with no seat; the token is in the fragment, never the path.
      { path: "review", handle: handle(TITLES.review), element: <ReviewPage /> },
      // The same for a calendar link, which a client reads with no seat; the calendar library loads with it.
      {
        path: "share/calendar",
        handle: handle(TITLES.shareCalendar),
        lazy: async () => ({
          Component: (await import("./features/share/share-calendar")).ShareCalendarPage,
        }),
      },
      // And for a preview link, which shows one post once.
      { path: "share/preview", handle: handle(TITLES.sharePreview), element: <SharePreviewPage /> },
      // And for a connect link, where a client connects their own account.
      { path: "share/connect", handle: handle(TITLES.shareConnect), element: <ShareConnectPage /> },
      {
        path: "portal",
        element: <PortalShellPage />,
        children: [
          { index: true, handle: handle(TITLES.portalWaiting), element: <WaitingPage /> },
          { path: "decided", handle: handle(TITLES.portalDecided), element: <DecidedPage /> },
          { path: "r/:request", handle: handle(TITLES.portalRequest), element: <RequestPage /> },
        ],
      },
      // The server sends the browser back here after a provider sign-in, with a reason word when it failed.
      { path: "auth/social/done", handle: handle(TITLES.socialDone), element: <SocialDonePage /> },
      { path: "auth/social/error", handle: handle(TITLES.socialError), element: <SocialErrorPage /> },
      // The same for the company sign-in: the page is a fixed address, and a reason word says why it failed.
      { path: "sso/done", handle: handle(TITLES.socialDone), element: <SocialDonePage /> },
      {
        path: "sso/error",
        handle: handle(TITLES.socialError),
        element: <SocialErrorPage reasons={SSO_REASONS} fallback={SSO_REFUSED} />,
      },
      // The mailed link points at /auth/sign-in.
      { path: "auth/sign-in", loader: () => replace("/sign-in") },
      // The invitation page reads the session itself: a signed-out visitor must see it, not be sent away.
      {
        path: "invite/:token",
        handle: handle(TITLES.invite),
        loader: inviteLoader,
        hydrateFallbackElement: <Pending />,
        element: <InvitePage />,
      },
      {
        path: "org-invite/:token",
        handle: handle(TITLES.invite),
        loader: inviteLoader,
        hydrateFallbackElement: <Pending />,
        element: <InvitePage kind="organization" />,
      },
      { path: "session-expired", handle: handle(TITLES.sessionExpired), element: <SessionExpiredPage /> },
      { path: "about", handle: handle(TITLES.about), element: <AboutPage /> },
      {
        id: SESSION_ROUTE_ID,
        loader: sessionGuard,
        element: (
          <>
            <Outlet />
            <SessionEnd />
          </>
        ),
        hydrateFallbackElement: <Pending />,
        children: [
          {
            id: SHELL_ROUTE_ID,
            loader: shellLoader,
            element: <Shell />,
            children: [
              { index: true, element: <StartPage /> },
              { path: "account/profile", handle: handle(TITLES.profile), element: <ProfilePage /> },
              { path: "account/security", handle: handle(TITLES.security), element: <SecurityPage /> },
              {
                path: "account/security/two-factor",
                handle: handle(TITLES.twoFactorSetup),
                element: <TwoFactorSetupPage />,
              },
              {
                path: "w/:ws/channels",
                handle: titled(TITLES.channels, (shell, params) => isUnknownWorkspace(shell, params.ws)),
                element: <ChannelsHubPage />,
              },
              {
                path: "w/:ws/channels/:channelId",
                handle: titled(TITLES.channel, (shell, params) => isUnknownWorkspace(shell, params.ws)),
                element: <ChannelDetailPage />,
              },
              {
                path: "w/:ws/posts",
                handle: titled(TITLES.posts, (shell, params) => isUnknownWorkspace(shell, params.ws)),
                element: <PostsPage />,
              },
              {
                path: "w/:ws/posts/:postId",
                handle: titled(TITLES.post, (shell, params) => isUnknownWorkspace(shell, params.ws)),
                element: <PostDetailPage />,
              },
              {
                path: "w/:ws/posts/new",
                handle: titled(TITLES.composerNew, (shell, params) => isUnknownWorkspace(shell, params.ws)),
                element: <ComposerPage />,
              },
              {
                path: "w/:ws/posts/:postId/edit",
                handle: titled(TITLES.composerEdit, (shell, params) => isUnknownWorkspace(shell, params.ws)),
                element: <ComposerPage />,
              },
              {
                path: "w/:ws/notifications",
                handle: titled(TITLES.notices, (shell, params) => isUnknownWorkspace(shell, params.ws)),
                element: <NotificationsPage />,
              },
              {
                path: "w/:ws/queues",
                handle: titled(TITLES.queues, (shell, params) => isUnknownWorkspace(shell, params.ws)),
                element: <QueuesPage />,
              },
              {
                path: "w/:ws/import",
                handle: titled(TITLES.import, (shell, params) => isUnknownWorkspace(shell, params.ws)),
                element: <ImportPage />,
              },
              {
                path: "w/:ws/rss",
                handle: titled(TITLES.rss, (shell, params) => isUnknownWorkspace(shell, params.ws)),
                element: <RssPage />,
              },
              {
                path: "w/:ws/evergreen",
                handle: titled(TITLES.evergreen, (shell, params) => isUnknownWorkspace(shell, params.ws)),
                element: <EvergreenPage />,
              },
              {
                path: "w/:ws/ideas",
                handle: titled(TITLES.ideas, (shell, params) => isUnknownWorkspace(shell, params.ws)),
                element: <IdeasPage />,
              },
              {
                path: "w/:ws/labels",
                handle: titled(TITLES.labels, (shell, params) => isUnknownWorkspace(shell, params.ws)),
                element: <LabelsPage />,
              },
              {
                path: "w/:ws/campaigns",
                handle: titled(TITLES.campaigns, (shell, params) => isUnknownWorkspace(shell, params.ws)),
                element: <CampaignsPage />,
              },
              {
                path: "w/:ws/recurring",
                handle: titled(TITLES.recurring, (shell, params) => isUnknownWorkspace(shell, params.ws)),
                element: <RecurrencePage />,
              },
              {
                path: "w/:ws/calendar",
                handle: titled(TITLES.calendar, (shell, params) => isUnknownWorkspace(shell, params.ws)),
                // The calendar library is large, so it loads when the screen is first opened.
                lazy: async () => ({
                  Component: (await import("./features/calendar/calendar-page")).CalendarPage,
                }),
              },
              {
                path: "w/:ws/board",
                handle: titled(TITLES.board, (shell, params) => isUnknownWorkspace(shell, params.ws)),
                element: <BoardPage />,
              },
              {
                path: "w/:ws/media",
                handle: titled(TITLES.media, (shell, params) => isUnknownWorkspace(shell, params.ws)),
                element: <MediaLibraryPage />,
              },
              {
                path: "w/:ws/media/:id",
                handle: titled(TITLES.media, (shell, params) => isUnknownWorkspace(shell, params.ws)),
                element: <MediaDetailPage />,
              },
              {
                path: "connect/result",
                handle: handle(TITLES.connectResult),
                element: <ConnectResultPage />,
              },
              {
                path: "w/:ws",
                handle: titled(TITLES.workspace, (shell, params) => isUnknownWorkspace(shell, params.ws)),
                element: <WorkspaceHome />,
              },
              {
                path: "admin",
                handle: titled(TITLES.admin, (shell) => !("error" in shell) && shell.admin === false),
                element: <AdminShell />,
                children: [
                  { index: true, loader: () => replace("/admin/flags") },
                  { path: "flags", handle: handle(TITLES.adminFlags), element: <FlagsPage /> },
                  { path: "queue", handle: handle(TITLES.adminQueue), element: <QueuePage /> },
                  { path: "system", handle: handle(TITLES.adminSystem), element: <SystemPage /> },
                  { path: "releases", handle: handle(TITLES.adminReleases), element: <ReleasesPage /> },
                  { path: "providers", handle: handle(TITLES.adminProviders), element: <ProvidersPage /> },
                  { path: "signup", handle: handle(TITLES.adminSignup), element: <SignupSwitchPage /> },
                  { path: "users", handle: handle(TITLES.adminUsers), element: <UsersPage /> },
                  { path: "workspaces", handle: handle(TITLES.adminWorkspaces), element: <WorkspacesPage /> },
                ],
              },
              {
                path: "w/:ws/settings/general",
                handle: titled(TITLES.general, (shell, params) => isUnknownWorkspace(shell, params.ws)),
                element: <GeneralPage />,
              },
              {
                path: "w/:ws/settings/data",
                handle: titled(TITLES.dataExport, (shell, params) => isUnknownWorkspace(shell, params.ws)),
                element: <DataExportPage />,
              },
              {
                path: "w/:ws/settings/danger",
                handle: titled(TITLES.danger, (shell, params) => isUnknownWorkspace(shell, params.ws)),
                element: <DangerPage />,
              },
              {
                path: "w/:ws/utm-presets",
                handle: titled(TITLES.utmPresets, (shell, params) => isUnknownWorkspace(shell, params.ws)),
                element: <PresetsPage />,
              },
              {
                path: "w/:ws/settings/notifications",
                handle: titled(TITLES.notifications, (shell, params) => isUnknownWorkspace(shell, params.ws)),
                element: <NotificationsSettingsPage />,
              },
              {
                path: "w/:ws/settings/link-shortener",
                handle: titled(TITLES.shortener, (shell, params) => isUnknownWorkspace(shell, params.ws)),
                element: <ShortenerPage />,
              },
              {
                path: "w/:ws/settings/approval-policy",
                handle: titled(TITLES.approvalPolicy, (shell, params) =>
                  isUnknownWorkspace(shell, params.ws),
                ),
                element: <ApprovalPolicyPage />,
              },
              {
                path: "w/:ws/approvals",
                handle: titled(TITLES.approvals, (shell, params) => isUnknownWorkspace(shell, params.ws)),
                element: <ApprovalInboxPage />,
              },
              {
                path: "w/:ws/approvals/:request",
                handle: titled(TITLES.approvalRequest, (shell, params) =>
                  isUnknownWorkspace(shell, params.ws),
                ),
                element: <ApprovalRequestPage />,
              },
              {
                path: "w/:ws/settings/members",
                handle: titled(TITLES.members, (shell, params) => isUnknownWorkspace(shell, params.ws)),
                element: <MembersPage />,
              },
              {
                path: "w/:ws/settings/roles",
                handle: titled(TITLES.roles, (shell, params) => isUnknownWorkspace(shell, params.ws)),
                element: <RolesPage />,
              },
              {
                path: "w/:ws/settings/share-links",
                handle: titled(TITLES.shareLinks, (shell, params) => isUnknownWorkspace(shell, params.ws)),
                element: <ShareLinksPage />,
              },
              {
                path: "w/:ws/settings/audit",
                handle: titled(TITLES.audit, (shell, params) => isUnknownWorkspace(shell, params.ws)),
                element: <AuditPage />,
              },
              {
                path: "o/:org/audit",
                handle: titled(TITLES.orgAudit, (shell, params) => isUnknownOrganization(shell, params.org)),
                element: <OrganizationAuditPage />,
              },
              {
                path: "o/:org/members",
                handle: titled(TITLES.orgMembers, (shell, params) =>
                  isUnknownOrganization(shell, params.org),
                ),
                element: <OrganizationMembersPage />,
              },
              {
                path: "o/:org/sso",
                handle: titled(TITLES.orgSso, (shell, params) => isUnknownOrganization(shell, params.org)),
                element: <OrganizationSsoPage />,
              },
              {
                path: "o/:org/branding",
                handle: titled(TITLES.orgBranding, (shell, params) =>
                  isUnknownOrganization(shell, params.org),
                ),
                element: <OrganizationBrandingPage />,
              },
              {
                path: "o/:org/data",
                handle: titled(TITLES.orgData, (shell, params) => isUnknownOrganization(shell, params.org)),
                element: <OrganizationDataPage />,
              },
              {
                path: "o/:org/billing",
                handle: titled(TITLES.billing, (shell, params) => isUnknownOrganization(shell, params.org)),
                element: <BillingPage />,
              },
              {
                path: "o/:org/clients",
                handle: titled(TITLES.clients, (shell, params) => isUnknownOrganization(shell, params.org)),
                element: <ClientsPage />,
              },
              {
                path: "o/:org",
                handle: titled(TITLES.allClients, (shell, params) =>
                  isUnknownOrganization(shell, params.org),
                ),
                element: <AllClientsPage />,
              },
              {
                path: "o/:org/calendar",
                handle: titled(TITLES.allCalendar, (shell, params) =>
                  isUnknownOrganization(shell, params.org),
                ),
                element: <AllCalendarPage />,
              },
              {
                path: "o/:org/approvals",
                handle: titled(TITLES.allApprovals, (shell, params) =>
                  isUnknownOrganization(shell, params.org),
                ),
                element: <AllApprovalsPage />,
              },
              {
                path: "o/:org/channels",
                handle: titled(TITLES.allChannels, (shell, params) =>
                  isUnknownOrganization(shell, params.org),
                ),
                element: <AllChannelsPage />,
              },
            ],
          },
        ],
      },
      { path: "*", handle: handle(TITLES.notFound), element: <NotFoundPage /> },
    ],
  },
];
