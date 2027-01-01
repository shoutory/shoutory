// Only type imports, so the repository's invariant can load this file with Node and check it against the app's routes.
import { readFileSync } from "node:fs";
import type { Page, Route } from "@playwright/test";
import type { linked } from "../../apps/web/src/account/linked-accounts.js";
import type { monitoringSchema } from "../../apps/web/src/admin/monitoring-answer.js";
import type { platformNumbersSchema } from "../../apps/web/src/admin/platform-numbers-answer.js";
import type { listed as socialCredentials } from "../../apps/web/src/admin/social-credentials.js";
import type { usersSchema } from "../../apps/web/src/admin/users.js";
import type { workspacesSchema } from "../../apps/web/src/admin/workspaces.js";
import type { mode as signupMode } from "../../apps/web/src/auth/instance-mode.js";
import type { link as invitationLink } from "../../apps/web/src/auth/invitation-link.js";
import type { providers as socialProviders } from "../../apps/web/src/auth/social.js";
import type {
  serversSchema as modelServers,
  organizationKeysSchema as organizationKeys,
  workspaceViewSchema as workspaceKeys,
} from "../../apps/web/src/features/ai/keys/keys-data.js";
import type {
  modelsSchema as aiModels,
  usageSchema as aiUsage,
} from "../../apps/web/src/features/ai/usage/usage-data.js";
import type { kitSchema as brandKit } from "../../apps/web/src/features/ai/words/kit-data.js";
import type {
  calendarAnswer as allClientsCalendar,
  channelRow as allClientsChannel,
  approvalRow,
  clientRow,
} from "../../apps/web/src/features/all-clients/all-clients-data.js";
import type {
  pageSchema as auditPage,
  exportPageSchema,
  retentionSchema,
} from "../../apps/web/src/features/audit/audit-data.js";
import type { pageSchema as boardPage } from "../../apps/web/src/features/board/board-data.js";
import type { answerSchema as calendarAnswer } from "../../apps/web/src/features/calendar/calendar-data.js";
import type { impactSchema as disconnectImpact } from "../../apps/web/src/features/channels/channel-disconnect.js";
import type { channelSchema, providersSchema } from "../../apps/web/src/features/channels/channel-facts.js";
import type { detailSchema as channelDetail } from "../../apps/web/src/features/channels/channel-health.js";
import type { pageSchema as channelPage } from "../../apps/web/src/features/channels/channels-hub.js";
import type { platformSchema } from "../../apps/web/src/features/channels/connect-wizard.js";
import type { commentList } from "../../apps/web/src/features/comments/comment-data.js";
import type {
  estimateSchema,
  answerSchema as writingAnswer,
} from "../../apps/web/src/features/composer/assistant/writing-api.js";
import type { detailOrNone, providerList } from "../../apps/web/src/features/composer/composer.js";
import type { snippetList } from "../../apps/web/src/features/composer/helpers/helpers-data.js";
import type { listSchema as apiKeyList } from "../../apps/web/src/features/developers/api-keys/api-keys-page.js";
import type { listSchema as connectedList } from "../../apps/web/src/features/developers/connected-apps/connected-apps-page.js";
import type { displaySchema } from "../../apps/web/src/features/developers/consent/consent-data.js";
import type { requestSchema as deviceRequest } from "../../apps/web/src/features/developers/device/device-data.js";
import type { listSchema as oauthAppList } from "../../apps/web/src/features/developers/oauth-apps/oauth-apps-page.js";
import type { pageSchema as requestLogPage } from "../../apps/web/src/features/developers/request-log/request-log-data.js";
import type { linkSchema as uploadLink } from "../../apps/web/src/features/developers/upload/upload-data.js";
import type { pageSchema as deliveryPage } from "../../apps/web/src/features/developers/webhook-log/log-data.js";
import type { listSchema as endpointList } from "../../apps/web/src/features/developers/webhooks/webhooks-page.js";
import type { poolList } from "../../apps/web/src/features/evergreen/evergreen-data.js";
import type { ideaList } from "../../apps/web/src/features/ideas/ideas-data.js";
import type {
  jobSchema,
  rowsPageSchema,
  stagedSchema,
  startedSchema,
} from "../../apps/web/src/features/import/import-data.js";
import type { filingSchema } from "../../apps/web/src/features/labels/label-data.js";
import type { campaignList, labelList } from "../../apps/web/src/features/labels/post-filing.js";
import type { presetList } from "../../apps/web/src/features/links/links-data.js";
import type {
  fitSchema,
  mediaSchema,
  detailSchema as mediumDetail,
} from "../../apps/web/src/features/media/media.js";
import type { channelsSchema as mediumChannels } from "../../apps/web/src/features/media/media-detail.js";
import type { pageSchema as mediaPage } from "../../apps/web/src/features/media/media-library.js";
import type { noticePageSchema } from "../../apps/web/src/features/notifications/notice-items.js";
import type { countSchema } from "../../apps/web/src/features/notifications/use-notices.js";
import type { commentPage } from "../../apps/web/src/features/portal/portal-data.js";
import type { answerSchema as reviewOpened } from "../../apps/web/src/features/portal/review-page.js";
import type { detailSchema as postDetail } from "../../apps/web/src/features/posts/post-facts.js";
import type { pageSchema as postPage } from "../../apps/web/src/features/posts/posts-list.js";
import type { pageSchema as restorePage } from "../../apps/web/src/features/posts/restore-hold.js";
import type { queuedSchema } from "../../apps/web/src/features/queues/arrange.js";
import type { freeSlotsSchema } from "../../apps/web/src/features/queues/queue-data.js";
import type { queueList } from "../../apps/web/src/features/queues/queues-page.js";
import type { ruleList } from "../../apps/web/src/features/recurrence/recurrence-page.js";
import type { feedList } from "../../apps/web/src/features/rss/rss-data.js";
import type { pageSchema as connectPage } from "../../apps/web/src/features/share/share-connect.js";
import type {
  answerSchema as gateAnswer,
  pageSchema as gatePage,
} from "../../apps/web/src/features/share/use-share-open.js";
import type { linkPage } from "../../apps/web/src/features/share-links/client-links.js";
import type { handedLink, handedSchema } from "../../apps/web/src/features/share-links/handed-links.js";
import type { contactsSchema, grantPage } from "../../apps/web/src/features/share-links/share-links-page.js";
import type { list as myInvitations } from "../../apps/web/src/onboarding/my-invitations.js";
import type { invitationsSchema } from "../../apps/web/src/org/members.js";
import type { listSchema as policyList } from "../../apps/web/src/settings/agents/agents-page.js";
import type { brand } from "../../apps/web/src/settings/branding.js";
import type { membersSchema } from "../../apps/web/src/settings/members.js";
import type { listSchema as targetList } from "../../apps/web/src/settings/notification-targets.js";
import type { approvalPolicyAnswer } from "../../packages/core/src/approval/policy.js";
import type { inboxAnswer, RequestAnswer } from "../../packages/core/src/approval/view-model.js";
import type { shareCalendar, sharePreview } from "../../packages/core/src/portal/share-view.js";
import type {
  portalListItem,
  portalRequest,
  portalShell,
} from "../../packages/core/src/portal/view-model.js";

// What a planted answer has to be: what the schema its page reads it with accepts, so that a page whose schema changes
// fails the typecheck here and not only as a picture of its error panel.
type Sent<S extends { _zod: { input: unknown } }> = S["_zod"]["input"];
type Monitoring = Sent<typeof monitoringSchema>;
type Card = Sent<typeof boardPage>["data"][number];
type CalendarItem = Sent<typeof calendarAnswer>["items"][number];
type InboxRow = Sent<typeof inboxAnswer>["items"][number];
type ListedPost = Sent<typeof postPage>["data"][number];
type PostTarget = Sent<typeof postDetail>["targets"][number];
type Operation = NonNullable<PostTarget["operation"]>;
// What a route answers of a post beside what the page reads.
type ServerPost = Record<
  "status" | "author_kind" | "author_id" | "current_version_id" | "created_at" | "updated_at",
  string
>;

export interface Context {
  readonly workspace: string;
  readonly organization: string;
  readonly flagKey: string;
}

export interface Screen {
  readonly id: string;
  readonly pattern: string;
  readonly audience: "signed-out" | "founder";
  readonly open: (page: Page, context: Context) => Promise<void>;
  readonly scrollRegions?: readonly string[];
  /** The screen is a failure's own page; on any other, an error panel fails its picture. */
  readonly asksForErrorPanel?: true;
}

export interface Dialog {
  readonly id: string;
  readonly screen: string;
  readonly titleId: string;
  readonly open: (page: Page, context: Context) => Promise<void>;
  readonly role?: "alertdialog";
}

export interface ErrorPage {
  readonly id: string;
  readonly status: number;
  readonly code: string;
  readonly titleId: string;
}

export const EXEMPT: Readonly<Record<string, string>> = {
  admin: "the admin frame; its index only redirects to the flags screen",
  queue: "the earlier address of the monitoring page, which redirects there",
  "auth/sign-in": "a redirect to the sign-in screen, for the link in a mailed message",
  "auth/social/done": "a moment of text before it sends the browser on to the start page",
  "sso/done": "a moment of text before it sends the browser on to the page the person was going to",
};

// The mailed-link part the pages accept in shape: they open and consume nothing, so any 43 base64url characters show
// the screen.
const SOCIAL = [
  { id: "google", name: "Google" },
  { id: "github", name: "GitHub" },
] satisfies Sent<typeof socialProviders>;

const signup = (part: { admin: boolean; mail: boolean }) =>
  ({ open: false, ...part }) satisfies Sent<typeof signupMode>;

const LINK_PART = "e2e-quality-link-0123456789-ABCDEFGHIJKLMNO";

// A refusal the person never sees still means the page is not as built. Events are recorded by `setPreferences`.
export async function expectNoPolicyViolation(page: Page): Promise<void> {
  const refused = await page.evaluate(() => (window as unknown as { __policy?: string[] }).__policy ?? []);
  if (refused.length > 0) throw new Error(`the content security policy refused: ${refused.join(" | ")}`);
}

const ready = async (page: Page) => {
  await page.waitForLoadState("networkidle");
  await page.locator("h1").first().waitFor();
  await expectNoPolicyViolation(page);
};
const visit = (path: (context: Context) => string) => async (page: Page, context: Context) => {
  await page.goto(path(context));
  await ready(page);
};
const signedOut = (id: string, pattern: string, path = pattern): Screen => ({
  id,
  pattern,
  audience: "signed-out",
  open: visit(() => path),
});
const failurePage = (id: string, pattern: string, path: string): Screen => ({
  ...signedOut(id, pattern, path),
  asksForErrorPanel: true,
});
// The invitation page asks what its link leads to before it shows anything, and a made-up token leads nowhere.
const INVITED = {
  invite: { name: "Sample workspace", role: "editor" },
  "org-invite": { name: "Sample agency", role: "admin" },
} as const;
const fulfilPeek = (page: Page, path: keyof typeof INVITED) =>
  page.route("**/api/auth/invite/peek", (route) =>
    route.fulfill({
      json: {
        data: {
          state: "live",
          email: "new.member@example.test",
          ...INVITED[path],
        } satisfies Sent<typeof invitationLink>,
      },
    }),
  );
const invitationScreen = (path: keyof typeof INVITED): Screen => ({
  ...signedOut(path, `/${path}`),
  open: async (page, context) => {
    await fulfilPeek(page, path);
    await visit(() => `/${path}#${LINK_PART}`)(page, context);
    await page.locator('a[href^="/sign-in"]').waitFor();
  },
});

// The start page of a person with no workspace and two open invitations: the founder has workspaces, so the lists the
// page reads are fixed here. With `ended`, the first one is accepted after it stopped standing.
const NOTHING = { data: [], meta: { next_cursor: null } };
// A date far ahead, so that the row never turns into "Expired" in a later run's picture.
const PENDING_INVITATION = {
  id: "0190a000-0000-7000-8000-00000000f0a1",
  email: "person.invited.to.the.organization@example.test",
  org_role: "admin",
  expires_at: "2099-01-15T09:00:00Z",
} satisfies Sent<typeof invitationsSchema>[number];
const OPEN_INVITATIONS = [
  { kind: "workspace" as const, name: "Sample workspace", role: "editor" },
  { kind: "organization" as const, name: "Sample agency", role: "admin" },
].map((row, at) => ({
  ...row,
  id: `0190a000-0000-7000-8000-00000000a00${at}`,
  inviter: "Person Sample",
  expires_at: "2027-01-15T10:00:00.000Z",
})) satisfies Sent<typeof myInvitations>;
const invitedStart = (id: string, ended: boolean): Screen => ({
  id,
  pattern: "/",
  audience: "founder",
  open: async (page, context) => {
    for (const list of ["workspaces", "organizations"]) {
      await page.route(
        (url) => url.pathname === `/api/v1/${list}`,
        (route) => route.fulfill({ json: NOTHING }),
      );
    }
    await page.route(
      (url) => url.pathname === "/api/v1/invitations",
      (route) => route.fulfill({ json: { data: OPEN_INVITATIONS } }),
    );
    await page.route("**/api/v1/invitations/*/accept", (route) =>
      route.fulfill({
        status: 410,
        json: { error: { code: "invitation_unusable", message: "-", requestId: "req-1" } },
      }),
    );
    await visit(() => "/")(page, context);
    const accept = page.getByTestId("my-invitation-accept");
    await accept.first().waitFor();
    if (!ended) return;
    await accept.first().click();
    await page.getByRole("status").filter({ hasText: /./ }).first().waitFor();
  },
});

// The audit log is shown from fixed rows: the live ones carry times and request ids that change on every run.
const AUDIT_ROWS = [
  {
    id: "0190a000-0000-7000-8000-00000000e001",
    at: "2026-11-27T10:00:00.000Z",
    actor_kind: "user",
    actor_ref: "0190a000-0000-7000-8000-0000000000aa",
    actor_name: "Person Sample",
    actor_deleted: false,
    action: "approval.requested",
    resource_kind: "approval_request",
    resource_id: "request-1",
    request_id: "req-1",
    metadata: {},
    workspace_id: null,
  },
  {
    id: "0190a000-0000-7000-8000-00000000e002",
    at: "2026-11-27T09:00:00.000Z",
    actor_kind: "user",
    actor_ref: "0190a000-0000-7000-8000-0000000000bb",
    actor_name: null,
    actor_deleted: true,
    action: "post.created",
    resource_kind: "post",
    resource_id: "post-1",
    request_id: "req-2",
    metadata: {},
    workspace_id: null,
  },
] satisfies Sent<typeof auditPage>["data"];
const fulfilAudit = (page: Page, path: string) =>
  page.route(
    (url) => url.pathname === path,
    (route) => route.fulfill({ json: { data: AUDIT_ROWS, meta: { next_cursor: null } } }),
  );

// The exports of the audit screen, dated from the pinned clock: the live list holds whatever other specs asked for,
// from the dates of the run.
const fulfilExports = (page: Page, path: string) => {
  const day = (ago: number) => new Date(FIXED_NOW.getTime() - ago * 86_400_000).toISOString().slice(0, 10);
  const ready = {
    id: "0190a000-0000-7000-8000-00000000f001",
    state: "ready",
    from: day(30),
    to: day(0),
    row_count: 2,
    expires_at: new Date(FIXED_NOW.getTime() + 7 * 86_400_000).toISOString(),
  };
  return page.route(
    (url) => url.pathname === path,
    (route) =>
      route.request().method() === "GET"
        ? route.fulfill({
            json: { data: [ready], meta: { next_cursor: null } } satisfies Sent<typeof exportPageSchema>,
          })
        : route.fallback(),
  );
};

// An administrator's list shown from fixed rows: the live one holds every user and workspace the other specs made, with
// the clock of the run, so its columns would change with the specs that ran before it.
const fixedAdminList = (
  id: string,
  region: string,
  rows: (hoursAgo: (hours: number) => string) => object[],
): Screen => ({
  id,
  pattern: `/admin/${id.replace("admin-", "")}`,
  audience: "founder",
  scrollRegions: [region],
  open: async (page, context) => {
    await page.clock.setFixedTime(FIXED_NOW);
    const hoursAgo = (hours: number) => new Date(FIXED_NOW.getTime() - hours * 3_600_000).toISOString();
    await page.route(
      (url) => url.pathname === `/api/v1/admin/${id.replace("admin-", "")}`,
      (route) => route.fulfill({ json: { data: rows(hoursAgo), meta: { next_cursor: null } } }),
    );
    await visit(() => `/admin/${id.replace("admin-", "")}`)(page, context);
  },
});

const ADMIN_USERS = (hoursAgo: (hours: number) => string) =>
  [
    {
      id: "0190a000-0000-7000-8000-0000000000a1",
      name: "Person Sample",
      email: "person.sample@example.test",
      created_at: hoursAgo(900),
      last_sign_in_at: hoursAgo(2),
      suspended_at: null,
    },
    {
      id: "0190a000-0000-7000-8000-0000000000a2",
      name: "Second Sample",
      email: "second.sample@example.test",
      created_at: hoursAgo(600),
      last_sign_in_at: null,
      suspended_at: null,
    },
    {
      id: "0190a000-0000-7000-8000-0000000000a3",
      name: "Third Sample",
      email: "third.sample@example.test",
      created_at: hoursAgo(300),
      last_sign_in_at: hoursAgo(50),
      suspended_at: hoursAgo(10),
    },
  ] satisfies Sent<typeof usersSchema>;

const ADMIN_WORKSPACES = () =>
  ["Client One", "Client Two"].map((name, index) => ({
    workspace_id: `0190a000-0000-7000-8000-0000000000e${index + 1}`,
    organization_id: "0190a000-0000-7000-8000-0000000000f1",
    name,
    member_count: index + 2,
    post_count: 10 * (index + 1),
    deletion_requested_at: null,
    purge_due_at: null,
    archived_at: null,
    held_by_operations: false,
    channels: index + 1,
    stored_bytes: 5_242_880 * (index + 1),
    published_30d: 12 * index,
    last_published_at: index === 0 ? null : "2026-11-14T09:00:00.000Z",
  })) satisfies Sent<typeof workspacesSchema>;

// The monitoring page from a fixed answer, so that no figure of the stack that runs the tests is in a picture: one
// cause, a server that vanished beside one that runs, a table in every part and a database without the statistics grant.
const monitoringAnswer = (now: string) => {
  const block = { as_of: now, age_seconds: 0 };
  const server: NonNullable<Monitoring["copies"]["list"]>[number] = {
    id: "0190a000-0000-7000-8000-00000000ab12",
    name: "shoutory-app-1",
    role: "all",
    version: "1.0.0",
    started_at: now,
    seen_at: now,
    state: "running",
    figures_at: now,
    figures_old: false,
    cpu: { used: 0.35, allowed: 4 },
    memory: { peak: 536_870_912, limit: 2_147_483_648, machine: 8_589_934_592 },
    storage: { free: 53_687_091_200, total: 107_374_182_400 },
    kills_day: 0,
    requests_hour: { total: 1240, failed: 2, refused: 31 },
    ffmpeg: "7.1",
  };
  // Last heard some minutes before the read, as a server that stopped is on a real install.
  const last = new Date(Date.parse(now) - 6 * 60_000).toISOString();
  const gone = {
    ...server,
    id: "0190a000-0000-7000-8000-00000000cd34",
    name: "shoutory-worker-2",
    role: "worker",
    seen_at: last,
    figures_at: last,
    figures_old: true,
  };
  return {
    now,
    causes: { ...block, list: [{ cause: "copy_vanished", count: 1 }], unavailable: [] },
    copies: {
      ...block,
      list: [server, { ...gone, state: "vanished" }],
      total: {
        cpu_used: 0.35,
        memory_peak: 536_870_912,
        memory_limit: 2_147_483_648,
        requests_hour: { total: 1240, failed: 2, refused: 31 },
      },
      versions: ["1.0.0"],
    },
    requests: {
      ...block,
      last_hour: { total: 1240, failed: 2, refused: 31, p95: { ms: 250, over: false } },
      last_day: { total: 28_400, failed: 17, refused: 402, p95: { ms: 500, over: false } },
    },
    ...monitoringPublishing(block),
    ...monitoringWork(block),
    ...monitoringGrow(),
  } satisfies Monitoring;
};

