import type { MessageDescriptor } from "@lingui/core";
import { msg } from "@lingui/core/macro";
import { Trans } from "@lingui/react/macro";
import type { ComponentType, ReactElement } from "react";
import {
  Outlet,
  type Params,
  type RouteObject,
  replace,
  useLocation,
  useMatches,
  useRouteError,
} from "react-router";
import { inviteLoader } from "./auth/invite-loader";
import { StepUpProvider } from "./auth/step-up";
import { ApiError } from "./http/client";
import { type PageHandle, usePageTitleAndFocus } from "./page-title";
import {
  ForbiddenPage,
  MaintenancePage,
  NotFoundPage,
  PageFailurePage,
  SessionExpiredPage,
  StartupFailurePage,
} from "./pages/system-pages";
import { rereadLayout, SESSION_ROUTE_ID, sessionGuard, signedOutLoader } from "./session/session";
import {
  isUnknownOrganization,
  isUnknownWorkspace,
  SHELL_ROUTE_ID,
  type ShellData,
  shellLoader,
} from "./shell/shell-data";
import { isChunkFailure } from "./stale-chunk";
import { LoadingStatus } from "./ui/loading-status";

const TITLES = {
  signIn: msg({ id: "system.sign_in.title", message: "Sign in" }),
  about: msg({ id: "system.about.title", message: "About Shoutory" }),
  mfa: msg({ id: "auth.mfa.title", message: "Two-step verification" }),
  twoFactorSetup: msg({ id: "auth.setup.title", message: "Set up two-step verification" }),
  profile: msg({ id: "account.profile.title", message: "Profile" }),
  security: msg({ id: "account.security.title", message: "Security" }),
  yourData: msg({ id: "account.data.title", message: "Your data" }),
  clientBrand: msg({ id: "settings.brand.title", message: "Client branding" }),
  invite: msg({ id: "auth.invite.title", message: "Accept your invitation" }),
  signUp: msg({ id: "auth.sign_up.title", message: "Create your account" }),
  forgot: msg({ id: "auth.forgot.title", message: "Reset your password" }),
  verify: msg({ id: "auth.verify.title", message: "Confirm your email" }),
  reset: msg({ id: "auth.reset.title", message: "Choose a new password" }),
  choosePassword: msg({ id: "auth.choose_password.title", message: "Choose your password" }),
  link: msg({ id: "auth.link.title", message: "Sign in from your link" }),
  emailChange: msg({ id: "auth.email_change.title", message: "Confirm your new email" }),
  adminLink: msg({ id: "auth.admin_link.title", message: "Make an admin account" }),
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
  noAccess: msg({ id: "system.no_access.title", message: "You cannot open this workspace" }),
  workspace: msg({ id: "shell.workspace.title", message: "Workspace" }),
  channels: msg({ id: "channels.hub.title", message: "Channels" }),
  channel: msg({ id: "channels.detail.title", message: "Channel" }),
  notices: msg({ id: "notices.title", message: "Notifications" }),
  posts: msg({ id: "posts.title", message: "Posts" }),
  post: msg({ id: "posts.detail.title", message: "Post" }),
  restoreHold: msg({ id: "restore.title", message: "Coming posts" }),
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
  apiKeys: msg({ id: "api_keys.title", message: "API keys" }),
  oauthApps: msg({ id: "oauth_apps.title", message: "OAuth apps" }),
  webhooks: msg({ id: "webhooks.title", message: "Webhooks" }),
  webhookLog: msg({ id: "webhooks.log.title", message: "Delivery log" }),
  agents: msg({ id: "agents.policy.title", message: "Agents and AI" }),
  aiKeys: msg({ id: "ai.keys.title", message: "AI keys" }),
  developers: msg({ id: "start.title", message: "Developers" }),
  requestLog: msg({ id: "request_log.title", message: "Request log" }),
  connectedApps: msg({ id: "connected_apps.title", message: "Connected apps" }),
  consent: msg({ id: "oauth.consent.page_title", message: "Connect an app" }),
  device: msg({ id: "device.page_title", message: "Terminal login" }),
  upload: msg({ id: "upload.title", message: "Upload a file" }),
  appExpired: msg({ id: "oauth.expired.page_title", message: "App link expired" }),
  appFailed: msg({ id: "oauth.error.page_title", message: "App sign-in failed" }),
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
  adminMonitoring: msg({ id: "admin.monitoring.title", message: "Monitoring" }),
  adminNumbers: msg({ id: "admin.numbers.title", message: "Platform numbers" }),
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
  pageFailure: msg({ id: "system.page_failure.title", message: "This page stopped working" }),
};
const handle = (title: MessageDescriptor): PageHandle => ({ title });