// What the database above can say: without the statistics grant the room for a worker is not known.
const monitoringGrow = () => {
  type Step = Monitoring["grow"]["steps"][number];
  const step = (
    name: Step["step"],
    stops: boolean,
    now: number | null,
    blocked: Step["blocked"] = null,
  ): Step => ({ step: name, stops, now, env: null, blocked });
  return {
    grow: {
      tight: "none",
      compose: true,
      connections: { needed: 54, free: null },
      steps: [
        step("worker", false, 0, "room_unknown"),
        step("web", false, 1, "needs_balancer"),
        step("machine", true, null),
        { ...step("connections", true, 97), env: ["SHOUTORY_MAX_CONNECTIONS=200"] },
        step("database", true, null),
        step("s3", true, null),
      ],
    },
  } satisfies Pick<Monitoring, "grow">;
};

const monitoringPublishing = (block: { as_of: string; age_seconds: number }) => {
  const sent = { provider_id: "mastodon", published: 41, partly_published: 1, failed: 2, missed: 0 };
  const rows = [
    { ...sent, recorded: 1, late: 3 },
    { ...sent, provider_id: "bluesky", published: 7, partly_published: 0, failed: 0, recorded: 0, late: 0 },
  ];
  return {
    publishing: {
      ...block,
      day: rows,
      week: rows,
      reasons: [{ provider_id: "mastodon", reason: "permanent", total: 2 }],
      paused: [{ provider_id: "bluesky", reason: "channel_disabled", total: 1 }],
      api_versions: [
        { provider_id: "bluesky", expires_on: null },
        { provider_id: "mastodon", expires_on: null },
      ],
    },
  } satisfies Pick<Monitoring, "publishing">;
};

const monitoringWork = (block: { as_of: string; age_seconds: number }) =>
  ({
    queue: {
      ...block,
      worker: { running: true, seen_at: block.as_of },
      jobs_installed: true,
      job_lag_seconds: 3,
      outbox_lag_seconds: 2,
      jobs_waiting: 4,
      overdue_oldest_seconds: 0,
      open_states: [
        { state: "pending", total: 18 },
        { state: "paused", total: 1 },
      ],
      stuck: 0,
      reconcile_backlog: 0,
      reconcile_overdue: 0,
    },
    work: {
      ...block,
      mail_set_up: true,
      mail: { waiting: 0, failed: 0 },
      webhooks: { waiting: 2, failed: 0 },
      media: { waiting: 1, failed: 0 },
      channels_to_reconnect: [{ provider_id: "mastodon", total: 1 }],
    },
    databases: {
      ...block,
      list: [
        {
          name: "shoutory",
          version: "18.1",
          size_bytes: 524_288_000,
          connections_used: 14,
          connections_own: null,
          connections_other: null,
          connections_about: true,
          connections_max: 97,
          longest_transaction_seconds: null,
          standbys: [{ caught_up: true, delay_seconds: null }],
        },
      ],
    },
  }) satisfies Pick<Monitoring, "queue" | "work" | "databases">;

const monitoringScreen = (): Screen => ({
  id: "monitoring",
  pattern: "/admin/monitoring",
  audience: "founder",
  scrollRegions: ["servers-scroll", "requests-scroll", "published-scroll", "reasons-scroll", "paused-scroll"],
  open: async (page, context) => {
    await page.clock.setFixedTime(FIXED_NOW);
    const answer = monitoringAnswer(FIXED_NOW.toISOString());
    await page.route(
      (url) => url.pathname === "/api/v1/admin/monitoring",
      (route) => route.fulfill({ json: { data: answer } }),
    );
    await page.route(
      (url) => url.pathname === "/api/v1/admin/monitoring/attention",
      (route) => route.fulfill({ json: { data: answer.causes } }),
    );
    await visit(() => "/admin/monitoring")(page, context);
  },
});

// The platform numbers from a fixed answer, for the same reason: a week with posts on most days, one quiet day and
// large totals.
const platformNumbersAnswer = (now: string) => {
  const ended = {
    published: 12_840,
    partly_published: 31,
    failed: 214,
    missed: 6,
    recorded: 12,
    success_rate: 0.9813,
  };
  const day = (back: number) => new Date(Date.parse(now) - back * 86_400_000).toISOString().slice(0, 10);
  const published = [640, 1810, 1960, 0, 1720, 2240, 2105, 2365];
  return {
    as_of: now,
    posts: ended,
    has_endings: true,
    by_network: [
      { ...ended, provider_id: "mastodon" },
      { ...ended, provider_id: "bluesky", published: 7, partly_published: 0, failed: 0, success_rate: 1 },
    ],
    by_origin: [
      { ...ended, origin: "app" },
      { ...ended, origin: "api", published: 402, failed: 3, success_rate: 0.9234 },
    ],
    by_day: published.map((total, index) => ({
      day: day(published.length - 1 - index),
      published: total,
      failed: index === 2 ? 180 : index,
    })),
    organizations: { active: 118, idle: 24 },
    people: { total: 1_204, new: 37 },
    workspaces: { total: 312, new: 9 },
    channels: { total: 1_508, new: 41 },
    channels_to_reconnect: 4,
    scheduled: 8_920,
    files: 45_310,
    stored_bytes: 53_687_091_200,
    first_post: { organizations: 96, median_seconds: 93_600 },
  } satisfies Sent<typeof platformNumbersSchema>;
};

const platformNumbersScreen = (): Screen => ({
  id: "numbers",
  pattern: "/admin/numbers",
  audience: "founder",
  scrollRegions: ["numbers-networks", "numbers-origins", "numbers-days"],
  open: async (page, context) => {
    await page.clock.setFixedTime(FIXED_NOW);
    await page.route(
      (url) => url.pathname === "/api/v1/admin/platform-numbers",
      (route) => route.fulfill({ json: { data: platformNumbersAnswer(FIXED_NOW.toISOString()) } }),
    );
    await visit(() => "/admin/numbers")(page, context);
  },
});

const founder = (
  id: string,
  pattern: string,
  path: (context: Context) => string,
  scrollRegions: readonly string[] = [],
): Screen => ({ id, pattern, audience: "founder", open: visit(path), scrollRegions });

// The client review pages need a live portal session, so they are shown from fixed answers: nothing here reads or
// spends a grant, and the same screen opens in every cell.
const PORTAL_REQUEST = "0190a000-0000-7000-8000-0000000000b1";
const PORTAL_POST = "0190a000-0000-7000-8000-0000000000c1";
const PORTAL_VERSION = "0190a000-0000-7000-8000-0000000000d1";
const portalCard = {
  request_id: PORTAL_REQUEST,
  post_id: PORTAL_POST,
  version_id: PORTAL_VERSION,
  kind: "publish",
  due_at: "2099-06-01T09:00:00.000Z",
  preview: "Launch day is here",
  channels: ["Acme Page"],
  thumb_media_id: null,
  decision: null,
  decided_at: null,
  open_comments: 0,
  held: false,
} satisfies Sent<typeof portalListItem>;
const portalView = {
  request_id: PORTAL_REQUEST,
  post_id: PORTAL_POST,
  version_id: PORTAL_VERSION,
  version_no: 1,
  kind: "publish",
  state: "open",
  stale: false,
  replaced: false,
  can_decide: true,
  decide_reason: null,
  undo_until: null,
  due_at: "2099-06-01T09:00:00.000Z",
  decisions: [],
  variants: [
    {
      ref: 0,
      channel: { display_name: "Acme Page", handle: null },
      locale: null,
      post_type: "text",
      text: [{ kind: "text", text: "Launch day is here" }],
      text_is_draft: false,
      parts: [],
      media: [],
      schedule: { local_due: "2099-06-01T09:00:00", due_tz: "UTC", due_at: "2099-06-01T09:00:00.000Z" },
      send: null,
    },
  ],
  can_hold: false,
  held: false,
} satisfies Sent<typeof portalRequest>;
// The same request after the client approved it, where the only thing left is to put it on hold.
const portalApproved = {
  ...portalView,
  state: "approved",
  can_decide: false,
  decide_reason: "already_decided",
  variants: portalView.variants.map((variant) => ({ ...variant, send: "waiting" })),
  can_hold: true,
} satisfies Sent<typeof portalRequest>;
const PORTAL_SHELL = {
  contact_name: "Client One",
  workspace_name: "Acme One",
  expires_at: "2099-12-01T10:00:00.000Z",
  branding: { product_name: null, colours: null, has_logo: false },
} satisfies Omit<Sent<typeof portalShell>, "locale">;
const portalBody = (pathname: string, decided: boolean, locale: "en" | "ar") => {
  if (pathname === "/api/portal/shell") return { data: { ...PORTAL_SHELL, locale } };
  if (pathname === "/api/portal/review") {
    const done = decided
      ? { decision: "approve" as const, decided_at: "2099-05-01T10:00:00.000Z" }
      : undefined;
    const row: Sent<typeof portalListItem> = { ...portalCard, ...done };
    return { data: [row], meta: { next_cursor: null } };
  }
  if (pathname.endsWith("/comments")) {
    return { data: [], meta: { next_cursor: null } } satisfies Sent<typeof commentPage>;
  }
  return { data: portalView };
};
const portalScreen = (id: string, pattern: string, path: string): Screen => ({
  id,
  pattern,
  audience: "signed-out",
  open: async (page, context) => {
    // A client's page speaks the language of their contact, so the fixed answer follows the language the cell set.
    await page.route("**/api/portal/**", async (route) => {
      const url = new URL(route.request().url());
      const stored = await page.evaluate(() => localStorage.getItem("shoutory.locale"));
      const locale = stored === "ar" ? "ar" : "en";
      return route.fulfill({
        json: portalBody(url.pathname, url.searchParams.get("decided") === "true", locale),
      });
    });
    await visit(() => path)(page, context);
  },
});

// A share link is read with no seat and spends a link, so its pages are shown from fixed answers too.
type ShareStatus = Sent<typeof shareCalendar>["items"][number]["status"];
const shareItem = (ref: number, day: number, status: ShareStatus, excerpt: string) => ({
  ref,
  local_due: `2099-06-0${day}T09:00`,
  due_tz: "UTC",
  status,
  excerpt,
  channel_name: "Acme Page",
});
const SHARE_CALENDAR = {
  items: [
    shareItem(1, 1, "scheduled", "Launch day is here"),
    shareItem(2, 2, "published", "Thanks for joining us"),
  ],
  truncated: false,
  window: { from: "2099-05-31T00:00:00.000Z", to: "2099-06-08T00:00:00.000Z" },
} satisfies Sent<typeof shareCalendar>;
const SHARE_PREVIEW = {
  variants: [
    {
      ref: 0,
      channel_name: "Acme Page",
      locale: "en",
      post_type: "post",
      text: [{ kind: "text", text: "Launch day is here" }],
      parts: [],
      media: [],
      schedule: { local_due: "2099-06-01T09:00:00", due_tz: "UTC", due_at: "2099-06-01T09:00:00.000Z" },
      published_at: null,
    },
  ],
  can_comment: true,
  expires_at: "2099-06-15T09:00:00.000Z",
} satisfies Sent<typeof sharePreview>;
const SHARE_CONNECT = {
  provider: { id: "fixture_oauth", name: "Acme Network" },
  instance_host: null,
  expires_at: "2099-06-15T09:00:00.000Z",
} satisfies Sent<typeof connectPage>;
const shareScreen = (
  id: string,
  pattern: string,
  path: string,
  answer: unknown,
  scrollRegions: readonly string[] = [],
  // A screen that shows the week it is opened in takes the fixed instant the other calendar screens take.
  pinClock = false,
): Screen => ({
  id,
  pattern,
  audience: "signed-out",
  scrollRegions,
  open: async (page, context) => {
    if (pinClock) await page.clock.setFixedTime(FIXED_NOW);
    await page.route("**/api/share/**", (route) => route.fulfill({ json: { data: answer } }));
    await visit(() => path)(page, context);
  },
});

// The gate of a share link before it is opened and after each way an open can end, from fixed answers: the real open
// would spend the link and the throttle of the image.
export const SHARE_GATE_STATES = ["ready", "dead", "used", "unavailable"] as const;
const OPEN_ENDS = { ready: "opened", dead: "dead", used: "consumed", unavailable: "unavailable" } as const;
export async function openShareGate(
  page: Page,
  kind: "calendar" | "preview" | "connect",
  state: (typeof SHARE_GATE_STATES)[number],
): Promise<void> {
  const gate = { nonce: "e2e-nonce" } satisfies Sent<typeof gatePage>;
  const ended = { state: OPEN_ENDS[state] } satisfies Sent<typeof gateAnswer>;
  await page.route("**/api/share/page", (route) => route.fulfill({ json: { data: gate } }));
  await page.route("**/api/share/open", (route) => route.fulfill({ json: { data: ended } }));
  await page.goto(`/share/${kind}#token=${LINK_PART}`);
  await page.getByTestId("share-open").waitFor();
  if (state === "ready") return;
  await page.getByTestId("share-open").click();
  await page.getByTestId("share-open").waitFor({ state: "detached" });
  await page.locator('p[role="status"]').filter({ hasText: /\S/ }).waitFor();
}

// The keys list of the API keys page, from fixed answers: a key in use, one with no expiry whose creator has left, and
// one that was revoked.
const API_KEY_ROW = {
  workspace_count: 1,
  never_expires_reason: null,
  created_at: "2026-03-01T10:00:00.000Z",
  creator_id: "0190a000-0000-7000-8000-0000000000e1",
  creator_name: "Dana Reed",
  revoked_at: null,
  last_used_at: null,
};
const CONNECTED_APPS = [
  {
    client_id: "e2e-app",
    name: "Claude Desktop",
    publisher_host: "claude.example.test",
    verified: false,
    grants: [
      {
        id: "0190a000-0000-7000-8000-0000000000a1",
        workspace_id: "0190a000-0000-7000-8000-0000000000a2",
        workspace_name: "Acme Page",
        user_id: "0190a000-0000-7000-8000-0000000000a3",
        user_name: "Founder",
        scopes: ["posts:read", "posts:create", "offline_access"],
        granted_at: "2026-12-01T10:00:00.000Z",
        last_used_at: "2026-12-05T09:30:00.000Z",
      },
    ],
  },
] satisfies Sent<typeof connectedList>;
const CONSENT_DISPLAY = {
  client_id: "e2e-app",
  name: "Claude Desktop",
  publisher_host: "claude.example.test",
  redirect_host: "claude.example.test",
  redirect_local: false,
  verified: false,
  scopes: ["posts:read", "posts:create", "offline_access"],
  reached: [],
} satisfies Sent<typeof displaySchema>;
const DEVICE_REQUEST = {
  app_name: "Shoutory CLI",
  requested_at: "2026-12-20T10:00:00.000Z",
  address: "203.0.113.7",
  scopes: ["posts:read", "posts:delete", "offline_access"],
  reached: [
    {
      workspace_id: "0190a000-0000-7000-8000-0000000000c1",
      name: "Acme Page",
      mode: "supervised",
      daily_post_cap: 7,
    },
  ],
} satisfies Sent<typeof deviceRequest>;
const OAUTH_APPS = [
  {
    client_id: "k08-fixture-billing-bridge",
    name: "Billing bridge",
    redirect_uris: ["https://billing.customer.example.test/oauth/callback"],
    application_type: "web",
    created_at: "2026-12-01T10:00:00.000Z",
    connections: 2,
  },
  {
    client_id: "k08-fixture-desktop-helper",
    name: "Desktop helper",
    redirect_uris: ["http://127.0.0.1:8080/callback", "https://helper.customer.example.test/callback"],
    application_type: "native",
    created_at: "2026-12-02T10:00:00.000Z",
    connections: 0,
  },
] satisfies Sent<typeof oauthAppList>;
// One endpoint in a rotation overlap and one turned off after its failures, so both lines and the banner are shown.
const WEBHOOK_ENDPOINTS = [
  {
    id: "0190a000-0000-7000-8000-0000000000b1",
    url: "https://hooks.customer.example.test/shoutory",
    event_types: ["operation.published", "operation.failed", "approval.requested"],
    status: "active",
    consecutive_failures: 0,
    version: 2,
    overlap_until: "2099-12-01T10:00:00.000Z",
    last_response: null,
  },
  {
    id: "0190a000-0000-7000-8000-0000000000b2",
    url: "https://old.customer.example.test/events",
    event_types: ["post.scheduled"],
    status: "disabled_failures",
    consecutive_failures: 20,
    version: 5,
    overlap_until: null,
    last_response: { class: "server_error", status: 503, at: "2026-12-02T10:00:00.000Z" },
  },
] satisfies Sent<typeof endpointList>;
// One waiting attempt and one the receiver refused, with the answer it gave.
const WEBHOOK_DELIVERIES = [
  {
    id: "0190a000-0000-7000-8000-0000000000d2",
    event_id: "0190a000-0000-7000-8000-0000000000f1",
    event_type: "operation.published",
    sequence: 41,
    attempt: 2,
    status: "pending",
    class: null,
    response_status: null,
    excerpt: "",
    attempted_at: null,
    next_attempt_at: "2026-12-02T10:00:30.000Z",
    duration_ms: null,
  },
  {
    id: "0190a000-0000-7000-8000-0000000000d1",
    event_id: "0190a000-0000-7000-8000-0000000000f1",
    event_type: "operation.published",
    sequence: 41,
    attempt: 1,
    status: "failed",
    class: "server_error",
    response_status: 503,
    excerpt: '{"error":"the queue is full, try again later"}',
    attempted_at: "2026-12-02T10:00:00.000Z",
    next_attempt_at: null,
    duration_ms: 212,
  },
] satisfies Sent<typeof deliveryPage>["data"];
const UPLOAD_LINK = {
  state: "ready",
  file_name: "cover.png",
  content_type: "image/png",
  size_bytes: 204800,
  expires_at: "2099-12-01T10:00:00.000Z",
} satisfies Sent<typeof uploadLink>;
// A call that ran a tool, one that was refused on a route that is to be removed, and one of a key that is gone.
const CALLS = [
  {
    at: "2026-12-02T10:00:00.000Z",
    request_id: "0190a000-0000-7000-8000-000000000a01",
    method: "POST",
    route: "/mcp",
    status: 200,
    duration_ms: 84,
    tool: "list_channels",
    principal: { kind: "app", id: "0190a000-0000-7000-8000-0000000000a1", name: "Billing bridge" },
  },
  {
    at: "2026-12-02T09:00:00.000Z",
    request_id: "0190a000-0000-7000-8000-000000000a02",
    method: "GET",
    route: "/api/v1/workspaces/{workspace_id}/posts",
    status: 403,
    duration_ms: 12,
    tool: null,
    principal: { kind: "api_key", id: "0190a000-0000-7000-8000-0000000000f1", name: "Nightly import" },
    deprecation: { sunset: "2027-06-30T00:00:00.000Z", replacement: "/api/v1/posts" },
  },
  {
    at: "2026-12-02T08:00:00.000Z",
    request_id: "0190a000-0000-7000-8000-000000000a03",
    method: "GET",
    route: "/api/v1/workspaces/{workspace_id}/channels",
    status: 500,
    duration_ms: 1204,
    tool: null,
    principal: { kind: "removed", id: "0190a000-0000-7000-8000-0000000000f9", name: null },
  },
] satisfies Sent<typeof requestLogPage>["data"];
// One key of the workspace, one of the organization's that serves it, and one server: the same in every run.
const AI_SERVER = { id: "0190a000-0000-7000-8000-0000000000f1", base_url: "https://models.example.test/v1" };
const AI_KEY = {
  id: "0190a000-0000-7000-8000-0000000000f2",
  provider: "openai",
  server_id: null,
  label: "Team account",
  last4: "a1b2",
  created_at: "2026-12-01T10:00:00.000Z",
  updated_at: "2026-12-01T10:00:00.000Z",
  added_by: "Mona Haddad",
};
const AI_WORKSPACE_VIEW = {
  keys: [AI_KEY],
  organization_providers: ["anthropic"],
  servers: [AI_SERVER],
} satisfies Sent<typeof workspaceKeys>;
const AI_USAGE_VIEW = {
  ai_enabled: true,
  daily_credit_cap: 5_000_000,
  used_credits: 1_240_000,
  by_feature: { rewrite: 900_000, translate: 340_000 },
  day: "2026-12-30",
  zone: "Africa/Cairo",
  provider: "openai",
  server_id: null,
  base_url: null,
  model: "example-model",
  providers: [{ provider: "openai", server_id: null, source: "workspace", base_url: null }],
} satisfies Sent<typeof aiUsage>;
const AI_MODELS = {
  provider: "openai",
  verdict: "ok",
  models: ["example-model"],
} satisfies Sent<typeof aiModels>;
const AI_BRAND_KIT = {
  banned_words: ["guaranteed", "عرض خاص"],
  version: 3,
} satisfies Sent<typeof brandKit>;
const AI_ORGANIZATION_KEYS = {
  keys: [{ ...AI_KEY, workspace_ids: [] }],
} satisfies Sent<typeof organizationKeys>;
const AI_SERVERS = {
  can_add: true,
  servers: [{ ...AI_SERVER, keys: [] }],
} satisfies Sent<typeof modelServers>;
const AGENT_POLICIES = [
  {
    id: "0190a000-0000-7000-8000-0000000000e1",
    kind: "key",
    name: "Nightly import",
    mode: "bounded",
    daily_post_cap: 3,
    allowed_kinds: ["create_draft", "schedule"],
    version: 1,
    posts_used_today: 1,
    approval_origins: [],
    public_id: "ABCDEFGHIJKLMNOP",
    holder_name: null,
    granted_at: null,
  },
  {
    id: "0190a000-0000-7000-8000-0000000000e2",
    kind: "app",
    name: "Billing bridge",
    mode: "supervised",
    daily_post_cap: 3,
    allowed_kinds: ["create_draft"],
    version: 2,
    posts_used_today: 3,
    approval_origins: [],
    public_id: null,
    holder_name: "Sara Haddad",
    granted_at: "2026-03-05T10:00:00.000Z",
  },
] satisfies Sent<typeof policyList>;
const API_KEYS = [
  {
    ...API_KEY_ROW,
    id: "0190a000-0000-7000-8000-0000000000f1",
    public_id: "ABCDEFGHIJKLMNOP",
    name: "Nightly import",
    scopes: ["posts:read", "posts:create", "channels:read"],
    expires_at: "2099-12-01T10:00:00.000Z",
    last_used_at: "2026-03-05T09:30:00.000Z",
  },
  {
    ...API_KEY_ROW,
    id: "0190a000-0000-7000-8000-0000000000f2",
    public_id: "QRSTUVWXYZ234567",
    name: "Reporting",
    scopes: ["analytics:read"],
    expires_at: null,
    never_expires_reason: "Feeds the weekly client report",
    creator_id: null,
    creator_name: null,
  },
  {
    ...API_KEY_ROW,
    id: "0190a000-0000-7000-8000-0000000000f3",
    public_id: "ZZZZZZZZZZZZZZZZ",
    name: "Old script",
    scopes: ["posts:read"],
    expires_at: "2099-12-01T10:00:00.000Z",
    revoked_at: "2026-03-02T10:00:00.000Z",
  },
] satisfies Sent<typeof apiKeyList>;

// The links list of the share links page, from fixed answers: a live calendar link, a post link that was opened, and
// one that was revoked.
const CLIENT_LINKS = {
  data: [
    {
      id: "0190a000-0000-7000-8000-0000000000d1",
      kind: "calendar",
      expires_at: "2099-12-01T10:00:00.000Z",
      revoked_at: null,
      consumed_at: null,
      created_at: "2099-11-01T10:00:00.000Z",
      post_title: null,
    },
    {
      id: "0190a000-0000-7000-8000-0000000000d2",
      kind: "preview",
      expires_at: "2099-12-01T10:00:00.000Z",
      revoked_at: null,
      consumed_at: "2099-11-02T10:00:00.000Z",
      created_at: "2099-11-01T10:00:00.000Z",
      post_title: "Launch day is here",
    },
    {
      id: "0190a000-0000-7000-8000-0000000000d3",
      kind: "calendar",
      expires_at: "2099-12-01T10:00:00.000Z",
      revoked_at: "2099-11-03T10:00:00.000Z",
      consumed_at: null,
      created_at: "2099-11-01T10:00:00.000Z",
      post_title: null,
    },
  ],
  meta: { next_cursor: null },
} satisfies Sent<typeof linkPage>;

// The image registers no channel routes (the app is built with no provider), so the channels hub is shown from fixed
// answers. The columns of a channel are read from the route that writes them, so a column added there is a field here.
const CHANNEL_CARDS = [
  {
    id: "0190a000-0000-7000-8000-0000000001a1",
    display_name: "Acme Page",
    handle: "@acme_page",
    connection_state: "connected",
    health: "ok",
    health_checked_at: "2026-11-22T10:00:00.000Z",
    actions: ["check"],
  },
  {
    id: "0190a000-0000-7000-8000-0000000001a2",
    display_name: "Acme Shop",
    handle: "@acme_shop",
    connection_state: "needs_reconnect",
    reconnect_deadline: "2026-12-01T00:00:00.000Z",
    actions: ["reconnect"],
  },
  {
    id: "0190a000-0000-7000-8000-0000000001a3",
    display_name: "Acme Blog",
    handle: null,
    connection_state: "disconnected",
    actions: ["reconnect"],
  },
  // Only the fields set here: the other columns of a row are named by the server's source.
] satisfies Partial<Sent<typeof channelSchema>>[] & Partial<Sent<typeof channelPage>["data"][number]>[];
const FIRST_CHANNEL = CHANNEL_CARDS[0]?.id ?? "";