// An id that is none of mine shows the not-found page, so the page is titled as one.
const titled = (
  title: MessageDescriptor,
  unknown: (shell: ShellData, params: Params) => boolean,
): PageHandle => ({
  title: (matches) => {
    const shell = matches.find((match) => match.id === SHELL_ROUTE_ID)?.loaderData as ShellData | undefined;
    const params = matches.at(-1)?.params ?? {};
    if (!shell || !unknown(shell, params)) return title;
    return isUnknownWorkspace(shell, params.ws) ? TITLES.noAccess : TITLES.notFound;
  },
});

// A page loads its own code when its route is opened. Each module is named in a literal `import()` so the build can
// split it out.
const lazyPage =
  <Name extends string>(load: () => Promise<Record<Name, ComponentType>>, name: Name) =>
  async () => ({ Component: (await load())[name] });

// The system page for a failed call, chosen from its typed state (only a 503, a network failure or a page chunk that
// cannot be fetched is maintenance). Any other answer of the server that fails while the page loads is the start-up
// failure page; an error that is no answer and no failed request is a fault of the page itself.
function errorPage(error: unknown): { title: MessageDescriptor; page: ReactElement } {
  const chunk = isChunkFailure(error);
  if (!(error instanceof ApiError) && !chunk) return { title: TITLES.pageFailure, page: <PageFailurePage /> };
  const state = error instanceof ApiError ? error.state : "maintenance";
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

const APP_PATH = /^\/($|(w|o|admin|account)(\/|$))/;

// The frame the page will have paints at once, before the session or the page's code has arrived and outside the status
// region, so the page does not jump when the real screen replaces it. The path chooses the frame; a signed-out visitor
// to an app address is sent to sign-in, which is a navigation and not a shift.
function Pending() {
  const { pathname } = useLocation();
  const app = APP_PATH.test(pathname);
  const loading = (
    <LoadingStatus
      shape={app ? "detail" : "form"}
      label={<Trans id="system.loading">Loading</Trans>}
      retry={() => window.location.reload()}
    />
  );
  if (!app) {
    return (
      <main id="main" className="mx-auto flex w-full max-w-md flex-col gap-5 px-5 py-10">
        <span translate="no" className="font-heading text-lg">
          Shoutory
        </span>
        {loading}
      </main>
    );
  }
  return (
    <div className="flex min-h-dvh flex-col md:grid md:grid-cols-[auto_1fr] md:grid-rows-[auto_1fr]">
      <header className="border-b border-border bg-surface px-5 py-3 md:col-span-2">
        <span translate="no" className="font-heading text-lg">
          Shoutory
        </span>
      </header>
      <nav
        aria-hidden="true"
        className="fixed inset-x-0 bottom-0 z-30 border-t border-border bg-surface px-5 py-3 md:static md:border-t-0 md:border-e"
      />
      <main id="main" className="flex min-w-0 flex-col gap-5 px-5 py-8 pb-20 md:pb-8">
        {loading}
      </main>
    </div>
  );
}

export const routes: RouteObject[] = [
  {
    path: "/",
    element: <Root />,
    errorElement: <RouteError />,
    hydrateFallbackElement: <Pending />,
    children: [
      // The auth pages are outside the session guard: a visitor with no session must be able to open them.
      {
        path: "sign-in",
        handle: handle(TITLES.signIn),
        loader: signedOutLoader,
        lazy: lazyPage(() => import("./auth/sign-in"), "SignInPage"),
      },
      { path: "mfa", handle: handle(TITLES.mfa), lazy: lazyPage(() => import("./auth/mfa"), "MfaPage") },
      {
        path: "sign-up",
        handle: handle(TITLES.signUp),
        lazy: lazyPage(() => import("./auth/sign-up"), "SignUpPage"),
      },
      {
        path: "forgot",
        handle: handle(TITLES.forgot),
        lazy: lazyPage(() => import("./auth/forgot"), "ForgotPage"),
      },
      // The mailed links open these two; the token is in the fragment, never the path.
      {
        path: "auth/verify",
        handle: handle(TITLES.verify),
        lazy: lazyPage(() => import("./auth/verify"), "VerifyPage"),
      },
      {
        path: "auth/reset",
        handle: handle(TITLES.reset),
        lazy: lazyPage(() => import("./auth/reset"), "ResetPage"),
      },
      {
        path: "auth/choose-password",
        handle: handle(TITLES.choosePassword),
        lazy: lazyPage(() => import("./auth/choose-password"), "ChoosePasswordPage"),
      },
      {
        path: "auth/email-change",
        handle: handle(TITLES.emailChange),
        lazy: lazyPage(() => import("./auth/email-change"), "EmailChangePage"),
      },
      // Printed by the server's command; the token is the whole fragment.
      {
        path: "auth/admin",
        handle: handle(TITLES.adminLink),
        lazy: lazyPage(() => import("./auth/admin-link"), "AdminLinkPage"),
      },
      {
        path: "auth/link",
        handle: handle(TITLES.link),
        lazy: lazyPage(() => import("./auth/link"), "LinkPage"),
      },
      // A client opens a mailed review link here with no seat; the token is in the fragment, never the path.
      {
        path: "review",
        handle: handle(TITLES.review),
        lazy: lazyPage(() => import("./features/portal/review-page"), "ReviewPage"),
      },
      // The same for a calendar link, which a client reads with no seat; the calendar library loads with it.
      {
        path: "share/calendar",
        handle: handle(TITLES.shareCalendar),
        lazy: lazyPage(() => import("./features/share/share-calendar"), "ShareCalendarPage"),
      },
      // And for a preview link, which shows one post once.
      {
        path: "share/preview",
        handle: handle(TITLES.sharePreview),
        lazy: lazyPage(() => import("./features/share/share-preview"), "SharePreviewPage"),
      },
      // And for a connect link, where a client connects their own account.
      {
        path: "share/connect",
        handle: handle(TITLES.shareConnect),
        lazy: lazyPage(() => import("./features/share/share-connect"), "ShareConnectPage"),
      },
      {
        path: "portal",
        lazy: lazyPage(() => import("./features/portal/portal-shell"), "PortalShellPage"),
        children: [
          {
            index: true,
            handle: handle(TITLES.portalWaiting),
            lazy: lazyPage(() => import("./features/portal/portal-list"), "WaitingPage"),
          },
          {
            path: "decided",
            handle: handle(TITLES.portalDecided),
            lazy: lazyPage(() => import("./features/portal/portal-list"), "DecidedPage"),
          },
          {
            path: "r/:request",
            handle: handle(TITLES.portalRequest),
            lazy: lazyPage(() => import("./features/portal/portal-request"), "RequestPage"),
          },
        ],
      },
      // The server sends the browser back here after a provider sign-in, with a reason word when it failed.
      {
        path: "auth/social/done",
        handle: handle(TITLES.socialDone),
        lazy: lazyPage(() => import("./auth/social"), "SocialDonePage"),
      },
      {
        path: "auth/social/error",
        handle: handle(TITLES.socialError),
        lazy: lazyPage(() => import("./auth/social"), "SocialErrorPage"),
      },
      // The same for the company sign-in: the page is a fixed address, and a reason word says why it failed.
      {
        path: "sso/done",
        handle: handle(TITLES.socialDone),
        lazy: lazyPage(() => import("./auth/social"), "SocialDonePage"),
      },
      {
        path: "sso/error",
        handle: handle(TITLES.socialError),
        lazy: lazyPage(() => import("./auth/sso"), "SsoErrorPage"),
      },
      // The mailed link points at /auth/sign-in.
      { path: "auth/sign-in", loader: () => replace("/sign-in") },
      // The invitation page reads the session itself: a signed-out visitor must see it, not be sent away.
      {
        path: "invite",
        handle: handle(TITLES.invite),
        loader: inviteLoader,
        hydrateFallbackElement: <Pending />,
        lazy: lazyPage(() => import("./auth/invite"), "InvitePage"),
      },
      {
        path: "org-invite",
        handle: handle(TITLES.invite),
        loader: inviteLoader,
        hydrateFallbackElement: <Pending />,
        lazy: lazyPage(() => import("./auth/invite"), "OrganizationInvitePage"),
      },
      {
        path: "session-expired",
        handle: handle(TITLES.sessionExpired),
        loader: signedOutLoader,
        element: <SessionExpiredPage />,
      },
      {
        path: "oauth/error",
        handle: handle(TITLES.appFailed),
        lazy: lazyPage(() => import("./features/developers/consent/expired-page"), "UnusableAppPage"),
      },
      {
        path: "oauth/expired",
        handle: handle(TITLES.appExpired),
        lazy: lazyPage(() => import("./features/developers/consent/expired-page"), "ExpiredRegistrationPage"),
      },
      {
        path: "about",
        handle: handle(TITLES.about),
        lazy: lazyPage(() => import("./pages/about"), "AboutPage"),
      },
      {
        id: SESSION_ROUTE_ID,
        loader: sessionGuard,
        shouldRevalidate: rereadLayout,
        lazy: lazyPage(() => import("./session/session-end"), "SessionLayout"),
        hydrateFallbackElement: <Pending />,
        children: [
          // The two screens that give an app access stand alone, with none of the app's navigation around them.
          {
            path: "device",
            handle: handle(TITLES.device),
            loader: shellLoader,
            shouldRevalidate: rereadLayout,
            lazy: lazyPage(() => import("./features/developers/device/device-page"), "DevicePage"),
          },
          // And the page a one-time upload link opens, for the person behind the link.
          {
            path: "uploads/:token",
            handle: handle(TITLES.upload),
            lazy: lazyPage(() => import("./features/developers/upload/upload-page"), "UploadPage"),
          },
          {
            path: "oauth/consent",
            handle: handle(TITLES.consent),
            loader: shellLoader,
            shouldRevalidate: rereadLayout,
            lazy: lazyPage(() => import("./features/developers/consent/consent-page"), "ConsentPage"),
          },
          {
            id: SHELL_ROUTE_ID,
            loader: shellLoader,
            shouldRevalidate: rereadLayout,
            lazy: lazyPage(() => import("./shell/shell"), "Shell"),
            children: [
              { index: true, lazy: lazyPage(() => import("./shell/shell"), "StartPage") },
              {
                path: "account/connected-apps",
                handle: handle(TITLES.connectedApps),
                lazy: lazyPage(
                  () => import("./features/developers/connected-apps/connected-apps-page"),
                  "ConnectedAppsPage",
                ),
              },
              {
                path: "account/profile",
                handle: handle(TITLES.profile),
                lazy: lazyPage(() => import("./account/profile"), "ProfilePage"),
              },
              {
                path: "account/security",
                handle: handle(TITLES.security),
                lazy: lazyPage(() => import("./account/security"), "SecurityPage"),
              },
              {
                path: "account/data",
                handle: handle(TITLES.yourData),
                lazy: lazyPage(() => import("./account/data"), "DataPage"),
              },
              {
                path: "account/security/two-factor",
                handle: handle(TITLES.twoFactorSetup),
                lazy: lazyPage(() => import("./auth/two-factor-setup"), "TwoFactorSetupPage"),
              },
              {
                path: "w/:ws/channels",
                handle: titled(TITLES.channels, (shell, params) => isUnknownWorkspace(shell, params.ws)),
                lazy: lazyPage(() => import("./features/channels/channels-hub"), "ChannelsHubPage"),
              },
              {
                path: "w/:ws/channels/:channelId",
                handle: titled(TITLES.channel, (shell, params) => isUnknownWorkspace(shell, params.ws)),
                lazy: lazyPage(() => import("./features/channels/channel-detail"), "ChannelDetailPage"),
              },
              {
                path: "w/:ws/posts",
                handle: titled(TITLES.posts, (shell, params) => isUnknownWorkspace(shell, params.ws)),
                lazy: lazyPage(() => import("./features/posts/posts-list"), "PostsPage"),
              },
              {
                path: "w/:ws/posts/:postId",
                handle: titled(TITLES.post, (shell, params) => isUnknownWorkspace(shell, params.ws)),
                lazy: lazyPage(() => import("./features/posts/post-detail"), "PostDetailPage"),
              },
              {
                path: "w/:ws/restore-hold",
                handle: titled(TITLES.restoreHold, (shell, params) => isUnknownWorkspace(shell, params.ws)),
                lazy: lazyPage(() => import("./features/posts/restore-hold"), "RestoreHoldPage"),
              },
              {
                path: "w/:ws/posts/new",
                handle: titled(TITLES.composerNew, (shell, params) => isUnknownWorkspace(shell, params.ws)),
                lazy: lazyPage(() => import("./features/composer/composer"), "ComposerPage"),
              },
              {
                path: "w/:ws/posts/:postId/edit",
                handle: titled(TITLES.composerEdit, (shell, params) => isUnknownWorkspace(shell, params.ws)),
                lazy: lazyPage(() => import("./features/composer/composer"), "ComposerPage"),
              },
              {
                path: "w/:ws/notifications",
                handle: titled(TITLES.notices, (shell, params) => isUnknownWorkspace(shell, params.ws)),
                lazy: lazyPage(() => import("./features/notifications/notifications"), "NotificationsPage"),
              },
              {
                path: "w/:ws/queues",
                handle: titled(TITLES.queues, (shell, params) => isUnknownWorkspace(shell, params.ws)),
                lazy: lazyPage(() => import("./features/queues/queues-page"), "QueuesPage"),
              },
              {
                path: "w/:ws/import",
                handle: titled(TITLES.import, (shell, params) => isUnknownWorkspace(shell, params.ws)),
                lazy: lazyPage(() => import("./features/import/import-page"), "ImportPage"),
              },
              {
                path: "w/:ws/rss",
                handle: titled(TITLES.rss, (shell, params) => isUnknownWorkspace(shell, params.ws)),
                lazy: lazyPage(() => import("./features/rss/rss-page"), "RssPage"),
              },
              {
                path: "w/:ws/evergreen",
                handle: titled(TITLES.evergreen, (shell, params) => isUnknownWorkspace(shell, params.ws)),
                lazy: lazyPage(() => import("./features/evergreen/evergreen-page"), "EvergreenPage"),
              },
              {
                path: "w/:ws/ideas",
                handle: titled(TITLES.ideas, (shell, params) => isUnknownWorkspace(shell, params.ws)),
                lazy: lazyPage(() => import("./features/ideas/ideas-page"), "IdeasPage"),
              },
              {
                path: "w/:ws/labels",
                handle: titled(TITLES.labels, (shell, params) => isUnknownWorkspace(shell, params.ws)),
                lazy: lazyPage(() => import("./features/labels/labels-page"), "LabelsPage"),
              },
              {
                path: "w/:ws/campaigns",
                handle: titled(TITLES.campaigns, (shell, params) => isUnknownWorkspace(shell, params.ws)),
                lazy: lazyPage(() => import("./features/campaigns/campaigns-page"), "CampaignsPage"),
              },
              {
                path: "w/:ws/recurring",
                handle: titled(TITLES.recurring, (shell, params) => isUnknownWorkspace(shell, params.ws)),
                lazy: lazyPage(() => import("./features/recurrence/recurrence-page"), "RecurrencePage"),
              },
              {
                path: "w/:ws/calendar",
                handle: titled(TITLES.calendar, (shell, params) => isUnknownWorkspace(shell, params.ws)),
                // The calendar library is large, so it loads when the screen is first opened.
                lazy: lazyPage(() => import("./features/calendar/calendar-page"), "CalendarPage"),
              },
              {
                path: "w/:ws/board",
                handle: titled(TITLES.board, (shell, params) => isUnknownWorkspace(shell, params.ws)),
                lazy: lazyPage(() => import("./features/board/board-page"), "BoardPage"),
              },
              {
                path: "w/:ws/media",
                handle: titled(TITLES.media, (shell, params) => isUnknownWorkspace(shell, params.ws)),
                lazy: lazyPage(() => import("./features/media/media-library"), "MediaLibraryPage"),
              },
              {
                path: "w/:ws/media/:id",
                handle: titled(TITLES.media, (shell, params) => isUnknownWorkspace(shell, params.ws)),
                lazy: lazyPage(() => import("./features/media/media-detail"), "MediaDetailPage"),
              },
              {
                path: "connect/result",
                handle: handle(TITLES.connectResult),
                lazy: lazyPage(() => import("./features/channels/connect-result"), "ConnectResultPage"),
              },
              {
                path: "w/:ws",
                handle: titled(TITLES.workspace, (shell, params) => isUnknownWorkspace(shell, params.ws)),
                lazy: lazyPage(() => import("./shell/shell"), "WorkspaceHome"),
              },
              {
                path: "admin",
                handle: titled(TITLES.admin, (shell) => !("error" in shell) && shell.admin === false),
                lazy: lazyPage(() => import("./admin/admin-shell"), "AdminShell"),
                children: [
                  { index: true, loader: () => replace("/admin/flags") },
                  {
                    path: "flags",
                    handle: handle(TITLES.adminFlags),
                    lazy: lazyPage(() => import("./admin/flags"), "FlagsPage"),
                  },
                  {
                    path: "monitoring",
                    handle: handle(TITLES.adminMonitoring),
                    lazy: lazyPage(() => import("./admin/monitoring"), "MonitoringPage"),
                  },
                  {
                    path: "numbers",
                    handle: handle(TITLES.adminNumbers),
                    lazy: lazyPage(() => import("./admin/platform-numbers"), "PlatformNumbersPage"),
                  },
                  // The page's earlier address, which a bookmark may still hold.
                  { path: "queue", loader: () => replace("/admin/monitoring") },
                  {
                    path: "system",
                    handle: handle(TITLES.adminSystem),
                    lazy: lazyPage(() => import("./admin/system"), "SystemPage"),
                  },
                  {
                    path: "releases",
                    handle: handle(TITLES.adminReleases),
                    lazy: lazyPage(() => import("./admin/releases"), "ReleasesPage"),
                  },
                  {
                    path: "providers",
                    handle: handle(TITLES.adminProviders),
                    lazy: lazyPage(() => import("./admin/providers"), "ProvidersPage"),
                  },
                  {
                    path: "signup",
                    handle: handle(TITLES.adminSignup),
                    lazy: lazyPage(() => import("./admin/signup-switch"), "SignupSwitchPage"),
                  },
                  {
                    path: "users",
                    handle: handle(TITLES.adminUsers),
                    lazy: lazyPage(() => import("./admin/users"), "UsersPage"),
                  },
                  {
                    path: "workspaces",
                    handle: handle(TITLES.adminWorkspaces),
                    lazy: lazyPage(() => import("./admin/workspaces"), "WorkspacesPage"),
                  },
                ],
              },
              {
                path: "w/:ws/settings/general",
                handle: titled(TITLES.general, (shell, params) => isUnknownWorkspace(shell, params.ws)),
                lazy: lazyPage(() => import("./settings/general"), "GeneralPage"),
              },
              {
                path: "w/:ws/settings/branding",
                handle: titled(TITLES.clientBrand, (shell, params) => isUnknownWorkspace(shell, params.ws)),
                lazy: lazyPage(() => import("./settings/branding"), "BrandPage"),
              },
              {
                path: "w/:ws/settings/data",
                handle: titled(TITLES.dataExport, (shell, params) => isUnknownWorkspace(shell, params.ws)),
                lazy: lazyPage(() => import("./settings/data-export"), "DataExportPage"),
              },
              {
                path: "w/:ws/settings/danger",
                handle: titled(TITLES.danger, (shell, params) => isUnknownWorkspace(shell, params.ws)),
                lazy: lazyPage(() => import("./settings/danger-zone"), "DangerPage"),
              },
              {
                path: "w/:ws/utm-presets",
                handle: titled(TITLES.utmPresets, (shell, params) => isUnknownWorkspace(shell, params.ws)),
                lazy: lazyPage(() => import("./features/links/presets-page"), "PresetsPage"),
              },
              {
                path: "w/:ws/settings/notifications",
                handle: titled(TITLES.notifications, (shell, params) => isUnknownWorkspace(shell, params.ws)),
                lazy: lazyPage(() => import("./settings/notifications"), "NotificationsSettingsPage"),
              },
              {
                path: "w/:ws/settings/link-shortener",
                handle: titled(TITLES.shortener, (shell, params) => isUnknownWorkspace(shell, params.ws)),
                lazy: lazyPage(() => import("./features/links/shortener-page"), "ShortenerPage"),
              },
              {
                path: "w/:ws/settings/approval-policy",
                handle: titled(TITLES.approvalPolicy, (shell, params) =>
                  isUnknownWorkspace(shell, params.ws),
                ),
                lazy: lazyPage(
                  () => import("./features/approval/policy-editor/policy-editor"),
                  "ApprovalPolicyPage",
                ),
              },
              {
                path: "w/:ws/approvals",
                handle: titled(TITLES.approvals, (shell, params) => isUnknownWorkspace(shell, params.ws)),
                lazy: lazyPage(() => import("./features/approval/inbox/inbox-page"), "ApprovalInboxPage"),
              },
              {
                path: "w/:ws/approvals/:request",
                handle: titled(TITLES.approvalRequest, (shell, params) =>
                  isUnknownWorkspace(shell, params.ws),
                ),
                lazy: lazyPage(
                  () => import("./features/approval/request/request-page"),
                  "ApprovalRequestPage",
                ),
              },
              {
                path: "w/:ws/settings/members",
                handle: titled(TITLES.members, (shell, params) => isUnknownWorkspace(shell, params.ws)),
                lazy: lazyPage(() => import("./settings/members"), "MembersPage"),
              },
              {
                path: "w/:ws/settings/roles",
                handle: titled(TITLES.roles, (shell, params) => isUnknownWorkspace(shell, params.ws)),
                lazy: lazyPage(() => import("./settings/roles-page"), "RolesPage"),
              },
              {
                path: "w/:ws/settings/api-keys",
                handle: titled(TITLES.apiKeys, (shell, params) => isUnknownWorkspace(shell, params.ws)),
                lazy: lazyPage(() => import("./features/developers/api-keys/api-keys-page"), "ApiKeysPage"),
              },
              {
                path: "w/:ws/settings/agents",
                handle: titled(TITLES.agents, (shell, params) => isUnknownWorkspace(shell, params.ws)),
                lazy: lazyPage(() => import("./settings/agents/agents-page"), "AgentsPage"),
              },
              {
                path: "w/:ws/settings/oauth-apps",
                handle: titled(TITLES.oauthApps, (shell, params) => isUnknownWorkspace(shell, params.ws)),
                lazy: lazyPage(
                  () => import("./features/developers/oauth-apps/oauth-apps-page"),
                  "OAuthAppsPage",
                ),
              },
              {
                path: "w/:ws/settings/webhooks",
                handle: titled(TITLES.webhooks, (shell, params) => isUnknownWorkspace(shell, params.ws)),
                lazy: lazyPage(() => import("./features/developers/webhooks/webhooks-page"), "WebhooksPage"),
              },
              {
                path: "w/:ws/settings/webhooks/:id",
                handle: titled(TITLES.webhookLog, (shell, params) => isUnknownWorkspace(shell, params.ws)),
                lazy: lazyPage(() => import("./features/developers/webhook-log/log-page"), "WebhookLogPage"),
              },
              {
                path: "w/:ws/settings/developers",
                handle: titled(TITLES.developers, (shell, params) => isUnknownWorkspace(shell, params.ws)),
                lazy: lazyPage(() => import("./features/developers/start/start-page"), "DeveloperStartPage"),
              },
              {
                path: "w/:ws/settings/request-log",
                handle: titled(TITLES.requestLog, (shell, params) => isUnknownWorkspace(shell, params.ws)),
                lazy: lazyPage(
                  () => import("./features/developers/request-log/request-log-page"),
                  "RequestLogPage",
                ),
              },
              {
                path: "w/:ws/settings/share-links",
                handle: titled(TITLES.shareLinks, (shell, params) => isUnknownWorkspace(shell, params.ws)),
                lazy: lazyPage(() => import("./features/share-links/share-links-page"), "ShareLinksPage"),
              },
              {
                path: "w/:ws/settings/audit",
                handle: titled(TITLES.audit, (shell, params) => isUnknownWorkspace(shell, params.ws)),
                lazy: lazyPage(() => import("./features/audit/audit-page"), "AuditPage"),
              },
              {
                path: "o/:org/audit",
                handle: titled(TITLES.orgAudit, (shell, params) => isUnknownOrganization(shell, params.org)),
                lazy: lazyPage(() => import("./features/audit/audit-page"), "OrganizationAuditPage"),
              },
              {
                path: "o/:org/members",
                handle: titled(TITLES.orgMembers, (shell, params) =>
                  isUnknownOrganization(shell, params.org),
                ),
                lazy: lazyPage(() => import("./org/members"), "OrganizationMembersPage"),
              },
              {
                path: "o/:org/ai-keys",
                // Unlike its neighbours, this page is also a personal organization's.
                handle: titled(
                  TITLES.aiKeys,
                  (shell, params) =>
                    isUnknownOrganization(shell, params.org) &&
                    !("organizations" in shell && shell.organizations.some((one) => one.id === params.org)),
                ),
                lazy: lazyPage(
                  () => import("./features/ai/keys/organization-page"),
                  "OrganizationAiKeysPage",
                ),
              },
              {
                path: "o/:org/sso",
                handle: titled(TITLES.orgSso, (shell, params) => isUnknownOrganization(shell, params.org)),
                lazy: lazyPage(() => import("./org/sso"), "OrganizationSsoPage"),
              },
              {
                path: "o/:org/branding",
                handle: titled(TITLES.orgBranding, (shell, params) =>
                  isUnknownOrganization(shell, params.org),
                ),
                lazy: lazyPage(() => import("./org/branding"), "OrganizationBrandingPage"),
              },
              {
                path: "o/:org/data",
                handle: titled(TITLES.orgData, (shell, params) => isUnknownOrganization(shell, params.org)),
                lazy: lazyPage(() => import("./org/data"), "OrganizationDataPage"),
              },
              {
                path: "o/:org/billing",
                handle: titled(TITLES.billing, (shell, params) => isUnknownOrganization(shell, params.org)),
                lazy: lazyPage(() => import("./billing/billing"), "BillingPage"),
              },
              {
                path: "o/:org/clients",
                handle: titled(TITLES.clients, (shell, params) => isUnknownOrganization(shell, params.org)),
                lazy: lazyPage(() => import("./org/clients"), "ClientsPage"),
              },
              {
                path: "o/:org",
                handle: titled(TITLES.allClients, (shell, params) =>
                  isUnknownOrganization(shell, params.org),
                ),
                lazy: lazyPage(() => import("./features/all-clients/all-clients-page"), "AllClientsPage"),
              },
              {
                path: "o/:org/calendar",
                handle: titled(TITLES.allCalendar, (shell, params) =>
                  isUnknownOrganization(shell, params.org),
                ),
                lazy: lazyPage(
                  () => import("./features/all-clients/all-clients-calendar"),
                  "AllCalendarPage",
                ),
              },
              {
                path: "o/:org/approvals",
                handle: titled(TITLES.allApprovals, (shell, params) =>
                  isUnknownOrganization(shell, params.org),
                ),
                lazy: lazyPage(
                  () => import("./features/all-clients/approvals/all-approvals-page"),
                  "AllApprovalsPage",
                ),
              },
              {
                path: "o/:org/channels",
                handle: titled(TITLES.allChannels, (shell, params) =>
                  isUnknownOrganization(shell, params.org),
                ),
                lazy: lazyPage(
                  () => import("./features/all-clients/all-clients-channels"),
                  "AllChannelsPage",
                ),
              },
            ],
          },
        ],
      },
      { path: "*", handle: handle(TITLES.notFound), element: <NotFoundPage /> },
    ],
  },
];