function channelColumns(): string[] {
  const source = readFileSync(
    new URL("../../apps/api/src/routes/channels/channels.ts", import.meta.url),
    "utf8",
  );
  const found = /const ANSWER = `([^`]+)`/.exec(source);
  if (!found?.[1]) throw new Error("the columns of a channel answer were not found in the channels route");
  // The channel's defaults are a list of their own, set below where a screen shows them.
  return found[1]
    .split(",")
    .map((column) => column.trim())
    .filter((column) => !column.startsWith("$"));
}

const channelRows = () =>
  CHANNEL_CARDS.map((card) => ({
    ...Object.fromEntries(channelColumns().map((column) => [column, null])),
    provider_id: "example_network",
    account_kind: "profile",
    capability_epoch: 0,
    ...card,
  }));

async function fulfilProviders(page: Page, workspace: string): Promise<void> {
  await page.route(`**/api/v1/workspaces/${workspace}/providers`, (route) =>
    route.fulfill(
      reply({
        data: [
          {
            id: "example_network",
            display_name: "Example Network",
            lifecycle: "ga",
            auth_kind: "oauth2_pkce",
            connectable: true,
            needs_instance_host: false,
            capabilities: ["text", "image", "thread"],
          },
          // Two pages read this address, each by its own schema.
        ] satisfies (Sent<typeof providersSchema>[number] & Sent<typeof platformSchema>)[],
      }),
    ),
  );
}

async function fulfilHub(page: Page, workspace: string): Promise<void> {
  await page.addInitScript(() => localStorage.setItem("shoutory.zone", "UTC"));
  await page.route(`**/api/v1/workspaces/${workspace}/channels`, (route) =>
    route.fulfill(reply({ data: channelRows(), meta: { next_cursor: null, actions: [] } })),
  );
  await fulfilProviders(page, workspace);
}

// One connected channel the founder may manage, with a fixed end of access.
const DETAIL_ACTIONS = ["check", "disable", "rename", "disconnect"];

// A signature and a UTM preset, both set on the channel of the detail screen.
const SIGNATURE_ID = "0190a000-0000-7000-8000-0000000001b1";
const PRESET_ID = "0190a000-0000-7000-8000-0000000001b2";

async function fulfilDefaults(page: Page, workspace: string): Promise<void> {
  const base = `**/api/v1/workspaces/${workspace}`;
  const kind = "signature" as const;
  const signature = { id: SIGNATURE_ID, kind, name: "Events team", body_preview: "Acme" };
  const snippets = [{ ...signature, version: 1 }] satisfies Sent<typeof snippetList>;
  await page.route(`${base}/snippets?*`, (route) =>
    route.fulfill(reply({ data: snippets, meta: { next_cursor: null } })),
  );
  const preset = { id: PRESET_ID, name: "Spring launch", source: "social", medium: "post" };
  const presets = {
    items: [{ ...preset, campaign: "spring", content: null, term: null }],
  } satisfies Sent<typeof presetList>;
  await page.route(`${base}/utm-presets`, (route) => route.fulfill(reply({ data: presets })));
}

async function fulfilDetail(page: Page, workspace: string): Promise<void> {
  const [channel] = channelRows();
  await page.addInitScript(() => localStorage.setItem("shoutory.zone", "UTC"));
  await fulfilDefaults(page, workspace);
  await page.route(`**/api/v1/workspaces/${workspace}/channels/${channel?.id}`, (route) =>
    route.fulfill(
      reply({
        data: {
          ...channel,
          token_expires_at: "2026-12-20T09:30:00.000Z",
          actions: DETAIL_ACTIONS,
          default_signature_id: SIGNATURE_ID,
          default_utm_preset_id: PRESET_ID,
        },
      }),
    ),
  );
  await page.route(`**/api/v1/workspaces/${workspace}/channels/${channel?.id}/detail`, (route) =>
    route.fulfill(
      reply({
        data: {
          snapshot: {
            api_version: "v2",
            sunset_at: "2099-03-01T00:00:00.000Z",
            capabilities: ["text", "image"],
            observed_at: "2026-12-05T10:00:00.000Z",
          },
          operations: [
            { id: "op1", kind: "publish", state: "published", updated_at: "2026-12-05T11:00:00.000Z" },
            { id: "op2", kind: "publish", state: "failed", updated_at: "2026-12-05T12:00:00.000Z" },
          ],
          quotas: [{ name: "posts", capacity: 300, window_seconds: 3600, used: 12 }],
          link_renewed_at: "2026-12-04T08:30:00.000Z",
        } satisfies Sent<typeof channelDetail>,
      }),
    ),
  );
  await fulfilProviders(page, workspace);
}

// The image has no notices, so they are shown from fixed answers: of channels, posts and an approval request.
async function fulfilNotices(page: Page, workspace: string): Promise<void> {
  const notice = (n: number, kind: string, level: string, vars: object) => ({
    id: `0190a000-0000-7000-8000-0000000004c${n}`,
    kind,
    subject_id: `0190a000-0000-7000-8000-0000000004d${n}`,
    level,
    vars,
    created_at: "2026-11-27T10:00:00.000Z",
    read_at: null,
  });
  const notices = [
    notice(1, "token_expiry", "7d", { name: "Acme Page", days: 7 }),
    notice(2, "needs_human", "escalation_1", { name: "Acme Shop" }),
    notice(3, "channel_at_risk", "e1", { name: "Acme Page" }),
    notice(4, "post_published", "d1798000000", { name: "Autumn sale", published: 2, channels: 3 }),
    notice(5, "approval_reminder", "due", {}),
  ];
  const listed = {
    data: notices,
    meta: { next_cursor: null, snapshot: "1:1:" },
  } satisfies Sent<typeof noticePageSchema>;
  const count = { unread: notices.length } satisfies Sent<typeof countSchema>;
  await page.addInitScript(() => localStorage.setItem("shoutory.zone", "UTC"));
  await page.route(`**/api/v1/workspaces/${workspace}/notifications*`, (route) =>
    route.fulfill(reply(listed)),
  );
  // The bell asks for its count on a path of its own, which the pattern above does not cover: it says what the list shows.
  await page.route(`**/api/v1/workspaces/${workspace}/notifications/count`, (route) =>
    route.fulfill(reply({ data: count })),
  );
}

// One queue in a zone with a clock change, posting at 02:30 each day: the slot that a spring-forward moves.
export const QUEUE_ANSWER = {
  id: "0190a000-0000-7000-8000-0000000006b1",
  name: "Morning posts",
  tz: "Europe/Berlin",
  paused: false,
  version: 1,
  slots: [1, 2, 3, 4, 5, 6, 7].map((weekday) => ({ weekday, local_time: "02:30" })),
  channel_ids: [],
} satisfies Sent<typeof queueList>[number];

export async function fulfilQueues(page: Page, workspace: string): Promise<void> {
  await page.addInitScript(() => localStorage.setItem("shoutory.zone", "UTC"));
  await page.route(`**/api/v1/workspaces/${workspace}/queues`, (route) =>
    route.fulfill(reply({ data: [QUEUE_ANSWER] })),
  );
  await fulfilHub(page, workspace);
}

async function fulfilQueued(page: Page, workspace: string): Promise<void> {
  const base = `**/api/v1/workspaces/${workspace}/queues/${QUEUE_ANSWER.id}`;
  const post = (n: number, excerpt: string, fixed: "held" | null) => ({
    post_id: `0190a000-0000-7000-8000-0000000006c${n}`,
    slot_at: `2031-06-0${n}T00:30:00Z`,
    excerpt,
    fixed,
  });
  const posts = [post(1, "Launch day is here", null), post(2, "Next week we open the shop", "held")];
  const queued = { version: 1, posts, more: false } satisfies Sent<typeof queuedSchema>;
  const free = { slots: ["2031-06-03T00:30:00Z"], horizon_days: 60 } satisfies Sent<typeof freeSlotsSchema>;
  await page.route(`${base}/posts`, (route) => route.fulfill(reply({ data: queued })));
  await page.route(`${base}/free-slots*`, (route) => route.fulfill(reply({ data: free })));
}

// The import wizard at each of its steps, from fixed answers: one valid row, one with a wrong date form and one with an
// unknown label.
const IMPORT_JOB = "0190a000-0000-7000-8000-0000000009a1";
const IMPORT_RAW = { channels: "", time_zone: "", fold: "", media_ids: "", labels: "", campaign: "" };
const IMPORT_ROWS = [
  { row_no: 1, local_date: "2031-06-01", text: "Launch day", errors: [] },
  {
    row_no: 2,
    local_date: "2031-6-1",
    text: "Wrong date form",
    errors: [{ reason: "bad_date", column: "local_date", form: "YYYY-MM-DD" }],
  },
  {
    row_no: 3,
    local_date: "2031-06-02",
    text: "No such label",
    errors: [{ reason: "unknown_label", column: "labels" }],
  },
].map((row) => ({
  row_no: row.row_no,
  raw: { ...IMPORT_RAW, local_date: row.local_date, local_time: "09:00", text: row.text },
  errors: row.errors,
  valid: row.errors.length === 0,
  post_id: null,
  commit_error: null,
}));

// The column table of the help (upload) and the table of rows (review) scroll sideways on a narrow screen.
const SCROLL_OF_IMPORT = {
  upload: ["import-columns-scroll"],
  review: ["import-rows-scroll"],
  done: [],
} as const;

export async function fulfilImport(page: Page, workspace: string): Promise<void> {
  await fulfilHub(page, workspace);
  // The page starts the work with a POST and then asks the job until it leaves `fetching` or `committing`.
  const checked = { id: IMPORT_JOB, total: 3, valid: 1, schedulable: 1, invalid: 2, imported: 0, failed: 0 };
  let committed = false;
  const answers: Record<string, () => unknown> = {
    "PUT ": () => ({ id: IMPORT_JOB, state: "staged", total: 3 }) satisfies Sent<typeof stagedSchema>,
    [`POST ${IMPORT_JOB}/validate`]: () => ({ state: "fetching" }) satisfies Sent<typeof startedSchema>,
    [`GET ${IMPORT_JOB}`]: () =>
      (committed
        ? { ...checked, state: "done", imported: 1, mode: "schedule" }
        : { ...checked, state: "validated" }) satisfies Sent<typeof jobSchema>,
    [`GET ${IMPORT_JOB}/rows`]: () =>
      ({ items: IMPORT_ROWS, next_cursor: null }) satisfies Sent<typeof rowsPageSchema>,
    [`POST ${IMPORT_JOB}/commit`]: () => {
      committed = true;
      return { state: "committing" } satisfies Sent<typeof startedSchema>;
    },
  };
  await page.route(new RegExp(`/api/v1/workspaces/${workspace}/imports`), (route) => {
    const request = route.request();
    const rest = new URL(request.url()).pathname.split("/imports/")[1] ?? "";
    const answer = answers[`${request.method()} ${rest}`]?.();
    return answer === undefined ? route.fallback() : route.fulfill(reply({ data: answer }));
  });
}

async function openImport(page: Page, context: Context, step: "upload" | "review" | "done"): Promise<void> {
  await fulfilImport(page, context.workspace);
  await visit((c) => `/w/${c.workspace}/import`)(page, context);
  if (step === "upload") return;
  await page.locator('input[type="file"]').setInputFiles({
    name: "posts.csv",
    mimeType: "text/csv",
    buffer: Buffer.from("channels,local_date,local_time,text\nx,2031-06-01,09:00,Launch day\n"),
  });
  await page.getByTestId("import-review").waitFor();
  if (step === "review") return;
  await page.getByTestId("import-commit").click();
  await page.getByTestId("import-done").waitFor();
}

// The calendar at a fixed week: a scheduled and a missed post, three in one cell and one short timed post, all in UTC.
export const CALENDAR_DATE = "2026-12-02";

// The browser's "now" for the screens that list dates counted from today (the calendar week, the queue's next slots, the
// recurring posts' next dates), so their pictures do not change with the day they are taken.
export const FIXED_NOW = new Date(`${CALENDAR_DATE}T08:00:00Z`);
const calendarItem = (n: number, due: string, excerpt: string, change: Partial<CalendarItem> = {}) => ({
  variant_id: `0190a000-0000-7000-8000-0000000008a${n}`,
  post_id: `0190a000-0000-7000-8000-0000000008b${n}`,
  channel_id: FIRST_CHANNEL,
  due_at: due,
  local_due: due.slice(0, 19),
  due_tz: "UTC",
  state: "scheduled",
  hold_reason: null,
  author_kind: "user",
  excerpt,
  labels: [],
  actions: ["cancel", "move"],
  move_reason: null,
  ...change,
});
export const CALENDAR_ITEMS = [
  calendarItem(1, "2026-12-02T09:00:00.000Z", "Launch day teaser"),
  calendarItem(2, "2026-12-02T10:00:00.000Z", "Photos from the team day", {
    state: "missed",
    actions: [],
  }),
  calendarItem(3, "2026-12-03T11:00:00.000Z", "First of three in one cell"),
  calendarItem(4, "2026-12-03T11:00:00.000Z", "Second of three in one cell"),
  calendarItem(5, "2026-12-03T11:00:00.000Z", "Third of three in one cell"),
  calendarItem(6, "2026-12-03T14:00:00.000Z", "Short timed post"),
] satisfies Sent<typeof calendarAnswer>["items"];

export async function fulfilCalendar(page: Page, workspace: string): Promise<void> {
  await page.addInitScript(() => localStorage.setItem("shoutory.zone", "UTC"));
  await page.clock.setFixedTime(FIXED_NOW);
  await page.route(`**/api/v1/workspaces/${workspace}/calendar?*`, (route) =>
    route.fulfill(reply({ data: { items: CALENDAR_ITEMS, truncated: false } })),
  );
  await fulfilHub(page, workspace);
}

// The board with a card in each column that shows one, in a workspace that has an approval policy: a post to schedule from
// the composer, one in review that changed since it was sent, one the server lets move to Draft, one that cannot move, and
// an excerpt that mixes directions.
const boardCard = (n: number, status: Card["status"], excerpt: string, change: Partial<Card> = {}) => ({
  id: `0190a000-0000-7000-8000-0000000009a${n}`,
  status,
  author_kind: "user",
  updated_at: "2026-12-01T10:00:00.000Z",
  excerpt,
  labels: [],
  published_count: 0,
  target_count: 1,
  targets: [
    {
      variant_id: `0190a000-0000-7000-8000-0000000009b${n}`,
      channel_id: FIRST_CHANNEL,
      locale: null,
      schedule_state: "draft",
      due_at: null,
      due_tz: null,
      local_due: null,
      published_at: null,
      hold_reason: null,
      operation_state: null,
      actions: [],
    },
  ],
  approval_covers: true,
  moves: [],
  move_reason: null,
  ...change,
});
const BOARD_COLUMN_CARDS: Readonly<Record<string, Card[]>> = {
  draft: [boardCard(1, "draft", "A draft to schedule from the composer")],
  in_review: [
    boardCard(2, "in_review", "عرض Promo for the launch", {
      approval: {
        request_id: "0190a000-0000-7000-8000-0000000009c2",
        kind: "publish",
        step: 1,
        step_count: 2,
        stale: true,
        can_withdraw: true,
      },
      moves: [{ column: "draft", variant_ids: ["0190a000-0000-7000-8000-0000000009b2"] }],
    }),
  ],
  scheduled: [
    boardCard(3, "scheduled", "Launch day teaser", {
      moves: [{ column: "draft", variant_ids: ["0190a000-0000-7000-8000-0000000009b3"] }],
    }),
  ],
  published: [boardCard(4, "published", "Already out", { move_reason: "post_published" })],
};

export async function fulfilBoard(page: Page, workspace: string): Promise<void> {
  await page.addInitScript(() => localStorage.setItem("shoutory.zone", "UTC"));
  await page.clock.setFixedTime(FIXED_NOW);
  await page.route(`**/api/v1/workspaces/${workspace}/board?*`, (route) => {
    const column = new URL(route.request().url()).searchParams.get("column") ?? "";
    return route.fulfill(
      reply({
        data: BOARD_COLUMN_CARDS[column] ?? [],
        meta: { next_cursor: null, approval_policy: true },
      } satisfies Sent<typeof boardPage>),
    );
  });
  await fulfilHub(page, workspace);
}

// Labels and a campaign in every colour family a screen can show, one with a name that mixes directions.
export const LABEL_ANSWERS = [
  { id: "0190a000-0000-7000-8000-0000000007a1", name: "Promo", colour: "red", version: 1, post_count: 3 },
  {
    id: "0190a000-0000-7000-8000-0000000007a2",
    name: "عرض Promo",
    colour: "teal",
    version: 1,
    post_count: 0,
  },
  {
    id: "0190a000-0000-7000-8000-0000000007a3",
    name: "Evergreen",
    colour: "grey",
    version: 1,
    post_count: 1,
  },
] satisfies Sent<typeof labelList>;
export const CAMPAIGN_ANSWERS = [
  {
    id: "0190a000-0000-7000-8000-0000000007b1",
    name: "Spring launch",
    colour: "purple",
    version: 1,
    post_count: 2,
    archived_at: null,
  },
] satisfies Sent<typeof campaignList>;

export async function fulfilLabelling(page: Page, workspace: string): Promise<void> {
  await page.route(`**/api/v1/workspaces/${workspace}/labels`, (route) =>
    route.fulfill(reply({ data: LABEL_ANSWERS })),
  );
  await page.route(`**/api/v1/workspaces/${workspace}/campaigns*`, (route) =>
    route.fulfill(reply({ data: CAMPAIGN_ANSWERS })),
  );
  await fulfilHub(page, workspace);
}

// One rule posting at 09:00 in Berlin every day, so a clock change falls inside its next five dates, and no draft to repeat.
export const RULE_ANSWER = {
  id: "0190a000-0000-7000-8000-0000000006c1",
  name: "Morning news",
  template_post_id: "0190a000-0000-7000-8000-0000000006c2",
  rule: "FREQ=DAILY",
  local_time: "09:00",
  tz: "Europe/Berlin",
  starts_on: "2027-03-01",
  active: true,
  pause_reason: null,
  version: 1,
  last_expanded_local: null,
  replaceable_count: 0,
} satisfies Sent<typeof ruleList>[number];

export async function fulfilRecurring(page: Page, workspace: string): Promise<void> {
  await page.addInitScript(() => localStorage.setItem("shoutory.zone", "UTC"));
  await page.route(`**/api/v1/workspaces/${workspace}/recurrence-rules`, (route) =>
    route.fulfill(reply({ data: [RULE_ANSWER] })),
  );
  await page.route(`**/api/v1/workspaces/${workspace}/posts?status=draft*`, (route) =>
    route.fulfill(reply({ data: [], meta: { next_cursor: null } })),
  );
  await fulfilHub(page, workspace);
}

type Feed = Sent<typeof feedList>["items"][number];
const FEED_ANSWER = {
  id: "0190a000-0000-7000-8000-0000000007f1",
  url: "https://news.example.test/feeds/all-items-with-a-long-address.xml",
  interval_minutes: 60,
  active: true,
  pause_reason: null,
  failures: 0,
  last_status: "ok",
  last_counts: { created: 2, failed: 0, listed: 10 },
  last_fetched_at: "2026-11-27T10:00:00.000Z",
  next_fetch_at: "2026-11-27T11:00:00.000Z",
  version: 1,
  channels: [{ id: "0190a000-0000-7000-8000-0000000007c1", name: "Shop page" }],
  queue_id: null,
  daily_cap: 10,
} satisfies Feed;

const QUEUED_FEED_ANSWER = {
  ...FEED_ANSWER,
  id: "0190a000-0000-7000-8000-0000000007f2",
  url: "https://shop.example.test/new-arrivals.xml",
  queue_id: QUEUE_ANSWER.id,
  daily_cap: 3,
  last_counts: { created: 5, failed: 0, listed: 12, queued: 3, drafts: { daily_cap: 1, too_long: 1 } },
} satisfies Feed;

export async function fulfilFeeds(page: Page, workspace: string): Promise<void> {
  await page.addInitScript(() => localStorage.setItem("shoutory.zone", "UTC"));
  const feeds = {
    items: [QUEUED_FEED_ANSWER, FEED_ANSWER],
    approval_policy: true,
  } satisfies Sent<typeof feedList>;
  await page.route(`**/api/v1/workspaces/${workspace}/rss-feeds`, (route) =>
    route.fulfill(reply({ data: feeds })),
  );
  await page.route(`**/api/v1/workspaces/${workspace}/queues`, (route) =>
    route.fulfill(reply({ data: [QUEUE_ANSWER] })),
  );
  await fulfilHub(page, workspace);
}

const POOL_ANSWER = {
  id: "0190a000-0000-7000-8000-0000000008a1",
  queue_id: "0190a000-0000-7000-8000-0000000008b1",
  queue_name: "Morning posts",
  min_gap_days: 30,
  version: 1,
  last_fill_at: "2026-11-27T10:00:00.000Z",
  last_fill_status: "within_gap",
  items: [
    {
      id: "0190a000-0000-7000-8000-0000000008c1",
      post_id: "0190a000-0000-7000-8000-0000000008d1",
      last_used_at: "2026-11-20T09:00:00.000Z",
      uses: 2,
      text: "Our guide to a calm morning, with a long enough line to wrap in a narrow column",
    },
  ],
  next_picks: [{ slot: "2026-12-01T09:00:00Z", item_id: "0190a000-0000-7000-8000-0000000008c1" }],
  held_back: [{ slot: "2026-12-02T09:00:00Z", reason: "within_gap" }],
} satisfies Sent<typeof poolList>[number];

export async function fulfilEvergreen(page: Page, workspace: string): Promise<void> {
  await page.addInitScript(() => localStorage.setItem("shoutory.zone", "UTC"));
  await page.route(`**/api/v1/workspaces/${workspace}/evergreen-pools`, (route) =>
    route.fulfill(reply({ data: [POOL_ANSWER] })),
  );
  await fulfilHub(page, workspace);
}

// Two approvers named by a member row each, then a step that any Admin can decide.
const APPROVERS = [
  {
    user_id: "0190a000-0000-7000-8000-0000000ac001",
    name: "Rana Haddad",
    role: "editor",
    role_name: "Editor",
    permissions: [],
    status: "active",
    needs_approval: false,
    switchable: false,
  },
  {
    user_id: "0190a000-0000-7000-8000-0000000ac002",
    name: "Omar Khalil",
    role: "approver",
    role_name: "Approver",
    permissions: [],
    status: "active",
    needs_approval: false,
    switchable: false,
  },
] satisfies Sent<typeof membersSchema>;
const POLICY_ANSWER = {
  policy: {
    id: "0190a000-0000-7000-8000-0000000ac0a1",
    version: 3,
    deletes_need_approval: true,
    covered_origins: null,
    updated_at: "2026-11-27T10:00:00.000Z",
    steps: [
      {
        step_no: 1,
        kind: "members",
        role_key: null,
        min_approvals: 1,
        approver_ids: APPROVERS.map((member) => member.user_id),
        contact_ids: [],
      },
      { step_no: 2, kind: "role", role_key: "admin", min_approvals: 1, approver_ids: [], contact_ids: [] },
    ],
  },
  approval_required: true,
} satisfies Sent<typeof approvalPolicyAnswer>;

export async function fulfilApproval(page: Page, workspace: string): Promise<void> {
  const base = `/api/v1/workspaces/${workspace}`;
  await page.route(
    (url) => url.pathname === `${base}/approval-policy`,
    (route) =>
      route.request().method() === "GET" ? route.fulfill(reply({ data: POLICY_ANSWER })) : route.fallback(),
  );
  await page.route(
    (url) => url.pathname === `${base}/members`,
    (route) => route.fulfill(reply({ data: APPROVERS, meta: { next_cursor: null } })),
  );
}

const ARQ = (n: number) => `0190a000-0000-7000-8000-0000000ad${String(n).padStart(3, "0")}`;
const APPROVAL_POST = "0190a000-0000-7000-8000-0000000ad0f0";
const APPROVAL_MEDIUM = "0190a000-0000-7000-8000-0000000ad2d0";
const APPROVAL_CHANNEL = "0190a000-0000-7000-8000-0000000ad1c0";
const PIXEL = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==",
  "base64",
);

// Five waiting requests: one that can be approved, one with a mixed-direction text, one that is stale, one to delete
// (decided on its own screen) and one at the second step.
const inboxRow = (n: number, change: Partial<InboxRow> = {}) => ({
  request_id: ARQ(n),
  post_id: APPROVAL_POST,
  kind: "publish" as InboxRow["kind"],
  version_no: 2,
  current_step: 1,
  step_count: 2,
  due_at: "2099-06-01T06:00:00.000Z",
  stale: false,
  created_at: "2026-12-01T09:00:00.000Z",
  preview: "Our guide to a calm morning",
  channels: ["Shop page"],
  thumb_media_id: null,
  ...change,
});
const INBOX_ANSWER = {
  items: [
    inboxRow(1),
    inboxRow(2, { preview: "إطلاق الموسم Spring launch", thumb_media_id: APPROVAL_MEDIUM }),
    inboxRow(3, { stale: true, preview: "A post changed after it was submitted" }),
    inboxRow(4, { kind: "delete", preview: "A post to take down" }),
    inboxRow(5, { current_step: 2, due_at: null, preview: "Waiting at the second step" }),
  ],
  next_cursor: null,
} satisfies Sent<typeof inboxAnswer>;

const REQUEST_ANSWER = {
  request_id: ARQ(1),
  post_id: APPROVAL_POST,
  kind: "publish",
  state: "open",
  closed_reason: null,
  version_id: "0190a000-0000-7000-8000-0000000ad3e0",
  version_no: 2,
  current_step: 1,
  cycle: 1,
  created_at: "2026-12-01T09:00:00.000Z",
  stale: false,
  successor_request_id: null,
  successor_version_no: null,
  steps: [
    {
      step_no: 1,
      kind: "members",
      role_key: null,
      role_label: null,
      min_approvals: 1,
      approvals: 0,
      approvers: [
        { name: "Rana Haddad", former_member: false },
        { name: null, former_member: true },
      ],
      contacts: [],
      live_grant: null,
    },
    {
      step_no: 2,
      kind: "role",
      role_key: "admin",
      role_label: "Admin",
      min_approvals: 1,
      approvals: 0,
      approvers: [],
      contacts: [],
      live_grant: null,
    },
    {
      step_no: 3,
      kind: "portal",
      role_key: null,
      role_label: null,
      min_approvals: 1,
      approvals: 0,
      approvers: [],
      contacts: [{ name: "Client Dana" }],
      live_grant: null,
    },
  ],
  lateness_tolerance_minutes: 120,
  decisions: [],
  can_decide: true,
  decide_reason: null,
  can_withdraw: false,
  variants: [
    {
      variant_id: "0190a000-0000-7000-8000-0000000ad4f0",
      channel: { id: APPROVAL_CHANNEL, display_name: "Shop page", handle: "@shop" },
      locale: "ar",
      post_type: "image",
      text: "Our guide to a calm morning، دليلنا لصباح هادئ",
      text_is_draft: true,
      parts: [],
      settings: [
        { key: "first_comment", value: "More at the link", source: "set" },
        { key: "link_preview", value: true, source: "default" },
      ],
      media: [{ media_id: APPROVAL_MEDIUM, alt_text: "A cup of tea by a window", crop: null }],
      schedule: {
        local_due: "2099-06-01T09:00:00",
        due_tz: "Africa/Cairo",
        due_at: "2099-06-01T06:00:00.000Z",
      },
    },
  ],
} satisfies Omit<RequestAnswer, "undo_until">;

// The share links page once copying is on: one contact, a link handed over and one whose maker may no longer make
// one. From fixed answers, since turning the switch on would change the workspace other specs read.
const HANDED_CONTACT = "0190a000-0000-7000-8000-0000000000e1";
const handedGrant = (n: number, stopped: boolean) => ({
  id: `0190a000-0000-7000-8000-0000000000a${n}`,
  portal_contact_id: HANDED_CONTACT,
  contact_email: "client@example.test",
  scope: "workspace_review_scope",
  expires_at: "2099-12-01T10:00:00.000Z",
  created_at: "2026-11-21T10:00:00.000Z",
  revoked_at: null,
  token_consumed_at: null,
  handed: true,
  stopped,
});
const HANDED_ANSWERS: Record<string, unknown> = {
  "handed-links": { data: { enabled: true } satisfies Sent<typeof handedSchema> },
  grants: {
    data: [handedGrant(1, false), handedGrant(2, true)],
    meta: { next_cursor: null },
  } satisfies Sent<typeof grantPage>,
  "grants/handed": {
    data: { url: `https://app.example.test/review#token=${LINK_PART}` } satisfies Sent<typeof handedLink>,
  },
};
async function openHandedLinks(page: Page, context: Context, status = "active"): Promise<void> {
  // Alone in the second step, so the dialog that turns the contact off names it.
  const contact = {
    id: HANDED_CONTACT,
    email: "client@example.test",
    display_name: "Client One",
    status,
    needed_in_steps: [2],
  };
  const answers: Record<string, unknown> = {
    ...HANDED_ANSWERS,
    contacts: {
      data: [contact] satisfies Sent<typeof contactsSchema>,
      meta: { next_cursor: null },
    },
  };
  await page.addInitScript(() => localStorage.setItem("shoutory.zone", "UTC"));
  const base = `/api/v1/workspaces/${context.workspace}`;
  await page.route(
    (url) => url.pathname === `${base}/share-links`,
    (route) => route.fulfill({ json: CLIENT_LINKS }),
  );
  await page.route(
    (url) => url.pathname.startsWith(`${base}/portal/`),
    (route) => {
      const read = new URL(route.request().url()).pathname.split("/portal/")[1] ?? "";
      return route.fulfill(reply(answers[read]));
    },
  );
  await visit((c) => `/w/${c.workspace}/settings/share-links`)(page, context);
}

const HANDED_DECISION = {
  step_no: 1,
  decision: "approve",
  comment: null,
  decided_at: "2026-12-01T10:00:00.000Z",
  name: "Client One",
  former_member: false,
  via: null,
  client: true,
  handed_by: { name: "Rana Haddad", former_member: false },
};

const portalStep = (stepNo: number, contact: string, approvals: number, liveGrant: boolean | null) => ({
  step_no: stepNo,
  kind: "portal" as const,
  role_key: null,
  role_label: null,
  min_approvals: 1,
  approvals,
  approvers: [],
  contacts: [{ name: contact }],
  live_grant: liveGrant,
});

// One client has decided through a link a member handed over, and no working link reaches the next.
const HANDED_REQUEST = {
  current_step: 2,
  steps: [portalStep(1, "Client One", 1, null), portalStep(2, "Client Dana", 0, false)],
  decisions: [{ ...HANDED_DECISION, decision: "approve" as const }],
  can_decide: false,
  decide_reason: "not_in_step",
} satisfies Partial<RequestAnswer>;

// The consent screen lists every workspace of the founder, and other specs seed those with random names. The list is
// answered with two fixed ones built on the first real row, so the picture is the same every run.
async function fixConsentWorkspaces(page: Page): Promise<void> {
  await page.route(/\/api\/v1\/workspaces\?/, async (route) => {
    const answer = await route.fetch();
    const body = (await answer.json()) as { data: Record<string, unknown>[]; meta?: Record<string, unknown> };
    const [first] = body.data;
    if (!first) return route.fulfill({ response: answer, json: body });
    const named = (n: number, name: string) => ({
      ...first,
      id: `0190a000-0000-7000-8000-0000000000c${n}`,
      slug: `acme-${n}`,
      name,
      role: "owner",
      role_name: "Owner",
      archived_at: null,
      avatar: null,
    });
    const data = [named(1, "Acme Page"), named(2, "Acme Blog")];
    return route.fulfill({
      response: answer,
      json: { ...body, data, meta: { ...body.meta, next_cursor: null } },
    });
  });
}

// The image's workspace is a personal one, which has no approvals, so its list answer says it is shared.
async function shareInList(page: Page, workspace: string): Promise<void> {
  await page.route(/\/api\/v1\/workspaces\?/, async (route) => {
    const answer = await route.fetch();
    const body = (await answer.json()) as { data: { id: string; organization_type: string }[] };
    for (const row of body.data) if (row.id === workspace) row.organization_type = "agency";
    return route.fulfill({ response: answer, json: body });
  });
}

// A restored workspace and the posts that wait for its confirmation, from fixed answers: a held one, a missed one and
// one with a name that mixes directions.
async function fulfilRestored(page: Page, workspace: string): Promise<void> {
  await page.addInitScript(() => localStorage.setItem("shoutory.zone", "UTC"));
  await page.route(/\/api\/v1\/workspaces\?/, async (route) => {
    const answer = await route.fetch();
    const body = (await answer.json()) as { data: { id: string; restore_hold_at: string | null }[] };
    for (const row of body.data) if (row.id === workspace) row.restore_hold_at = "2026-12-01T08:00:00.000Z";
    return route.fulfill({ response: answer, json: body });
  });
  const coming = (n: number, excerpt: string, change: object = {}) => ({
    post_id: `0190a000-0000-7000-8000-0000000007e${n}`,
    due_at: `2099-06-0${n}T09:00:00.000Z`,
    held: false,
    missed: false,
    awaits_approval: false,
    excerpt,
    ...change,
  });
  const waiting = {
    data: [
      coming(1, "Launch day is here", { held: true }),
      coming(2, "Next week we open the shop", { missed: true }),
      coming(3, "عرض Promo for the launch"),
    ],
    meta: {
      next_cursor: null,
      series: [{ id: "0190a000-0000-7000-8000-0000000007f1", name: "Weekly tips" }],
      pools: [{ id: "0190a000-0000-7000-8000-0000000007f2", name: "Mornings" }],
      feeds: [{ id: "0190a000-0000-7000-8000-0000000007f3", name: "https://example.com/feed.xml" }],
    },
  } satisfies Sent<typeof restorePage>;
  await page.route(`**/api/v1/workspaces/${workspace}/restore-hold?*`, (route) =>
    route.fulfill(reply(waiting)),
  );
}

export async function fulfilApprovalInbox(page: Page, workspace: string): Promise<void> {
  const base = `/api/v1/workspaces/${workspace}`;
  await page.addInitScript(() => localStorage.setItem("shoutory.zone", "UTC"));
  await shareInList(page, workspace);
  await page.route(
    (url) => url.pathname === `${base}/approval-requests`,
    (route) => route.fulfill(reply({ data: INBOX_ANSWER })),
  );
  await page.route(`**${base}/media/*/derivatives/thumb`, (route) =>
    route.fulfill({ contentType: "image/png", body: PIXEL }),
  );
}

// The all-clients reads from fixed answers, so a table, a queue and a channel list look the same on every run. One client
// has a name that mixes directions, one has nothing to report and one cannot be read in full, to show each cell state.
const ALL_CLIENTS_ROWS = [
  {
    workspace_id: "0190a000-0000-7000-8000-0000000011a1",
    name: "عميل Acme الأول",
    colour: "#3366cc",
    needs_check: 2,
    failed: 1,
    reconnect: 1,
    approvals_waiting: 3,
    next_post_at: "2099-06-01T09:00:00.000Z",
    last_result_at: "2026-01-01T09:00:00.000Z",
    channel_health: "degraded",
    urgency: 4,
  },
  {
    workspace_id: "0190a000-0000-7000-8000-0000000011a2",
    name: "Beta Studio",
    colour: null,
    needs_check: 0,
    failed: 0,
    reconnect: 0,
    approvals_waiting: 0,
    next_post_at: null,
    last_result_at: null,
    channel_health: null,
    urgency: 0,
  },
  // The route also sends the number it orders the rows by, which the page does not read.
] satisfies (Sent<typeof clientRow> & { urgency: number })[];
const [CLIENT_ONE, CLIENT_TWO] = ALL_CLIENTS_ROWS.map((row) => row.workspace_id) as [string, string];
const ALL_CLIENTS_APPROVALS = [
  {
    workspace_id: CLIENT_ONE,
    workspace_name: "عميل Acme الأول",
    workspace_colour: "#3366cc",
    request_id: "0190a000-0000-7000-8000-0000000011b1",
    post_id: "0190a000-0000-7000-8000-0000000011c1",
    kind: "publish",
    version_no: 1,
    created_at: "2026-01-01T09:00:00.000Z",
    may_decide: true,
    stale: false,
    preview: "Launch day is here",
    channels: ["Acme Page"],
  },
  {
    workspace_id: CLIENT_TWO,
    workspace_name: "Beta Studio",
    workspace_colour: null,
    request_id: "0190a000-0000-7000-8000-0000000011b2",
    post_id: "0190a000-0000-7000-8000-0000000011c2",
    kind: "edit",
    version_no: 2,
    created_at: "2026-01-02T09:00:00.000Z",
    may_decide: false,
    stale: false,
    preview: "A correction to the opening hours",
    channels: ["Beta Page"],
  },
] satisfies (Sent<typeof approvalRow> & { post_id: string })[];
const ALL_CLIENTS_CHANNELS = [
  {
    workspace_id: CLIENT_ONE,
    channel_id: "0190a000-0000-7000-8000-0000000011d1",
    workspace_name: "عميل Acme الأول",
    workspace_colour: "#3366cc",
    display_name: "Acme Page",
    nickname: null,
    provider_id: "fixture_oauth",
    provider_name: "Fixture Network",
    secret_kind: null,
    connection_state: "needs_reconnect",
    reconnect_deadline: "2099-06-01T09:00:00.000Z",
    token_expires_at: null,
    can_reconnect: true,
  },
  {
    workspace_id: CLIENT_TWO,
    channel_id: "0190a000-0000-7000-8000-0000000011d2",
    workspace_name: "Beta Studio",
    workspace_colour: null,
    display_name: "Beta Page",
    nickname: null,
    provider_id: "fixture_oauth",
    provider_name: "Fixture Network",
    secret_kind: null,
    connection_state: "connected",
    reconnect_deadline: null,
    token_expires_at: "2099-05-01T09:00:00.000Z",
    can_reconnect: false,
  },
] satisfies Sent<typeof allClientsChannel>[];
const ALL_CLIENTS_CALENDAR = {
  truncated: false,
  items: [
    {
      workspace_id: CLIENT_ONE,
      workspace_name: "عميل Acme الأول",
      workspace_colour: "#3366cc",
      variant_id: "0190a000-0000-7000-8000-0000000011e1",
      post_id: "0190a000-0000-7000-8000-0000000011c1",
      due_at: "2099-06-01T09:00:00.000Z",
      local_due: "2099-06-01T09:00",
      due_tz: "UTC",
      state: "scheduled",
      excerpt: "Launch day is here",
    },
  ],
} satisfies Sent<typeof allClientsCalendar>;

export async function fulfilAllClients(page: Page, organization: string): Promise<void> {
  const base = `/api/v1/organizations/${organization}/all-clients`;
  await page.addInitScript(() => localStorage.setItem("shoutory.zone", "UTC"));
  await page.route(
    (url) => url.pathname.startsWith(base),
    (route) => {
      const part = new URL(route.request().url()).pathname.slice(base.length);
      const answers: Record<string, unknown> = {
        "": { data: ALL_CLIENTS_ROWS, meta: { next_cursor: null } },
        "/approvals": { data: ALL_CLIENTS_APPROVALS, meta: { next_cursor: null } },
        "/channels": { data: ALL_CLIENTS_CHANNELS, meta: { next_cursor: null } },
        "/calendar": { data: ALL_CLIENTS_CALENDAR },
      };
      return route.fulfill(reply(answers[part] ?? { data: [], meta: { next_cursor: null } }));
    },
  );
}

export async function fulfilApprovalRequest(
  page: Page,
  workspace: string,
  change: Partial<RequestAnswer> = {},
): Promise<void> {
  const base = `/api/v1/workspaces/${workspace}`;
  await page.addInitScript(() => localStorage.setItem("shoutory.zone", "UTC"));
  await shareInList(page, workspace);
  // The undo window is read against the clock, so the answer is made as the screen asks.
  await page.route(
    (url) => url.pathname === `${base}/approval-requests/${ARQ(1)}`,
    (route) => {
      const until = new Date(Date.now() + 8 * 60_000).toISOString();
      return route.fulfill(reply({ data: { ...REQUEST_ANSWER, ...change, undo_until: until } }));
    },
  );
  await page.route(`**${base}/posts/${APPROVAL_POST}/comments*`, (route) =>
    route.fulfill(reply({ data: [], meta: { next_cursor: null } })),
  );
  await page.route(`**${base}/media/*/derivatives/thumb`, (route) =>
    route.fulfill({ contentType: "image/png", body: PIXEL }),
  );
}

// Two ideas, one whose title mixes directions and one a draft was already made from.
const IDEAS_ANSWER = [
  {
    id: "0190a000-0000-7000-8000-0000000009a1",
    title: "إطلاق الموسم Spring launch",
    body_preview: "Tell everyone about the new range, with a line long enough to wrap in a narrow column",
    status: "open",
    version: 1,
  },
  {
    id: "0190a000-0000-7000-8000-0000000009a2",
    title: "Behind the scenes",
    body_preview: "",
    status: "converted",
    version: 1,
  },
] satisfies Sent<typeof ideaList>;

export async function fulfilIdeas(page: Page, workspace: string): Promise<void> {
  await page.route(`**/api/v1/workspaces/${workspace}/ideas?*`, (route) =>
    route.fulfill(reply({ data: IDEAS_ANSWER, meta: { next_cursor: null } })),
  );
  await fulfilHub(page, workspace);
}

// The image has no posts, so a list of three in different states is shown from fixed answers.
const POST_ID = (n: number) => `0190a000-0000-7000-8000-0000000005a${n}`;
const VARIANT_ID = (n: number) => `0190a000-0000-7000-8000-0000000005e${n}`;
const listTarget = (n: number, change: Partial<ListedPost["targets"][number]>) => ({
  variant_id: VARIANT_ID(n),
  channel_id: FIRST_CHANNEL,
  schedule_state: "settled",
  due_at: null,
  due_tz: null,
  published_at: "2026-11-27T10:00:00.000Z",
  presence: "present",
  hold_reason: null,
  operation_state: "published",
  ...change,
});
const listPost = (n: number, status: ListedPost["status"], excerpt: string, targets: ListedPost["targets"]) =>
  ({
    id: POST_ID(n),
    status,
    author_kind: "user",
    author_id: "0190a000-0000-7000-8000-0000000005f1",
    updated_at: "2026-11-27T10:00:00.000Z",
    current_version_id: "0190a000-0000-7000-8000-0000000005d1",
    excerpt,
    targets,
    published_count: targets.length,
    target_count: targets.length,
  }) satisfies ListedPost &
    Pick<ServerPost, "author_id" | "current_version_id"> & { published_count: number; target_count: number };

async function fulfilPosts(page: Page, workspace: string): Promise<void> {
  // Not FIXED_NOW, which is past the scheduled post's time: that post must still be ahead.
  await page.clock.setFixedTime(new Date("2026-11-28T08:00:00Z"));
  await page.addInitScript(() => localStorage.setItem("shoutory.zone", "UTC"));
  await page.route(
    (url) => url.pathname.endsWith(`/workspaces/${workspace}/posts`),
    (route) =>
      route.fulfill(
        reply({
          data: [
            listPost(1, "published", "Launch day is here", [listTarget(1, {})]),
            listPost(2, "scheduled", "Next week we open the shop", [
              listTarget(2, {
                operation_state: "pending",
                published_at: null,
                schedule_state: "scheduled",
                due_at: "2026-12-01T09:00:00.000Z",
                due_tz: "UTC",
              }),
            ]),
            listPost(3, "needs_attention", "Photos from the team day", [
              listTarget(3, {}),
              listTarget(4, { operation_state: "needs_human", published_at: null }),
            ]),
          ],
          meta: { next_cursor: null },
        }),
      ),
  );
  await page.route(`**/api/v1/workspaces/${workspace}/channels`, (route) =>
    route.fulfill(reply({ data: channelRows(), meta: { next_cursor: null, actions: [] } })),
  );
  await fulfilProviders(page, workspace);
}

// One post with a published, a scheduled, a needs-human and a media-held target, each with the actions the server lists.
const DETAIL_POST = POST_ID(5);
const operationOf = (state: Operation["state"], change: Partial<Operation> = {}) => ({
  id: "0190a000-0000-7000-8000-0000000006b1",
  kind: "publish",
  state,
  effect: "none",
  reason_code: null,
  part_index: 0,
  resolutions: [],
  ...change,
});
const detailTarget = (n: number, channel: number, change: Partial<PostTarget>) => ({
  variant_id: VARIANT_ID(n),
  channel_id: CHANNEL_CARDS[channel]?.id ?? "",
  schedule_state: "settled",
  presence: "present",
  published_at: null,
  due_at: null,
  due_tz: null,
  settings: { audience: "everyone" },
  hold_reason: null,
  operation: null,
  actions: ["duplicate"],
  ...change,
});
const DETAIL_TARGETS = [
  detailTarget(1, 0, {
    published_at: "2026-11-27T10:00:00.000Z",
    operation: operationOf("published", { effect: "confirmed" }),
    actions: ["delete", "duplicate"],
  }),
  detailTarget(2, 1, {
    schedule_state: "scheduled",
    due_at: "2026-12-01T09:00:00.000Z",
    due_tz: "UTC",
    operation: operationOf("pending", { id: "0190a000-0000-7000-8000-0000000006b2" }),
    actions: ["cancel", "duplicate"],
  }),
  detailTarget(3, 2, {
    schedule_state: "held",
    operation: operationOf("needs_human", {
      id: "0190a000-0000-7000-8000-0000000006b3",
      effect: "possible",
      resolutions: [
        { kind: "attest_published", step_up: true },
        { kind: "attest_not_executed", step_up: true },
        { kind: "supersede", step_up: true },
        { kind: "dismiss", step_up: false },
      ],
    }),
    actions: ["resolve", "duplicate"],
  }),
  detailTarget(4, 0, {
    schedule_state: "scheduled",
    due_at: "2026-12-02T09:00:00.000Z",
    due_tz: "UTC",
    hold_reason: "held_media",
    operation: operationOf("pending", { id: "0190a000-0000-7000-8000-0000000006b4" }),
    actions: ["duplicate"],
  }),
];

async function fulfilPostDetail(page: Page, workspace: string): Promise<void> {
  await page.addInitScript(() => localStorage.setItem("shoutory.zone", "UTC"));
  await page.route(`**/api/v1/workspaces/${workspace}/posts/${DETAIL_POST}`, (route) =>
    route.fulfill({
      contentType: "application/json",
      headers: { etag: '"0190a000-0000-7000-8000-0000000005d1"' },
      body: JSON.stringify({
        data: {
          id: DETAIL_POST,
          status: "needs_attention",
          current_version_id: "0190a000-0000-7000-8000-0000000005d1",
          author_kind: "user",
          author_id: "0190a000-0000-7000-8000-0000000005f1",
          created_at: "2026-11-26T10:00:00.000Z",
          updated_at: "2026-11-27T10:00:00.000Z",
          variants: DETAIL_TARGETS.map((target) => ({
            id: target.variant_id,
            channel_id: target.channel_id,
            locale: "en",
            post_type: "text",
            text: "Photos from the team day",
            parts: [],
            settings: { audience: "everyone" },
            media: [],
          })),
          targets: DETAIL_TARGETS,
        } satisfies Sent<typeof postDetail> & ServerPost,
      }),
    }),
  );
  await page.route(`**/api/v1/workspaces/${workspace}/channels`, (route) =>
    route.fulfill(reply({ data: channelRows(), meta: { next_cursor: null, actions: [] } })),
  );
  await page.route(`**/api/v1/workspaces/${workspace}/posts/${DETAIL_POST}/comments*`, (route) =>
    route.fulfill(reply({ data: [], meta: { next_cursor: null } })),
  );
  await fulfilProviders(page, workspace);
}

// The image starts with no media, so one file and where it fits are shown from fixed answers. With no ready thumbnail
// the page asks for no image, and the picture is the same on every run.
const MEDIUM_ID = "0190a000-0000-7000-8000-0000000002b1";

const reply = (body: unknown) => ({ contentType: "application/json", body: JSON.stringify(body) });
const medium = (id: string, fileName: string) => ({
  id,
  file_name: fileName,
  mime: "image/png",
  state: "ready",
  reject_reason: null,
  tags: ["launch"],
  alt_text: "A banner that says the launch is here",
  derivatives: { thumb: "pending", stripped: "ready" },
  byte_size: 482_133,
  width: 1200,
  height: 630,
  duration_ms: null,
  created_at: "2026-11-22T10:00:00.000Z",
  in_library: true,
  actions: ["edit", "delete"],
});

async function fulfilMedium(page: Page, workspace: string): Promise<void> {
  const base = `**/api/v1/workspaces/${workspace}`;
  const [fits, misfit] = CHANNEL_CARDS;
  await page.addInitScript(() => localStorage.setItem("shoutory.zone", "UTC"));
  await page.route(`${base}/media/${MEDIUM_ID}`, (route) => {
    const method = route.request().method();
    if (method === "DELETE") return route.fulfill({ status: 204 });
    const change = method === "PATCH" ? (route.request().postDataJSON() as object) : {};
    const detail = {
      ...medium(MEDIUM_ID, "launch-banner.png"),
      post_count: 0,
    } satisfies Sent<typeof mediumDetail>;
    return route.fulfill(reply({ data: { ...detail, ...change } }));
  });
  const fit = {
    data: [
      { channel_id: fits?.id ?? "", ok: true },
      { channel_id: misfit?.id ?? "", ok: false, reason: "too_large" },
    ],
    meta: { next_cursor: null },
  } satisfies Sent<typeof fitSchema>;
  await page.route(`${base}/media/${MEDIUM_ID}/fit*`, (route) => route.fulfill(reply(fit)));
  const channels = {
    data: CHANNEL_CARDS,
    meta: { next_cursor: null, actions: [] },
  } satisfies Sent<typeof mediumChannels> & { meta: object };
  await page.route(`${base}/channels?*`, (route) => route.fulfill(reply(channels)));
}

// Three files the founder may change, so the selection boxes and the bulk dialogs can be shown.
const LIBRARY = ["launch-banner.png", "team-photo.png", "price-sheet.png"].map((name, n) =>
  medium(`0190a000-0000-7000-8000-0000000002c${n + 1}`, name),
) satisfies Sent<typeof mediaSchema>[] & Sent<typeof mediaPage>["data"];

async function fulfilLibrary(page: Page, workspace: string): Promise<void> {
  await page.addInitScript(() => localStorage.setItem("shoutory.zone", "UTC"));
  await page.route(
    (url) => url.pathname.endsWith(`/workspaces/${workspace}/media`),
    (route) => route.fulfill(reply({ data: LIBRARY, meta: { next_cursor: null } })),
  );
  await page.route(`**/api/v1/workspaces/${workspace}/media/*`, (route) =>
    route.request().method() === "DELETE" ? route.fulfill({ status: 204 }) : route.fallback(),
  );
}

async function fulfilEmptyLibrary(page: Page, workspace: string): Promise<void> {
  await page.route(
    (url) => url.pathname.endsWith(`/workspaces/${workspace}/media`),
    (route) => route.fulfill(reply({ data: [], meta: { next_cursor: null } })),
  );
}

// A workspace with a logo set, so the brand screen shows it and offers to remove it.
const LOGO_ID = "0190a000-0000-7000-8000-0000000002d1";

async function fulfilLogo(page: Page, workspace: string): Promise<void> {
  const base = `**/api/v1/workspaces/${workspace}`;
  const branding = { colours: null, logo_media_id: LOGO_ID } satisfies Sent<typeof brand>;
  await page.route(`${base}/branding`, (route) => route.fulfill(reply({ data: branding })));
  const logo = {
    ...medium(LOGO_ID, "logo.png"),
    derivatives: { thumb: "ready", stripped: "ready" },
    post_count: 0,
  } satisfies Sent<typeof mediumDetail>;
  await page.route(`${base}/media/${LOGO_ID}`, (route) => route.fulfill(reply({ data: logo })));
  await page.route(`${base}/media/${LOGO_ID}/derivatives/thumb`, (route) =>
    route.fulfill({ contentType: "image/png", body: PIXEL }),
  );
}

// The composer reads the channels, what each provider counts and allows, and, for a saved draft, the post itself.
export const DRAFT_ID = "0190a000-0000-7000-8000-0000000003a1";
export const DRAFT_VERSION = "0190a000-0000-7000-8000-0000000003b1";
/** The one connected channel of the mocked composer, to pick when an idea becomes a draft. */
export const CONNECTED_CHANNEL = FIRST_CHANNEL;

export async function fulfilComposer(
  page: Page,
  workspace: string,
  saved: boolean,
  approval: Record<string, unknown> = {},
): Promise<void> {
  const base = `**/api/v1/workspaces/${workspace}`;
  await page.addInitScript(() => localStorage.setItem("shoutory.zone", "UTC"));
  await page.route(`${base}/channels?*`, (route) =>
    route.fulfill(reply({ data: channelRows(), meta: { next_cursor: null, actions: [] } })),
  );
  await page.route(`${base}/providers`, (route) =>
    route.fulfill(
      reply({
        data: [
          {
            id: "example_network",
            display_name: "Example Network",
            lifecycle: "ga",
            auth_kind: "oauth2_pkce",
            connectable: true,
            needs_instance_host: false,
            capabilities: ["text", "image", "thread", "first_comment"],
            counting: { unit: "graphemes" },
            limits: { text_length: 280, media_max_count: 4 },
            follow_up_roles: ["thread_reply", "first_comment"],
          },
        ] satisfies (Sent<typeof providerList>[number] & Sent<typeof platformSchema>)[],
      }),
    ),
  );
  if (!saved) return;
  await page.route(`${base}/campaigns*`, (route) => route.fulfill(reply({ data: CAMPAIGN_ANSWERS })));
  await fulfilDraft(page, base, approval);
}

// A draft that was sent for approval and can still be taken back.
const ASKED_DRAFT = {
  approval_asked: true,
  can_cancel_ask: true,
  approval_covers: true,
  approval_reviewers: [{ step_no: 1, kind: "portal", min_approvals: 1, role_label: null, names: [] }],
};

const DRAFT_TEXT = "Doors open on Saturday at nine.";
const draftCampaign = () => {
  const [campaign] = CAMPAIGN_ANSWERS;
  if (!campaign) throw new Error("there is no campaign to plant");
  return { ...campaign, archived: false };
};

// A saved draft of a channel with a signature, so the channel's tab shows the switch turned on.
async function fulfilSigned(page: Page, workspace: string): Promise<void> {
  await fulfilComposer(page, workspace, true);
  const base = `**/api/v1/workspaces/${workspace}`;
  const [first, ...rest] = channelRows();
  const rows = [{ ...first, default_signature: "Acme events team" }, ...rest];
  await page.route(`${base}/channels?*`, (route) =>
    route.fulfill(reply({ data: rows, meta: { next_cursor: null, actions: [] } })),
  );
  await fulfilDraft(page, base, {}, `${DRAFT_TEXT}\n\nAcme events team`);
}

async function fulfilDraft(
  page: Page,
  base: string,
  approval: Record<string, unknown>,
  text = DRAFT_TEXT,
): Promise<void> {
  await page.route(`${base}/posts/${DRAFT_ID}`, (route) =>
    route.fulfill(
      reply({
        data: {
          id: DRAFT_ID,
          status: "draft",
          current_version_id: DRAFT_VERSION,
          variants: [
            {
              channel_id: FIRST_CHANNEL,
              locale: null,
              post_type: "text",
              text,
              parts: [],
              settings: {},
              media: [],
            },
          ],
          targets: [
            {
              variant_id: "0190a000-0000-7000-8000-0000000003c1",
              channel_id: FIRST_CHANNEL,
              schedule_state: "draft",
              published_at: null,
              due_at: null,
              due_tz: null,
              hold_reason: null,
              actions: ["schedule", "publish_now", "duplicate"],
            },
          ],
          // The composer reads these two from the same address, for the labels and campaign of the post.
          labels: LABEL_ANSWERS.slice(0, 2),
          campaign: draftCampaign(),
          ...approval,
        } satisfies Sent<typeof detailOrNone> & Sent<typeof filingSchema> & Pick<ServerPost, "status">,
      }),
    ),
  );
}

// The stack reaches no model, so the writing routes are answered here.
export const SUGGESTION_TEXT = "Join us on Saturday: the doors open at nine.";
const WRITING_ESTIMATE = {
  each: 12_345,
  fitted: 30_000,
  provider: "openai",
  model: "example-model",
  key_source: "workspace",
} satisfies Sent<typeof estimateSchema>;
const WRITING_ANSWER = {
  id: "0190a000-0000-7000-8000-0000000003d1",
  text: SUGGESTION_TEXT,
  state: "complete",
  new_links: [],
  banned_words: [],
} satisfies Sent<typeof writingAnswer>;
export const WRITING_NO_ANSWER = {
  status: 503,
  contentType: "application/json",
  body: JSON.stringify({
    error: {
      code: "service_unavailable",
      message: "no answer",
      requestId: "e2e",
      details: { reason: "ai_no_answer" },
    },
  }),
};

export async function fulfilWriting(
  page: Page,
  workspace: string,
  run: Parameters<Route["fulfill"]>[0] = reply({ data: WRITING_ANSWER }),
): Promise<void> {
  const base = `**/api/v1/workspaces/${workspace}/ai/writing`;
  await page.route(`${base}/estimate`, (route) => route.fulfill(reply({ data: WRITING_ESTIMATE })));
  await page.route(`${base}/run`, (route) => route.fulfill(run));
  await page.route(`${base}/*/accept`, (route) => route.fulfill({ status: 204 }));
}

async function openAssistant(
  page: Page,
  context: Context,
  run?: Parameters<Route["fulfill"]>[0],
): Promise<void> {
  await fulfilComposer(page, context.workspace, true);
  await fulfilWriting(page, context.workspace, run);
  await visit((c) => `/w/${c.workspace}/posts/${DRAFT_ID}/edit`)(page, context);
  await page.getByTestId("ai-open").first().click();
  await page.getByTestId("ai-action-rewrite").click();
}

// A draft on a network with a link card and a content warning, so the card editor and the preview's cover are shown.
async function fulfilCard(page: Page, workspace: string): Promise<void> {
  await fulfilComposer(page, workspace, true);
  const base = `**/api/v1/workspaces/${workspace}`;
  await page.route(`${base}/providers`, async (route) =>
    route.fulfill(
      reply({
        data: [
          {
            id: "example_network",
            display_name: "Example Network",
            lifecycle: "ga",
            auth_kind: "oauth2_pkce",
            connectable: true,
            needs_instance_host: false,
            capabilities: ["text", "image", "link_card"],
            counting: { unit: "graphemes" },
            limits: { text_length: 280, media_max_count: 4 },
            follow_up_roles: [],
            settings: [{ key: "spoiler_text", type: "string", default: "", allowed: null }],
          },
        ] satisfies (Sent<typeof providerList>[number] & Sent<typeof platformSchema>)[],
      }),
    ),
  );
  await page.route(`${base}/posts/${DRAFT_ID}`, (route) =>
    route.fulfill(
      reply({
        data: {
          id: DRAFT_ID,
          status: "draft",
          current_version_id: DRAFT_VERSION,
          variants: [
            {
              channel_id: FIRST_CHANNEL,
              locale: null,
              post_type: "text",
              text: "The programme is at https://example.com/programme",
              parts: [],
              settings: { spoiler_text: "Names the headline act" },
              media: [],
              card: {
                uri: "https://example.com/programme",
                title: "Saturday programme",
                description: "Doors, stages and times.",
              },
            },
          ],
          targets: [],
          labels: LABEL_ANSWERS.slice(0, 2),
          campaign: draftCampaign(),
        } satisfies Sent<typeof detailOrNone> & Sent<typeof filingSchema> & Pick<ServerPost, "status">,
      }),
    ),
  );
}

// The image's workspace is active, so its list answer is rewritten to show it archived, under a fixed name.
async function archiveInList(page: Page, workspace: string): Promise<void> {
  await page.route(/\/api\/v1\/workspaces\?/, async (route) => {
    const answer = await route.fetch();
    const body = (await answer.json()) as {
      data: { id: string; name: string; archived_at: string | null }[];
    };
    for (const row of body.data) {
      if (row.id !== workspace) continue;
      row.name = "Archived Client";
      row.archived_at = "2026-11-22T10:00:00.000Z";
    }
    return route.fulfill({ response: answer, json: body });
  });
}

// The four all-clients screens; the calendar has no scroll region of its own and the other three are wide tables.
function allClientsScreens(): Screen[] {
  const screen = (id: string, part: string, scrollRegions: readonly string[]): Screen => ({
    id,
    pattern: `/o/:org${part}`,
    audience: "founder",
    scrollRegions,
    open: async (page, context) => {
      // The calendar shows the week of the browser's today, so it takes the fixed instant of the other calendar screens.
      if (part === "/calendar") await page.clock.setFixedTime(FIXED_NOW);
      await fulfilAllClients(page, context.organization);
      await visit((c) => `/o/${c.organization}${part}`)(page, context);
    },
  });
  return [
    screen("all-clients", "", ["all-clients-scroll"]),
    screen("all-clients-calendar", "/calendar", []),
    screen("all-clients-approvals", "/approvals", ["all-clients-approvals-scroll"]),
    screen("all-clients-channels", "/channels", ["all-clients-channels-scroll"]),
  ];
}

async function openAgents(page: Page, context: Context): Promise<void> {
  const answers = {
    "agent-policies": { data: AGENT_POLICIES, meta: { next_cursor: null } },
    "ai/keys": { data: AI_WORKSPACE_VIEW },
    "ai/usage": { data: AI_USAGE_VIEW },
    "ai/models": { data: AI_MODELS },
    "brand-kit": { data: AI_BRAND_KIT },
  };
  for (const [path, json] of Object.entries(answers)) {
    await page.route(
      (url) => url.pathname === `/api/v1/workspaces/${context.workspace}/${path}`,
      (route) => route.fulfill({ json }),
    );
  }
  await visit((c) => `/w/${c.workspace}/settings/agents`)(page, context);
}

export const SCREENS: readonly Screen[] = [
  signedOut("sign-in", "/sign-in"),
  // The challenge screen is open only after a password step; the spec makes that step before it opens this.
  signedOut("mfa", "/mfa"),
  signedOut("sign-up", "/sign-up"),
  // The stack has its admin, so the answer of an install without one is planted.
  {
    ...signedOut("sign-up-no-admin", "/sign-up"),
    open: async (page, context) => {
      await page.route(
        (url) => url.pathname === "/api/v1/instance/signup",
        (route) => route.fulfill({ json: { data: signup({ admin: false, mail: true }) } }),
      );
      await visit(() => "/sign-up")(page, context);
    },
  },
  // As the mailed links, the printed one is read and not spent by opening it.
  signedOut("admin-link", "/auth/admin", `/auth/admin#${LINK_PART}`),
  signedOut("admin-link-dead", "/auth/admin"),
  // The same page for a link that only sets one person's password.
  signedOut("password-link", "/auth/admin", `/auth/admin#p.${LINK_PART}`),
  signedOut("forgot", "/forgot"),
  signedOut("verify", "/auth/verify", `/auth/verify#${LINK_PART}`),
  signedOut("reset", "/auth/reset", `/auth/reset#${LINK_PART}`),
  signedOut("choose-password", "/auth/choose-password", `/auth/choose-password#token=${LINK_PART}`),
  signedOut("link", "/auth/link", `/auth/link#token=${LINK_PART}`),
  signedOut("link-dead", "/auth/link"),
  signedOut("email-change", "/auth/email-change", `/auth/email-change#token=${LINK_PART}`),
  // The page read only hands out a nonce; nothing is opened until the button is pressed.
  signedOut("review", "/review", `/review#token=${LINK_PART}`),
  portalScreen("portal", "/portal", "/portal"),
  portalScreen("portal-decided", "/portal/decided", "/portal/decided"),
  portalScreen("portal-request", "/portal/r/:request", `/portal/r/${PORTAL_REQUEST}`),
  shareScreen(
    "share-calendar",
    "/share/calendar",
    "/share/calendar",
    SHARE_CALENDAR,
    ["calendar-grid"],
    true,
  ),
  shareScreen("share-preview", "/share/preview", "/share/preview", SHARE_PREVIEW),
  shareScreen("share-connect", "/share/connect", "/share/connect", SHARE_CONNECT),
  {
    id: "review-dead",
    pattern: "/review",
    audience: "signed-out",
    open: async (page, context) => {
      // The answer is fixed so that opening the screen in every cell never spends the server's guess buckets.
      const dead = { state: "dead" } satisfies Sent<typeof reviewOpened>;
      await page.route("**/api/portal/open", (route) => route.fulfill({ json: { data: dead } }));
      await visit(() => `/review#token=${LINK_PART}`)(page, context);
      await page.getByTestId("review-open").click();
      await page.getByTestId("review-new-link").waitFor();
    },
  },
  {
    id: "link-other-browser",
    pattern: "/auth/link",
    audience: "signed-out",
    open: async (page, context) => {
      // The answer is fixed so that opening the screen in every cell never spends the server's guess bucket.
      await page.route("**/api/auth/magic-link/confirm", (route) =>
        route.fulfill({
          status: 400,
          json: {
            error: {
              code: "link_unusable",
              message: "-",
              requestId: "req-1",
              details: { reason: "no_nonce" },
            },
          },
        }),
      );
      await visit(() => `/auth/link#token=${LINK_PART}`)(page, context);
      await page.getByTestId("link-confirm").click();
      await page.locator("h2").first().waitFor();
    },
  },
  {
    id: "sign-in-by-link",
    pattern: "/sign-in",
    audience: "signed-out",
    open: async (page, context) => {
      await visit(() => "/sign-in")(page, context);
      await page.getByTestId("sign-in-by-link").click();
      await page.getByTestId("link-email").waitFor();
    },
  },
  {
    id: "sign-in-social",
    pattern: "/sign-in",
    audience: "signed-out",
    open: async (page, context) => {
      // The image has no provider credentials, so the list is fixed to show both buttons.
      await page.route("**/api/auth/social/providers", (route) => route.fulfill({ json: SOCIAL }));
      await visit(() => "/sign-in")(page, context);
      await page.getByTestId("social-google").waitFor();
    },
  },
  failurePage("social-error", "/auth/social/error", "/auth/social/error?reason=not_linked"),
  failurePage("sso-error", "/sso/error", "/sso/error?reason=no_access"),
  failurePage("social-error-suspended", "/auth/social/error", "/auth/social/error?reason=account_suspended"),
  // A workspace that never existed reads as one the person was removed from.
  {
    id: "no-access",
    pattern: "/w/:ws",
    audience: "founder",
    open: visit(() => "/w/0190a000-0000-7000-8000-0000000000ff"),
  },
  invitationScreen("invite"),
  invitationScreen("org-invite"),
  // The stack sends mail, so the answer of a server that sends none is planted: the form that makes the account.
  {
    id: "invite-join",
    pattern: "/invite",
    audience: "signed-out",
    open: async (page, context) => {
      await page.route(
        (url) => url.pathname === "/api/v1/instance/signup",
        (route) => route.fulfill({ json: { data: signup({ admin: true, mail: false }) } }),
      );
      await fulfilPeek(page, "invite");
      await visit(() => `/invite#${LINK_PART}`)(page, context);
      await page.getByTestId("invite-join").waitFor();
    },
  },
  signedOut("session-expired", "/session-expired"),
  signedOut("oauth-expired", "/oauth/expired"),
  signedOut("oauth-error", "/oauth/error"),
  signedOut("about", "/about"),
  signedOut("not-found", "*", "/no-such-screen"),
  // The start page opens All clients for a person who reaches several clients: its table scrolls inside its own region.
  founder("start", "/", () => "/", ["all-clients-scroll"]),
  invitedStart("start-invitations", false),
  invitedStart("start-invitation-ended", true),
  founder("profile", "/account/profile", () => "/account/profile"),
  founder("security", "/account/security", () => "/account/security", ["sessions-scroll"]),
  {
    id: "security-providers",
    pattern: "/account/security",
    audience: "founder",
    scrollRegions: ["sessions-scroll"],
    open: async (page, context) => {
      await page.route("**/api/auth/social/providers", (route) => route.fulfill({ json: SOCIAL }));
      await page.route("**/api/auth/social/accounts", (route) =>
        route.fulfill({
          json: {
            accounts: [
              {
                id: "0190a000-0000-7000-8000-0000000000e1",
                provider: "github",
                linked_at: "2026-11-20T10:00:00Z",
              },
            ],
            can_unlink: true,
          } satisfies Sent<typeof linked>,
        }),
      );
      await visit(() => "/account/security")(page, context);
      await page.locator("#linked-heading").waitFor();
    },
  },
  founder("two-factor-setup", "/account/security/two-factor", () => "/account/security/two-factor"),
  founder("your-data", "/account/data", () => "/account/data"),
  {
    id: "connected-apps",
    pattern: "/account/connected-apps",
    audience: "founder",
    scrollRegions: ["connected-apps-scroll"],
    open: async (page, context) => {
      await page.addInitScript(() => localStorage.setItem("shoutory.zone", "UTC"));
      await page.route(
        (url) => url.pathname === "/api/me/connected-apps",
        (route) =>
          route.fulfill({
            json: {
              data:
                new URL(route.request().url()).searchParams.get("scope") === "workspace"
                  ? []
                  : CONNECTED_APPS,
              meta: { next_cursor: null },
            },
          }),
      );
      await visit(() => "/account/connected-apps")(page, context);
    },
  },
  {
    id: "oauth-consent",
    pattern: "/oauth/consent",
    audience: "founder",
    open: async (page, context) => {
      await page.route(
        (url) => url.pathname === "/api/oauth/client-display",
        (route) => route.fulfill({ json: { data: CONSENT_DISPLAY } }),
      );
      await fixConsentWorkspaces(page);
      await visit(() => "/oauth/consent?client_id=e2e-app&scope=posts%3Aread&sig=e2e")(page, context);
    },
  },
  founder("device", "/device", () => "/device"),
  // What the page shows once a code is found, from a fixed answer: no code is made or spent.
  {
    id: "device-review",
    pattern: "/device",
    audience: "founder",
    open: async (page, context) => {
      await page.route(
        (url) => url.pathname === "/api/auth/device/lookup",
        (route) => route.fulfill({ json: { data: DEVICE_REQUEST } }),
      );
      await fixConsentWorkspaces(page);
      await visit(() => "/device")(page, context);
      await page.getByTestId("device-code").fill("BCDF-GHJK");
      await page.getByTestId("device-continue").click();
      await page.getByTestId("device-user-code").waitFor();
    },
  },
  founder("workspace", "/w/:ws", (c) => `/w/${c.workspace}`),
  {
    id: "archived-workspace",
    pattern: "/w/:ws",
    audience: "founder",
    open: async (page, context) => {
      await archiveInList(page, context.workspace);
      await visit((c) => `/w/${c.workspace}`)(page, context);
    },
  },
  founder("general", "/w/:ws/settings/general", (c) => `/w/${c.workspace}/settings/general`),
  founder("data-export", "/w/:ws/settings/data", (c) => `/w/${c.workspace}/settings/data`),
  founder("client-branding", "/w/:ws/settings/branding", (c) => `/w/${c.workspace}/settings/branding`),
  founder("danger", "/w/:ws/settings/danger", (c) => `/w/${c.workspace}/settings/danger`),
  founder("utm-presets", "/w/:ws/utm-presets", (c) => `/w/${c.workspace}/utm-presets`),
  founder(
    "link-shortener",
    "/w/:ws/settings/link-shortener",
    (c) => `/w/${c.workspace}/settings/link-shortener`,
  ),
  founder(
    "notification-settings",
    "/w/:ws/settings/notifications",
    (c) => `/w/${c.workspace}/settings/notifications`,
    // The matrix of event groups by route is a table and scrolls sideways on a narrow screen.
    ["notification-matrix-scroll"],
  ),
  founder("members", "/w/:ws/settings/members", (c) => `/w/${c.workspace}/settings/members`, [
    "members-scroll",
    "invitations-scroll",
  ]),
  founder("roles", "/w/:ws/settings/roles", (c) => `/w/${c.workspace}/settings/roles`, ["roles-scroll"]),
  // The invitations table is only there when an invitation is pending: none is on this screen, one is on the next.
  founder("org-members", "/o/:org/members", (c) => `/o/${c.organization}/members`, ["org-members-scroll"]),
  {
    id: "org-members-invited",
    pattern: "/o/:org/members",
    audience: "founder",
    scrollRegions: ["org-members-scroll", "org-invitations-scroll"],
    open: async (page, context) => {
      await page.addInitScript(() => localStorage.setItem("shoutory.zone", "UTC"));
      await page.route(
        (url) => url.pathname === `/api/v1/organizations/${context.organization}/invitations`,
        (route) => route.fulfill({ json: { data: [PENDING_INVITATION], meta: { next_cursor: null } } }),
      );
      await visit((c) => `/o/${c.organization}/members`)(page, context);
    },
  },
  {
    id: "share-links",
    pattern: "/w/:ws/settings/share-links",
    audience: "founder",
    scrollRegions: ["client-links-scroll"],
    open: async (page, context) => {
      await page.addInitScript(() => localStorage.setItem("shoutory.zone", "UTC"));
      await page.route(
        (url) => url.pathname === `/api/v1/workspaces/${context.workspace}/share-links`,
        (route) =>
          route.request().method() === "GET" ? route.fulfill({ json: CLIENT_LINKS }) : route.fallback(),
      );
      await visit((c) => `/w/${c.workspace}/settings/share-links`)(page, context);
    },
  },
  {
    id: "share-links-handed",
    pattern: "/w/:ws/settings/share-links",
    audience: "founder",
    scrollRegions: ["client-links-scroll", "review-links-scroll"],
    open: (page, context) => openHandedLinks(page, context),
  },
  {
    id: "share-links-contact-disabled",
    pattern: "/w/:ws/settings/share-links",
    audience: "founder",
    scrollRegions: ["client-links-scroll", "review-links-scroll"],
    open: (page, context) => openHandedLinks(page, context, "disabled"),
  },
  {
    id: "approval-request-handed",
    pattern: "/w/:ws/approvals/:request",
    audience: "founder",
    open: async (page, context) => {
      await fulfilApprovalRequest(page, context.workspace, HANDED_REQUEST);
      await visit((c) => `/w/${c.workspace}/approvals/${ARQ(1)}`)(page, context);
    },
  },
  {
    id: "api-keys",
    pattern: "/w/:ws/settings/api-keys",
    audience: "founder",
    scrollRegions: ["api-keys-scroll"],
    open: async (page, context) => {
      await page.addInitScript(() => localStorage.setItem("shoutory.zone", "UTC"));
      await page.route(
        (url) => url.pathname === `/api/v1/workspaces/${context.workspace}/api-keys`,
        (route) => route.fulfill({ json: { data: API_KEYS, meta: { next_cursor: null } } }),
      );
      await visit((c) => `/w/${c.workspace}/settings/api-keys`)(page, context);
    },
  },
  {
    id: "agents",
    pattern: "/w/:ws/settings/agents",
    audience: "founder",
    scrollRegions: ["ai-keys-scroll"],
    open: openAgents,
  },
  {
    id: "agents-ai",
    pattern: "/w/:ws/settings/agents",
    audience: "founder",
    scrollRegions: ["ai-keys-scroll"],
    // A picture holds only what is in view, so this one is opened at the AI part.
    open: async (page, context) => {
      await openAgents(page, context);
      await page.getByTestId("ai-words-item").first().waitFor();
      await page.getByTestId("ai-words-save").scrollIntoViewIfNeeded();
    },
  },
  {
    id: "oauth-apps",
    pattern: "/w/:ws/settings/oauth-apps",
    audience: "founder",
    open: async (page, context) => {
      await page.route(
        (url) => url.pathname === `/api/v1/workspaces/${context.workspace}/oauth-apps`,
        (route) => route.fulfill({ json: { data: OAUTH_APPS, meta: { next_cursor: null } } }),
      );
      await visit((c) => `/w/${c.workspace}/settings/oauth-apps`)(page, context);
    },
  },
  {
    id: "webhooks",
    pattern: "/w/:ws/settings/webhooks",
    audience: "founder",
    open: async (page, context) => {
      await page.addInitScript(() => localStorage.setItem("shoutory.zone", "UTC"));
      await page.route(
        (url) => url.pathname === `/api/v1/workspaces/${context.workspace}/webhook-endpoints`,
        (route) => route.fulfill({ json: { data: WEBHOOK_ENDPOINTS, meta: { next_cursor: null } } }),
      );
      await visit((c) => `/w/${c.workspace}/settings/webhooks`)(page, context);
    },
  },
  {
    id: "webhook-log",
    pattern: "/w/:ws/settings/webhooks/:id",
    audience: "founder",
    open: async (page, context) => {
      await page.addInitScript(() => localStorage.setItem("shoutory.zone", "UTC"));
      const [endpoint] = WEBHOOK_ENDPOINTS;
      const root = `/api/v1/workspaces/${context.workspace}/webhook-endpoints/${endpoint?.id}`;
      await page.route(
        (url) => url.pathname === root,
        (route) => route.fulfill({ json: { data: endpoint } }),
      );
      await page.route(
        (url) => url.pathname === `${root}/deliveries`,
        (route) => route.fulfill({ json: { data: WEBHOOK_DELIVERIES, meta: { next_cursor: null } } }),
      );
      await visit((c) => `/w/${c.workspace}/settings/webhooks/${endpoint?.id}`)(page, context);
    },
  },
  {
    id: "upload",
    pattern: "/uploads/:token",
    audience: "founder",
    open: async (page, context) => {
      await page.addInitScript(() => localStorage.setItem("shoutory.zone", "UTC"));
      await page.route(
        (url) => url.pathname === "/api/me/upload-link",
        (route) => route.fulfill({ json: { data: UPLOAD_LINK } }),
      );
      await visit(() => "/uploads/a_fixed_upload_link_token_for_screens_01")(page, context);
    },
  },
  {
    id: "developers",
    pattern: "/w/:ws/settings/developers",
    audience: "founder",
    open: visit((c) => `/w/${c.workspace}/settings/developers`),
  },
  {
    id: "request-log",
    pattern: "/w/:ws/settings/request-log",
    audience: "founder",
    scrollRegions: ["request-log-scroll"],
    open: async (page, context) => {
      await page.addInitScript(() => localStorage.setItem("shoutory.zone", "UTC"));
      await page.route(
        (url) => url.pathname === `/api/v1/workspaces/${context.workspace}/request-log`,
        (route) => route.fulfill({ json: { data: CALLS, meta: { next_cursor: null } } }),
      );
      await visit((c) => `/w/${c.workspace}/settings/request-log`)(page, context);
    },
  },
  {
    id: "audit",
    pattern: "/w/:ws/settings/audit",
    audience: "founder",
    scrollRegions: ["audit-scroll"],
    open: async (page, context) => {
      await page.clock.setFixedTime(FIXED_NOW);
      await page.addInitScript(() => localStorage.setItem("shoutory.zone", "UTC"));
      await fulfilAudit(page, `/api/v1/workspaces/${context.workspace}/audit-logs`);
      await fulfilExports(page, `/api/v1/workspaces/${context.workspace}/audit-exports`);
      await page.route(
        (url) => url.pathname === `/api/v1/workspaces/${context.workspace}/audit-retention`,
        (route) =>
          route.fulfill({
            json: {
              data: { months: 24, floor_months: 12, effective_months: 24 } satisfies Sent<
                typeof retentionSchema
              >,
            },
          }),
      );
      await visit((c) => `/w/${c.workspace}/settings/audit`)(page, context);
    },
  },
  {
    id: "org-audit",
    pattern: "/o/:org/audit",
    audience: "founder",
    scrollRegions: ["audit-scroll"],
    open: async (page, context) => {
      await page.addInitScript(() => localStorage.setItem("shoutory.zone", "UTC"));
      await fulfilAudit(page, `/api/v1/organizations/${context.organization}/audit-logs`);
      await visit((c) => `/o/${c.organization}/audit`)(page, context);
    },
  },
  {
    id: "channels",
    pattern: "/w/:ws/channels",
    audience: "founder",
    open: async (page, context) => {
      await fulfilHub(page, context.workspace);
      await visit((c) => `/w/${c.workspace}/channels`)(page, context);
    },
  },
  {
    id: "channel-detail",
    pattern: "/w/:ws/channels/:channelId",
    audience: "founder",
    scrollRegions: ["channel-operations-scroll"],
    open: async (page, context) => {
      await fulfilDetail(page, context.workspace);
      await visit((c) => `/w/${c.workspace}/channels/${CHANNEL_CARDS[0]?.id}`)(page, context);
    },
  },
  {
    id: "posts",
    pattern: "/w/:ws/posts",
    audience: "founder",
    open: async (page, context) => {
      await fulfilPosts(page, context.workspace);
      await visit((c) => `/w/${c.workspace}/posts`)(page, context);
    },
  },
  {
    // Two posts chosen: the bar that moves, labels and deletes them.
    id: "posts-chosen",
    pattern: "/w/:ws/posts",
    audience: "founder",
    open: async (page, context) => {
      await fulfilPosts(page, context.workspace);
      await visit((c) => `/w/${c.workspace}/posts`)(page, context);
      await page.getByTestId("post-choose").nth(0).click();
      await page.getByTestId("post-choose").nth(1).click();
      await page.getByTestId("bulk-bar").scrollIntoViewIfNeeded();
    },
  },
  {
    id: "composer-new",
    pattern: "/w/:ws/posts/new",
    audience: "founder",
    open: async (page, context) => {
      await fulfilComposer(page, context.workspace, false);
      await visit((c) => `/w/${c.workspace}/posts/new`)(page, context);
    },
  },
  {
    id: "composer-draft",
    pattern: "/w/:ws/posts/:postId/edit",
    audience: "founder",
    open: async (page, context) => {
      await fulfilComposer(page, context.workspace, true);
      await visit((c) => `/w/${c.workspace}/posts/${DRAFT_ID}/edit`)(page, context);
    },
  },
  {
    id: "composer-assistant",
    pattern: "/w/:ws/posts/:postId/edit",
    audience: "founder",
    open: async (page, context) => {
      await openAssistant(page, context);
      await page.getByTestId("ai-suggestion").scrollIntoViewIfNeeded();
    },
  },
  {
    id: "composer-assistant-refused",
    pattern: "/w/:ws/posts/:postId/edit",
    audience: "founder",
    open: async (page, context) => {
      await openAssistant(page, context, WRITING_NO_ANSWER);
      await page.getByTestId("ai-failure").scrollIntoViewIfNeeded();
    },
  },
  {
    id: "composer-signed",
    pattern: "/w/:ws/posts/:postId/edit",
    audience: "founder",
    open: async (page, context) => {
      await fulfilSigned(page, context.workspace);
      await visit((c) => `/w/${c.workspace}/posts/${DRAFT_ID}/edit`)(page, context);
      await page.getByTestId("tab-channel").click();
      await page.getByTestId("variant-layer").scrollIntoViewIfNeeded();
    },
  },
  {
    id: "composer-card",
    pattern: "/w/:ws/posts/:postId/edit",
    audience: "founder",
    open: async (page, context) => {
      await fulfilCard(page, context.workspace);
      await visit((c) => `/w/${c.workspace}/posts/${DRAFT_ID}/edit`)(page, context);
      await page.getByTestId("tab-channel").click();
      await page.getByTestId("card-title").waitFor();
      // The card sits under the text: without this the picture ends above its first field.
      await page.getByTestId("card-editor").evaluate((editor) => editor.scrollIntoView());
    },
  },
  {
    id: "composer-asked",
    pattern: "/w/:ws/posts/:postId/edit",
    audience: "founder",
    open: async (page, context) => {
      await fulfilComposer(page, context.workspace, true, ASKED_DRAFT);
      await visit((c) => `/w/${c.workspace}/posts/${DRAFT_ID}/edit`)(page, context);
      await page.getByTestId("approval-asked").scrollIntoViewIfNeeded();
    },
  },
  {
    id: "composer-ask",
    pattern: "/w/:ws/posts/:postId/edit",
    audience: "founder",
    open: async (page, context) => {
      await fulfilComposer(page, context.workspace, true, {
        can_ask_approval: true,
        approval_reviewers: ASKED_DRAFT.approval_reviewers,
      });
      await visit((c) => `/w/${c.workspace}/posts/${DRAFT_ID}/edit`)(page, context);
      await page.getByTestId("approval-ask").click();
      await page.getByTestId("approval-reviewers").scrollIntoViewIfNeeded();
    },
  },
  {
    id: "post-detail",
    pattern: "/w/:ws/posts/:postId",
    audience: "founder",
    open: async (page, context) => {
      await fulfilPostDetail(page, context.workspace);
      await visit((c) => `/w/${c.workspace}/posts/${DETAIL_POST}`)(page, context);
    },
  },
  {
    id: "restore-hold",
    pattern: "/w/:ws/restore-hold",
    audience: "founder",
    open: async (page, context) => {
      await fulfilRestored(page, context.workspace);
      await visit((c) => `/w/${c.workspace}/restore-hold`)(page, context);
    },
  },
  {
    id: "notifications",
    pattern: "/w/:ws/notifications",
    audience: "founder",
    open: async (page, context) => {
      await fulfilNotices(page, context.workspace);
      await visit((c) => `/w/${c.workspace}/notifications`)(page, context);
    },
  },
  {
    id: "queues",
    pattern: "/w/:ws/queues",
    audience: "founder",
    open: async (page, context) => {
      await page.clock.setFixedTime(FIXED_NOW);
      await fulfilQueues(page, context.workspace);
      await visit((c) => `/w/${c.workspace}/queues`)(page, context);
    },
  },
  {
    // The coming posts of a queue, in the order they can be changed.
    id: "queues-arranged",
    pattern: "/w/:ws/queues",
    audience: "founder",
    open: async (page, context) => {
      await page.clock.setFixedTime(FIXED_NOW);
      await fulfilQueues(page, context.workspace);
      await fulfilQueued(page, context.workspace);
      await visit((c) => `/w/${c.workspace}/queues`)(page, context);
      await page.getByTestId("action-menu").first().click();
      await page.getByTestId("queue-arrange").click();
      await page.getByTestId("queue-post").first().scrollIntoViewIfNeeded();
    },
  },
  ...(["upload", "review", "done"] as const).map(
    (step): Screen => ({
      id: step === "upload" ? "import" : `import-${step}`,
      pattern: "/w/:ws/import",
      audience: "founder",
      scrollRegions: SCROLL_OF_IMPORT[step],
      open: (page, context) => openImport(page, context, step),
    }),
  ),
  {
    // The ready signal is the grid on screen: a page that holds a stream open never reaches an idle network.
    id: "calendar",
    pattern: "/w/:ws/calendar",
    audience: "founder",
    scrollRegions: ["calendar-grid"],
    open: async (page, context) => {
      await fulfilCalendar(page, context.workspace);
      await page.goto(`/w/${context.workspace}/calendar?view=week&date=${CALENDAR_DATE}`);
      await page.getByTestId("calendar-grid").waitFor();
      await page.getByTestId("calendar-card").first().waitFor();
      await expectNoPolicyViolation(page);
    },
  },
  {
    id: "board",
    pattern: "/w/:ws/board",
    audience: "founder",
    open: async (page, context) => {
      await fulfilBoard(page, context.workspace);
      await page.goto(`/w/${context.workspace}/board`);
      await page.getByTestId("board-card").first().waitFor();
      await expectNoPolicyViolation(page);
    },
  },
  {
    id: "labels",
    pattern: "/w/:ws/labels",
    audience: "founder",
    open: async (page, context) => {
      await fulfilLabelling(page, context.workspace);
      await visit((c) => `/w/${c.workspace}/labels`)(page, context);
    },
  },
  {
    id: "campaigns",
    pattern: "/w/:ws/campaigns",
    audience: "founder",
    open: async (page, context) => {
      await fulfilLabelling(page, context.workspace);
      await visit((c) => `/w/${c.workspace}/campaigns`)(page, context);
    },
  },
  {
    id: "recurring",
    pattern: "/w/:ws/recurring",
    audience: "founder",
    open: async (page, context) => {
      await page.clock.setFixedTime(FIXED_NOW);
      await fulfilRecurring(page, context.workspace);
      await visit((c) => `/w/${c.workspace}/recurring`)(page, context);
    },
  },
  {
    id: "rss",
    pattern: "/w/:ws/rss",
    audience: "founder",
    scrollRegions: ["rss-feeds-scroll"],
    open: async (page, context) => {
      await fulfilFeeds(page, context.workspace);
      await visit((c) => `/w/${c.workspace}/rss`)(page, context);
    },
  },
  {
    id: "evergreen",
    pattern: "/w/:ws/evergreen",
    audience: "founder",
    scrollRegions: ["evergreen-items-scroll"],
    open: async (page, context) => {
      await fulfilEvergreen(page, context.workspace);
      await visit((c) => `/w/${c.workspace}/evergreen`)(page, context);
    },
  },
  {
    id: "approval-policy",
    pattern: "/w/:ws/settings/approval-policy",
    audience: "founder",
    open: async (page, context) => {
      await fulfilApproval(page, context.workspace);
      await visit((c) => `/w/${c.workspace}/settings/approval-policy`)(page, context);
    },
  },
  {
    id: "approvals",
    pattern: "/w/:ws/approvals",
    audience: "founder",
    scrollRegions: ["approval-inbox-scroll"],
    open: async (page, context) => {
      await fulfilApprovalInbox(page, context.workspace);
      await visit((c) => `/w/${c.workspace}/approvals`)(page, context);
    },
  },
  {
    id: "approval-request",
    pattern: "/w/:ws/approvals/:request",
    audience: "founder",
    open: async (page, context) => {
      await fulfilApprovalRequest(page, context.workspace);
      await visit((c) => `/w/${c.workspace}/approvals/${ARQ(1)}`)(page, context);
    },
  },
  {
    id: "ideas",
    pattern: "/w/:ws/ideas",
    audience: "founder",
    open: async (page, context) => {
      await fulfilIdeas(page, context.workspace);
      await visit((c) => `/w/${c.workspace}/ideas`)(page, context);
    },
  },
  {
    id: "media",
    pattern: "/w/:ws/media",
    audience: "founder",
    open: async (page, context) => {
      await fulfilLibrary(page, context.workspace);
      await visit((c) => `/w/${c.workspace}/media`)(page, context);
    },
  },
  {
    id: "media-detail",
    pattern: "/w/:ws/media/:id",
    audience: "founder",
    open: async (page, context) => {
      await fulfilMedium(page, context.workspace);
      await visit((c) => `/w/${c.workspace}/media/${MEDIUM_ID}`)(page, context);
    },
  },
  {
    id: "media-empty",
    pattern: "/w/:ws/media",
    audience: "founder",
    open: async (page, context) => {
      await fulfilEmptyLibrary(page, context.workspace);
      await visit((c) => `/w/${c.workspace}/media`)(page, context);
    },
  },
  {
    id: "client-branding-logo",
    pattern: "/w/:ws/settings/branding",
    audience: "founder",
    open: async (page, context) => {
      await fulfilLogo(page, context.workspace);
      await visit((c) => `/w/${c.workspace}/settings/branding`)(page, context);
    },
  },
  // The outcome that needs no channel read, so the screen is the same on every run. It is a refusal, so the panel is
  // what the screen is for.
  {
    ...founder("connect-result", "/connect/result", () => "/connect/result?reason=connect_rate_limited"),
    asksForErrorPanel: true,
  },
  founder("clients", "/o/:org/clients", (c) => `/o/${c.organization}/clients`, ["clients-scroll"]),
  ...allClientsScreens(),
  founder("org-sso", "/o/:org/sso", (c) => `/o/${c.organization}/sso`),
  {
    id: "ai-keys",
    pattern: "/o/:org/ai-keys",
    audience: "founder",
    scrollRegions: ["ai-keys-scroll"],
    open: async (page, context) => {
      const base = `/api/v1/organizations/${context.organization}/ai`;
      await page.route(
        (url) => url.pathname === `${base}/keys`,
        (route) => route.fulfill({ json: { data: AI_ORGANIZATION_KEYS } }),
      );
      await page.route(
        (url) => url.pathname === `${base}/servers`,
        (route) => route.fulfill({ json: { data: AI_SERVERS } }),
      );
      await visit((c) => `/o/${c.organization}/ai-keys`)(page, context);
    },
  },
  founder("org-branding", "/o/:org/branding", (c) => `/o/${c.organization}/branding`),
  founder("billing", "/o/:org/billing", (c) => `/o/${c.organization}/billing`),
  founder("org-data", "/o/:org/data", (c) => `/o/${c.organization}/data`),
  fixedAdminList("admin-users", "users-scroll", ADMIN_USERS),
  // The stack sends mail, so the answer of a server that sends none is planted: each row offers a password link.
  {
    ...fixedAdminList("admin-users", "users-scroll", ADMIN_USERS),
    id: "admin-users-no-mail",
    open: async (page, context) => {
      await page.route(
        (url) => url.pathname === "/api/v1/instance/signup",
        (route) => route.fulfill({ json: { data: signup({ admin: true, mail: false }) } }),
      );
      await fixedAdminList("admin-users", "users-scroll", ADMIN_USERS).open(page, context);
    },
  },
  fixedAdminList("admin-workspaces", "workspaces-scroll", ADMIN_WORKSPACES),
  founder("flags", "/admin/flags", () => "/admin/flags", ["flags-scroll"]),
  monitoringScreen(),
  platformNumbersScreen(),
  founder("system", "/admin/system", () => "/admin/system"),
  founder("releases", "/admin/releases", () => "/admin/releases"),
  founder("providers", "/admin/providers", () => "/admin/providers", ["providers-scroll"]),
  {
    id: "providers-configured",
    pattern: "/admin/providers",
    audience: "founder",
    scrollRegions: ["providers-scroll"],
    open: async (page, context) => {
      const configured = ["google", "github"].map((id) => ({
        id,
        configured: id === "google",
        redirect_uri: `https://app.example.test/api/auth/callback/${id}`,
      })) satisfies Sent<typeof socialCredentials>;
      await page.route("**/api/v1/admin/social-providers", (route) =>
        route.fulfill({ json: { data: configured } }),
      );
      await visit(() => "/admin/providers")(page, context);
      await page.getByTestId("social-state-google").waitFor();
    },
  },
  founder("signup-switch", "/admin/signup", () => "/admin/signup"),
];

export const ERROR_PAGES: readonly ErrorPage[] = [
  { id: "forbidden", status: 403, code: "forbidden", titleId: "system.forbidden.title" },
  { id: "maintenance", status: 503, code: "service_unavailable", titleId: "system.maintenance.title" },
  { id: "startup-failure", status: 500, code: "internal_error", titleId: "system.startup_failure.title" },
];

// Read from the app's own catalogue, so a spec never repeats a translation.
export function message(id: string, locale: Locale): string {
  const file = new URL(`../../apps/web/src/messages/${locale}.po`, import.meta.url);
  const catalogue = readFileSync(file, "utf8");
  const found = new RegExp(`^msgid "${id}"\\nmsgstr "(.*)"$`, "m").exec(catalogue);
  if (!found?.[1]) throw new Error(`no ${locale} message ${id}`);
  return found[1];
}

export async function openErrorPage(page: Page, error: ErrorPage): Promise<void> {
  await page.route("**/api/auth/get-session", (route) =>
    route.fulfill({
      status: error.status,
      contentType: "application/json",
      body: JSON.stringify({ error: { code: error.code, message: "refused", requestId: "e2e-quality" } }),
    }),
  );
  await page.goto("/account/profile");
  await ready(page);
}

const dialog = async (page: Page) => page.getByRole("dialog").waitFor();

const ownComment = {
  id: "0190a000-0000-7000-8000-0000000000e1",
  version_id: "0190a000-0000-7000-8000-0000000000e2",
  anchor: null,
  anchor_state: null,
  author_kind: "member",
  visibility: "team",
  can_change_visibility: true,
  can_edit: true,
  can_delete: true,
  body: "Use the second photo",
  suggestion: null,
  applied_version_id: null,
  resolved_at: null,
  created_at: "2026-11-27T10:00:00.000Z",
} satisfies Sent<typeof commentList>[number];

const selectAllFiles = async (page: Page) => {
  await page.getByTestId("tile-select").first().click();
  await page.keyboard.press("ControlOrMeta+A");
};

const requestDialog = (id: string, button: string, titleId: string): Dialog => ({
  id,
  screen: "approval-request",
  titleId,
  open: async (page) => {
    await page.getByTestId(button).click();
    await dialog(page);
  },
});

export const DIALOGS: readonly Dialog[] = [
  requestDialog("approval-reject", "approval-reject", "approval.reject.title"),
  requestDialog("approval-changes", "approval-request-changes", "approval.changes.title"),
  requestDialog("approval-undo", "approval-undo", "approval.undo.title"),
  {
    id: "queue-slot",
    screen: "queues-arranged",
    titleId: "queues.slot.title",
    open: async (page) => {
      await page.getByTestId("queue-post-move").first().click();
      await page.getByTestId("queue-move-slot").click();
      await dialog(page);
    },
  },
  {
    id: "notification-target-add",
    screen: "notification-settings",
    titleId: "settings.notifications.target.add.title",
    open: async (page) => {
      await page.getByTestId("target-add").click();
      await dialog(page);
    },
  },
  {
    id: "notification-target-remove",
    screen: "notification-settings",
    titleId: "settings.notifications.target.remove.title",
    role: "alertdialog",
    // The list answers one target, so the screen offers its removal.
    open: async (page, context) => {
      await page.route(`**/api/v1/workspaces/${context.workspace}/notification-targets`, (route) =>
        route.request().method() === "GET"
          ? route.fulfill(
              reply({
                data: [
                  {
                    id: "0190a000-0000-7000-8000-00000000f001",
                    kind: "slack",
                    name: "Team room",
                    event_groups: ["post_failed"],
                    failing_since: null,
                    last_error_code: null,
                  },
                ] satisfies Sent<typeof targetList>,
              }),
            )
          : route.fallback(),
      );
      await page.reload();
      await page.getByTestId("target-remove").click();
      await page.getByRole("alertdialog").waitFor();
    },
  },
  {
    id: "share-link-calendar",
    screen: "share-links",
    titleId: "client_links.title_calendar",
    open: async (page) => {
      await page.getByTestId("make-calendar-link").click();
      await dialog(page);
    },
  },
  {
    id: "approval-bulk",
    screen: "approvals",
    titleId: "approval.bulk.title",
    open: async (page) => {
      await page.getByTestId("approval-row").first().locator("label").click();
      await page.getByTestId("approval-bulk").click();
      await dialog(page);
    },
  },
  {
    id: "post-delete",
    screen: "post-detail",
    titleId: "posts.delete.title",
    role: "alertdialog",
    open: async (page) => {
      await page.getByTestId("action-delete").click();
      await page.getByRole("alertdialog").waitFor();
    },
  },
  {
    id: "comment-new",
    screen: "post-detail",
    titleId: "comments.new.title",
    open: async (page) => {
      await page.getByTestId("comment-whole-post").click();
      await dialog(page);
    },
  },
  {
    id: "comment-delete",
    screen: "post-detail",
    titleId: "comments.delete.title",
    role: "alertdialog",
    open: async (page, context) => {
      const comments = `**/api/v1/workspaces/${context.workspace}/posts/${DETAIL_POST}/comments*`;
      await page.route(comments, (route) =>
        route.fulfill(reply({ data: [ownComment], meta: { next_cursor: null } })),
      );
      await page.reload();
      await page.getByTestId("comment-delete").click();
      await page.getByRole("alertdialog").waitFor();
    },
  },
  {
    id: "portal-hold",
    screen: "portal-request",
    titleId: "portal.hold.start",
    open: async (page) => {
      await page.route(`**/api/portal/review/${PORTAL_REQUEST}`, (route) =>
        route.fulfill({ json: { data: portalApproved } }),
      );
      await page.reload();
      await page.getByTestId("portal-hold").click();
      await dialog(page);
    },
  },
  {
    id: "post-resolve",
    screen: "post-detail",
    titleId: "posts.resolve.title_unclear",
    open: async (page) => {
      await page.getByTestId("action-resolve").click();
      await dialog(page);
    },
  },
  {
    id: "connect-wizard",
    screen: "channels",
    titleId: "connect.wizard.title",
    // The hub offers "Add channel" only when the list answer allows `connect`, and the screen's own answer lists no
    // action, so this dialog reads a list that does.
    open: async (page, context) => {
      await page.route(`**/api/v1/workspaces/${context.workspace}/channels`, (route) =>
        route.fulfill(reply({ data: channelRows(), meta: { next_cursor: null, actions: ["connect"] } })),
      );
      await page.reload();
      await page.getByTestId("hub-add").click();
      await dialog(page);
    },
  },
  {
    id: "media-bulk-tag",
    screen: "media",
    titleId: "media.bulk.tag_title",
    open: async (page) => {
      await selectAllFiles(page);
      await page.getByTestId("media-bulk-tag").click();
      await dialog(page);
    },
  },
  {
    id: "media-bulk-delete",
    screen: "media",
    titleId: "media.bulk.delete_title",
    open: async (page) => {
      await selectAllFiles(page);
      await page.getByTestId("media-bulk-delete").click();
      await dialog(page);
    },
  },
  {
    id: "media-edit",
    screen: "media-detail",
    titleId: "media.edit.title",
    open: async (page) => {
      await page.getByTestId("detail-edit").click();
      await dialog(page);
    },
  },
  {
    id: "media-delete",
    screen: "media-detail",
    titleId: "media.delete.title",
    open: async (page) => {
      await page.getByTestId("detail-delete").click();
      await dialog(page);
    },
  },
  {
    id: "shortcuts",
    screen: "workspace",
    titleId: "shell.shortcuts.title",
    open: async (page) => {
      await page.getByTestId("account-menu").click();
      await page.getByTestId("shortcuts-open").click();
      await dialog(page);
    },
  },
  {
    // The page reads a session that ends inside the warning time, so the warning opens at once after a reload.
    id: "session-end",
    screen: "workspace",
    titleId: "session.end.title",
    role: "alertdialog",
    open: async (page) => {
      await page.route("**/api/auth/get-session", async (route) => {
        const answer = await route.fetch();
        const body = (await answer.json()) as { data: { session: { expiresAt: string } } };
        body.data.session.expiresAt = new Date(Date.now() + 4 * 60_000).toISOString();
        await route.fulfill({ response: answer, json: body });
      });
      await page.reload();
      await page.getByRole("alertdialog").waitFor();
    },
  },
  {
    id: "palette",
    screen: "workspace",
    titleId: "shell.palette.title",
    open: async (page) => {
      await page.keyboard.press("ControlOrMeta+K");
      await dialog(page);
    },
  },
  {
    id: "invite",
    screen: "members",
    titleId: "invite.title",
    open: async (page) => {
      await page.getByTestId("invite-open").click();
      await dialog(page);
    },
  },
  {
    id: "webhook-add",
    screen: "webhooks",
    titleId: "webhooks.form.add_title",
    open: async (page) => {
      await page.getByTestId("webhook-new").click();
      await page.getByTestId("webhook-select-all").waitFor();
      await dialog(page);
    },
  },
  {
    id: "webhook-send-again",
    screen: "webhook-log",
    titleId: "webhooks.log.confirm.title",
    open: async (page) => {
      await page.getByTestId("delivery-redeliver").first().click();
      await dialog(page);
    },
  },
  {
    id: "role-new",
    screen: "roles",
    titleId: "roles.new_title",
    open: async (page) => {
      await page.getByTestId("role-new").click();
      await dialog(page);
    },
  },
  {
    id: "add-client",
    screen: "clients",
    titleId: "org.clients.add",
    open: async (page) => {
      await page.getByTestId("clients-add").click();
      await dialog(page);
    },
  },
  {
    id: "workspace-delete",
    screen: "danger",
    titleId: "danger.dialog_title",
    role: "alertdialog",
    open: async (page) => {
      await page.getByTestId("deletion-open").click();
      await page.getByRole("alertdialog").waitFor();
    },
  },
  {
    id: "organization-delete",
    screen: "org-data",
    titleId: "org_data.dialog_title",
    role: "alertdialog",
    open: async (page) => {
      await page.getByTestId("org-deletion-open").click();
      await page.getByRole("alertdialog").waitFor();
    },
  },
  {
    id: "archive-client",
    screen: "clients",
    titleId: "archive.title",
    open: async (page) => {
      await page.getByTestId("workspace-archive").first().click();
      await dialog(page);
    },
  },
  {
    id: "avatar",
    screen: "general",
    titleId: "avatar.choose",
    open: async (page) => {
      await page.getByTestId("avatar-choose").click();
      await dialog(page);
    },
  },
  {
    // The impact is read before the button of the dialog is offered, so one scheduled post is answered to show a list.
    id: "disconnect",
    screen: "channel-detail",
    titleId: "channels.disconnect.title",
    role: "alertdialog",
    open: async (page, context) => {
      const [channel] = channelRows();
      await page.route(
        `**/api/v1/workspaces/${context.workspace}/channels/${channel?.id}/disconnect-impact`,
        (route) =>
          route.fulfill(
            reply({
              data: {
                scheduled: [
                  {
                    variantId: "0190a000-0000-7000-8000-0000000003a1",
                    postId: "0190a000-0000-7000-8000-0000000003b1",
                    dueAt: "2026-12-01T09:00:00.000Z",
                  },
                ],
                blocking: [],
                queues: [],
                recurrences: [],
                truncated: false,
                revokeSupported: true,
                canDisconnect: true,
              } satisfies Sent<typeof disconnectImpact>,
            }),
          ),
      );
      await page.getByTestId("detail-disconnect").click();
      await page.getByRole("alertdialog").waitFor();
    },
  },
  // What is said before a link is made and shown.
  {
    id: "share-links-contact-disable",
    screen: "share-links-handed",
    titleId: "share_links.contact.disable_title",
    open: async (page) => {
      await page.getByTestId("contact-disable").click();
      await dialog(page);
    },
  },
  {
    id: "share-links-handed-before",
    screen: "share-links-handed",
    titleId: "share_links.handed.title",
    open: async (page) => {
      await page.getByTestId("contact-show-link").click();
      await dialog(page);
    },
  },
  // The link after it was made: shown once, with the ways to send it.
  {
    id: "share-links-handed-shown",
    screen: "share-links-handed",
    titleId: "share_links.handed.title",
    open: async (page) => {
      await page.getByTestId("contact-show-link").click();
      await page.getByTestId("handed-make").click();
      await page.getByTestId("handed-link").waitFor();
      await dialog(page);
    },
  },
  {
    // The password check appears when the server says a recent check is needed: the first override call is answered so.
    id: "step-up",
    screen: "flags",
    titleId: "auth.step_up.title",
    open: (page, context) => openStepUp(page, context, "password"),
  },
  {
    id: "step-up-code",
    screen: "flags",
    titleId: "auth.step_up.title_code",
    open: (page, context) => openStepUp(page, context, "code"),
  },
];

export type StepUpMode = "password" | "code" | "recovery";

// The mode is the one the server names in the refusal; the recovery mode is the code mode after its switch is pressed.
export async function openStepUp(page: Page, context: Context, mode: StepUpMode): Promise<void> {
  await page.route(`**/api/v1/admin/flags/${context.flagKey}/override`, (route) =>
    route.fulfill({
      status: 403,
      contentType: "application/json",
      body: JSON.stringify({
        error: {
          code: "step_up_required",
          message: "refused",
          requestId: "e2e",
          ...(mode === "password" ? {} : { details: { method: "totp" } }),
        },
      }),
    }),
  );
  await page.getByTestId(`override-${context.flagKey}`).click();
  // The flag has no override, so "off" is a change; choosing the value it already has would send nothing.
  await page.getByTestId(`override-${context.flagKey}-off`).click();
  await dialog(page);
  if (mode === "recovery") await page.getByRole("dialog").locator("form button").first().click();
}

export const LOCALES = ["en", "ar"] as const;
export const THEMES = ["light", "dark"] as const;
export type Locale = (typeof LOCALES)[number];
export type Theme = (typeof THEMES)[number];

export async function setPreferences(page: Page, locale: Locale, theme: Theme): Promise<void> {
  await page.addInitScript(
    ([language, scheme]) => {
      localStorage.setItem("shoutory.locale", language ?? "en");
      localStorage.setItem("shoutory.theme", scheme ?? "light");
    },
    [locale, theme],
  );
  await page.addInitScript(() => {
    const refused: string[] = [];
    (window as unknown as { __policy: string[] }).__policy = refused;
    document.addEventListener("securitypolicyviolation", (event) => {
      const where = `${event.sourceFile}:${event.lineNumber}`;
      refused.push(
        `${event.violatedDirective} ${event.blockedURI} at ${where} ${event.sample}`.slice(0, 200),
      );
    });
  });
  await page.emulateMedia({ colorScheme: theme });
}

export async function founderContext(page: Page, workspace: string, flagKey: string): Promise<Context> {
  const mine = (await (await page.request.get("/api/v1/workspaces")).json()) as {
    data: ReadonlyArray<{ id: string; organization_id: string }>;
  };
  const organization = mine.data.find((entry) => entry.id === workspace)?.organization_id;
  if (!organization) throw new Error("the founder's workspace is not in its workspace list");
  return { workspace, organization, flagKey };
}
